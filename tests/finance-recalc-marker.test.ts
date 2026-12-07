import { afterEach, describe, expect, it } from 'vitest';
import { Contract } from '../src/models/Contract';
import { LedgerEntry } from '../src/models/LedgerEntry';
import { makeClass, makeStudent } from './helpers';
import {
  assertFinanceInvariants,
  at,
  fin,
  financeWorld,
  makeActiveContract,
  superToken,
  useFinanceDb,
} from './helpers/finance';

useFinanceDb();
afterEach(assertFinanceInvariants);

async function setup() {
  at('2026-12-15');
  const w = await financeWorld('a');
  const c = await makeActiveContract(w.tokens.admin, w);
  const root = await superToken();
  return { w, c, root, sa: fin(root, w.school.id), api: fin(w.tokens.admin) };
}
const pendingOf = async (id: string) =>
  (await Contract.collection.findOne({ _id: new (await import('mongoose')).Types.ObjectId(id) }))
    ?.recalcPendingAt as Date | null | undefined;

const disc = (contractId: string, periods: string[], percent = 50) => ({
  contractId,
  percent,
  periods,
  kind: 'achievement',
  reason: 'Sabab yozildi',
});

describe('recalcPendingAt belgisi', () => {
  it('eski hujjatda maydon yo‘q bo‘lsa null o‘qiladi', async () => {
    const { w, c, api } = await setup();
    await Contract.collection.updateOne({ number: c.number }, { $unset: { recalcPendingAt: '' } });
    const r = await api.get(`/contracts/${c.id}`);
    expect(r.body.data.recalcPendingAt).toBeNull();
    const m = await fin(w.tokens.admin).get(`/students/${w.students[0]!.id}/months`);
    expect(m.body.data.recalcPendingAt).toBeNull();
    const l = await api.get('/contracts?recalcPending=false');
    expect(l.body.data).toHaveLength(1);
  });

  it('hisoblangan oyga chegirma belgi qo‘yadi; kelajak oyga qo‘ymaydi; revoke ham qo‘yadi', async () => {
    const { w, c, sa, api } = await setup();
    const fut = await sa.post('/discounts', disc(c.id, ['2027-01']));
    expect(fut.body.data.needsRecalc).toBe(false);
    expect(await pendingOf(c.id)).toBeNull();

    const past = await sa.post('/discounts', disc(c.id, ['2026-11'], 20));
    expect(past.body.data.needsRecalc).toBe(true);
    const first = await pendingOf(c.id);
    expect(first).toBeInstanceOf(Date);
    expect((await api.get(`/contracts/${c.id}`)).body.data.recalcPendingAt).toBeTruthy();
    const m = await api.get(`/students/${w.students[0]!.id}/months`);
    expect(m.body.data.recalcPendingAt).toBeTruthy();

    // eski sana saqlanadi
    at('2026-12-16');
    await sa.post('/discounts', disc(c.id, ['2026-10'], 10));
    expect((await pendingOf(c.id))?.getTime()).toBe(first?.getTime());
  });

  it('revoke belgi qo‘yadi (hisoblangan oyga ta‘sir qilsa)', async () => {
    const { c, sa, api } = await setup();
    const d = await sa.post('/discounts', disc(c.id, ['2026-11']));
    const conf = await api.post(`/contracts/${c.id}/recalc/confirm`, {
      idempotencyKey: 'k-disc-key-1',
      expectedTotal: -500_000,
    });
    expect(conf.status).toBe(200);
    expect(await pendingOf(c.id)).toBeNull();
    const rv = await sa.post(`/discounts/${d.body.data.id}/revoke`, { reason: 'Xato kiritilgan' });
    expect(rv.body.data.needsRecalc).toBe(true);
    expect(await pendingOf(c.id)).toBeInstanceOf(Date);
  });

  it('amendment (o‘tgan oy) belgi qo‘yadi, confirm tozalaydi; kelajak amendment tegmaydi', async () => {
    const { c, api } = await setup();
    const fut = await api.post(`/contracts/${c.id}/amendments`, {
      effectiveFrom: '2027-02',
      monthlyAmount: 1_200_000,
      reason: 'Kelajak narxi',
    });
    expect(fut.body.data.needsRecalc).toBe(false);
    expect(await pendingOf(c.id)).toBeNull();
    const am = await api.post(`/contracts/${c.id}/amendments`, {
      effectiveFrom: '2026-11',
      monthlyAmount: 1_100_000,
      reason: 'Narx oshdi',
    });
    expect(am.body.data.needsRecalc).toBe(true);
    expect(await pendingOf(c.id)).toBeInstanceOf(Date);
    const conf = await api.post(`/contracts/${c.id}/recalc/confirm`, {
      idempotencyKey: 'k-amend-key-1',
      expectedTotal: 200_000,
    });
    expect(conf.body.data.applied).toBe(true);
    expect(await pendingOf(c.id)).toBeNull();
    expect((await api.get(`/contracts/${c.id}`)).body.data.recalcPendingAt).toBeNull();
  });

  it('terminate belgi qo‘yadi, confirm tozalaydi', async () => {
    const { c, api, sa } = await setup();
    const t = await api.post(`/contracts/${c.id}/terminate`, {
      endDate: '2026-10-31',
      reason: 'Ketdi',
    });
    expect(t.body.data.needsRecalc).toBe(true);
    expect(t.body.data.recalcPendingAt).toBeTruthy();
    // Σ|farq| chegaradan katta: faqat superadmin
    const conf = await sa.post(`/contracts/${c.id}/recalc/confirm`, {
      idempotencyKey: 'k-term-key-1',
      expectedTotal: -2_000_000,
    });
    expect(conf.status, JSON.stringify(conf.body)).toBe(200);
    expect(await pendingOf(c.id)).toBeNull();
  });

  it('farq 0 bo‘lgan eskirgan belgi confirm(0) bilan tozalanadi, jurnalga yozuv tushmaydi', async () => {
    const { c, sa, api } = await setup();
    const d = await sa.post('/discounts', disc(c.id, ['2026-11']));
    // Bekor qilinadi: farq yana 0, lekin belgi (create dan) qoladi
    await sa.post(`/discounts/${d.body.data.id}/revoke`, { reason: 'Xato kiritilgan' });
    expect(await pendingOf(c.id)).toBeInstanceOf(Date);
    const before = await LedgerEntry.collection.countDocuments({});
    const conf = await api.post(`/contracts/${c.id}/recalc/confirm`, {
      idempotencyKey: 'k-stale-key-1',
      expectedTotal: 0,
    });
    expect(conf.status, JSON.stringify(conf.body)).toBe(200);
    expect(conf.body.data.applied).toBe(false);
    expect(conf.body.data.entries).toEqual([]);
    expect(await pendingOf(c.id)).toBeNull();
    expect(await LedgerEntry.collection.countDocuments({})).toBe(before);
  });

  it('expectedTotal mos kelmasa belgi tegilmaydi (409)', async () => {
    const { c, sa, api } = await setup();
    await sa.post('/discounts', disc(c.id, ['2026-11']));
    const bad = await api.post(`/contracts/${c.id}/recalc/confirm`, {
      idempotencyKey: 'k-bad-key-1',
      expectedTotal: 1,
    });
    expect(bad.status).toBe(409);
    expect(await pendingOf(c.id)).toBeInstanceOf(Date);
  });
});

