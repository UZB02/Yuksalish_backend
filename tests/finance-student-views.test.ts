import { Types } from 'mongoose';
import { afterEach, describe, expect, it } from 'vitest';
import { LedgerEntry } from '../src/models/LedgerEntry';
import { Student } from '../src/models/Student';
import { systemCtx } from '../src/modules/finance/finance.runtime';
import { ledgerService } from '../src/modules/finance/ledger.service';
import { allocate, type AllocEntry } from '../src/modules/finance/student-months.service';
import {
  assertFinanceInvariants,
  at,
  balanceOf,
  fin,
  financeWorld,
  makeActiveContract,
  makeStaff,
  payBody,
  superToken,
  useFinanceDb,
} from './helpers/finance';

useFinanceDb();
afterEach(async () => {
  await assertFinanceInvariants();
});

const D15 = '2026-12-15T07:00:00Z'; // Toshkent 2026-12-15 (dueDay 10 o'tgan)
const D05 = '2026-12-05T07:00:00Z'; // 2026-12-05 (dekabr muddati hali o'tmagan)

interface Months {
  contractId: string | null;
  months: { period: string; due: number; paid: number; status: string; dueDate: string }[];
  opening: { due: number; paid: number } | null;
  advance: number;
  balance: number;
}

/** Majburiy invariant: Σdue + opening.due − Σpaid − opening.paid − advance == balance == jurnal yig'indisi */
async function checkInvariant(schoolId: string, studentId: string, m: Months) {
  const sumDue = m.months.reduce((t, x) => t + x.due, 0);
  const sumPaid = m.months.reduce((t, x) => t + x.paid, 0);
  const lhs = sumDue + (m.opening?.due ?? 0) - sumPaid - (m.opening?.paid ?? 0) - m.advance;
  const agg = await LedgerEntry.collection
    .aggregate([
      {
        $match: {
          schoolId: new Types.ObjectId(schoolId),
          studentId: new Types.ObjectId(studentId),
        },
      },
      { $group: { _id: null, s: { $sum: '$amount' } } },
    ])
    .toArray();
  const journal = (agg[0]?.s as number | undefined) ?? 0;
  expect(lhs, 'invariant').toBe(m.balance);
  expect(m.balance, 'jurnal yig‘indisi').toBe(journal);
  expect(m.balance).toBe(await balanceOf(schoolId, studentId));
  for (const x of m.months) {
    expect(x.paid).toBeGreaterThanOrEqual(0);
    expect(x.paid).toBeLessThanOrEqual(Math.max(x.due, 0));
  }
  expect(m.advance).toBeGreaterThanOrEqual(0);
}

async function reverseAsRoot(schoolId: string, entryId: string) {
  const root = await superToken();
  return fin(root, schoolId).post(`/entries/${entryId}/reverse`, { reason: 'xato kiritilgan' });
}

