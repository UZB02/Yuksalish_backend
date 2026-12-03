import { randomUUID } from 'crypto';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as pdfModule from '../src/modules/finance/receipt.pdf';
import { FiscalReceipt } from '../src/models/FiscalReceipt';
import { LedgerEntry } from '../src/models/LedgerEntry';
import { receiptService } from '../src/modules/finance/receipt.service';
import { receiptRows, type ReceiptModel } from '../src/modules/finance/receipt.pdf';
import { app, bearer } from './helpers';
import {
  assertFinanceInvariants,
  at,
  fin,
  financeWorld,
  makeActiveContract,
  makeStaff,
  payBody,
  setFinance,
  superToken,
  useFinanceDb,
} from './helpers/finance';

useFinanceDb();
afterEach(assertFinanceInvariants);

const D1 = '2026-12-15T07:00:00Z';
const FISCAL = {
  mode: 'local',
  ikpu: '10305008001000000',
  packageCode: '1500123',
  vatPercent: 12,
  tin: '305123456',
};

const pdfGet = (token: string, id: string, schoolId?: string) => {
  const r = request(app)
    .get(`/api/v1/finance/receipts/${id}.pdf`)
    .set(bearer(token))
    .buffer(true)
    .parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
  if (schoolId) r.set('X-School-Id', schoolId);
  return r;
};
/** pdfkit info satrlari UTF-16BE */
const hasMarker = (buf: Buffer, text: string) =>
  buf.includes(Buffer.from(text, 'utf16le').swap16()) || buf.includes(Buffer.from(text, 'latin1'));

async function setup() {
  at(D1);
  const w = await financeWorld('a');
  const sid = w.students[0]!.id;
  const api = fin(w.tokens.admin);
  const pay = async (amount = 250_000, over: Record<string, unknown> = {}) => {
    const r = await api.post('/payments', payBody(sid, amount, over));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data as { id: string; receiptNo: string };
  };
  return { w, sid, api, pay };
}

