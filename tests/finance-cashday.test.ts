import { Types } from 'mongoose';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { CashDay } from '../src/models/CashDay';
import { LedgerEntry } from '../src/models/LedgerEntry';
import {
  assertFinanceInvariants,
  at,
  fin,
  financeWorld,
  makeStaff,
  payBody,
  setFinance,
  superToken,
  useFinanceDb,
} from './helpers/finance';

useFinanceDb();
afterEach(assertFinanceInvariants);

const D1 = '2026-12-15T07:00:00Z'; // Toshkent 12:00, 2026-12-15
const DATE1 = '2026-12-15';

async function setup() {
  at(D1);
  const w = await financeWorld('a');
  const sid = w.students[0]!.id;
  const api = fin(w.tokens.admin);
  const pay = async (
    amount: number,
    over: Record<string, unknown> = {},
    token = w.tokens.admin,
  ) => {
    const r = await fin(token).post('/payments', payBody(sid, amount, over));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data as { id: string };
  };
  return { w, sid, api, pay };
}

describe('kassa kunini yopish', () => {
  it('expected jurnaldan: naqd kirim - chiqim; diff; hisoblagich mos; audit', async () => {
    const { w, sid, api, pay } = await setup();
    const p1 = await pay(100_000);
    await pay(200_000);
    await pay(50_000, { method: 'card_terminal' });
    expect(
      (await api.post(`/entries/${p1.id}/reverse`, { reason: 'xato kiritilgan' })).status,
    ).toBe(200);
    const rf = await api.post('/refunds', { ...payBody(sid, 30_000), reason: 'ortiqcha to‘lov' });
    expect(rf.status, JSON.stringify(rf.body)).toBe(201);

    // hisoblagich (yopishdan oldin): jurnal bilan mos
    const live = await CashDay.findOne({
      schoolId: w.school.id,
      cashierId: w.admin.id,
      date: DATE1,
    });
    expect(live).toMatchObject({
      status: 'open',
      cashIn: 300_000,
      cashOut: 130_000,
      entryCount: 5,
    });

    const close = await api.post('/cash-days/close', { countedCash: 160_000, note: 'kamomad' });
    expect(close.status, JSON.stringify(close.body)).toBe(200);
    expect(close.body.data).toMatchObject({
      date: DATE1,
      status: 'closed',
      cashIn: 300_000,
      cashOut: 130_000,
      entryCount: 5,
      expectedCash: 170_000,
      countedCash: 160_000,
      diff: -10_000,
      note: 'kamomad',
      cashierId: w.admin.id,
      closedBy: w.admin.id,
    });
    expect(close.body.data.closedAt).toBe('2026-12-15T07:00:00.000Z');
    const log = await AuditLog.findOne({ action: 'finance.cashday.close' });
    expect(log!.entityId).toBe(close.body.data.id);
    expect(log!.after).toMatchObject({ expectedCash: 170_000, diff: -10_000, date: DATE1 });
    expect((log!.after as Record<string, unknown>).counterMismatch).toBeUndefined();
  });

  it('hisoblagich jurnaldan farq qilsa jurnal ustun va farq auditga yoziladi', async () => {
    const { w, api, pay } = await setup();
    await pay(80_000);
    await CashDay.collection.updateOne(
      { schoolId: new Types.ObjectId(w.school.id), cashierId: new Types.ObjectId(w.admin.id) },
      { $set: { cashIn: 999_999 } },
    );
    const close = await api.post('/cash-days/close', { countedCash: 80_000 });
    expect(close.status).toBe(200);
    expect(close.body.data).toMatchObject({ cashIn: 80_000, expectedCash: 80_000, diff: 0 });
    const log = await AuditLog.findOne({ action: 'finance.cashday.close' });
    expect((log!.after as Record<string, unknown>).counterMismatch).toMatchObject({
      counterCashIn: 999_999,
      ledgerCashIn: 80_000,
    });
  });

  it('ikki marta yopish 409; kelajak sanasi 400; yozuvsiz kun yaratib yopiladi; noto‘g‘ri tanalar 400', async () => {
    const { api, pay } = await setup();
    await pay(10_000);
    expect((await api.post('/cash-days/close', { countedCash: 10_000 })).status).toBe(200);
    const twice = await api.post('/cash-days/close', { countedCash: 10_000 });
    expect(twice.status).toBe(409);
    expect(
      (await api.post('/cash-days/close', { countedCash: 0, date: '2026-12-16' })).status,
    ).toBe(400);
    const empty = await api.post('/cash-days/close', { countedCash: 0, date: '2026-12-10' });
    expect(empty.status).toBe(200);
    expect(empty.body.data).toMatchObject({
      date: '2026-12-10',
      expectedCash: 0,
      diff: 0,
      entryCount: 0,
    });
    for (const bad of [
      { countedCash: -1 },
      { countedCash: 1.5 },
      {},
      { countedCash: 0, date: '2026-13-40' },
      { countedCash: 0, note: 'x'.repeat(301) },
    ])
      expect((await api.post('/cash-days/close', bad)).status, JSON.stringify(bad)).toBe(400);
  });

  it('cashDayClosing:false -> yopish 409, yopiq kunga ham yozish bloklanmaydi (hisoblagich yuritiladi)', async () => {
    const { w, api, pay } = await setup();
    await pay(10_000);
    expect((await api.post('/cash-days/close', { countedCash: 10_000 })).status).toBe(200);
    expect((await api.post('/payments', payBody(w.students[0]!.id, 20_000))).status).toBe(409);
    await setFinance(w.school.id, { cashDayClosing: false });
    expect((await api.post('/payments', payBody(w.students[0]!.id, 20_000))).status).toBe(201);
    expect(
      (await api.post('/cash-days/close', { countedCash: 0, date: '2026-12-14' })).status,
    ).toBe(409);
    const day = await CashDay.findOne({
      schoolId: w.school.id,
      cashierId: w.admin.id,
      date: DATE1,
    });
    expect(day).toMatchObject({ entryCount: 2, cashIn: 30_000 });
  });

  it('yopish va to‘lov parallel poygasi: yo yopishdan oldin yozilib expected ichida, yo rad (expected === jurnal)', async () => {
    const { w, api, pay } = await setup();
    const days = ['2026-12-15T07:00:00Z', '2026-12-16T07:00:00Z', '2026-12-17T07:00:00Z'];
    for (const [i, iso] of days.entries()) {
      at(iso);
      const date = iso.slice(0, 10);
      await pay(1_000 + i); // yopishdan oldin
      const calls = [
        api.post('/cash-days/close', { countedCash: 0 }),
        ...Array.from({ length: 6 }, (_, k) =>
          api.post('/payments', payBody(w.students[0]!.id, 10_000 * (k + 1) + i * 7, {})),
        ),
      ];
      const res = await Promise.all(calls);
      expect(res[0]!.status, JSON.stringify(res[0]!.body)).toBe(200);
      const payments = res.slice(1);
      let accepted = 0;
      for (const r of payments) {
        if (r.status === 201) accepted += Math.abs(r.body.data.amount);
        else {
          expect(r.status, JSON.stringify(r.body)).toBe(409);
          expect(r.body.error.code).toBe('CASH_DAY_CLOSED');
        }
      }
      const ledger = await LedgerEntry.collection
        .find({ businessDate: date, type: 'payment' })
        .toArray();
      const ledgerSum = ledger.reduce((s, e) => s - e.amount, 0);
      expect(ledgerSum).toBe(1_000 + i + accepted);
      expect(ledger).toHaveLength(1 + payments.filter((r) => r.status === 201).length);
      const day = await CashDay.findOne({ schoolId: w.school.id, cashierId: w.admin.id, date });
      expect(day!.status).toBe('closed');
      expect(day!.expectedCash).toBe(ledgerSum);
      expect(day!.cashIn).toBe(ledgerSum);
      expect(day!.diff).toBe(0 - ledgerSum);
    }
  });
});

