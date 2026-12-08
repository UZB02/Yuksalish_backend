import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as pdfModule from '../src/modules/finance/receipt.pdf';
import { receiptRows } from '../src/modules/finance/receipt.pdf';
import { receiptService } from '../src/modules/finance/receipt.service';
import { LedgerEntry } from '../src/models/LedgerEntry';
import { ParentLink } from '../src/models/ParentLink';
import { Setting } from '../src/models/Setting';
import { Student } from '../src/models/Student';
import { app, bearer } from './helpers';
import {
  assertFinanceInvariants,
  at,
  fin,
  financeWorld,
  makeActiveContract,
  payBody,
  setFinance,
  superToken,
  useFinanceDb,
} from './helpers/finance';
import { enableParents, linkParent, makeParent, parentLogin } from './helpers/parents';

useFinanceDb();
afterEach(assertFinanceInvariants);

const NOW = '2026-12-15T07:00:00Z';
const P = '/api/v1/parent';

const FORBIDDEN = [
  'createdBy',
  'createdByName',
  'note',
  'ip',
  'idempotencyKey',
  'reason',
  'approvedBy',
  'cashier',
  'cashierName',
  'revokeReason',
  'revokedBy',
  'schoolId',
  'studentId',
  'actorRole',
  'actorType',
];

function keysOf(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) v.forEach((x) => keysOf(x, out));
  else if (v && typeof v === 'object')
    for (const [k, x] of Object.entries(v)) {
      out.add(k);
      keysOf(x, out);
    }
  return out;
}

const getJson = (token: string, url: string) =>
  request(app)
    .get(P + url)
    .set(bearer(token));
const getPdf = (token: string, url: string) =>
  request(app)
    .get(P + url)
    .set(bearer(token))
    .buffer(true)
    .parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });

/**
 * A maktab (moliya + ota-ona yoqilgan, showFinance): s1 (shartnomali, p1 va p2 ikkalasi), s2 (p1 ning ikkinchi
 * farzandi, o'z to'lovi bor). B maktab: boshqa oila (p3).
 */
async function setup(opts: { showFinance?: boolean } = {}) {
  at(NOW);
  const w = await financeWorld('a');
  const wb = await financeWorld('b');
  await enableParents(w.school.id, { showFinance: opts.showFinance ?? true });
  await enableParents(wb.school.id, { showFinance: true });
  const p1 = await makeParent({ phone: '+998901000001' });
  const p2 = await makeParent({ phone: '+998901000002' });
  const p3 = await makeParent({ phone: '+998901000003' });
  const s1 = w.students[0]!;
  const s2 = w.students[1]!;
  const l11 = await linkParent(p1.id, s1, { isPayer: true });
  const l12 = await linkParent(p1.id, s2);
  const l2 = await linkParent(p2.id, s1, { isPayer: false });
  const l3 = await linkParent(p3.id, wb.students[0]!);
  const tokens = {
    p1: (await parentLogin('+998901000001')).token,
    p2: (await parentLogin('+998901000002')).token,
    p3: (await parentLogin('+998901000003')).token,
  };
  const api = fin(w.tokens.admin);
  const c = await makeActiveContract(w.tokens.admin, w);
  const pay = async (sid: string, amount: number, over: Record<string, unknown> = {}) => {
    const r = await api.post('/payments', payBody(sid, amount, over));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data as { id: string; receiptNo: string };
  };
  return { w, wb, s1, s2, l11, l12, l2, l3, tokens, api, c, pay };
}

type Ctx = Awaited<ReturnType<typeof setup>>;
const urls = (linkId: string, entryId = '000000000000000000000000') => [
  `/children/${linkId}/finance`,
  `/children/${linkId}/finance/payments`,
  `/children/${linkId}/finance/receipts/${entryId}`,
];

describe('parent finance: izolyatsiya', () => {
  it('begona link, boshqa maktab, bloklangan link, o`z boshqa farzandi entryId -> 404', async () => {
    const x: Ctx = await setup();
    const own = await x.pay(x.s2.id, 50_000); // s2 ning to'lovi
    // p3 (B maktab) A maktab linki bilan; p2 p1 ning s2 linki bilan
    for (const u of urls(x.l11.id)) expect((await getJson(x.tokens.p3, u)).status).toBe(404);
    for (const u of urls(x.l12.id, own.id))
      expect((await getJson(x.tokens.p2, u)).status).toBe(404);
    // o'z linki, lekin boshqa farzand to'lovi (s2) s1 linki orqali
    const r = await getPdf(x.tokens.p1, `/children/${x.l11.id}/finance/receipts/${own.id}`);
    expect(r.status).toBe(404);
    // boshqa maktab yozuvi
    const other = await getPdf(x.tokens.p1, `/children/${x.l11.id}/finance/receipts/${x.l3.id}`);
    expect(other.status).toBe(404);
    // yaroqsiz entryId
    expect((await getPdf(x.tokens.p1, `/children/${x.l11.id}/finance/receipts/xyz`)).status).toBe(
      404,
    );
    // bloklangan link
    await ParentLink.updateOne({ _id: x.l11.id }, { status: 'blocked' });
    for (const u of urls(x.l11.id)) expect((await getJson(x.tokens.p1, u)).status).toBe(404);
  });

  it('boshqa maktab: p3 o`z linki bilan A maktab o`quvchisi yozuvini ola olmaydi', async () => {
    const x = await setup();
    const p = await x.pay(x.s1.id, 10_000);
    const r = await getPdf(x.tokens.p3, `/children/${x.l3.id}/finance/receipts/${p.id}`);
    expect(r.status).toBe(404);
  });
});

