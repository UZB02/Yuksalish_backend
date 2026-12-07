import { Types } from 'mongoose';
import { afterEach, describe, expect, it } from 'vitest';
import { Contract } from '../src/models/Contract';
import { LedgerEntry } from '../src/models/LedgerEntry';
import { ParentLink } from '../src/models/ParentLink';
import { Student } from '../src/models/Student';
import { systemCtx } from '../src/modules/finance/finance.runtime';
import { ledgerService } from '../src/modules/finance/ledger.service';
import {
  assertFinanceInvariants,
  at,
  fin,
  financeWorld,
  makeActiveContract,
  payBody,
  superToken,
  useFinanceDb,
} from './helpers/finance';
import { linkParent, makeParent } from './helpers/parents';

useFinanceDb();
afterEach(async () => {
  await assertFinanceInvariants();
});

const D15 = '2026-12-15T07:00:00Z'; // dueDay 10 o'tgan
const D10 = '2026-12-10T07:00:00Z'; // muddat kunining o'zi: hali kechikmagan
const D11 = '2026-12-11T07:00:00Z'; // ertasi: kechikkan

interface Row {
  studentId: string;
  fullName: string;
  className: string;
  classId: string;
  studentStatus: string;
  payerName: string | null;
  balance: number;
  overdue: number;
  oldestOverduePeriod: string | null;
}
interface Months {
  months: { period: string; due: number; paid: number; dueDate: string }[];
  opening: { due: number; paid: number } | null;
  balance: number;
}