describe('yopiq kassa kuni', () => {
  it('to‘lov/storno/qaytarish -> 409 CASH_DAY_CLOSED; boshqa kassir ishlaydi; reopen (approve) dan keyin ishlaydi', async () => {
    const { w, sid, api, pay } = await setup();
    const c2 = await makeStaff(w.school.id, 'c2', ['finance.cash']);
    const apr = await makeStaff(w.school.id, 'apr', ['finance.approve']);
    const p = await pay(500_000);
    const close = await api.post('/cash-days/close', { countedCash: 500_000 });
    expect(close.status).toBe(200);

    const blocked = async () => {
      const a = await api.post('/payments', payBody(sid, 7_000));
      const b = await api.post(`/entries/${p.id}/reverse`, { reason: 'xato kiritilgan' });
      const c = await api.post('/refunds', { ...payBody(sid, 1_000), reason: 'sabab' });
      for (const r of [a, b, c]) {
        expect(r.status, JSON.stringify(r.body)).toBe(409);
        expect(r.body.error.code).toBe('CASH_DAY_CLOSED');
      }
    };
    await blocked();
    // hech narsa yozilmadi, original storno qilinmagan
    expect(await LedgerEntry.collection.countDocuments({ type: { $ne: 'charge' } })).toBe(1);
    expect((await LedgerEntry.findById(p.id))!.reversedById).toBeNull();

    // boshqa kassir (o'z kuni ochiq) ishlay oladi; approve kassir boshqaning to'lovini storno qila oladi
    expect((await fin(c2.token).post('/payments', payBody(sid, 8_000))).status).toBe(201);
    expect(
      (await fin(apr.token).post(`/entries/${p.id}/reverse`, { reason: 'xato kiritilgan' })).status,
    ).toBe(200);

    // reopen: cash-only ruxsatsiz, approve ruxsat; ochiq kunni qayta ochib bo'lmaydi
    expect(
      (
        await fin(c2.token).post(`/cash-days/${close.body.data.id}/reopen`, {
          reason: 'qayta ochish',
        })
      ).status,
    ).toBe(403);
    const reopen = await fin(apr.token).post(`/cash-days/${close.body.data.id}/reopen`, {
      reason: 'qayta ochish',
    });
    expect(reopen.status, JSON.stringify(reopen.body)).toBe(200);
    expect(reopen.body.data).toMatchObject({
      status: 'open',
      reopenedBy: apr.id,
      reopenReason: 'qayta ochish',
      version: 2,
    });
    expect(
      (
        await fin(apr.token).post(`/cash-days/${close.body.data.id}/reopen`, {
          reason: 'yana ochish',
        })
      ).status,
    ).toBe(409);
    expect(
      (await fin(apr.token).post(`/cash-days/${close.body.data.id}/reopen`, { reason: 'ab' }))
        .status,
    ).toBe(400);
    expect((await api.post('/payments', payBody(sid, 7_000))).status).toBe(201);
    expect(await AuditLog.countDocuments({ action: 'finance.cashday.reopen' })).toBe(1);
    // qayta yopilganda yangi qiymatlar
    const again = await api.post('/cash-days/close', { countedCash: 507_000 });
    expect(again.status).toBe(200);
    expect(again.body.data.expectedCash).toBe(507_000);
  });

  it('yarim tun: 18:59:59Z -> kun D, 19:00:00Z -> D+1; D yopiq bo‘lsa D+1 dagi to‘lov o‘tadi', async () => {
    const { w, api } = await setup();
    const sid = w.students[0]!.id;
    at('2026-12-15T18:59:59Z');
    const a = await api.post('/payments', payBody(sid, 11_000));
    expect(a.body.data.businessDate).toBe('2026-12-15');
    at('2026-12-15T19:00:00Z');
    const b = await api.post('/payments', payBody(sid, 12_000));
    expect(b.body.data.businessDate).toBe('2026-12-16');
    expect(new Date(b.body.data.createdAt).toISOString()).toBe('2026-12-15T19:00:00.000Z');
    // D yopiladi (D+1 hozirgi kun)
    const close = await api.post('/cash-days/close', { countedCash: 11_000, date: '2026-12-15' });
    expect(close.status, JSON.stringify(close.body)).toBe(200);
    expect(close.body.data.expectedCash).toBe(11_000);
    expect((await api.post('/payments', payBody(sid, 13_000))).status).toBe(201); // D+1
    at('2026-12-15T18:59:59Z'); // yana D
    const blocked = await api.post('/payments', payBody(sid, 14_000));
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('CASH_DAY_CLOSED');
    // D+1 yopilmagan: kunlar alohida hujjat
    expect(await CashDay.countDocuments({ schoolId: w.school.id })).toBe(2);
  });
});

