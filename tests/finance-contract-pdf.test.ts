import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { Contract } from '../src/models/Contract';
import { ParentLink } from '../src/models/ParentLink';
import { Setting } from '../src/models/Setting';
import * as pdfModule from '../src/modules/finance/contract.pdf';
import { contractRows } from '../src/modules/finance/contract.pdf';
import {
  PASSPORT_RE,
  PINFL_RE,
  decryptPii,
  derivePiiKey,
  encryptPii,
  maskPassport,
  maskPinfl,
} from '../src/modules/finance/pii.crypto';
import { decryptToken, deriveKey, encryptToken } from '../src/modules/telegram/telegram.crypto';
import { app, bearer } from './helpers';
import {
  assertFinanceInvariants,
  at,
  fin,
  financeWorld,
  makeActiveContract,
  makeStaff,
  setFinance,
  superToken,
  useFinanceDb,
} from './helpers/finance';
import { enableParents, linkParent, makeParent, parentLogin } from './helpers/parents';

useFinanceDb();
afterEach(async () => {
  vi.restoreAllMocks();
  await assertFinanceInvariants();
});

const NOW = '2026-12-15T07:00:00Z';
const P = '/api/v1/parent';
const PINFL = '12345678901234';
const PASS = 'AB1234567';

const pdfGet = (url: string, token: string) =>
  request(app)
    .get(url)
    .set(bearer(token))
    .buffer(true)
    .parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });

/**
 * A maktab: s1 (shartnomali; p1 to'lovchi, p2 oddiy havola), s2 (shartnomasiz, p1 ning ikkinchi farzandi).
 * B maktab: boshqa oila (p3), o'z admini.
 */
