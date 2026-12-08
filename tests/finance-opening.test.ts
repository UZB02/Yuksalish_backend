import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { BulkOperation } from '../src/models/BulkOperation';
import { LedgerEntry } from '../src/models/LedgerEntry';
import { OpeningImportSession } from '../src/models/OpeningImportSession';
import { Student } from '../src/models/Student';
import { app, bearer, makeStudent } from './helpers';
import {
  assertFinanceInvariants,
  at,
  balanceOf,
  fin,
  financeWorld,
  makeStaff,
  payBody,
  setFinance,
  superToken,
  useFinanceDb,
} from './helpers/finance';
import { readXlsx, XLSX_MIME, xlsxBuffer } from './helpers/xlsx';

useFinanceDb();
afterEach(assertFinanceInvariants);

const F = '/api/v1/finance';
const HEAD = ["O'quvchi kodi", 'F.I.Sh.', 'Sinf', 'Qarz', 'Avans', 'Izoh'];
const D15 = '2026-12-15T07:00:00Z';

const body = (over: Record<string, unknown> = {}) => ({
  kind: 'debt',
  amount: 500_000,
  idempotencyKey: randomUUID(),
  ...over,
});

async function setup(n = 3) {
  at(D15);
  const w = await financeWorld('a', { students: n });
  await setFinance(w.school.id, { twoPersonThreshold: 1_000_000 });
  return { w, api: fin(w.tokens.admin), ids: w.students.map((s) => s.id as string) };
}

const entriesOf = (studentId: string) =>
  LedgerEntry.collection
    .find({ studentId: new mongoose.Types.ObjectId(studentId), type: 'opening_balance' })
    .toArray();