describe('kassa kunlari ro‘yxati va kunlik hisobot', () => {
  async function world() {
    const s = await setup();
    const c1 = await makeStaff(s.w.school.id, 'c1', ['finance.cash']);
    const c2 = await makeStaff(s.w.school.id, 'c2', ['finance.cash']);
    const rep = await makeStaff(s.w.school.id, 'rep', ['finance.reports']);
    const sid = s.sid;
    const p = (token: string, amount: number, method = 'cash') =>
      fin(token).post('/payments', payBody(sid, amount, { method }));
    const a1 = await p(c1.token, 100_000);
    await p(c1.token, 50_000, 'card_terminal');
    await p(c2.token, 70_000, 'bank');
    expect(
      (
        await fin(c1.token).post(`/entries/${a1.body.data.id}/reverse`, {
          reason: 'xato kiritilgan',
        })
      ).status,
    ).toBe(200);
    return { ...s, c1, c2, rep };
  }

  it('GET /cash-days: cash faqat o‘zini, reports hammasini; begona kassir 403; boshqa maktab ko‘rinmaydi', async () => {
    const { w, c1, c2, rep } = await world();
    const b = await financeWorld('b');
    await fin(b.tokens.admin).post('/payments', payBody(b.students[0]!.id, 5_000));
    const mine = await fin(c1.token).get('/cash-days');
    expect(mine.status).toBe(200);
    expect(mine.body.data).toHaveLength(1);
    expect(mine.body.data[0].cashierId).toBe(c1.id);
    expect((await fin(c1.token).get(`/cash-days?cashierId=${c2.id}`)).status).toBe(403);
    expect(
      (await fin(c1.token).get(`/cash-days?cashierId=${c1.id}&date=${DATE1}`)).body.data,
    ).toHaveLength(1);
    const all = await fin(rep.token).get('/cash-days');
    expect(all.body.data.map((d: { cashierId: string }) => d.cashierId).sort()).toEqual(
      [c1.id, c2.id].sort(),
    );
    expect((await fin(rep.token).get(`/cash-days?cashierId=${c2.id}`)).body.data).toHaveLength(1);
    expect((await fin(rep.token).get('/cash-days?date=2026-01-01')).body.data).toHaveLength(0);
    expect((await fin(rep.token).get('/cash-days?date=bad')).status).toBe(400);
    for (const t of [w.tokens.viewer, w.tokens.plain, w.tokens.teacher])
      expect((await fin(t).get('/cash-days')).status).toBe(403);
  });

  it('GET /reports/daily: kassir x usul, musbat summalar, net, kassa kuni holati; faqat o‘z maktabi', async () => {
    const { w, c1, c2, rep } = await world();
    const b = await financeWorld('b');
    await fin(b.tokens.admin).post('/payments', payBody(b.students[0]!.id, 999_000));
    const r = await fin(rep.token).get(`/reports/daily?date=${DATE1}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const d = r.body.data;
    expect(d.date).toBe(DATE1);
    expect(d.cashiers).toHaveLength(2);
    const mine = d.cashiers.find((c: { cashierId: string }) => c.cashierId === c1.id);
    expect(mine.cashierName).toBe('Test c1');
    expect(mine.total).toMatchObject({
      payments: { count: 2, sum: 150_000 },
      reversals: { count: 1, sum: 100_000, paymentsSum: 100_000, refundsSum: 0 },
      refunds: { count: 0, sum: 0 },
      net: 50_000,
    });
    const cash = mine.methods.find((m: { method: string }) => m.method === 'cash');
    expect(cash).toMatchObject({
      payments: { count: 1, sum: 100_000 },
      reversals: { count: 1, sum: 100_000 },
      net: 0,
    });
    const card = mine.methods.find((m: { method: string }) => m.method === 'card_terminal');
    expect(card).toMatchObject({ payments: { count: 1, sum: 50_000 }, net: 50_000 });
    expect(mine.cashDay).toMatchObject({
      status: 'open',
      expectedCash: 0,
      countedCash: null,
      diff: null,
    });
    expect(d.total).toMatchObject({ payments: { count: 3, sum: 220_000 }, net: 120_000 });
    // maktab B ning 999 000 i kirmagan
    expect(JSON.stringify(d)).not.toContain('999000');

    // yopilgach holat hisobotda
    expect((await fin(c1.token).post('/cash-days/close', { countedCash: 5_000 })).status).toBe(200);
    const after = await fin(rep.token).get(`/reports/daily?date=${DATE1}&cashierId=${c1.id}`);
    expect(after.body.data.cashiers).toHaveLength(1);
    expect(after.body.data.cashiers[0].cashDay).toMatchObject({
      status: 'closed',
      expectedCash: 0,
      countedCash: 5_000,
      diff: 5_000,
    });

    // boshqa kun bo'sh; sana berilmasa bugun
    expect(
      (await fin(rep.token).get('/reports/daily?date=2026-01-01')).body.data.cashiers,
    ).toHaveLength(0);
    expect((await fin(rep.token).get('/reports/daily')).body.data.date).toBe(DATE1);

    // faqat cash: majburan o'zi; boshqa cashierId 403
    const own = await fin(c2.token).get(`/reports/daily?date=${DATE1}`);
    expect(own.status).toBe(200);
    expect(own.body.data.cashiers.map((c: { cashierId: string }) => c.cashierId)).toEqual([c2.id]);
    expect(own.body.data.total.net).toBe(70_000);
    expect(
      (await fin(c2.token).get(`/reports/daily?date=${DATE1}&cashierId=${c1.id}`)).status,
    ).toBe(403);
    expect(
      (await fin(c2.token).get(`/reports/daily?date=${DATE1}&cashierId=${c2.id}`)).status,
    ).toBe(200);
    // ikkalasi ham yo'q
    for (const t of [w.tokens.viewer, w.tokens.plain, w.tokens.teacher])
      expect((await fin(t).get('/reports/daily')).status).toBe(403);
    // superadmin (X-School-Id) hammasini ko'radi
    const root = await superToken();
    expect(
      (await fin(root, w.school.id).get(`/reports/daily?date=${DATE1}`)).body.data.cashiers,
    ).toHaveLength(2);
  });
});

describe('yopish ruxsati: finance.approve (2-band)', () => {
  it('faqat approve bor odam o‘z kunini yopa oladi; ruxsatsiz 403', async () => {
    const { w, pay } = await setup();
    const apr = await makeStaff(w.school.id, 'apr', ['finance.approve']);
    const p = await pay(40_000);
    const rev = await fin(apr.token).post(`/entries/${p.id}/reverse`, {
      reason: 'xato kiritilgan',
    });
    expect(rev.status).toBe(200);
    const close = await fin(apr.token).post('/cash-days/close', { countedCash: 0 });
    expect(close.status, JSON.stringify(close.body)).toBe(200);
    expect(close.body.data).toMatchObject({
      cashierId: apr.id,
      status: 'closed',
      expectedCash: -40_000,
    });
    expect((await fin(w.tokens.viewer).post('/cash-days/close', { countedCash: 0 })).status).toBe(
      403,
    );
  });
});

describe('kunlik hisobot: kutilgan naqd jurnaldan (4-band)', () => {
  it('cashDayClosing:false, yopilgandan keyin to‘lov: expectedCash jurnal bilan mos, expectedCashAtClose alohida', async () => {
    const { w, sid, api, pay } = await setup();
    const rep = await makeStaff(w.school.id, 'rep', ['finance.reports']);
    await pay(100_000);
    const open = await fin(rep.token).get(`/reports/daily?date=${DATE1}`);
    expect(open.body.data.cashiers[0].cashDay).toMatchObject({
      status: 'open',
      expectedCash: 100_000,
      expectedCashAtClose: null,
    });
    expect((await api.post('/cash-days/close', { countedCash: 100_000 })).status).toBe(200);
    await setFinance(w.school.id, { cashDayClosing: false });
    expect((await api.post('/payments', payBody(sid, 30_000))).status).toBe(201);
    const r = await fin(rep.token).get(`/reports/daily?date=${DATE1}`);
    expect(r.body.data.cashiers[0].cashDay).toMatchObject({
      status: 'closed',
      expectedCash: 130_000,
      expectedCashAtClose: 100_000,
      countedCash: 100_000,
    });
  });
});