describe('kvitansiya PDF', () => {
  it('payment: 200, application/pdf, inline, fayl nomi receipt-<no>.pdf', async () => {
    const { w, pay } = await setup();
    await makeActiveContract(w.tokens.admin, w);
    const p = await pay(2_500_000);
    const r = await pdfGet(w.tokens.admin, p.id);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/^application\/pdf/);
    expect(r.headers['content-disposition']).toBe('inline; filename="receipt-2026-000001.pdf"');
    const buf = r.body as Buffer;
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(buf.length).toBeGreaterThan(1000);
    expect(hasMarker(buf, 'BEKOR QILINGAN')).toBe(false);
  });

  it('storno qilingan: BEKOR QILINGAN belgisi', async () => {
    const { w, api, pay } = await setup();
    const p = await pay(90_000);
    expect((await api.post(`/entries/${p.id}/reverse`, { reason: 'xato kiritilgan' })).status).toBe(
      200,
    );
    const r = await pdfGet(w.tokens.admin, p.id);
    expect(r.status).toBe(200);
    expect(hasMarker(r.body as Buffer, 'BEKOR QILINGAN')).toBe(true);
    // storno yozuvining o'zida kvitansiya yo'q (receiptNo null)
    const rev = await LedgerEntry.findOne({ type: 'reversal' });
    expect((await pdfGet(w.tokens.admin, rev!.id)).status).toBe(404);
  });

  it('refund kvitansiyasi (Q-raqam)', async () => {
    const { w, sid, api, pay } = await setup();
    await pay(300_000);
    const rf = await api.post('/refunds', { ...payBody(sid, 100_000), reason: 'ortiqcha to‘lov' });
    expect(rf.status).toBe(201);
    const r = await pdfGet(w.tokens.admin, rf.body.data.id);
    expect(r.status).toBe(200);
    expect(r.headers['content-disposition']).toBe('inline; filename="receipt-Q-2026-000001.pdf"');
  });

  it('payment/refund bo‘lmagan yozuv (charge) va yo‘q id -> 404', async () => {
    const { w } = await setup();
    await makeActiveContract(w.tokens.admin, w);
    const charge = await LedgerEntry.findOne({ type: 'charge' });
    expect((await pdfGet(w.tokens.admin, charge!.id)).status).toBe(404);
    expect((await pdfGet(w.tokens.admin, '0'.repeat(24))).status).toBe(404);
  });

  it('ruxsat: cash va view ko‘ra oladi; reports-only, ruxsatsiz, o‘qituvchi 403; tokensiz 401; moliya o‘chiq -> 403', async () => {
    const { w, pay } = await setup();
    const p = await pay();
    const cashier = await makeStaff(w.school.id, 'c1', ['finance.cash']);
    const rep = await makeStaff(w.school.id, 'rep', ['finance.reports']);
    expect((await pdfGet(cashier.token, p.id)).status).toBe(200);
    expect((await pdfGet(w.tokens.viewer, p.id)).status).toBe(200);
    for (const t of [rep.token, w.tokens.plain, w.tokens.teacher])
      expect((await pdfGet(t, p.id)).status).toBe(403);
    expect((await request(app).get(`/api/v1/finance/receipts/${p.id}.pdf`)).status).toBe(401);
    const root = await superToken();
    expect((await pdfGet(root, p.id, w.school.id)).status).toBe(200);
    await setFinance(w.school.id, {}, false);
    expect((await pdfGet(w.tokens.admin, p.id)).status).toBe(403);
    expect((await pdfGet(root, p.id, w.school.id)).status).toBe(200); // superadmin o'qiydi
  });

  it('begona maktab yozuvi -> 404', async () => {
    const { w, pay } = await setup();
    const p = await pay();
    const b = await financeWorld('b');
    expect((await pdfGet(b.tokens.admin, p.id)).status).toBe(404);
    expect((await pdfGet(w.tokens.admin, p.id)).status).toBe(200);
  });

  it('mazmun satrlari: summa raqam va so‘z bilan, sinf, shartnoma, usul, kassir, izoh', () => {
    const m: ReceiptModel = {
      kind: 'payment',
      schoolName: 'Yuksalish maktabi',
      receiptNo: '2026-000123',
      when: '15.12.2026 12:00',
      studentName: 'Ali Valiyev',
      className: '5-A',
      contractNo: '2026-0001',
      amount: 2_500_000,
      methodLabel: 'Naqd',
      cashierName: 'Kassir Karimov',
      note: 'dekabr oyi',
      reversedAt: null,
      fiscal: null,
    };
    const rows = Object.fromEntries(receiptRows(m));
    expect(rows['Summa']).toBe("2 500 000 so'm");
    expect(rows['Summa (so‘z bilan)']).toBe("ikki million besh yuz ming so'm");
    expect(rows['Sinf']).toBe('5-A');
    expect(rows['Shartnoma']).toBe('2026-0001');
    expect(rows['Kassir']).toBe('Kassir Karimov');
    expect(rows['Izoh']).toBe('dekabr oyi');
    const bare = Object.fromEntries(
      receiptRows({ ...m, className: null, contractNo: null, note: null, cashierName: null }),
    );
    expect(bare['Sinf']).toBeUndefined();
    expect(bare['Shartnoma']).toBeUndefined();
    expect(bare['Izoh']).toBeUndefined();
  });
});

describe('fiskal chek "ulangandek" (fiscal.mode=local)', () => {
  it('off: FiscalReceipt yaratilmaydi; local: payment uchun, QQS narx ichida (butun)', async () => {
    const { w, pay } = await setup();
    await pay(50_000);
    expect(await FiscalReceipt.collection.countDocuments({})).toBe(0);
    await setFinance(w.school.id, { fiscal: FISCAL });
    const p = await pay(112_000);
    const f = await FiscalReceipt.findOne({ ledgerEntryId: p.id });
    expect(f).toBeTruthy();
    expect(f).toMatchObject({
      receiptNo: p.receiptNo,
      total: 112_000,
      vat: 12_000,
      tin: '305123456',
      status: 'local',
      fiscalSign: null,
      qrUrl: null,
    });
    expect(String(f!.schoolId)).toBe(w.school.id);
    expect(f!.items).toHaveLength(1);
    expect(f!.items[0]).toMatchObject({
      ikpu: FISCAL.ikpu,
      packageCode: FISCAL.packageCode,
      qty: 1,
      price: 112_000,
      vatPercent: 12,
      vat: 12_000,
    });
    // yaxlitlash: 100 000 * 12 / 112 = 10714.28 -> 10714
    const q = await pay(100_000);
    expect((await FiscalReceipt.findOne({ ledgerEntryId: q.id }))!.vat).toBe(10_714);
    // PDF fiskal blok bilan ishlaydi
    expect((await pdfGet(w.tokens.admin, p.id)).status).toBe(200);
  });

  it('QQS 0%: vat 0; refund uchun fiskal chek yo‘q; idempotent qayta yuborish ikkinchisini yaratmaydi', async () => {
    const { w, sid, api, pay } = await setup();
    await setFinance(w.school.id, { fiscal: { ...FISCAL, vatPercent: 0 } });
    const key = randomUUID();
    const body = payBody(sid, 400_000, { idempotencyKey: key });
    expect((await api.post('/payments', body)).status).toBe(201);
    expect((await api.post('/payments', body)).status).toBe(200);
    expect(await FiscalReceipt.collection.countDocuments({})).toBe(1);
    expect((await FiscalReceipt.findOne({}))!.vat).toBe(0);
    await pay(1_000);
    const rf = await api.post('/refunds', { ...payBody(sid, 100_000), reason: 'ortiqcha to‘lov' });
    expect(rf.status).toBe(201);
    expect(await FiscalReceipt.collection.countDocuments({})).toBe(2);
  });

  it('to‘lov bekor bo‘lsa (yopiq kassa) fiskal chek ham yaratilmaydi; FiscalReceipt o‘zgarmas', async () => {
    const { w, sid, api, pay } = await setup();
    await setFinance(w.school.id, { fiscal: FISCAL });
    const p = await pay(60_000);
    expect((await api.post('/cash-days/close', { countedCash: 60_000 })).status).toBe(200);
    expect((await api.post('/payments', payBody(sid, 70_000))).status).toBe(409);
    expect(await FiscalReceipt.collection.countDocuments({})).toBe(1);
    await expect(
      FiscalReceipt.updateOne({ ledgerEntryId: p.id }, { $set: { vat: 1 } }),
    ).rejects.toThrow();
    await expect(FiscalReceipt.deleteMany({})).rejects.toThrow();
    expect((await FiscalReceipt.findOne({ ledgerEntryId: p.id }))!.vat).toBe(6_429);
  });
});