describe('opening-balance: yaratish', () => {
  it('qarz musbat, avans manfiy; qoldiq va javob shakli; audit', async () => {
    const { w, api, ids } = await setup();
    const r = await api.post(`/students/${ids[0]}/opening-balance`, body({ note: 'Eski qarz' }));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      type: 'opening_balance',
      amount: 500_000,
      period: null,
      contractId: null,
      note: 'Eski qarz',
      balance: 500_000,
      idempotent: false,
      reversed: false,
    });
    expect(r.body.data.idempotencyKey).toBe(`opening:${ids[0]}:v1`);
    const a = await api.post(
      `/students/${ids[1]}/opening-balance`,
      body({ kind: 'advance', amount: 200_000 }),
    );
    expect(a.status).toBe(201);
    expect(a.body.data).toMatchObject({ amount: -200_000, balance: -200_000 });
    expect(await balanceOf(w.school.id, ids[0]!)).toBe(500_000);
    expect(await balanceOf(w.school.id, ids[1]!)).toBe(-200_000);
    expect(await AuditLog.countDocuments({ action: 'finance.opening.create' })).toBe(2);
  });

  it('chegara: tengi o‘tadi; noto‘g‘ri summa/kind 400', async () => {
    const { api, ids } = await setup();
    expect(
      (await api.post(`/students/${ids[0]}/opening-balance`, body({ amount: 1_000_000 }))).status,
    ).toBe(201);
    for (const bad of [
      { amount: 0 },
      { amount: -5 },
      { amount: 1.5 },
      { kind: 'x' },
      { idempotencyKey: 'a' },
    ])
      expect(
        (await api.post(`/students/${ids[1]}/opening-balance`, body(bad))).status,
        JSON.stringify(bad),
      ).toBe(400);
  });

  it('ikkinchisi 409; mijoz kaliti takrori (bir xil mazmun) birinchi natija, boshqa mazmun 409', async () => {
    const { api, ids } = await setup();
    const b = body();
    const r1 = await api.post(`/students/${ids[0]}/opening-balance`, b);
    const r2 = await api.post(`/students/${ids[0]}/opening-balance`, b);
    expect(r2.status).toBe(200);
    expect(r2.body.data.id).toBe(r1.body.data.id);
    expect(r2.body.data.idempotent).toBe(true);
    const r3 = await api.post(`/students/${ids[0]}/opening-balance`, { ...b, amount: 600_000 });
    expect(r3.status).toBe(409);
    const r4 = await api.post(`/students/${ids[0]}/opening-balance`, body());
    expect(r4.status).toBe(409);
    expect(await entriesOf(ids[0]!)).toHaveLength(1);
  });

  it('parallel ikki so‘rov (turli kalit): bittasi yoziladi, ikkinchisi 409', async () => {
    const { w, api, ids } = await setup();
    const rs = await Promise.all(
      [1, 2, 3].map(() => api.post(`/students/${ids[0]}/opening-balance`, body())),
    );
    const codes = rs.map((r) => r.status).sort();
    expect(codes).toEqual([201, 409, 409]);
    expect(await entriesOf(ids[0]!)).toHaveLength(1);
    expect(await balanceOf(w.school.id, ids[0]!)).toBe(500_000);
  });

  it('parallel bir xil mijoz kaliti: bitta yozuv, ikkalasi muvaffaqiyatli', async () => {
    const { api, ids } = await setup();
    const b = body();
    const rs = await Promise.all([
      api.post(`/students/${ids[0]}/opening-balance`, b),
      api.post(`/students/${ids[0]}/opening-balance`, b),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(rs[0]!.body.data.id).toBe(rs[1]!.body.data.id);
    expect(await entriesOf(ids[0]!)).toHaveLength(1);
  });

  it('faol bo‘lmagan o‘quvchi 409; mavjud bo‘lmagan 404; begona maktab 404', async () => {
    const { w, api, ids } = await setup();
    await Student.updateOne({ _id: ids[1] }, { status: 'transferred' });
    expect((await api.post(`/students/${ids[1]}/opening-balance`, body())).status).toBe(409);
    expect(
      (await api.post(`/students/${new mongoose.Types.ObjectId()}/opening-balance`, body())).status,
    ).toBe(404);
    const b = await financeWorld('b', { students: 1 });
    expect((await api.post(`/students/${b.students[0]!.id}/opening-balance`, body())).status).toBe(
      404,
    );
    expect(await entriesOf(b.students[0]!.id)).toHaveLength(0);
    void w;
  });

  it('ruxsat: approve yo‘q 403, o‘qituvchi 403; chegaradan katta faqat superadmin', async () => {
    const { w, api, ids } = await setup();
    for (const t of [w.tokens.viewer, w.tokens.plain, w.tokens.teacher])
      expect((await fin(t).post(`/students/${ids[0]}/opening-balance`, body())).status).toBe(403);
    const big = await api.post(`/students/${ids[0]}/opening-balance`, body({ amount: 1_000_001 }));
    expect(big.status).toBe(403);
    expect(big.body.error.message).toMatch(/superadmin/);
    expect(await entriesOf(ids[0]!)).toHaveLength(0);
    const root = await superToken();
    const ok = await fin(root, w.school.id).post(
      `/students/${ids[0]}/opening-balance`,
      body({ amount: 5_000_000 }),
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data.actorRole).toBe('superadmin');
  });

  it('moliya o‘chiq maktabda 403/404 (gate)', async () => {
    const { w, api, ids } = await setup();
    await setFinance(w.school.id, {}, false);
    expect((await api.post(`/students/${ids[0]}/opening-balance`, body())).status).not.toBe(201);
  });
});