describe('GET /contracts boyitilgan ro‘yxat va filtrlar', () => {
  async function two() {
    const s = await setup();
    const cls2 = await makeClass(s.w.school.id, s.w.year.id, '6-B');
    const st = await makeStudent(s.w.school.id, cls2.id, 'Ali (Test) [x]+ Valiyev');
    const c2 = await makeActiveContract(s.w.tokens.admin, { year: s.w.year, students: [st] }, {});
    return { ...s, cls2, st, c2 };
  }

  it('boyitilgan maydonlar: student, feePlanName, currentDiscountPercent (joriy oy), recalcPendingAt', async () => {
    const s = await two();
    const plan = await s.api.post('/fee-plans', {
      academicYearId: s.w.year.id,
      name: 'Tarif-5',
      monthlyAmount: 900_000,
      classIds: [s.w.cls.id],
    });
    const withPlan = await s.api.post('/contracts', {
      studentId: s.w.students[1]!.id,
      academicYearId: s.w.year.id,
      feePlanId: plan.body.data.id,
      startDate: '2026-12-01',
    });
    expect(withPlan.status).toBe(201);
    // joriy oy (2026-12): 30% + 80% => 100 (maks), boshqa oy hisobga olinmaydi
    await s.sa.post('/discounts', disc(s.c.id, ['2026-12'], 30));
    await s.sa.post('/discounts', disc(s.c.id, ['2026-12'], 80));
    await s.sa.post('/discounts', disc(s.c.id, ['2027-01'], 5));
    await s.sa.post('/discounts', disc(s.c2.id, ['2026-12'], 12.5));

    const r = await s.api.get('/contracts?limit=50');
    expect(r.status).toBe(200);
    const by = Object.fromEntries(r.body.data.map((x: { id: string }) => [x.id, x])) as Record<
      string,
      any
    >;
    expect(by[s.c.id].student).toEqual({
      id: s.w.students[0]!.id,
      fullName: 'Talaba a 1',
      className: '5-A',
    });
    expect(by[s.c.id].currentDiscountPercent).toBe(100);
    expect(by[s.c.id].feePlanName).toBeNull();
    expect(by[s.c.id]).toHaveProperty('recalcPendingAt');
    expect(by[s.c2.id].student.className).toBe('6-B');
    expect(by[s.c2.id].currentDiscountPercent).toBe(12.5);
    expect(by[withPlan.body.data.id].feePlanName).toBe('Tarif-5');
    expect(by[withPlan.body.data.id].currentDiscountPercent).toBe(0);
    // eski maydonlar saqlanadi
    expect(by[s.c.id].number).toBeTruthy();
    expect(by[s.c.id].monthlyAmount).toBe(1_000_000);

    const one = await s.api.get(`/contracts/${s.c2.id}`);
    expect(one.body.data.student.fullName).toBe('Ali (Test) [x]+ Valiyev');
    expect(one.body.data.currentDiscountPercent).toBe(12.5);
    expect(one.body.data.discounts).toHaveLength(1);
  });

  it('q: nom bo‘yicha, case-insensitive; maxsus belgilar regex sifatida ishlamaydi', async () => {
    const s = await two();
    const ids = (r: { body: { data: { id: string }[] } }) => r.body.data.map((x) => x.id);
    expect(ids(await s.api.get('/contracts?q=valiyev'))).toEqual([s.c2.id]);
    expect(ids(await s.api.get('/contracts?q=' + encodeURIComponent('(Test) [x]+')))).toEqual([
      s.c2.id,
    ]);
    // regex injection: ".*" butun ro'yxatni qaytarmasligi kerak
    expect((await s.api.get('/contracts?q=' + encodeURIComponent('.*'))).body.data).toHaveLength(0);
    expect((await s.api.get('/contracts?q=' + encodeURIComponent('('))).status).toBe(200);
    expect((await s.api.get('/contracts?q=' + 'x'.repeat(61))).status).toBe(400);
    expect((await s.api.get('/contracts?q=')).status).toBe(400);
    expect(ids(await s.api.get('/contracts?q=Talaba'))).toEqual([s.c.id]);
  });

  it('classId va recalcPending filtrlari', async () => {
    const s = await two();
    const ids = (r: { body: { data: { id: string }[] } }) => r.body.data.map((x) => x.id);
    expect(ids(await s.api.get(`/contracts?classId=${s.cls2.id}`))).toEqual([s.c2.id]);
    expect(ids(await s.api.get(`/contracts?classId=${s.w.cls.id}`))).toEqual([s.c.id]);
    expect(ids(await s.api.get(`/contracts?classId=${s.w.cls.id}&q=valiyev`))).toEqual([]);
    await s.sa.post('/discounts', disc(s.c2.id, ['2026-11']));
    expect(ids(await s.api.get('/contracts?recalcPending=true'))).toEqual([s.c2.id]);
    expect(ids(await s.api.get('/contracts?recalcPending=false'))).toEqual([s.c.id]);
    const all = await s.api.get('/contracts?recalcPending=true&limit=1');
    expect(all.body.meta.total).toBe(1);
    expect((await s.api.get('/contracts?recalcPending=maybe')).status).toBe(400);
  });

  it('finance.view yetarli (students.view shart emas); boshqa maktab shartnomasi chiqmaydi', async () => {
    const s = await two();
    const b = await financeWorld('b');
    const cb = await makeActiveContract(b.tokens.admin, b);
    const v = await fin(s.w.tokens.viewer).get('/contracts');
    expect(v.status).toBe(200);
    expect(v.body.data.map((x: { id: string }) => x.id)).not.toContain(cb.id);
    expect(v.body.data).toHaveLength(2);
    // boshqa maktabning sinfi/ismi bilan qidirish natija bermaydi
    expect((await s.api.get(`/contracts?classId=${b.cls.id}`)).body.data).toHaveLength(0);
    expect(
      (await s.api.get('/contracts?q=' + encodeURIComponent('Talaba b'))).body.data,
    ).toHaveLength(0);
    expect((await s.api.get(`/contracts/${cb.id}`)).status).toBe(404);
    expect((await fin(s.w.tokens.plain).get('/contracts')).status).toBe(403);
  });
});

describe('GET /fee-plans classes', () => {
  it('classIds nomlari bilan; boshqa maktab sinfi nomi sizmaydi', async () => {
    const { w, api } = await setup();
    const b = await financeWorld('b');
    const cls2 = await makeClass(w.school.id, w.year.id, '7-C');
    const p = await api.post('/fee-plans', {
      academicYearId: w.year.id,
      name: 'Tarif',
      monthlyAmount: 800_000,
      classIds: [w.cls.id, cls2.id],
    });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    expect(p.body.data.classes).toHaveLength(2);
    const l = await api.get('/fee-plans');
    const plan = l.body.data[0];
    expect(plan.classIds).toHaveLength(2);
    expect(plan.classes).toEqual(
      expect.arrayContaining([
        { id: w.cls.id, name: '5-A' },
        { id: cls2.id, name: '7-C' },
      ]),
    );
    const empty = await api.post('/fee-plans', {
      academicYearId: w.year.id,
      name: 'Bo‘sh',
      monthlyAmount: 700_000,
      gradeLevels: [5],
    });
    expect(empty.body.data.classes).toEqual([]);
    expect(b.cls.id).toBeTruthy();
  });
});