async function setup(now = D15) {
  at(now);
  const w = await financeWorld('a');
  const sid = w.students[0]!.id;
  const c = await makeActiveContract(w.tokens.admin, w); // 1 mln, 2026-09-01 dan
  const api = fin(w.tokens.admin);
  const months = async (qs = '') => {
    const r = await api.get(`/students/${sid}/months${qs}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const m = r.body.data as Months;
    await checkInvariant(w.school.id, sid, m);
    return m;
  };
  const pay = async (n: number) =>
    (await api.post('/payments', payBody(sid, n))).body.data as { id: string };
  return { w, sid, c, api, months, pay };
}

describe('GET /students/:id/months: taqsimlash va invariant', () => {
  it('oddiy: to‘lovsiz — barcha hisoblangan oylar qarz, kelgusilar future', async () => {
    const { c, months } = await setup();
    const m = await months();
    expect(m.contractId).toBe(c.id);
    expect(m.months.map((x) => x.period)).toEqual([
      '2026-09',
      '2026-10',
      '2026-11',
      '2026-12',
      '2027-01',
      '2027-02',
      '2027-03',
      '2027-04',
      '2027-05',
    ]);
    expect(m.months.slice(0, 4).map((x) => [x.due, x.paid, x.status])).toEqual([
      [1_000_000, 0, 'debt'],
      [1_000_000, 0, 'debt'],
      [1_000_000, 0, 'debt'],
      [1_000_000, 0, 'debt'],
    ]);
    expect(m.months[0]!.dueDate).toBe('2026-09-10');
    for (const x of m.months.slice(4)) expect([x.due, x.paid, x.status]).toEqual([0, 0, 'future']);
    expect(m.opening).toBeNull();
    expect(m.advance).toBe(0);
    expect(m.balance).toBe(4_000_000);
  });

  it('joriy oy: muddati o‘tmagan dekabr = current', async () => {
    const { months, pay } = await setup(D05);
    await pay(1_000_000);
    const m = await months();
    expect(m.months.map((x) => x.status).slice(0, 5)).toEqual([
      'paid',
      'debt',
      'debt',
      'current',
      'future',
    ]);
  });

  it('qisman: eng eskidan boshlab (FIFO)', async () => {
    const { months, pay } = await setup();
    await pay(1_500_000);
    const m = await months();
    expect(m.months.slice(0, 3).map((x) => [x.paid, x.status])).toEqual([
      [1_000_000, 'paid'],
      [500_000, 'partial'],
      [0, 'debt'],
    ]);
    expect(m.balance).toBe(2_500_000);
  });

  it('avans: hammasi to‘langan, ortig‘i advance', async () => {
    const { months, pay } = await setup();
    await pay(4_000_000);
    await pay(1_000_001);
    const m = await months();
    expect(m.months.slice(0, 4).every((x) => x.status === 'paid')).toBe(true);
    expect(m.advance).toBe(1_000_001);
    expect(m.balance).toBe(-1_000_001);
  });

  it('opening_balance avval yopiladi, keyin oylar', async () => {
    const { w, sid, months, pay } = await setup();
    await ledgerService.post(
      [{ studentId: sid, type: 'opening_balance', amount: 300_000, idempotencyKey: 'open-1' }],
      systemCtx(w.school.id),
    );
    let m = await months();
    expect(m.opening).toEqual({ due: 300_000, paid: 0 });
    await pay(400_000);
    m = await months();
    expect(m.opening).toEqual({ due: 300_000, paid: 300_000 });
    expect(m.months[0]!.paid).toBe(100_000);
    expect(m.months[0]!.status).toBe('partial');
  });

  it('manfiy opening_balance (kredit) birinchi oyni yopadi', async () => {
    const { w, sid, months } = await setup();
    await ledgerService.post(
      [{ studentId: sid, type: 'opening_balance', amount: -200_000, idempotencyKey: 'open-2' }],
      systemCtx(w.school.id),
    );
    const m = await months();
    expect(m.opening).toBeNull();
    expect(m.months[0]!.paid).toBe(200_000);
  });

  it('adjustment oyga qo‘shiladi (oy summasi kamayadi)', async () => {
    const { w, sid, c, months } = await setup();
    await ledgerService.post(
      [
        {
          studentId: sid,
          contractId: c.id,
          type: 'adjustment',
          amount: -200_000,
          period: '2026-10',
          idempotencyKey: 'adj-1',
        },
      ],
      systemCtx(w.school.id),
    );
    const m = await months();
    expect(m.months[1]!.due).toBe(800_000);
  });

  it('storno qilingan to‘lov hisobga olinmaydi', async () => {
    const { w, months, pay } = await setup();
    const p = await pay(2_000_000);
    await pay(300_000);
    let m = await months();
    expect(m.months[1]!.status).toBe('paid');
    const r = await reverseAsRoot(w.school.id, p.id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    m = await months();
    expect(m.months[0]!.paid).toBe(300_000);
    expect(m.months[0]!.status).toBe('partial');
    expect(m.balance).toBe(3_700_000);
  });

  it('refund avansni kamaytiradi', async () => {
    const { sid, api, months, pay } = await setup();
    await pay(5_000_000);
    const rf = await api.post('/refunds', { ...payBody(sid, 600_000), reason: 'ortiqcha to‘lov' });
    expect(rf.status, JSON.stringify(rf.body)).toBe(201);
    const m = await months();
    expect(m.advance).toBe(400_000);
    expect(m.balance).toBe(-400_000);
  });

  it('avans qaytarilgach to‘lov stornosi: farq boshlang‘ich qarzga o‘tadi, invariant saqlanadi', async () => {
    const { w, sid, api, months, pay } = await setup();
    const p = await pay(5_000_000);
    expect(
      (await api.post('/refunds', { ...payBody(sid, 1_000_000), reason: 'ortiqcha to‘lov' }))
        .status,
    ).toBe(201);
    const r = await reverseAsRoot(w.school.id, p.id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const m = await months();
    expect(m.opening).toEqual({ due: 1_000_000, paid: 0 });
    expect(m.months.every((x) => x.paid === 0)).toBe(true);
  });

  it('o‘quvchida shartnoma yo‘q: months bo‘sh, hammasi opening/avans', async () => {
    at(D15);
    const w = await financeWorld('a');
    const sid = w.students[1]!.id;
    await ledgerService.post(
      [{ studentId: sid, type: 'opening_balance', amount: 50_000, idempotencyKey: 'open-3' }],
      systemCtx(w.school.id),
    );
    const r = await fin(w.tokens.admin).get(`/students/${sid}/months`);
    expect(r.status).toBe(200);
    expect(r.body.data.contractId).toBeNull();
    expect(r.body.data.months).toEqual([]);
    await checkInvariant(w.school.id, sid, r.body.data);
  });

  it('academicYearId bilan; begona yil -> bo‘sh natija', async () => {
    const { w, c, months } = await setup();
    const m = await months(`?academicYearId=${w.year.id}`);
    expect(m.contractId).toBe(c.id);
    const other = await months(`?academicYearId=${new Types.ObjectId()}`);
    expect(other.contractId).toBeNull();
  });

  it('property: tasodifiy yozuvlarda allocate invarianti', () => {
    let seed = 12345;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const periods = ['2026-09', '2026-10', '2026-11'];
    for (let it = 0; it < 500; it++) {
      const es: AllocEntry[] = [];
      for (let i = 0; i < rnd(8); i++) {
        const k = rnd(5);
        const amt = (rnd(20) + 1) * 1000;
        if (k === 0)
          es.push({ type: 'charge', amount: amt, period: periods[rnd(3)]!, contractId: 'c' });
        else if (k === 1)
          es.push({ type: 'discount', amount: -amt, period: periods[rnd(3)]!, contractId: 'c' });
        else if (k === 2)
          es.push({ type: 'payment', amount: -amt, period: null, contractId: null });
        else if (k === 3) es.push({ type: 'refund', amount: amt, period: null, contractId: null });
        else
          es.push({
            type: 'opening_balance',
            amount: rnd(2) ? amt : -amt,
            period: null,
            contractId: null,
          });
      }
      const a = allocate(es, 'c', periods);
      const sumDue = [...a.due.values()].reduce((t, x) => t + x, 0);
      const sumPaid = [...a.paid.values()].reduce((t, x) => t + x, 0);
      const total = es.reduce((t, e) => t + e.amount, 0);
      expect(sumDue + a.openingDue - sumPaid - a.openingPaid - a.advance).toBe(total);
      expect(a.advance).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('ruxsat, izolyatsiya, enabled', () => {
  it('months: finance.view kerak; o‘qituvchi, ruxsatsiz admin, faqat finance.cash — 403', async () => {
    const w = await financeWorld('a');
    const cashier = await makeStaff(w.school.id, 'cashier_a', ['finance.cash']);
    const sid = w.students[0]!.id;
    for (const t of [w.tokens.teacher, w.tokens.plain, cashier.token])
      expect((await fin(t).get(`/students/${sid}/months`)).status).toBe(403);
    expect((await fin(w.tokens.viewer).get(`/students/${sid}/months`)).status).toBe(200);
  });

  it('search: finance.cash yoki finance.view bilan 200; o‘qituvchi va ruxsatsiz admin 403', async () => {
    const w = await financeWorld('a');
    const cashier = await makeStaff(w.school.id, 'cashier_b', ['finance.cash']);
    for (const t of [cashier.token, w.tokens.viewer, w.tokens.admin]) {
      const r = await fin(t).get('/students/search?q=Talaba');
      expect(r.status).toBe(200);
      expect(r.body.data).toHaveLength(2);
    }
    for (const t of [w.tokens.teacher, w.tokens.plain])
      expect((await fin(t).get('/students/search?q=Talaba')).status).toBe(403);
    expect((await fin('').get('/students/search?q=Talaba')).status).toBe(401);
  });

  it('ikki maktab: boshqa maktab o‘quvchisi months 404, search natijasida chiqmaydi', async () => {
    at(D15);
    const a = await financeWorld('a');
    const b = await financeWorld('b');
    expect((await fin(a.tokens.admin).get(`/students/${b.students[0]!.id}/months`)).status).toBe(
      404,
    );
    const root = await superToken();
    expect((await fin(root, a.school.id).get(`/students/${b.students[0]!.id}/months`)).status).toBe(
      404,
    );
    const r = await fin(a.tokens.admin).get('/students/search?q=Talaba b');
    expect(r.body.data).toEqual([]);
    const r2 = await fin(a.tokens.admin).get('/students/search?q=Talaba');
    expect(r2.body.data.map((x: { fullName: string }) => x.fullName).sort()).toEqual([
      'Talaba a 1',
      'Talaba a 2',
    ]);
    // begona maktab sinfi nomi bilan ham chiqmaydi: ikkala maktabda '5-A' bor, faqat o'zinikilar
    const r3 = await fin(a.tokens.admin).get('/students/search?q=5-A');
    expect(r3.body.data).toHaveLength(2);
  });

  it('finance.enabled=false: search va months 403', async () => {
    const w = await financeWorld('a', { enabled: false });
    expect((await fin(w.tokens.admin).get('/students/search?q=Talaba')).status).toBe(403);
    expect((await fin(w.tokens.admin).get(`/students/${w.students[0]!.id}/months`)).status).toBe(
      403,
    );
  });
});

describe('GET /students/search', () => {
  it('regex injection: q=".*" va maxsus belgilar literal; 500 yo‘q', async () => {
    const w = await financeWorld('a');
    const api = fin(w.tokens.admin);
    for (const q of ['.*', '(', '[a-', '\\', '^Talaba', 'a|b', '$', '.+']) {
      const r = await api.get(`/students/search?q=${encodeURIComponent(q)}`);
      expect(r.status, q).toBe(200);
      expect(r.body.data, q).toEqual([]);
    }
  });

  it('q va limit tekshiruvi', async () => {
    const w = await financeWorld('a', { students: 12 });
    const api = fin(w.tokens.admin);
    expect((await api.get('/students/search')).status).toBe(400);
    expect((await api.get('/students/search?q=')).status).toBe(400);
    expect((await api.get(`/students/search?q=${'x'.repeat(101)}`)).status).toBe(400);
    expect((await api.get('/students/search?q=Talaba&limit=11')).status).toBe(400);
    expect((await api.get('/students/search?q=Talaba')).body.data).toHaveLength(10);
    expect((await api.get('/students/search?q=Talaba&limit=3')).body.data).toHaveLength(3);
  });

  it('ism, sinf nomi bo‘yicha; faol bo‘lmagan o‘quvchi chiqmaydi; shartnomasizda activeContract null', async () => {
    at(D15);
    const w = await financeWorld('a', { students: 3 });
    await Student.updateOne({ _id: w.students[2]!.id }, { status: 'transferred' });
    const api = fin(w.tokens.admin);
    const byName = await api.get('/students/search?q=talaba A 1');
    expect(byName.body.data).toHaveLength(1);
    expect(byName.body.data[0]).toEqual({
      studentId: w.students[0]!.id,
      fullName: 'Talaba a 1',
      className: '5-A',
      balance: 0,
      activeContract: null,
    });
    const byClass = await api.get('/students/search?q=5-a');
    expect(byClass.body.data).toHaveLength(2);
  });

  it('balans, shartnoma raqami, amendment va joriy oy chegirmasi (yig‘indi, maks 100)', async () => {
    at(D15);
    const w = await financeWorld('a');
    const sid = w.students[0]!.id;
    const c = await makeActiveContract(w.tokens.admin, w);
    const api = fin(w.tokens.admin);
    // Kelishuv 2026-12 dan 1.2 mln
    expect(
      (
        await api.post(`/contracts/${c.id}/amendments`, {
          effectiveFrom: '2026-12',
          monthlyAmount: 1_200_000,
          reason: 'narx oshdi',
        })
      ).status,
    ).toBe(201);
    const root = await superToken();
    const disc = (percent: number, periods: string[]) =>
      fin(root, w.school.id).post('/discounts', {
        contractId: c.id,
        percent,
        periods,
        kind: 'sibling',
        reason: 'sinov chegirma',
      });
    expect((await disc(10, ['2026-12'])).status).toBe(201);
    expect((await disc(15.5, ['2026-12', '2027-01'])).status).toBe(201);
    expect((await disc(50, ['2027-01'])).status).toBe(201); // joriy oyga tegishli emas
    const r = await api.get('/students/search?q=Talaba a 1');
    expect(r.body.data).toHaveLength(1);
    const x = r.body.data[0];
    expect(x.studentId).toBe(sid);
    expect(x.balance).toBe(4_000_000);
    expect(x.activeContract).toEqual({
      id: c.id,
      number: c.number,
      monthlyAmount: 1_200_000,
      discountPercent: 25.5,
    });
    expect((await api.get('/students/search?q=Talaba a 2')).body.data[0].activeContract).toBeNull();
  });
});

describe('GET /students/:id/ledger: balanceAfter, createdByName', () => {
  it('sahifalashda har yozuvning balanceAfter i to‘g‘ri; birinchi sahifa = joriy qoldiq', async () => {
    const { w, sid, api, pay } = await setup();
    await pay(700_000);
    await pay(1_300_000);
    const p3 = await pay(250_000);
    await api.post(`/entries/${p3.id}/reverse`, { reason: 'xato kiritilgan' });
    const total = await LedgerEntry.collection.countDocuments({
      schoolId: new Types.ObjectId(w.school.id),
      studentId: new Types.ObjectId(sid),
    });
    expect(total).toBeGreaterThanOrEqual(8);
    // Mustaqil hisob: (createdAt, _id) o'sish tartibida kumulyativ yig'indi
    const asc = await LedgerEntry.collection
      .find({ schoolId: new Types.ObjectId(w.school.id), studentId: new Types.ObjectId(sid) })
      .sort({ createdAt: 1, _id: 1 })
      .toArray();
    const expected = new Map<string, number>();
    let run = 0;
    for (const e of asc) {
      run += e.amount as number;
      expected.set(String(e._id), run);
    }
    const seen: { id: string; balanceAfter: number }[] = [];
    for (let page = 1; page <= Math.ceil(total / 3); page++) {
      const r = await api.get(`/students/${sid}/ledger?page=${page}&limit=3`);
      expect(r.status).toBe(200);
      expect(r.body.meta.total).toBe(total);
      if (page === 1) expect(r.body.data[0].balanceAfter).toBe(await balanceOf(w.school.id, sid));
      for (const e of r.body.data) seen.push({ id: e.id, balanceAfter: e.balanceAfter });
    }
    expect(seen).toHaveLength(total);
    for (const s of seen) expect(s.balanceAfter, s.id).toBe(expected.get(s.id));
    // Eng eski yozuvning balanceAfter i = o'z summasi
    expect(seen[seen.length - 1]!.balanceAfter).toBe(asc[0]!.amount);
  });

  it('createdByName: to‘lovda kassir ismi, tizim yozuvida null; eski maydonlar saqlangan', async () => {
    const { w, sid, api, pay } = await setup();
    await pay(100_000);
    const r = await api.get(`/students/${sid}/ledger?limit=100`);
    const pay1 = r.body.data.find((e: { type: string }) => e.type === 'payment');
    expect(pay1.createdByName).toBe(`Test ${w.admin.username}`);
    await ledgerService.post(
      [{ studentId: sid, type: 'adjustment', amount: 1000, idempotencyKey: 'sys-1' }],
      systemCtx(w.school.id),
    );
    const r2 = await api.get(`/students/${sid}/ledger?limit=100`);
    const sys = r2.body.data.find((e: { type: string }) => e.type === 'adjustment');
    expect(sys.createdByName).toBeNull();
    for (const k of [
      'id',
      'studentId',
      'contractId',
      'type',
      'amount',
      'period',
      'method',
      'receiptNo',
      'idempotencyKey',
      'reversesId',
      'reversedById',
      'reversed',
      'note',
      'createdBy',
      'actorType',
      'actorRole',
      'businessDate',
      'createdAt',
    ])
      expect(pay1, k).toHaveProperty(k);
  });
});

describe('GET /reports/daily: to‘lovlar ro‘yxati', () => {
  it('payments: kvitansiya, vaqt, usul, o‘quvchi, storno belgisi; kassir faqat o‘zinikini ko‘radi', async () => {
    at(D15);
    const w = await financeWorld('a');
    const s1 = w.students[0]!.id;
    const s2 = w.students[1]!.id;
    const other = await makeStaff(w.school.id, 'cashier_c', ['finance.cash']);
    const api = fin(w.tokens.admin);
    const p1 = await api.post('/payments', payBody(s1, 100_000));
    at('2026-12-15T08:00:00Z');
    const p2 = await fin(other.token).post('/payments', payBody(s2, 250_000, { method: 'bank' }));
    expect(p2.status).toBe(201);
    await api.post(`/entries/${p1.body.data.id}/reverse`, { reason: 'xato kiritilgan' });
    const r = await api.get('/reports/daily?date=2026-12-15');
    expect(r.status).toBe(200);
    expect(r.body.data.cashiers).toBeDefined();
    expect(r.body.data.total).toBeDefined();
    const list = r.body.data.payments as {
      id: string;
      receiptNo: string;
      time: string;
      method: string;
      amount: number;
      studentId: string;
      studentName: string;
      reversed: boolean;
      createdBy: string;
      createdByName: string;
    }[];
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      id: p2.body.data.id,
      receiptNo: p2.body.data.receiptNo,
      method: 'bank',
      amount: 250_000,
      studentId: s2,
      studentName: 'Talaba a 2',
      reversed: false,
      createdBy: other.id,
      createdByName: 'Test cashier_c',
    });
    expect(list[1]).toMatchObject({ amount: 100_000, reversed: true, studentName: 'Talaba a 1' });
    expect(typeof list[0]!.time).toBe('string');
    expect(r.body.data.paymentsTruncated).toBe(false);
    // Faqat finance.cash: faqat o'zining to'lovlari
    const mine = await fin(other.token).get('/reports/daily?date=2026-12-15');
    expect(mine.body.data.payments).toHaveLength(1);
    expect(mine.body.data.payments[0].id).toBe(p2.body.data.id);
    // Boshqa kun: bo'sh
    expect((await api.get('/reports/daily?date=2026-12-14')).body.data.payments).toEqual([]);
  });

  it('boshqa maktab to‘lovi ro‘yxatda chiqmaydi', async () => {
    at(D15);
    const a = await financeWorld('a');
    const b = await financeWorld('b');
    await fin(b.tokens.admin).post('/payments', payBody(b.students[0]!.id, 77_000));
    const r = await fin(a.tokens.admin).get('/reports/daily?date=2026-12-15');
    expect(r.body.data.payments).toEqual([]);
  });
});