describe('opening-balance: storno va qayta kiritish', () => {
  it('storno -> v2 -> storno -> v3; ikki marta storno 409', async () => {
    const { w, api, ids } = await setup();
    const s = ids[0]!;
    const r1 = await api.post(`/students/${s}/opening-balance`, body());
    const id1 = r1.body.data.id as string;
    const active = async () => (await api.get(`/students/${s}/balance`)).body.data.activeOpening;
    expect(await active()).toMatchObject({ id: id1, amount: 500_000, reversed: false });
    expect((await api.post(`/opening-balances/${id1}/reverse`, { reason: 'xa' })).status).toBe(400);
    const rv = await api.post(`/opening-balances/${id1}/reverse`, {
      reason: 'Noto‘g‘ri kiritilgan',
    });
    expect(rv.status, JSON.stringify(rv.body)).toBe(200);
    expect(rv.body.data).toMatchObject({ type: 'reversal', amount: -500_000, reversesId: id1 });
    expect(await balanceOf(w.school.id, s)).toBe(0);
    expect(await active()).toBeNull();
    expect(
      (await api.post(`/opening-balances/${id1}/reverse`, { reason: 'yana bir marta' })).status,
    ).toBe(409);

    const r2 = await api.post(
      `/students/${s}/opening-balance`,
      body({ kind: 'advance', amount: 100_000 }),
    );
    expect(r2.status).toBe(201);
    expect(r2.body.data.idempotencyKey).toBe(`opening:${s}:v2`);
    expect(r2.body.data.balance).toBe(-100_000);
    await api.post(`/opening-balances/${r2.body.data.id}/reverse`, { reason: 'yana tuzatish' });
    const r3 = await api.post(`/students/${s}/opening-balance`, body({ amount: 70_000 }));
    expect(r3.body.data.idempotencyKey).toBe(`opening:${s}:v3`);
    expect((await active()).id).toBe(r3.body.data.id);
    expect(await balanceOf(w.school.id, s)).toBe(70_000);
    expect(await AuditLog.countDocuments({ action: 'finance.opening.reverse' })).toBe(2);
  });

  it('faqat opening_balance: to‘lov bu yo‘l bilan storno qilinmaydi; opening /entries orqali ham yo‘q', async () => {
    const { api, ids } = await setup();
    const pay = await api.post('/payments', payBody(ids[0]!, 100_000));
    expect(
      (await api.post(`/opening-balances/${pay.body.data.id}/reverse`, { reason: 'sinov' })).status,
    ).toBe(409);
    const o = await api.post(`/students/${ids[0]}/opening-balance`, body());
    expect((await api.post(`/entries/${o.body.data.id}/reverse`, { reason: 'sinov' })).status).toBe(
      409,
    );
  });

  it('ruxsat: approve yo‘q 403; chegaradan katta storno faqat superadmin; begona maktab 404', async () => {
    const { w, api, ids } = await setup();
    const root = await superToken();
    const big = await fin(root, w.school.id).post(
      `/students/${ids[0]}/opening-balance`,
      body({ amount: 3_000_000 }),
    );
    const small = await api.post(`/students/${ids[1]}/opening-balance`, body());
    expect(
      (
        await fin(w.tokens.viewer).post(`/opening-balances/${small.body.data.id}/reverse`, {
          reason: 'sabab',
        })
      ).status,
    ).toBe(403);
    const no = await api.post(`/opening-balances/${big.body.data.id}/reverse`, { reason: 'sabab' });
    expect(no.status).toBe(403);
    const b = await financeWorld('b', { students: 1 });
    expect(
      (
        await fin(b.tokens.admin).post(`/opening-balances/${small.body.data.id}/reverse`, {
          reason: 'sabab',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fin(root, w.school.id).post(`/opening-balances/${big.body.data.id}/reverse`, {
          reason: 'sabab',
        })
      ).status,
    ).toBe(200);
    expect(
      (await api.post(`/opening-balances/${small.body.data.id}/reverse`, { reason: 'sabab' }))
        .status,
    ).toBe(200);
  });
});

describe('opening-balance: hisobotlarga ta’siri', () => {
  it('tushum/kassa/overview ga kirmaydi (opening ham, storno ham); qarzdorlar va oylar to‘g‘ri', async () => {
    const { w, api, ids } = await setup();
    const [s0, s1] = ids as [string, string];
    expect((await api.post('/payments', payBody(s1, 100_000))).status).toBe(201);
    const ov0 = (await fin(w.tokens.viewer).get('/overview')).body.data;
    const daily0 = (await api.get('/reports/daily')).body.data;

    const o = await api.post(`/students/${s0}/opening-balance`, body({ amount: 400_000 }));
    const adv = await api.post(
      `/students/${s1}/opening-balance`,
      body({ kind: 'advance', amount: 50_000 }),
    );
    const after = (await fin(w.tokens.viewer).get('/overview')).body.data;
    expect(after.totals.yearCollected).toBe(ov0.totals.yearCollected);
    expect(after.totals.yearCharged).toBe(ov0.totals.yearCharged);
    expect(after.months.map((m: { collected: number }) => m.collected)).toEqual(
      ov0.months.map((m: { collected: number }) => m.collected),
    );
    expect((await api.get('/reports/daily')).body.data).toEqual(daily0);

    const dr = (await fin(w.tokens.viewer).get('/debtors')).body.data;
    expect(dr.items.find((x: { studentId: string }) => x.studentId === s0)).toMatchObject({
      balance: 400_000,
    });
    const m = (await fin(w.tokens.viewer).get(`/students/${s0}/months`)).body.data;
    expect(m.opening.due).toBe(400_000);
    expect(m.balance).toBe(400_000);
    const m1 = (await fin(w.tokens.viewer).get(`/students/${s1}/months`)).body.data;
    expect(m1.balance).toBe(-150_000);

    // storno: tushum yana o'zgarmaydi, qarzdor ketadi
    await api.post(`/opening-balances/${o.body.data.id}/reverse`, { reason: 'xato kiritildi' });
    await api.post(`/opening-balances/${adv.body.data.id}/reverse`, { reason: 'xato kiritildi' });
    const fin2 = (await fin(w.tokens.viewer).get('/overview')).body.data;
    expect(fin2.totals.yearCollected).toBe(ov0.totals.yearCollected);
    expect(fin2.methods).toEqual(ov0.methods);
    expect((await api.get('/reports/daily')).body.data).toEqual(daily0);
    const monthly = (await api.get('/reports/monthly')).body.data;
    expect(JSON.stringify(monthly)).not.toContain('400000');
    const dr2 = (await fin(w.tokens.viewer).get('/debtors')).body.data;
    expect(dr2.items.find((x: { studentId: string }) => x.studentId === s0)).toBeUndefined();
  });
});

// ---------------------------------------------------------------- import

const uploadBuf = (buf: Buffer, tok: string, schoolId?: string) => {
  const r = request(app)
    .post(`${F}/opening-balances/import/preview`)
    .set(bearer(tok))
    .attach('file', buf, {
      filename: 'qoldiq.xlsx',
      contentType: XLSX_MIME,
    });
  if (schoolId) r.set('X-School-Id', schoolId);
  return r;
};
const upload = async (rows: unknown[][], tok: string, schoolId?: string, header = HEAD) =>
  uploadBuf(await xlsxBuffer([header, ...rows]), tok, schoolId);

const confirmReq = (tok: string, b: Record<string, unknown>, schoolId?: string) => {
  const r = request(app).post(`${F}/opening-balances/import/confirm`).set(bearer(tok)).send(b);
  if (schoolId) r.set('X-School-Id', schoolId);
  return r;
};
const confirmBody = (pv: { importId: string; previewHash: string }, key = randomUUID()) => ({
  importId: pv.importId,
  previewHash: pv.previewHash,
  idempotencyKey: key,
});

async function importWorld() {
  const x = await setup(6);
  const codes = ['K1', 'K2', 'K3', 'K4', 'K5', 'K6'];
  for (const [i, s] of x.w.students.entries())
    await Student.updateOne({ _id: s.id }, { studentCode: codes[i] });
  return { ...x, codes };
}

describe('opening import: shablon va preview', () => {
  it('shablon ustunlari', async () => {
    const { w } = await importWorld();
    const res = await request(app)
      .get(`${F}/opening-balances/template`)
      .set(bearer(w.tokens.admin))
      .buffer()
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    const rows = await readXlsx(res.body as Buffer);
    expect(rows[0]).toEqual(HEAD);
    expect((await fin(w.tokens.viewer).get('/opening-balances/template')).status).toBe(403);
  });

  it('statuslar: ok / exists / error (barcha xato turlari)', async () => {
    const { w, api, ids } = await importWorld();
    // faol opening: s4 (K4) -> exists
    await api.post(`/students/${ids[3]}/opening-balance`, body());
    await Student.updateOne({ _id: ids[4] }, { status: 'transferred' }); // K5 faol emas
    await makeStudent(w.school.id, w.cls.id, 'Talaba a 6', {}); // F.I.Sh. dublikat (K6 bilan bir ism)
    const rows = [
      ['K1', '', '', 100_000, null, 'qarz'], // 2 ok
      ['', 'Talaba a 2', '5-A', null, 20_000, null], // 3 ok (ism+sinf), avans
      ['K3', '', '', 100, 100, null], // 4 ikkalasi
      ['K3', '', '', null, null, null], // 5 hech biri -> (K3 bo'sh summa)
      ['K4', '', '', 5_000, null, null], // 6 exists
      ['K5', '', '', 5_000, null, null], // 7 faol emas
      ['K6', '', '', -5, null, null], // 8 manfiy
      ['K6', '', '', 1.5, null, null], // 9 kasr
      ['K6', '', '', 0, null, null], // 10 nol
      ['NOYOB', '', '', 1_000, null, null], // 11 topilmadi
      ['K1', '', '', 7_000, null, null], // 12 fayl ichida takror (K1)
      ['', 'Talaba a 6', '5-A', 1_000, null, null], // 13 ko'p mos
      ['', 'Talaba a 3', '9-Z', 1_000, null, null], // 14 sinf topilmadi
      ['K6', '', '', '1 500 000', null, null], // 15 ok (matn, chegaradan katta)
      ['K6', '', '', 'abc', null, null], // 16 matn xato
    ];
    const r = await upload(rows, w.tokens.admin);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const d = r.body.data;
    const st = Object.fromEntries(
      d.rows.map((x: { row: number; status: string }) => [x.row, x.status]),
    );
    expect(st).toMatchObject({
      2: 'ok',
      3: 'ok',
      4: 'error',
      5: 'error',
      6: 'exists',
      7: 'error',
      8: 'error',
      9: 'error',
      10: 'error',
      11: 'error',
      12: 'error',
      13: 'error',
      14: 'error',
      15: 'ok',
      16: 'error',
    });
    const err = (n: number) =>
      d.rows.find((x: { row: number }) => x.row === n).errors.join(' | ') as string;
    expect(err(4)).toMatch(/ikkalasi/);
    expect(err(5)).toMatch(/kiritilmagan/);
    expect(err(7)).toMatch(/faol emas/);
    expect(err(8)).toMatch(/manfiy/);
    expect(err(9)).toMatch(/kasr/);
    expect(err(10)).toMatch(/0/);
    expect(err(11)).toMatch(/topilmadi/);
    expect(err(12)).toMatch(/2-qator/);
    expect(err(13)).toMatch(/Bir nechta/);
    expect(err(14)).toMatch(/Sinf topilmadi/);
    const row15 = d.rows.find((x: { row: number }) => x.row === 15);
    expect(row15).toMatchObject({ signedAmount: 1_500_000, needsSuperadmin: true });
    expect(d.rows.find((x: { row: number }) => x.row === 3).signedAmount).toBe(-20_000);
    expect(d.rows.find((x: { row: number }) => x.row === 6).existingEntryId).toBeTruthy();
    expect(d.summary).toMatchObject({
      total: 15,
      ok: 3,
      exists: 1,
      error: 11,
      debtTotal: 1_600_000,
      advanceTotal: 20_000,
      needsSuperadmin: 1,
    });
    expect(d.needsSuperadmin).toBe(true);
    expect(d.previouslyImported).toBeNull();
    expect(d.previewHash).toMatch(/^[0-9a-f]{64}$/);
    expect(d.fileHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await LedgerEntry.countDocuments({})).toBe(1); // preview hech narsa yozmaydi

    const ef = await request(app)
      .get(`${F}/opening-balances/import/${d.importId}/errors`)
      .set(bearer(w.tokens.admin))
      .buffer()
      .parse((rr, cb) => {
        const chunks: Buffer[] = [];
        rr.on('data', (c: Buffer) => chunks.push(c));
        rr.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(ef.status).toBe(200);
    const er = await readXlsx(ef.body as Buffer);
    expect(er).toHaveLength(1 + 11);
    expect(String(er[0]![er[0]!.length - 1])).toMatch(/Xato/);
  });

  it('ruxsat, 500 qator chegarasi, bo‘sh fayl, begona maktab', async () => {
    const { w } = await importWorld();
    expect((await upload([['K1', '', '', 1, null, null]], w.tokens.viewer)).status).toBe(403);
    expect((await upload([['K1', '', '', 1, null, null]], w.tokens.teacher)).status).toBe(403);
    const many = Array.from({ length: 501 }, (_, i) => [`X${i}`, '', '', 1000, null, null]);
    const big = await upload(many, w.tokens.admin);
    expect(big.status).toBe(400);
    const ok500 = await upload(many.slice(0, 500), w.tokens.admin);
    expect(ok500.status).toBe(200);
    expect(ok500.body.data.summary.error).toBe(500);
    expect((await upload([], w.tokens.admin)).status).toBe(400);
    // begona maktab kodi: topilmadi
    const b = await financeWorld('b', { students: 1 });
    await Student.updateOne({ _id: b.students[0]!.id }, { studentCode: 'BEGONA' });
    const r = await upload([['BEGONA', '', '', 1000, null, null]], w.tokens.admin);
    expect(r.body.data.rows[0].status).toBe('error');
    // sarlavhasiz (Qarz/Avans yo'q)
    expect(
      (
        await upload([['K1', 'x', '5-A', 5]], w.tokens.admin, undefined, [
          'Kod',
          'F.I.Sh.',
          'Sinf',
          'Summa',
        ])
      ).status,
    ).toBe(400);
    // errors: boshqa maktab importId
    const own = await upload([['K1', '', '', 1000, null, null]], w.tokens.admin);
    const other = await request(app)
      .get(`${F}/opening-balances/import/${own.body.data.importId}/errors`)
      .set(bearer(b.tokens.admin));
    expect(other.status).toBe(404);
  });
});

describe('opening import: tasdiq', () => {
  const ROWS = (codes: string[]) => [
    [codes[0], '', '', 100_000, null, 'a'],
    [codes[1], '', '', null, 30_000, 'b'],
    [codes[2], '', '', 'xato', null, null],
  ];

  it('tasdiq: bitta tranzaksiya, qoldiq, idempotent takror, boshqa kirish 409, sessiya bir marta', async () => {
    const { w, ids, codes } = await importWorld();
    const tok = w.tokens.admin;
    const buf = await xlsxBuffer([HEAD, ...ROWS(codes)]);
    const pv = (await uploadBuf(buf, tok)).body.data;
    const key = randomUUID();
    const c1 = await confirmReq(tok, confirmBody(pv, key));
    expect(c1.status, JSON.stringify(c1.body)).toBe(201);
    expect(c1.body.data).toMatchObject({ kind: 'opening.import', idempotent: false });
    expect(c1.body.data.result).toMatchObject({
      counts: { total: 3, created: 2, exists: 0, error: 1 },
      debtTotal: 100_000,
      advanceTotal: 30_000,
    });
    expect(await balanceOf(w.school.id, ids[0]!)).toBe(100_000);
    expect(await balanceOf(w.school.id, ids[1]!)).toBe(-30_000);
    expect(await balanceOf(w.school.id, ids[2]!)).toBe(0);
    const e0 = (await entriesOf(ids[0]!))[0]!;
    expect(e0.idempotencyKey).toBe(`opening:${ids[0]}:v1`);
    expect(e0.note).toBe('a');
    expect(e0.businessDate).toBeNull();

    // takror: birinchi natija, yangi yozuv yo'q
    const c2 = await confirmReq(tok, confirmBody(pv, key));
    expect(c2.status).toBe(200);
    expect(c2.body.data).toMatchObject({ idempotent: true, operationId: c1.body.data.operationId });
    expect(await LedgerEntry.countDocuments({ type: 'opening_balance' })).toBe(2);
    expect(await BulkOperation.countDocuments({ kind: 'opening.import' })).toBe(1);
    // bir kalit, boshqa previewHash -> 409
    const other = await confirmReq(tok, { ...confirmBody(pv, key), previewHash: 'a'.repeat(64) });
    expect(other.status).toBe(409);
    // boshqa kalit, o'sha sessiya -> 409 (allaqachon tasdiqlangan)
    const again = await confirmReq(tok, confirmBody(pv));
    expect(again.status).toBe(409);
    expect(await LedgerEntry.countDocuments({ type: 'opening_balance' })).toBe(2);
    expect(await AuditLog.countDocuments({ action: 'finance.opening.import' })).toBe(1);

    // takroriy fayl: previouslyImported + qatorlar endi exists
    const pv2 = (await uploadBuf(buf, tok)).body.data;
    expect(pv2.previouslyImported).toBeTruthy();
    expect(pv2.fileHash).toBe(pv.fileHash);
    expect(pv2.summary).toMatchObject({ ok: 0, exists: 2, error: 1 });
    const none = await confirmReq(tok, confirmBody(pv2));
    expect(none.status).toBe(400); // yoziladigan qator yo'q
  });

  it('parallel ikki tasdiq (turli kalit): bittasi yoziladi', async () => {
    const { w, codes } = await importWorld();
    const pv = (await upload(ROWS(codes), w.tokens.admin)).body.data;
    const rs = await Promise.all([
      confirmReq(w.tokens.admin, confirmBody(pv)),
      confirmReq(w.tokens.admin, confirmBody(pv)),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await LedgerEntry.countDocuments({ type: 'opening_balance' })).toBe(2);
  });

  it('preview va tasdiq orasida opening qo‘shilsa 409 va hech narsa yozilmaydi', async () => {
    const { w, api, ids, codes } = await importWorld();
    const pv = (await upload(ROWS(codes), w.tokens.admin)).body.data;
    await api.post(`/students/${ids[1]}/opening-balance`, body({ amount: 1_000 }));
    const c = await confirmReq(w.tokens.admin, confirmBody(pv));
    expect(c.status).toBe(409);
    expect(await LedgerEntry.countDocuments({ type: 'opening_balance' })).toBe(1);
    expect(await BulkOperation.countDocuments({})).toBe(0);
    const s = await OpeningImportSession.findById(pv.importId);
    expect(s!.consumed).toBe(false); // tranzaksiya qaytdi
    // o'quvchi faol bo'lmay qolsa ham 409
    const pv2 = (await upload([[codes[0], '', '', 5_000, null, null]], w.tokens.admin)).body.data;
    await Student.updateOne({ _id: ids[0] }, { status: 'graduated' });
    expect((await confirmReq(w.tokens.admin, confirmBody(pv2))).status).toBe(409);
    expect(await LedgerEntry.countDocuments({ type: 'opening_balance' })).toBe(1);
  });

  it('chegaradan katta qator: admin tasdig‘i 403 (hech narsa yozilmaydi), superadmin o‘tadi', async () => {
    const { w, codes } = await importWorld();
    const rows = [
      [codes[0], '', '', 100_000, null, null],
      [codes[1], '', '', 2_000_000, null, null],
    ];
    const pv = (await upload(rows, w.tokens.admin)).body.data;
    expect(pv.needsSuperadmin).toBe(true);
    const c = await confirmReq(w.tokens.admin, confirmBody(pv));
    expect(c.status).toBe(403);
    expect(c.body.error.message).toMatch(/superadmin/);
    expect(await LedgerEntry.countDocuments({ type: 'opening_balance' })).toBe(0);
    expect(await BulkOperation.countDocuments({})).toBe(0);

    const root = await superToken();
    const pvs = (await upload(rows, root, w.school.id)).body.data;
    const ok = await confirmReq(root, confirmBody(pvs), w.school.id);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(await LedgerEntry.countDocuments({ type: 'opening_balance' })).toBe(2);
  });

  it('boshqa foydalanuvchi/maktab sessiyasi 404; ruxsatsiz 403; noto‘g‘ri tana 400', async () => {
    const { w, codes } = await importWorld();
    const pv = (await upload(ROWS(codes), w.tokens.admin)).body.data;
    const colleague = await makeStaff(w.school.id, 'fadmin2', ['finance.approve', 'finance.view']);
    expect((await confirmReq(colleague.token, confirmBody(pv))).status).toBe(404);
    const b = await financeWorld('b', { students: 1 });
    expect((await confirmReq(b.tokens.admin, confirmBody(pv))).status).toBe(404);
    expect((await confirmReq(w.tokens.viewer, confirmBody(pv))).status).toBe(403);
    expect((await confirmReq(w.tokens.admin, { importId: 'x' })).status).toBe(400);
    expect(
      (
        await confirmReq(w.tokens.admin, {
          ...confirmBody(pv),
          importId: new mongoose.Types.ObjectId().toString(),
        })
      ).status,
    ).toBe(404);
    expect(await LedgerEntry.countDocuments({ type: 'opening_balance' })).toBe(0);
  });

  it('storno qilingan o‘quvchiga import v2 kalit bilan yoziladi', async () => {
    const { w, api, ids, codes } = await importWorld();
    const o = await api.post(`/students/${ids[0]}/opening-balance`, body());
    await api.post(`/opening-balances/${o.body.data.id}/reverse`, { reason: 'qayta kiritish' });
    const pv = (await upload([[codes[0], '', '', 9_000, null, null]], w.tokens.admin)).body.data;
    expect(pv.summary.ok).toBe(1);
    expect((await confirmReq(w.tokens.admin, confirmBody(pv))).status).toBe(201);
    const keys = (await entriesOf(ids[0]!)).map((e) => e.idempotencyKey).sort();
    expect(keys).toEqual([`opening:${ids[0]}:v1`, `opening:${ids[0]}:v2`]);
    expect(await balanceOf(w.school.id, ids[0]!)).toBe(9_000);
  });
});