async function setup(
  opts: { showFinance?: boolean; fields?: { pinfl: boolean; passport: boolean } } = {},
) {
  at(NOW);
  const w = await financeWorld('a');
  const wb = await financeWorld('b');
  await setFinance(w.school.id, {
    contractFields: opts.fields ?? { pinfl: true, passport: true },
    contract: {
      bankName: 'Test Bank',
      account: '20208000900000000001',
      mfo: '00014',
      directorName: 'Direktor Direktorov',
      termsText: 'Shartlar matni',
    },
  });
  await enableParents(w.school.id, { showFinance: opts.showFinance ?? true });
  await enableParents(wb.school.id, { showFinance: true });
  const p1 = await makeParent({ phone: '+998901000001', fullName: 'Karimova Dilnoza' });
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
  const c = await makeActiveContract(w.tokens.admin, w, { startDate: '2026-12-01' });
  await Contract.updateOne({ _id: c.id }, { payerLinkId: l11.id });
  const api = fin(w.tokens.admin);
  const apiB = fin(wb.tokens.admin);
  return { w, wb, s1, s2, l11, l12, l2, l3, tokens, c, api, apiB };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

const setDocs = async (x: Ctx, body: object = { pinfl: PINFL, passport: PASS }) => {
  const r = await x.api.patch(`/contracts/${x.c.id}/payer-doc`, body);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r;
};

describe('pii.crypto', () => {
  it('aylanma, buzilgan/boshqa kalit xato; telegram kaliti bilan almashmaydi; maskalar; formatlar', () => {
    const enc = encryptPii(PINFL);
    expect(enc).not.toContain(PINFL);
    expect(decryptPii(enc)).toBe(PINFL);
    expect(encryptPii(PINFL)).not.toBe(enc); // har safar yangi IV
    expect(() => decryptPii(enc, 'boshqa-maxfiy-so‘z-boshqa-maxfiy-so‘z')).toThrow();
    expect(() => decryptPii('AAAA')).toThrow();
    expect(derivePiiKey().equals(deriveKey())).toBe(false);
    expect(() => decryptToken(enc)).toThrow();
    expect(() => decryptPii(encryptToken(PINFL))).toThrow();
    expect(maskPinfl(PINFL)).toBe('****1234');
    expect(maskPassport(PASS)).toBe('AB*****67');
    expect(PINFL_RE.test(PINFL)).toBe(true);
    expect(PINFL_RE.test('1234567890123')).toBe(false);
    expect(PINFL_RE.test('1234567890123a')).toBe(false);
    expect(PASSPORT_RE.test(PASS)).toBe(true);
    for (const bad of ['ab1234567', 'A1234567', 'AB123456', 'AB12345678', 'ABC123456'])
      expect(PASSPORT_RE.test(bad), bad).toBe(false);
  });
});

describe('payer-doc (PINFL/pasport)', () => {
  it('ruxsat: faqat finance.manage; boshqa maktab 404; yaroqsiz id 404', async () => {
    const x: Ctx = await setup();
    const body = { pinfl: PINFL };
    const url = `/contracts/${x.c.id}/payer-doc`;
    expect((await fin(x.w.tokens.viewer).patch(url, body)).status).toBe(403);
    expect((await fin(x.w.tokens.plain).patch(url, body)).status).toBe(403);
    expect((await fin(x.w.tokens.teacher).patch(url, body)).status).toBe(403);
    const cashier = await makeStaff(x.w.school.id, 'cashier_a', ['finance.cash']);
    expect((await fin(cashier.token).patch(url, body)).status).toBe(403);
    expect((await request(app).patch(`/api/v1/finance${url}`).send(body)).status).toBe(401);
    expect((await x.apiB.patch(url, body)).status).toBe(404); // boshqa maktab admini
    expect((await x.api.patch('/contracts/xyz/payer-doc', body)).status).toBe(400);
    expect((await x.api.patch('/contracts/000000000000000000000000/payer-doc', body)).status).toBe(
      404,
    );
    expect(await Contract.findById(x.c.id).select('+payerDoc.pinflEnc')).toMatchObject({
      payerDoc: { pinflEnc: null },
    });
  });

  it('validatsiya: 14 raqam, AA1234567 (kichik harf kattaga), qat‘iy sxema, bo‘sh tana', async () => {
    const x = await setup();
    const url = `/contracts/${x.c.id}/payer-doc`;
    for (const bad of [
      { pinfl: '1234567890123' },
      { pinfl: '123456789012345' },
      { pinfl: '1234567890123a' },
      { passport: 'AB12345' },
      { passport: 'A12345678' },
      { passport: 'ABC123456' },
      { passport: '' },
      { pinfl: 123 },
      { foo: 'bar' },
      {},
    ])
      expect((await x.api.patch(url, bad)).status, JSON.stringify(bad)).toBe(400);
    const ok = await x.api.patch(url, { passport: 'ab1234567' });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toEqual({ pinfl: null, passport: 'AB*****67' });
  });

  it('contractFields o‘chiq maydon -> 400; null bilan tozalash mumkin', async () => {
    const x = await setup({ fields: { pinfl: true, passport: false } });
    const url = `/contracts/${x.c.id}/payer-doc`;
    expect((await x.api.patch(url, { passport: PASS })).status).toBe(400);
    expect((await x.api.patch(url, { pinfl: PINFL, passport: PASS })).status).toBe(400); // hech biri yozilmaydi
    expect(
      (await Contract.findById(x.c.id).select('+payerDoc.pinflEnc'))!.payerDoc?.pinflEnc ?? null,
    ).toBeNull();
    expect((await x.api.patch(url, { pinfl: PINFL })).status).toBe(200);
    // maydon keyin o'chirilsa ham tozalash mumkin
    await setFinance(x.w.school.id, { contractFields: { pinfl: false, passport: false } });
    expect((await x.api.patch(url, { pinfl: PINFL })).status).toBe(400);
    const clr = await x.api.patch(url, { pinfl: null });
    expect(clr.status).toBe(200);
    expect(clr.body.data.pinfl).toBeNull();
  });

  it('DTO da faqat maska; baza shifrlangan; ro‘yxatda payerDoc yo‘q; audit qiymatsiz', async () => {
    const x = await setup();
    const r = await setDocs(x);
    expect(r.body.data).toEqual({ pinfl: '****1234', passport: 'AB*****67' });
    const one = await x.api.get(`/contracts/${x.c.id}`);
    expect(one.status).toBe(200);
    expect(one.body.data.payerDoc).toEqual({ pinfl: '****1234', passport: 'AB*****67' });
    const list = await x.api.get('/contracts');
    const raw = JSON.stringify([one.body, list.body, r.body]);
    expect(raw).not.toContain(PINFL);
    expect(raw).not.toContain(PASS);
    expect(raw).not.toContain('pinflEnc');
    expect(raw).not.toContain('passportEnc');
    expect(JSON.stringify(list.body)).not.toContain('payerDoc');
    const doc = await Contract.findById(x.c.id).select('+payerDoc.pinflEnc +payerDoc.passportEnc');
    expect(doc!.payerDoc!.pinflEnc).not.toContain(PINFL);
    expect(decryptPii(doc!.payerDoc!.pinflEnc as string)).toBe(PINFL);
    expect(decryptPii(doc!.payerDoc!.passportEnc as string)).toBe(PASS);
    // oddiy o'qishda select:false
    const plain = await Contract.findById(x.c.id).lean();
    expect(plain!.payerDoc?.pinflEnc).toBeUndefined();
    const logs = await AuditLog.find({ action: 'finance.contract.payerdoc' }).lean();
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain(PINFL);
    expect(JSON.stringify(logs)).not.toContain(PASS);
    expect(JSON.stringify(logs)).not.toContain('Enc');
    expect(logs[0]!.after).toMatchObject({ changed: { pinfl: 'set', passport: 'set' } });
  });

  it('bekor qilingan shartnomaga yozilmaydi (409)', async () => {
    const x = await setup();
    await Contract.updateOne({ _id: x.c.id }, { status: 'cancelled' });
    expect((await x.api.patch(`/contracts/${x.c.id}/payer-doc`, { pinfl: PINFL })).status).toBe(
      409,
    );
  });
});

describe('admin: GET /finance/contracts/:id/pdf', () => {
  it('finance.view 200 (to‘liq PINFL/pasport modelda); ruxsatsiz 403; boshqa maktab 404; auditsiz qiymat', async () => {
    const x = await setup();
    await setDocs(x);
    const spy = vi.spyOn(pdfModule, 'renderContractPdf');
    const url = `/api/v1/finance/contracts/${x.c.id}/pdf`;
    const ok = await pdfGet(url, x.w.tokens.viewer);
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toContain('application/pdf');
    expect(ok.headers['cache-control']).toBe('no-store');
    expect((ok.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');
    const m = spy.mock.calls[0]![0];
    expect(m.payer).toMatchObject({ fullName: 'Karimova Dilnoza', pinfl: PINFL, passport: PASS });
    expect(m.number).toBe(x.c.number);
    expect(m.school.directorName).toBe('Direktor Direktorov');
    expect(m.school.account).toBe('20208000900000000001');
    expect(m.monthlyAmount).toBe(1_000_000);
    expect(m.termsText).toBe('Shartlar matni');
    expect(m.dueDay).toBe(10);
    expect(m.billableMonths[0]).toBe('sentabr');
    expect(m.billableMonths).toHaveLength(9);
    expect((await pdfGet(url, x.w.tokens.admin)).status).toBe(200);
    expect((await pdfGet(url, x.w.tokens.plain)).status).toBe(403);
    expect((await pdfGet(url, x.w.tokens.teacher)).status).toBe(403);
    expect((await request(app).get(url)).status).toBe(401);
    expect((await pdfGet(url, x.wb.tokens.admin)).status).toBe(404);
    expect((await pdfGet(url, x.wb.tokens.viewer)).status).toBe(404);
    expect((await pdfGet('/api/v1/finance/contracts/xyz/pdf', x.w.tokens.admin)).status).toBe(400);
    const logs = await AuditLog.find({ action: 'finance.contract.pdf' }).lean();
    expect(logs).toHaveLength(2);
    expect(JSON.stringify(logs)).not.toContain(PINFL);
    expect(JSON.stringify(logs)).not.toContain(PASS);
  });

  it('contractFields o‘chiq bo‘lsa saqlangan hujjat PDF ga chiqmaydi; payerLinkId yo‘q -> isPayer havola; hech kim -> null', async () => {
    const x = await setup();
    await setDocs(x);
    await setFinance(x.w.school.id, { contractFields: { pinfl: false, passport: false } });
    const spy = vi.spyOn(pdfModule, 'renderContractPdf');
    const adminPdf = `/api/v1/finance/contracts/${x.c.id}/pdf`;
    expect((await pdfGet(adminPdf, x.w.tokens.admin)).status).toBe(200);
    expect(spy.mock.calls[0]![0].payer).toMatchObject({ pinfl: null, passport: null });
    // payerLinkId yo'q: yagona isPayer faol havola (qarzdorlar/eslatmalar bilan bir qoida)
    await Contract.updateOne({ _id: x.c.id }, { payerLinkId: null });
    await pdfGet(adminPdf, x.w.tokens.admin);
    expect(spy.mock.calls[1]![0].payer).toMatchObject({
      fullName: 'Karimova Dilnoza',
      phone: '+998901000001',
    });
    // to'lovchi ham, ko'rinadigan hujjat ham yo'q -> null
    await ParentLink.updateOne({ _id: x.l11.id }, { isPayer: false });
    await pdfGet(adminPdf, x.w.tokens.admin);
    expect(spy.mock.calls[2]![0].payer).toBeNull();
  });

  it('payerLinkId yo‘q va 2 ta isPayer: F.I.O. bo‘sh (qo‘lda), hujjat admin PDF ida to‘liq; ota-onaga hujjat yo‘q', async () => {
    const x = await setup();
    await setDocs(x);
    await Contract.updateOne({ _id: x.c.id }, { payerLinkId: null });
    await ParentLink.updateOne({ _id: x.l2.id }, { isPayer: true });
    const spy = vi.spyOn(pdfModule, 'renderContractPdf');
    await pdfGet(`/api/v1/finance/contracts/${x.c.id}/pdf`, x.w.tokens.admin);
    expect(spy.mock.calls[0]![0].payer).toEqual({
      fullName: null,
      phone: null,
      pinfl: PINFL,
      passport: PASS,
    });
    expect(
      (await pdfGet(`/api/v1/parent/children/${x.l11.id}/finance/contract.pdf`, x.tokens.p1))
        .status,
    ).toBe(200);
    expect(spy.mock.calls[1]![0].payer).toBeNull();
  });

  it('chegirma va kelishuv: foiz+turkum chiqadi, erkin sabab YO‘Q', async () => {
    const x = await setup();
    const sa = fin(await superToken(), x.w.school.id);
    const d = await sa.post('/discounts', {
      contractId: x.c.id,
      percent: 10,
      periods: ['2026-12'],
      kind: 'social',
      reason: 'MAXFIY-CHEGIRMA-SABABI',
    });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    const a = await x.api.post(`/contracts/${x.c.id}/amendments`, {
      effectiveFrom: '2027-01',
      monthlyAmount: 900_000,
      reason: 'MAXFIY-KELISHUV-SABABI',
    });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    const spy = vi.spyOn(pdfModule, 'renderContractPdf');
    await pdfGet(`/api/v1/finance/contracts/${x.c.id}/pdf`, x.w.tokens.admin);
    const m = spy.mock.calls[0]![0];
    expect(m.discounts).toEqual([
      { percent: 10, kindLabel: 'Ijtimoiy chegirma', from: '2026-12', to: '2026-12' },
    ]);
    expect(m.amendments).toEqual([{ number: 1, effectiveFrom: '2027-01', monthlyAmount: 900_000 }]);
    const flat = JSON.stringify(contractRows(m));
    expect(flat).toContain('Ijtimoiy chegirma');
    expect(flat).toContain('900 000');
    expect(flat).not.toContain('MAXFIY');
    expect(JSON.stringify(m)).not.toContain('MAXFIY');
  });
});

describe('ota-ona: GET /parent/children/:linkId/finance/contract.pdf', () => {
  const url = (linkId: string) => `${P}/children/${linkId}/finance/contract.pdf`;

  it('to‘lovchi: 200, PINFL/pasport MASKA, telefon bor; attachment, no-store', async () => {
    const x = await setup();
    await setDocs(x);
    const spy = vi.spyOn(pdfModule, 'renderContractPdf');
    const r = await pdfGet(url(x.l11.id), x.tokens.p1);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('application/pdf');
    expect(r.headers['content-disposition']).toContain('attachment');
    expect(r.headers['cache-control']).toBe('no-store');
    expect((r.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');
    const m = spy.mock.calls[0]![0];
    expect(m.payer).toMatchObject({
      fullName: 'Karimova Dilnoza',
      phone: '+998901000001',
      pinfl: '****1234',
      passport: 'AB*****67',
    });
    expect(JSON.stringify(m)).not.toContain(PINFL);
    expect(JSON.stringify(m)).not.toContain(PASS);
    // ota-ona auditi: admin PDF auditi yozilmaydi
    expect(await AuditLog.countDocuments({ action: 'finance.contract.pdf' })).toBe(0);
  });

  it('boshqa havola (to‘lovchi emas): 200, lekin telefon va hujjat yo‘q, faqat F.I.O.', async () => {
    const x = await setup();
    await setDocs(x);
    const spy = vi.spyOn(pdfModule, 'renderContractPdf');
    const r = await pdfGet(url(x.l2.id), x.tokens.p2);
    expect(r.status).toBe(200);
    const m = spy.mock.calls[0]![0];
    expect(m.payer).toEqual({
      fullName: 'Karimova Dilnoza',
      phone: null,
      pinfl: null,
      passport: null,
    });
    expect(JSON.stringify(m)).not.toContain('998901000001');
  });

  it('izolyatsiya: begona linkId, boshqa maktab, bloklangan, yaroqsiz id -> 404', async () => {
    const x = await setup();
    await setDocs(x);
    expect((await pdfGet(url(x.l11.id), x.tokens.p3)).status).toBe(404); // boshqa maktab ota-onasi
    expect((await pdfGet(url(x.l11.id), x.tokens.p2)).status).toBe(404); // boshqa ota-onaning linki
    expect((await pdfGet(url(x.l3.id), x.tokens.p1)).status).toBe(404); // boshqa maktab linki
    expect((await pdfGet(url('xyz'), x.tokens.p1)).status).toBe(404);
    expect((await pdfGet(url('000000000000000000000000'), x.tokens.p1)).status).toBe(404);
    expect((await request(app).get(url(x.l11.id))).status).toBe(401);
    // admin tokeni ota-ona API sida ishlamaydi
    expect((await pdfGet(url(x.l11.id), x.w.tokens.admin)).status).toBe(401);
    await ParentLink.updateOne({ _id: x.l11.id }, { status: 'blocked' });
    expect((await pdfGet(url(x.l11.id), x.tokens.p1)).status).toBe(404);
  });

  it('parents.showFinance o‘chiq -> 404', async () => {
    const off = await setup({ showFinance: false });
    expect((await pdfGet(url(off.l11.id), off.tokens.p1)).status).toBe(404);
  });

  it('finance.enabled=false / faol shartnoma yo‘q -> 404', async () => {
    const x = await setup();
    expect(
      (await pdfGet(`/api/v1/parent/children/${x.l11.id}/finance/contract.pdf`, x.tokens.p1))
        .status,
    ).toBe(200);
    // shartnomasiz farzand (s2)
    expect((await pdfGet(url(x.l12.id), x.tokens.p1)).status).toBe(404);
    // tugatilgan shartnoma faol emas
    await Contract.updateOne({ _id: x.c.id }, { status: 'terminated' });
    expect((await pdfGet(url(x.l11.id), x.tokens.p1)).status).toBe(404);
    await Contract.updateOne({ _id: x.c.id }, { status: 'active' });
    expect(
      (await pdfGet(`/api/v1/parent/children/${x.l11.id}/finance/contract.pdf`, x.tokens.p1))
        .status,
    ).toBe(200);
    await setFinance(x.w.school.id, {}, false);
    expect((await pdfGet(url(x.l11.id), x.tokens.p1)).status).toBe(404);
    await Setting.updateOne(
      { scope: 'school', schoolId: x.w.school.id, key: 'finance' },
      { $set: { 'value.enabled': true } },
    );
    expect(
      (await pdfGet(`/api/v1/parent/children/${x.l11.id}/finance/contract.pdf`, x.tokens.p1))
        .status,
    ).toBe(200);
  });

  it('boshqa o‘quvchining shartnomasi chiqmaydi: s2 linki s1 shartnomasini bermaydi', async () => {
    const x = await setup();
    const spy = vi.spyOn(pdfModule, 'renderContractPdf');
    expect((await pdfGet(url(x.l12.id), x.tokens.p1)).status).toBe(404);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('contractRows', () => {
  it('bo‘limlar; bo‘sh rekvizitlar chiqmaydi; to‘lovchi yo‘q -> bo‘sh F.I.O. qatori', () => {
    const rows = contractRows({
      number: '2026-0001',
      date: '01.12.2026',
      academicYear: '2026-2027',
      school: {
        name: 'Maktab',
        address: null,
        phone: null,
        tin: '',
        bankName: '',
        account: '',
        mfo: '',
        directorName: '',
      },
      student: { fullName: 'Aziz', birthDate: null, className: '5-A' },
      payer: null,
      monthlyAmount: 1_250_000,
      billableMonths: ['sentabr'],
      dueDay: 10,
      discounts: [],
      amendments: [],
      termsText: '',
    });
    expect(rows.map((s) => s.title)).toEqual([
      'Maktab (Ijrochi)',
      'O‘quvchi',
      'To‘lovchi (Buyurtmachi)',
      'To‘lov shartlari',
    ]);
    const flat = JSON.stringify(rows);
    expect(flat).toContain('1 250 000');
    expect(flat).toContain('______');
    expect(flat).not.toContain('Bank');
    expect(flat).not.toContain('STIR');
  });
});