describe('finance sozlamasi: cashDayClosing va fiscal', () => {
  const put = (token: string, schoolId: string, values: object) =>
    request(app)
      .put('/api/v1/settings/finance')
      .set(bearer(token))
      .send({ scope: 'school', schoolId, values });

  it('standart qiymatlar; superadmin yozadi; ichma-ich fiscal standart bilan to‘ldiriladi', async () => {
    const w = await financeWorld('a');
    const root = await superToken();
    const get = await request(app).get('/api/v1/settings/finance').set(bearer(w.tokens.admin));
    expect(get.body.data.effective).toMatchObject({
      cashDayClosing: true,
      fiscal: { mode: 'off', ikpu: '', packageCode: '', vatPercent: 0, tin: '' },
    });
    const ok = await put(root, w.school.id, {
      fiscal: { mode: 'local', vatPercent: 12 },
      cashDayClosing: false,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.effective).toMatchObject({
      cashDayClosing: false,
      fiscal: { mode: 'local', ikpu: '', packageCode: '', vatPercent: 12, tin: '' },
    });
  });

  it('fiscal.mode "ofd" va noto‘g‘ri qiymatlar -> 400; maktab admini o‘zgartira olmaydi (403)', async () => {
    const w = await financeWorld('a');
    const root = await superToken();
    for (const bad of [
      { fiscal: { mode: 'ofd' } },
      { fiscal: { mode: 'sent' } },
      { fiscal: { vatPercent: 101 } },
      { fiscal: { vatPercent: -1 } },
      { fiscal: { vatPercent: 12.5 } },
      { cashDayClosing: 'yes' },
    ])
      expect((await put(root, w.school.id, bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await put(w.tokens.admin, w.school.id, { fiscal: { mode: 'local' } })).status).toBe(
      403,
    );
    expect((await put(w.tokens.admin, w.school.id, { cashDayClosing: false })).status).toBe(403);
  });
});

describe('kvitansiya izohi (5-band)', () => {
  it('refund ichki sababi PDF ga chiqmaydi, payment izohi chiqadi', async () => {
    const { w, sid, api, pay } = await setup();
    const p = await pay(300_000, { note: 'dekabr oyi' });
    const rf = await api.post('/refunds', { ...payBody(sid, 100_000), reason: 'ICHKI-SABAB-XYZ' });
    expect(rf.status).toBe(201);
    const spy = vi.spyOn(pdfModule, 'renderReceiptPdf');
    await receiptService.pdf(w.school.id, rf.body.data.id);
    await receiptService.pdf(w.school.id, p.id);
    const models = spy.mock.calls.map((c) => c[0]);
    expect(models[0]!.kind).toBe('refund');
    expect(models[0]!.note).toBeNull();
    expect(JSON.stringify(receiptRows(models[0]!))).not.toContain('ICHKI-SABAB-XYZ');
    expect(models[1]!.note).toBe('dekabr oyi');
  });
});