describe('parent finance: yoqish shartlari', () => {
  it('showFinance o`chiq -> 404, summary da finance kaliti yo`q', async () => {
    const x = await setup({ showFinance: false });
    for (const u of urls(x.l11.id)) expect((await getJson(x.tokens.p1, u)).status).toBe(404);
    const s = await getJson(x.tokens.p1, `/children/${x.l11.id}/summary`);
    expect(s.status).toBe(200);
    expect('finance' in s.body.data).toBe(false);
  });

  it('finance.enabled o`chiq -> 404, summary da finance yo`q', async () => {
    const x = await setup();
    await setFinance(x.w.school.id, {}, false);
    for (const u of urls(x.l11.id)) expect((await getJson(x.tokens.p1, u)).status).toBe(404);
    const s = await getJson(x.tokens.p1, `/children/${x.l11.id}/summary`);
    expect('finance' in s.body.data).toBe(false);
  });

  it('showFinance faqat superadmin yozadi; admin 403', async () => {
    const x = await setup({ showFinance: false });
    const body = {
      scope: 'school',
      schoolId: x.w.school.id,
      values: { enabled: true, showFinance: true },
    };
    const adm = await request(app)
      .put('/api/v1/settings/parents')
      .set(bearer(x.w.tokens.admin))
      .send(body);
    expect(adm.status).toBe(403);
    const sa = await request(app)
      .put('/api/v1/settings/parents')
      .set(bearer(await superToken()))
      .send(body);
    expect(sa.status).toBe(200);
    expect((await getJson(x.tokens.p1, `/children/${x.l11.id}/finance`)).status).toBe(200);
  });

  it('yoqilganda summary da finance {balance, overdue, next} bor', async () => {
    const x = await setup();
    const s = await getJson(x.tokens.p1, `/children/${x.l11.id}/summary`);
    expect(s.status).toBe(200);
    expect(Object.keys(s.body.data.finance).sort()).toEqual(['balance', 'next', 'overdue']);
  });
});