async function debtors(token: string, qs = '', schoolId?: string) {
  const r = await fin(token, schoolId).get(`/debtors${qs}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.data as {
    items: Row[];
    meta: { page: number; limit: number; total: number; totalPages: number };
    totals: { count: number; sum: number; overdueSum: number };
    classes: { id: string; name: string }[];
  };
}

/** months() dan kutilgan kechikkan: opening qoldig'i + muddati o'tgan oylar qoldig'i, qoldiqdan oshmaydi */
function overdueFromMonths(m: Months, today: string) {
  let o = m.opening ? m.opening.due - m.opening.paid : 0;
  for (const x of m.months) if (x.due > 0 && today > x.dueDate) o += x.due - x.paid;
  return Math.min(m.balance, o);
}

async function setup(now = D15, students = 3) {
  at(now);
  const w = await financeWorld('a', { students });
  const sid = w.students[0]!.id;
  await makeActiveContract(w.tokens.admin, w); // 1 mln, 2026-09-01 dan
  const api = fin(w.tokens.admin);
  const pay = async (n: number, id = sid, method = 'cash') =>
    (await api.post('/payments', payBody(id, n, { method }))).body.data as { id: string };
  return { w, sid, api, pay };
}

describe('GET /debtors: kechikkan va months() bilan tenglik', () => {
  it('muddat kuni (<=) kechikmagan, ertasi kechikkan', async () => {
    const { w, sid } = await setup(D10);
    let r = await debtors(w.tokens.viewer);
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({
      studentId: sid,
      balance: 4_000_000,
      overdue: 3_000_000,
      oldestOverduePeriod: '2026-09',
      className: '5-A',
      dueDay: 10,
    });
    // sinf filtri uchun joriy yil sinflari (finance.view foydalanuvchisiga ham)
    expect(r.classes.map((c) => c.name)).toContain('5-A');
    at(D11);
    r = await debtors(w.tokens.viewer);
    expect(r.items[0]).toMatchObject({ balance: 4_000_000, overdue: 4_000_000 });
  });

  const combos = [D10, D11, D15].flatMap((now) =>
    ['none', 'partial', 'two-months', 'opening+pay', 'storno'].map((sc) => [now, sc] as const),
  );
  it.each(combos)('%s / %s: overdue === months() hisobi', async (now, scenario) => {
    const { w, sid, api, pay } = await setup(now);
    if (scenario === 'partial') await pay(1_500_000);
    if (scenario === 'two-months') await pay(2_000_000);
    if (scenario === 'opening+pay') {
      await ledgerService.post(
        [{ studentId: sid, type: 'opening_balance', amount: 300_000, idempotencyKey: 'o1' }],
        systemCtx(w.school.id),
      );
      await pay(500_000);
    }
    if (scenario === 'storno') {
      const p = await pay(3_000_000);
      await pay(100_000);
      const root = await superToken();
      const rv = await fin(root, w.school.id).post(`/entries/${p.id}/reverse`, {
        reason: 'xato kiritilgan',
      });
      expect(rv.status, JSON.stringify(rv.body)).toBe(200);
    }
    const m = (await api.get(`/students/${sid}/months`)).body.data as Months;
    const r = await debtors(w.tokens.viewer);
    const row = r.items.find((x) => x.studentId === sid);
    expect(row).toBeDefined();
    expect(row!.balance).toBe(m.balance);
    expect(row!.overdue).toBe(overdueFromMonths(m, now.slice(0, 10)));
    expect(r.totals).toEqual({ count: 1, sum: m.balance, overdueSum: row!.overdue });
  });

  it('storno qilingan to‘lov: qarz qaytadi, eng eski oy 2026-09', async () => {
    const { w, sid, pay } = await setup();
    const p = await pay(4_000_000);
    expect((await debtors(w.tokens.viewer)).items).toHaveLength(0);
    const root = await superToken();
    await fin(root, w.school.id).post(`/entries/${p.id}/reverse`, { reason: 'xato kiritilgan' });
    const r = await debtors(w.tokens.viewer);
    expect(r.items[0]).toMatchObject({
      studentId: sid,
      balance: 4_000_000,
      overdue: 4_000_000,
      oldestOverduePeriod: '2026-09',
    });
  });

  it('oldestOverduePeriod: FIFO dan keyin birinchi qoldig‘i bor kechikkan oy', async () => {
    const { w, pay } = await setup();
    await pay(2_500_000); // sentabr, oktabr yopildi; noyabr yarmi
    const r = await debtors(w.tokens.viewer);
    expect(r.items[0]).toMatchObject({
      balance: 1_500_000,
      overdue: 1_500_000,
      oldestOverduePeriod: '2026-11',
    });
  });
});

describe('GET /debtors: filtrlar, totals, izolyatsiya', () => {
  it('avans va nol qoldiqli o‘quvchi ro‘yxatda yo‘q', async () => {
    const { w, sid, pay } = await setup();
    await makeActiveContract(w.tokens.admin, w, {}, undefined, 1);
    await pay(4_000_000, w.students[1]!.id);
    await pay(4_000_001, sid); // avans
    const r = await debtors(w.tokens.viewer);
    expect(r.items).toHaveLength(0);
    expect(r.totals).toEqual({ count: 0, sum: 0, overdueSum: 0 });
  });

  it('includeInactive: nofaol o‘quvchi faqat so‘ralganda', async () => {
    const { w, sid } = await setup();
    await Student.updateOne({ _id: sid }, { status: 'transferred' });
    expect((await debtors(w.tokens.viewer)).items).toHaveLength(0);
    const r = await debtors(w.tokens.viewer, '?includeInactive=true');
    expect(r.items).toHaveLength(1);
    expect(r.items[0]!.studentStatus).toBe('transferred');
    expect((await debtors(w.tokens.viewer, '?includeInactive=false')).items).toHaveLength(0);
  });

  it('status=overdue: muddati o‘tmagan qarz chiqmaydi', async () => {
    const { w, pay } = await setup(D10);
    await pay(3_000_000); // faqat dekabr qoldi, muddati ertaga
    const all = await debtors(w.tokens.viewer);
    expect(all.items[0]).toMatchObject({
      balance: 1_000_000,
      overdue: 0,
      oldestOverduePeriod: null,
    });
    const od = await debtors(w.tokens.viewer, '?status=overdue');
    expect(od.items).toHaveLength(0);
    expect(od.totals.count).toBe(0);
    at(D11);
    expect((await debtors(w.tokens.viewer, '?status=overdue')).items).toHaveLength(1);
  });

  it('q (regex escape), classId, saralash va totals sahifadan mustaqil', async () => {
    const { w } = await setup(D15, 3);
    await makeActiveContract(w.tokens.admin, w, { monthlyAmount: 2_000_000 }, undefined, 1);
    await makeActiveContract(w.tokens.admin, w, { monthlyAmount: 500_000 }, undefined, 2);
    const all = await debtors(w.tokens.viewer);
    expect(all.items.map((x) => x.balance)).toEqual([8_000_000, 4_000_000, 2_000_000]);
    expect(all.totals).toEqual({ count: 3, sum: 14_000_000, overdueSum: 14_000_000 });
    const p2 = await debtors(w.tokens.viewer, '?limit=1&page=2');
    expect(p2.items).toHaveLength(1);
    expect(p2.items[0]!.balance).toBe(4_000_000);
    expect(p2.meta).toMatchObject({ page: 2, limit: 1, total: 3, totalPages: 3 });
    expect(p2.totals).toEqual(all.totals);
    const q = await debtors(w.tokens.viewer, '?q=' + encodeURIComponent('talaba a 2'));
    expect(q.items.map((x) => x.fullName)).toEqual(['Talaba a 2']);
    expect(q.totals.count).toBe(1);
    expect((await debtors(w.tokens.viewer, '?q=' + encodeURIComponent('(.*'))).items).toHaveLength(
      0,
    );
    const byClass = await debtors(w.tokens.viewer, `?classId=${w.cls.id}`);
    expect(byClass.totals.count).toBe(3);
    const other = await debtors(w.tokens.viewer, `?classId=${new Types.ObjectId()}`);
    expect(other.items).toHaveLength(0);
  });

  it('boshqa maktab o‘quvchisi ko‘rinmaydi', async () => {
    const { w } = await setup();
    const b = await financeWorld('b');
    await makeActiveContract(b.tokens.admin, b);
    const ra = await debtors(w.tokens.viewer);
    expect(ra.items.map((x) => x.fullName)).toEqual(['Talaba a 1']);
    const rb = await debtors(b.tokens.viewer);
    expect(rb.items.map((x) => x.fullName)).toEqual(['Talaba b 1']);
    expect(
      (await fin(w.tokens.viewer).get(`/debtors?classId=${b.cls.id}`)).body.data.items,
    ).toEqual([]);
    // begona o'quv yili: 404
    expect((await fin(w.tokens.viewer).get(`/overview?academicYearId=${b.year.id}`)).status).toBe(
      404,
    );
    const ov = await fin(b.tokens.viewer).get('/overview');
    expect(ov.body.data.totals.debtorsCount).toBe(1);
  });

  it('payerName: shartnoma payerLinkId > isPayer havola > null', async () => {
    const { w } = await setup();
    const s0 = w.students[0]!;
    expect((await debtors(w.tokens.viewer)).items[0]!.payerName).toBeNull();
    const dad = await makeParent({ phone: '+998901110001', fullName: 'Ota Otayev' });
    const mom = await makeParent({ phone: '+998901110002', fullName: 'Ona Onayeva' });
    await linkParent(dad.id, { id: s0.id, schoolId: w.school.id }, { isPayer: false });
    const lm = await linkParent(mom.id, { id: s0.id, schoolId: w.school.id }, { isPayer: true });
    expect((await debtors(w.tokens.viewer)).items[0]!.payerName).toBe('Ona Onayeva');
    const dl = await ParentLink.findOne({ parentId: dad.id });
    await Contract.updateOne({ studentId: s0.id }, { payerLinkId: dl!._id });
    expect((await debtors(w.tokens.viewer)).items[0]!.payerName).toBe('Ota Otayev');
    expect(lm.isPayer).toBe(true);
  });

  it('finance.view siz 403; tokensiz 401', async () => {
    const { w } = await setup();
    expect((await fin(w.tokens.plain).get('/debtors')).status).toBe(403);
    expect((await fin(w.tokens.plain).get('/overview')).status).toBe(403);
    expect((await fin(w.tokens.teacher).get('/debtors')).status).toBe(403);
  });
});

describe('GET /overview', () => {
  it('Σcharged/Σcollected jurnal yig‘indisiga teng; methods storno ayirgan; recent', async () => {
    const { w, sid, api } = await setup();
    const root = await superToken();
    const payAt = async (iso: string, n: number, method: string) => {
      at(iso);
      return (await api.post('/payments', payBody(sid, n, { method }))).body.data as {
        id: string;
        receiptNo: string;
      };
    };
    await payAt('2026-11-20T07:00:00Z', 1_000_000, 'cash');
    const card = await payAt(D15, 500_000, 'card_terminal');
    await payAt(D15, 700_000, 'bank');
    await payAt(D15, 300_000, 'cash');
    expect(
      (
        await fin(root, w.school.id).post(`/entries/${card.id}/reverse`, {
          reason: 'xato kiritilgan',
        })
      ).status,
    ).toBe(200);

    const r = await fin(w.tokens.viewer).get('/overview');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const d = r.body.data;
    expect(d.academicYearId).toBe(w.year.id);
    expect(d.months.map((m: { period: string }) => m.period)).toEqual([
      '2026-09',
      '2026-10',
      '2026-11',
      '2026-12',
      '2027-01',
      '2027-02',
      '2027-03',
      '2027-04',
      '2027-05',
      '2027-06',
    ]);

    const rows = await LedgerEntry.collection.find({}).toArray();
    const charged = rows
      .filter((e) => e.period && ['charge', 'discount', 'adjustment', 'reversal'].includes(e.type))
      .reduce((t, e) => t + e.amount, 0);
    const collected = -rows
      .filter((e) => e.period === null && ['payment', 'refund', 'reversal'].includes(e.type))
      .reduce((t, e) => t + e.amount, 0);
    expect(d.totals.yearCharged).toBe(charged);
    expect(d.totals.yearCharged).toBe(4_000_000);
    expect(d.totals.yearCollected).toBe(collected);
    expect(d.totals.yearCollected).toBe(2_000_000);
    expect(d.totals.collectionRate).toBe(50);
    expect(d.months.reduce((t: number, m: { charged: number }) => t + m.charged, 0)).toBe(charged);
    const nov = d.months.find((m: { period: string }) => m.period === '2026-11');
    const dec = d.months.find((m: { period: string }) => m.period === '2026-12');
    expect(nov.collected).toBe(1_000_000);
    expect(dec.collected).toBe(1_000_000); // 700k bank + 300k cash (karta storno qilingan)
    expect(dec.charged).toBe(1_000_000);
    expect(d.current).toEqual(dec);
    expect(d.methods).toEqual([
      { method: 'cash', amount: 1_300_000 },
      { method: 'bank', amount: 700_000 },
    ]);
    expect(d.totals).toMatchObject({
      debt: 2_000_000,
      debtorsCount: 1,
      overdue: 2_000_000,
      advance: 0,
      advanceCount: 0,
      activeContracts: 1,
    });
    expect(d.recent).toHaveLength(5);
    expect(d.recent[0]).toMatchObject({
      type: 'reversal',
      studentId: sid,
      studentName: 'Talaba a 1',
      className: '5-A',
      reversed: false,
    });
    expect(d.recent.find((x: { id: string }) => x.id === card.id)).toMatchObject({
      reversed: true,
      type: 'payment',
      method: 'card_terminal',
      amount: -500_000,
      createdByName: expect.any(String),
    });
    expect(d.recent.every((x: { type: string }) => x.type !== 'charge')).toBe(true);
  });

  it('avans, yil tanlash, noma‘lum yil 404, ma‘lumotsiz yil', async () => {
    const { w, sid, pay } = await setup();
    await pay(4_500_000);
    const d = (await fin(w.tokens.viewer).get(`/overview?academicYearId=${w.year.id}`)).body.data;
    expect(d.totals).toMatchObject({ debt: 0, debtorsCount: 0, advance: 500_000, advanceCount: 1 });
    expect(sid).toBeTruthy();
    expect(
      (await fin(w.tokens.viewer).get(`/overview?academicYearId=${new Types.ObjectId()}`)).status,
    ).toBe(404);
  });

  it('jurnal yo‘q: collectionRate null', async () => {
    at(D15);
    const w = await financeWorld('a');
    const d = (await fin(w.tokens.viewer).get('/overview')).body.data;
    expect(d.totals).toMatchObject({ yearCharged: 0, yearCollected: 0, collectionRate: null });
    expect(d.recent).toEqual([]);
    expect(d.methods).toEqual([]);
  });
});