describe('parent finance: ma`lumot', () => {
  it('balance === Σ ledger; shartnoma, oylar, chegirma (percent+kind, sababsiz); taqiqlangan kalit yo`q', async () => {
    const x = await setup();
    const root = await superToken('root2');
    const d = await fin(root, x.w.school.id).post('/discounts', {
      contractId: x.c.id,
      percent: 50,
      periods: ['2026-12', '2027-01'],
      kind: 'achievement',
      reason: 'MAXFIY-SABAB-XYZ',
    });
    expect(d.status).toBe(201);
    await x.pay(x.s1.id, 300_000, { note: 'ICHKI-IZOH-QQ' });
    const res = await getJson(x.tokens.p1, `/children/${x.l11.id}/finance`);
    expect(res.status).toBe(200);
    const b = res.body.data;
    const sum = (await LedgerEntry.find({ studentId: x.s1.id }).lean()).reduce(
      (a, e) => a + e.amount,
      0,
    );
    expect(b.balance).toBe(sum);
    expect(b.contract).toMatchObject({
      number: x.c.number,
      status: 'active',
      startPeriod: '2026-09',
    });
    expect(b.discounts).toEqual([
      { percent: 50, kind: 'achievement', fromPeriod: '2026-12', toPeriod: '2027-01' },
    ]);
    expect(b.months.length).toBeGreaterThan(0);
    expect(b.months[0]).toHaveProperty('dueDate');
    expect(typeof b.overdue).toBe('number');
    expect(b.monthly).toHaveProperty('net');
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/MAXFIY-SABAB|ICHKI-IZOH/);
    const keys = keysOf(res.body);
    for (const k of FORBIDDEN) expect([k, keys.has(k)]).toEqual([k, false]);
  });

  it('shartnoma yo`q bo`lsa ham balance qaytadi', async () => {
    const x = await setup();
    const res = await getJson(x.tokens.p1, `/children/${x.l12.id}/finance`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ balance: 0, contract: null, monthly: null, next: null });
  });

  it('to`lovlar: storno reversed:true + PDF 404; reversal ro`yxatda yo`q; refund PDF ishlaydi', async () => {
    const x = await setup();
    const p1 = await x.pay(x.s1.id, 200_000, { note: 'IZOH-1' });
    const p2 = await x.pay(x.s1.id, 6_000_000);
    expect(
      (await x.api.post(`/entries/${p1.id}/reverse`, { reason: 'xato kiritilgan' })).status,
    ).toBe(200);
    const rf = await x.api.post('/refunds', {
      ...payBody(x.s1.id, 50_000),
      reason: 'ICHKI-QAYTARISH-SABAB',
    });
    expect(rf.status).toBe(201);

    const res = await getJson(x.tokens.p1, `/children/${x.l11.id}/finance/payments`);
    expect(res.status).toBe(200);
    const items = res.body.data.items as Record<string, unknown>[];
    expect(items).toHaveLength(3); // reversal yo'q
    const byId = new Map(items.map((i) => [i.id, i]));
    expect(byId.get(p1.id)).toMatchObject({
      kind: 'payment',
      amount: 200_000,
      reversed: true,
      hasReceipt: false,
    });
    expect(byId.get(p2.id)).toMatchObject({ kind: 'payment', reversed: false, hasReceipt: true });
    expect(byId.get(rf.body.data.id)).toMatchObject({
      kind: 'refund',
      amount: 50_000,
      reversed: false,
      hasReceipt: true,
    });
    expect(res.body.meta.total).toBe(3);
    const keys = keysOf(res.body);
    for (const k of FORBIDDEN) expect([k, keys.has(k)]).toEqual([k, false]);
    expect(JSON.stringify(res.body)).not.toMatch(/IZOH-1|ICHKI-QAYTARISH/);

    expect(
      (await getPdf(x.tokens.p1, `/children/${x.l11.id}/finance/receipts/${p1.id}`)).status,
    ).toBe(404);
    const pdf = await getPdf(x.tokens.p1, `/children/${x.l11.id}/finance/receipts/${p2.id}`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toMatch(/^application\/pdf/);
    expect(pdf.headers['content-disposition']).toMatch(/^attachment; filename="receipt-/);
    expect(pdf.headers['cache-control']).toBe('no-store');
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    const rpdf = await getPdf(
      x.tokens.p1,
      `/children/${x.l11.id}/finance/receipts/${rf.body.data.id}`,
    );
    expect(rpdf.status).toBe(200);
    expect(rpdf.headers['content-disposition']).toMatch(/receipt-Q-/);
    // reversal yozuvining o'zi PDF emas
    const rev = await LedgerEntry.findOne({ type: 'reversal' });
    expect(
      (await getPdf(x.tokens.p1, `/children/${x.l11.id}/finance/receipts/${rev!.id}`)).status,
    ).toBe(404);
  });

  it('kassir ismi va ichki izoh PDF ga chiqmaydi (admin PDF da bor, o`zgarmagan)', async () => {
    const x = await setup();
    const p = await x.pay(x.s1.id, 120_000, { note: 'KASSA-IZOHI-ZZ' });
    const spy = vi.spyOn(pdfModule, 'renderReceiptPdf');
    const r = await getPdf(x.tokens.p1, `/children/${x.l11.id}/finance/receipts/${p.id}`);
    expect(r.status).toBe(200);
    await receiptService.pdf(x.w.school.id, p.id); // admin varianti
    const [pm, am] = spy.mock.calls.map((c) => c[0]);
    expect(pm!.cashierName).toBeNull();
    expect(pm!.note).toBeNull();
    expect(JSON.stringify(receiptRows(pm!))).not.toContain('KASSA-IZOHI-ZZ');
    expect(am!.note).toBe('KASSA-IZOHI-ZZ');
    expect(am!.cashierName).toBeTruthy();
    spy.mockRestore();
  });

  it('ikki ota-ona bir bolani bir xil ko`radi (isPayer farqsiz)', async () => {
    const x = await setup();
    await x.pay(x.s1.id, 250_000);
    const a = await getJson(x.tokens.p1, `/children/${x.l11.id}/finance`);
    const b = await getJson(x.tokens.p2, `/children/${x.l2.id}/finance`);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect({ ...a.body.data, asOf: 0 }).toEqual({ ...b.body.data, asOf: 0 });
    const pa = await getJson(x.tokens.p1, `/children/${x.l11.id}/finance/payments`);
    const pb = await getJson(x.tokens.p2, `/children/${x.l2.id}/finance/payments`);
    expect(pa.body.data).toEqual(pb.body.data);
  });

  it('ketgan o`quvchi (afterLeave keep) uchun moliya ko`rinadi', async () => {
    const x = await setup();
    await Setting.updateOne(
      { scope: 'school', schoolId: x.w.school.id, key: 'parents' },
      { $set: { 'value.afterLeave': 'keep' } },
    );
    await Student.updateOne({ _id: x.s1.id }, { status: 'left' });
    expect((await getJson(x.tokens.p1, `/children/${x.l11.id}/finance`)).status).toBe(200);
  });

  it('limit 50 dan oshsa 400', async () => {
    const x = await setup();
    const r = await getJson(x.tokens.p1, `/children/${x.l11.id}/finance/payments?limit=51`);
    expect(r.status).toBe(400);
  });
});
