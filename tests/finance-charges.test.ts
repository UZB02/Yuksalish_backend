import { afterEach, describe, expect, it, vi } from 'vitest';
import { Charge } from '../src/models/Charge';
import { Contract } from '../src/models/Contract';
import { ContractAmendment } from '../src/models/ContractAmendment';
import { Discount } from '../src/models/Discount';
import { LedgerEntry } from '../src/models/LedgerEntry';
import { School } from '../src/models/School';
import { Student } from '../src/models/Student';
import { StudentBalance } from '../src/models/StudentBalance';
import {
  computeMonth,
  scaleAmount,
  type ComputeDiscount,
} from '../src/modules/finance/charges.compute';
import { chargeContract, chargesService, runCharges } from '../src/modules/finance/charges.service';
import { addMonths, daysInMonth, periodsInRange } from '../src/modules/finance/finance.period';
import { financeRuntime, systemCtx } from '../src/modules/finance/finance.runtime';
import { FINANCE_DEFAULTS, type FinanceSettings } from '../src/modules/settings/finance.settings';
import { clock } from '../src/utils/clock';
import { login, makeUser } from './helpers';
import {
  assertFinanceInvariants,
  fin,
  financeWorld,
  makeActiveContract,
  setFinance,
  superToken,
  useFinanceDb,
} from './helpers/finance';

useFinanceDb();
afterEach(async () => {
  vi.restoreAllMocks();
  await assertFinanceInvariants();
});

const at = (iso: string) => clock.set(() => new Date(`${iso}T07:00:00Z`));

type SettingsOver = Partial<Omit<FinanceSettings, 'midMonthRule' | 'rounding'>> & {
  midMonthRule?: Partial<FinanceSettings['midMonthRule']>;
  rounding?: Partial<FinanceSettings['rounding']>;
};
const settings = (over: SettingsOver = {}): FinanceSettings => ({
  ...FINANCE_DEFAULTS,
  ...over,
  rounding: { ...FINANCE_DEFAULTS.rounding, ...over.rounding },
  midMonthRule: { ...FINANCE_DEFAULTS.midMonthRule, ...over.midMonthRule },
});
const contract = (startDate: string, endDate: string | null = null, monthlyAmount = 1_000_000) => ({
  monthlyAmount,
  startDate,
  endDate,
});
type Amend = { effectiveFrom: string; monthlyAmount: number; number: number };
const calc = (
  c: ReturnType<typeof contract>,
  period: string,
  s = settings(),
  d: ComputeDiscount[] = [],
  a: Amend[] = [],
) => computeMonth(c, a, d, s, period);

describe('oy chegaralari', () => {
  it('dekabr -> yanvar, fevral 28/29, davrlar oralig‘i', () => {
    expect(addMonths('2026-12', 1)).toBe('2027-01');
    expect(addMonths('2027-01', -1)).toBe('2026-12');
    expect(addMonths('2026-11', 14)).toBe('2028-01');
    expect(daysInMonth('2027-02')).toBe(28);
    expect(daysInMonth('2028-02')).toBe(29);
    expect(daysInMonth('2026-12')).toBe(31);
    expect(periodsInRange('2026-11', '2027-02')).toEqual([
      '2026-11',
      '2026-12',
      '2027-01',
      '2027-02',
    ]);
    expect(periodsInRange('2027-03', '2027-01')).toEqual([]);
  });

  it('fevralda prorata kelish kunlar soniga qarab (28 va 29)', () => {
    const s = settings({ midMonthRule: { arriveMode: 'prorata', arriveCutoffDay: 1 } });
    const f27 = calc(contract('2027-02-20'), '2027-02', s);
    expect(f27.factor).toEqual({ num: 9, den: 28 });
    const f28 = calc(contract('2028-02-20'), '2028-02', s);
    expect(f28.factor).toEqual({ num: 10, den: 29 });
    expect(f27.gross).toBe(scaleAmount(1_000_000, { num: 9, den: 28 }, 100));
  });

  it('billableMonths tashqarisidagi oy hisoblanmaydi (iyun, iyul, avgust)', () => {
    for (const p of ['2027-06', '2027-07', '2027-08']) {
      const r = calc(contract('2026-09-01'), p);
      expect(r.billable).toBe(false);
      expect(r.gross).toBe(0);
      expect(r.net).toBe(0);
    }
    expect(calc(contract('2026-09-01'), '2027-05').billable).toBe(true);
    expect(calc(contract('2026-10-01', '2026-12-31'), '2026-09').billable).toBe(false);
    expect(calc(contract('2026-10-01', '2026-12-31'), '2027-01').billable).toBe(false);
  });
});

describe('midMonthRule: kelish / ketish', () => {
  const arrive = (mode: 'full' | 'half' | 'prorata' | 'none', day: number, over = {}) =>
    calc(
      contract(`2026-09-${String(day).padStart(2, '0')}`),
      '2026-09',
      settings({ midMonthRule: { arriveMode: mode, ...over } }),
    );
  it('kelish: cutoff gacha to‘liq, keyin rejim', () => {
    expect(arrive('none', 15).gross).toBe(1_000_000);
    expect(arrive('half', 10).gross).toBe(1_000_000);
    expect(arrive('half', 16).gross).toBe(500_000);
    expect(arrive('full', 20).gross).toBe(1_000_000);
    expect(arrive('none', 20).gross).toBe(0);
    const p = arrive('prorata', 20);
    expect(p.factor).toEqual({ num: 11, den: 30 });
    expect(p.gross).toBe(366_700);
    expect(arrive('half', 5, { arriveCutoffDay: 3 }).gross).toBe(500_000);
  });

  const leave = (mode: 'full' | 'half' | 'prorata' | 'none', day: number, over = {}) =>
    calc(
      contract('2026-09-01', `2026-10-${String(day).padStart(2, '0')}`),
      '2026-10',
      settings({ midMonthRule: { leaveMode: mode, ...over } }),
    );
  it('ketish: cutoff gacha rejim, keyin to‘liq oy', () => {
    expect(leave('half', 10).gross).toBe(500_000);
    expect(leave('half', 15).gross).toBe(500_000);
    expect(leave('half', 16).gross).toBe(1_000_000);
    expect(leave('none', 10).gross).toBe(0);
    expect(leave('full', 10).gross).toBe(1_000_000);
    const p = leave('prorata', 10);
    expect(p.factor).toEqual({ num: 10, den: 31 });
    expect(p.gross).toBe(322_600);
  });

  it('bir oyda ikkalasi: koeffitsientlar ko‘paytiriladi, ikkalasi prorata bo‘lsa (end-start+1)/dim', () => {
    const c = contract('2026-09-20', '2026-09-25');
    const half = calc(c, '2026-09', settings({ midMonthRule: { leaveCutoffDay: 31 } }));
    expect(half.factor).toEqual({ num: 1, den: 4 });
    expect(half.gross).toBe(250_000);
    expect(calc(c, '2026-09').gross).toBe(500_000);
    const both = calc(
      contract('2026-09-10', '2026-09-20'),
      '2026-09',
      settings({
        midMonthRule: {
          arriveMode: 'prorata',
          arriveCutoffDay: 1,
          leaveMode: 'prorata',
          leaveCutoffDay: 31,
        },
      }),
    );
    expect(both.factor).toEqual({ num: 11, den: 30 });
    expect(both.gross).toBe(366_700);
    const mix = calc(
      contract('2026-09-10', '2026-09-20'),
      '2026-09',
      settings({
        midMonthRule: {
          arriveMode: 'prorata',
          arriveCutoffDay: 1,
          leaveMode: 'half',
          leaveCutoffDay: 31,
        },
      }),
    );
    expect(mix.factor).toEqual({ num: 21, den: 60 });
  });

  it('yaxlitlash step ga round (yarim yuqoriga), butun arifmetika', () => {
    expect(scaleAmount(1_000_000, { num: 1, den: 3 }, 100)).toBe(333_300);
    expect(scaleAmount(1_000_000, { num: 1, den: 3 }, 1000)).toBe(333_000);
    expect(scaleAmount(1_050, { num: 1, den: 2 }, 100)).toBe(500);
    expect(scaleAmount(1_100, { num: 1, den: 2 }, 100)).toBe(600);
    expect(scaleAmount(999_999_999_999, { num: 17, den: 30 }, 1) % 1).toBe(0);
  });
});

describe('chegirma', () => {
  const d = (
    percent: number,
    periods: string[],
    status: 'active' | 'revoked' = 'active',
  ): ComputeDiscount => ({ percent, periods, status });

  it('faqat aniq oylarda; bekor qilingan hisobga olinmaydi', () => {
    const ds = [d(10, ['2026-10', '2026-12']), d(50, ['2026-10'], 'revoked')];
    expect(calc(contract('2026-09-01'), '2026-09', settings(), ds).discount).toBe(0);
    const oct = calc(contract('2026-09-01'), '2026-10', settings(), ds);
    expect(oct.discount).toBe(100_000);
    expect(oct.net).toBe(900_000);
    expect(calc(contract('2026-09-01'), '2026-11', settings(), ds).discount).toBe(0);
    expect(calc(contract('2026-09-01'), '2026-12', settings(), ds).discountPercent).toBe(10);
  });

  it('foizlar qo‘shiladi, 100% dan oshmaydi, yaxlitlash bir marta yig‘indiga', () => {
    const sum = calc(contract('2026-09-01'), '2026-10', settings(), [
      d(10, ['2026-10']),
      d(15, ['2026-10']),
    ]);
    expect(sum.discountPercent).toBe(25);
    expect(sum.discount).toBe(250_000);
    const cap = calc(contract('2026-09-01'), '2026-10', settings(), [
      d(80, ['2026-10']),
      d(50, ['2026-10']),
    ]);
    expect(cap.discountPercent).toBe(100);
    expect(cap.discount).toBe(1_000_000);
    expect(cap.net).toBe(0);
    const c = contract('2026-09-01', null, 999_999);
    const once = calc(c, '2026-10', settings(), [d(33.33, ['2026-10']), d(33.33, ['2026-10'])]);
    expect(once.discountPercent).toBe(66.66);
    expect(once.discount).toBe(666_500); // 999999 x 66.66% = 666 593.3 -> floor 100
    expect(once.gross - once.discount).toBe(once.net);
  });

  it('yaxlitlash rejimlari floor / round / ceil va step', () => {
    const lo = contract('2026-09-01', null, 1_000_300);
    const hi = contract('2026-09-01', null, 1_000_700);
    const dsc = [d(10, ['2026-10'])];
    const mode = (c: typeof lo, m: 'floor' | 'round' | 'ceil', step: 1 | 100 | 500 | 1000 = 100) =>
      calc(c, '2026-10', settings({ rounding: { mode: m, step } }), dsc).discount;
    expect(mode(lo, 'floor')).toBe(100_000);
    expect(mode(lo, 'round')).toBe(100_000);
    expect(mode(lo, 'ceil')).toBe(100_100);
    expect(mode(hi, 'floor')).toBe(100_000);
    expect(mode(hi, 'round')).toBe(100_100);
    expect(mode(hi, 'ceil')).toBe(100_100);
    expect(mode(lo, 'floor', 1)).toBe(100_030);
    expect(mode(lo, 'ceil', 500)).toBe(100_500);
    expect(mode(lo, 'floor', 1000)).toBe(100_000);
  });

  it('har foizda net + discount === gross', () => {
    for (const pct of [0.01, 1, 12.5, 33.33, 50, 99.99, 100]) {
      for (const mode of ['floor', 'round', 'ceil'] as const) {
        const r = calc(
          contract('2026-09-01', null, 777_777),
          '2026-10',
          settings({ rounding: { mode } }),
          [d(pct, ['2026-10'])],
        );
        expect(r.net + r.discount).toBe(r.gross);
        expect(r.discount).toBeLessThanOrEqual(r.gross);
      }
    }
  });
});

describe('amendment (effectiveFrom)', () => {
  it('oy summasi: effectiveFrom <= oy bo‘lgan oxirgi amendment', () => {
    const a: Amend[] = [
      { effectiveFrom: '2026-11', monthlyAmount: 1_200_000, number: 1 },
      { effectiveFrom: '2027-01', monthlyAmount: 1_500_000, number: 2 },
      { effectiveFrom: '2027-01', monthlyAmount: 1_600_000, number: 3 },
    ];
    const c = contract('2026-09-01');
    expect(calc(c, '2026-10', settings(), [], a).base).toBe(1_000_000);
    expect(calc(c, '2026-11', settings(), [], a).base).toBe(1_200_000);
    expect(calc(c, '2026-12', settings(), [], a).base).toBe(1_200_000);
    expect(calc(c, '2027-01', settings(), [], a).base).toBe(1_600_000);
    expect(calc(c, '2027-03', settings(), [], a).gross).toBe(1_600_000);
  });
});

describe('hisoblash: catch-up, takrorlanish, parallel', () => {
  it('faollashtirish o‘tgan oylarni hisoblaydi (catch-up), jurnal va qoldiq mos', async () => {
    at('2026-12-15');
    const w = await financeWorld('a');
    const c = await makeActiveContract(w.tokens.admin, w);
    expect(c.charged).toEqual(['2026-09', '2026-10', '2026-11', '2026-12']);
    expect(await Charge.collection.countDocuments({})).toBe(4);
    expect(await LedgerEntry.collection.countDocuments({ type: 'charge' })).toBe(4);
    expect((await StudentBalance.collection.findOne({}))?.balance).toBe(4_000_000);
  });

  it('takroriy runCharges va cron dublikat yozmaydi', async () => {
    at('2026-12-15');
    const w = await financeWorld('a');
    await makeActiveContract(w.tokens.admin, w);
    for (let i = 0; i < 3; i++) {
      const r = await runCharges();
      expect(r.charged).toBe(0);
      expect(r.failed).toBe(0);
    }
    expect(await Charge.collection.countDocuments({})).toBe(4);
    expect(await LedgerEntry.collection.countDocuments({})).toBe(4);
  });

  it('parallel runCharges: dublikat yo‘q (har oy bitta Charge va bitta jurnal yozuvi)', async () => {
    at('2026-12-15');
    const w = await financeWorld('a');
    const created = await Contract.create({
      schoolId: w.school.id,
      studentId: w.students[0]!.id,
      academicYearId: w.year.id,
      number: '2026-0001',
      monthlyAmount: 1_000_000,
      startDate: '2026-09-01',
      startPeriod: '2026-09',
      status: 'active',
    });
    const results = await Promise.all(Array.from({ length: 6 }, () => runCharges()));
    expect(results.reduce((s, r) => s + r.charged, 0)).toBe(4);
    expect(await Charge.collection.countDocuments({})).toBe(4);
    expect(await LedgerEntry.collection.countDocuments({})).toBe(4);
    expect((await StudentBalance.collection.findOne({}))?.balance).toBe(4_000_000);
    await Promise.all(
      Array.from({ length: 5 }, () =>
        chargeContract(created.id, '2026-12', systemCtx(w.school.id)),
      ),
    );
    expect(await Charge.collection.countDocuments({})).toBe(4);
  });

  it('keyingi oy: catch-up, dekabr -> yanvar, iyun-avgust hisoblanmaydi', async () => {
    at('2026-12-15');
    const w = await financeWorld('a');
    await makeActiveContract(w.tokens.admin, w);
    at('2027-01-05');
    let r = await runCharges();
    expect(r.charged).toBe(1);
    expect((await Charge.find().sort({ period: 1 })).map((c) => c.period)).toEqual([
      '2026-09',
      '2026-10',
      '2026-11',
      '2026-12',
      '2027-01',
    ]);
    at('2027-08-20');
    r = await runCharges();
    expect(r.charged).toBe(4);
    expect((await Charge.find().sort({ period: 1 })).map((c) => c.period).slice(-4)).toEqual([
      '2027-02',
      '2027-03',
      '2027-04',
      '2027-05',
    ]);
    expect(await Charge.collection.countDocuments({})).toBe(9);
  });

  it('billableMonths sozlamadan: tashqaridagi oy hisoblanmaydi', async () => {
    at('2026-12-15');
    const w = await financeWorld('a');
    await setFinance(w.school.id, { billableMonths: [9, 12] });
    const c = await makeActiveContract(w.tokens.admin, w);
    expect(c.charged).toEqual(['2026-09', '2026-12']);
  });

  it('enabled:false maktab cron tomonidan o‘tkaziladi; nofaol maktab ham', async () => {
    at('2026-12-15');
    const a = await financeWorld('a');
    const b = await financeWorld('b');
    await makeActiveContract(a.tokens.admin, a);
    await makeActiveContract(b.tokens.admin, b);
    await setFinance(b.school.id, {}, false);
    at('2027-01-05');
    const r = await runCharges();
    expect(r.schools).toBe(1);
    expect(await Charge.collection.countDocuments({ schoolId: b.school._id })).toBe(4);
    expect(await Charge.collection.countDocuments({ schoolId: a.school._id })).toBe(5);
    await School.updateOne({ _id: a.school._id }, { isActive: false });
    expect((await runCharges()).schools).toBe(0);
  });

  it('midMonthRule integratsiyasi: o‘rtada kelgan o‘quvchi prorata bilan hisoblanadi', async () => {
    at('2026-09-25');
    const w = await financeWorld('a');
    await setFinance(w.school.id, { midMonthRule: { arriveMode: 'prorata' } });
    const c = await makeActiveContract(w.tokens.admin, w, { startDate: '2026-09-20' });
    expect(c.charged).toEqual(['2026-09']);
    const ch = await Charge.findOne();
    expect(ch?.factor).toMatchObject({ num: 11, den: 30 });
    expect(ch?.gross).toBe(366_700);
    expect((await StudentBalance.collection.findOne({}))?.balance).toBe(366_700);
  });

  it('gross=0 bo‘lsa Charge marker yoziladi, jurnal yozuvsiz', async () => {
    at('2026-09-25');
    const w = await financeWorld('a');
    await setFinance(w.school.id, { midMonthRule: { arriveMode: 'none' } });
    const c = await makeActiveContract(w.tokens.admin, w, { startDate: '2026-09-20' });
    expect(c.charged).toEqual(['2026-09']);
    expect((await Charge.findOne())?.gross).toBe(0);
    expect(await LedgerEntry.collection.countDocuments({})).toBe(0);
    at('2026-10-02');
    expect((await runCharges()).charged).toBe(1);
  });
});

describe('endpoint: contracts create/activate', () => {
  it('shartnoma raqami ketma-ket, nusxa summa, tarifdan', async () => {
    at('2026-12-15');
    const w = await financeWorld('a');
    const api = fin(w.tokens.admin);
    const plan = await api.post('/fee-plans', {
      academicYearId: w.year.id,
      name: '5-sinf',
      monthlyAmount: 900_000,
      gradeLevels: [5],
    });
    expect(plan.status).toBe(201);
    const mk = (i: number) => ({
      studentId: w.students[i]!.id,
      academicYearId: w.year.id,
      feePlanId: plan.body.data.id,
      startDate: '2026-12-01',
    });
    const c1 = await api.post('/contracts', mk(0));
    const c2 = await api.post('/contracts', mk(1));
    expect(c1.body.data.number).toBe('2026-0001');
    expect(c2.body.data.number).toBe('2026-0002');
    expect(c1.body.data.monthlyAmount).toBe(900_000);
    expect(c1.body.data.status).toBe('draft');
    await api.patch(`/fee-plans/${plan.body.data.id}`, { monthlyAmount: 1_100_000 });
    const got = await api.get(`/contracts/${c1.body.data.id}`);
    expect(got.body.data.monthlyAmount).toBe(900_000);
    const base = { studentId: w.students[0]!.id, academicYearId: w.year.id, monthlyAmount: 1000 };
    expect((await api.post('/contracts', { ...base, startDate: '2026-08-01' })).status).toBe(400);
    expect(
      (await api.post('/contracts', { ...base, monthlyAmount: 1000.5, startDate: '2026-12-01' }))
        .status,
    ).toBe(400);
  });

  it('bitta o‘quvchida bir yilda bitta faol shartnoma (409)', async () => {
    at('2026-12-15');
    const w = await financeWorld('a');
    await makeActiveContract(w.tokens.admin, w, { startDate: '2026-12-01' });
    const again = await fin(w.tokens.admin).post('/contracts', {
      studentId: w.students[0]!.id,
      academicYearId: w.year.id,
      monthlyAmount: 1000,
      startDate: '2026-12-01',
    });
    expect(again.status).toBe(409);
  });

  it('o‘tgan oy start: finance.approve kerak; javobda nechta o‘tgan oy hisoblanishi ko‘rsatiladi', async () => {
    at('2026-12-15');
    const w = await financeWorld('a');
    const mgr = await makeUser({
      username: 'mgr',
      role: 'school_admin',
      schoolId: w.school.id,
      permissions: ['finance.manage'],
    });
    const mt = (await login(mgr.username)).token;
    const body = (i: number, startDate: string) => ({
      studentId: w.students[i]!.id,
      academicYearId: w.year.id,
      monthlyAmount: 1000,
      startDate,
    });
    expect((await fin(mt).post('/contracts', body(0, '2026-09-01'))).status).toBe(403);
    const okc = await fin(w.tokens.admin).post('/contracts', body(0, '2026-09-01'));
    expect(okc.status).toBe(201);
    expect(okc.body.data.pastMonthsToCharge).toBe(3);
    expect((await fin(mt).post(`/contracts/${okc.body.data.id}/activate`)).status).toBe(403);
    const future = await fin(mt).post('/contracts', body(1, '2026-12-10'));
    expect(future.status).toBe(201);
    expect(future.body.data.pastMonthsToCharge).toBe(0);
  });
});

describe('terminate', () => {
  it('shartnoma tugatilgach keyingi oylar hisoblanmaydi', async () => {
    at('2026-10-10');
    const w = await financeWorld('a');
    const c = await makeActiveContract(w.tokens.admin, w);
    expect(c.charged).toEqual(['2026-09', '2026-10']);
    const t = await fin(w.tokens.admin).post(`/contracts/${c.id}/terminate`, {
      endDate: '2026-10-31',
      reason: "Boshqa maktabga o'tdi",
    });
    expect(t.status).toBe(200);
    expect(t.body.data.status).toBe('terminated');
    expect(t.body.data.needsRecalc).toBe(false);
    at('2027-02-10');
    const r = await runCharges();
    expect(r.charged).toBe(0);
    expect(await Charge.collection.countDocuments({})).toBe(2);
    const again = await fin(w.tokens.admin).post(`/contracts/${c.id}/terminate`, {
      endDate: '2026-10-31',
      reason: 'qayta',
    });
    expect(again.status).toBe(409);
  });

  it('o‘tgan hisoblangan oylarga ta‘sir qilsa needsRecalc, qayta hisob adjustment bilan tuzatadi', async () => {
    at('2026-11-20');
    const w = await financeWorld('a');
    const c = await makeActiveContract(w.tokens.admin, w);
    expect(c.charged).toHaveLength(3);
    const t = await fin(w.tokens.admin).post(`/contracts/${c.id}/terminate`, {
      endDate: '2026-10-31',
      reason: 'Ketdi',
    });
    expect(t.body.data.needsRecalc).toBe(true);
    const pre = await fin(w.tokens.admin).get(`/contracts/${c.id}/recalc`);
    expect(pre.body.data.total).toBe(-1_000_000);
    const conf = await fin(w.tokens.admin).post(`/contracts/${c.id}/recalc/confirm`, {
      idempotencyKey: 'terminate-fix-1',
      expectedTotal: -1_000_000,
    });
    expect(conf.status).toBe(200);
    expect((await StudentBalance.collection.findOne({}))?.balance).toBe(2_000_000);
  });

  it('tugash sanasi boshlanishdan oldin bo‘lsa 400', async () => {
    at('2026-10-10');
    const w = await financeWorld('a');
    const c = await makeActiveContract(w.tokens.admin, w, { startDate: '2026-10-01' });
    const bad = await fin(w.tokens.admin).post(`/contracts/${c.id}/terminate`, {
      endDate: '2026-09-30',
      reason: 'xato sana',
    });
    expect(bad.status).toBe(400);
  });
});

describe('amendment, chegirma va qayta hisob (preview/confirm)', () => {
  async function setup() {
    at('2026-12-15');
    const w = await financeWorld('a');
    const c = await makeActiveContract(w.tokens.admin, w);
    const root = await superToken();
    return { w, c, root };
  }

  it('amendment: kelajak oy yangi summa bilan, o‘tgan oylar uchun needsRecalc; confirm -> adjustment', async () => {
    const { w, c } = await setup();
    const api = fin(w.tokens.admin);
    const am = await api.post(`/contracts/${c.id}/amendments`, {
      effectiveFrom: '2026-11',
      monthlyAmount: 1_100_000,
      reason: 'Narx oshdi',
    });
    expect(am.status).toBe(201);
    expect(am.body.data.number).toBe(1);
    expect(am.body.data.needsRecalc).toBe(true);
    const pre = await api.get(`/contracts/${c.id}/recalc`);
    expect(pre.body.data.rows.filter((r: { delta: number }) => r.delta !== 0)).toEqual([
      { period: '2026-11', currentNet: 1_000_000, newNet: 1_100_000, delta: 100_000 },
      { period: '2026-12', currentNet: 1_000_000, newNet: 1_100_000, delta: 100_000 },
    ]);
    expect(pre.body.data.total).toBe(200_000);
    expect(pre.body.data.months).toBe(2);
    const bad = await api.post(`/contracts/${c.id}/recalc/confirm`, {
      idempotencyKey: 'recalc-key-1',
      expectedTotal: 150_000,
    });
    expect(bad.status).toBe(409);
    expect(await LedgerEntry.collection.countDocuments({ type: 'adjustment' })).toBe(0);
    const good = await api.post(`/contracts/${c.id}/recalc/confirm`, {
      idempotencyKey: 'recalc-key-1',
      expectedTotal: 200_000,
    });
    expect(good.status).toBe(200);
    expect(good.body.data.applied).toBe(true);
    expect(good.body.data.entries).toHaveLength(2);
    expect((await StudentBalance.collection.findOne({}))?.balance).toBe(4_200_000);
    const dup = await api.post(`/contracts/${c.id}/recalc/confirm`, {
      idempotencyKey: 'recalc-key-1',
      expectedTotal: 200_000,
    });
    expect(dup.status).toBe(200);
    expect(dup.body.data.idempotent).toBe(true);
    expect(await LedgerEntry.collection.countDocuments({ type: 'adjustment' })).toBe(2);
    expect((await api.get(`/contracts/${c.id}/recalc`)).body.data.total).toBe(0);
    at('2027-01-05');
    await runCharges();
    expect((await Charge.findOne({ period: '2027-01' }))?.gross).toBe(1_100_000);
    const am2 = await api.post(`/contracts/${c.id}/amendments`, {
      effectiveFrom: '2027-02',
      monthlyAmount: 1_000_000,
      reason: 'Qaytdi',
    });
    expect(am2.body.data.number).toBe(2);
  });

  it('amendment shartnoma boshlanishidan oldingi oyga bo‘lmaydi (400)', async () => {
    const { w, c } = await setup();
    const r = await fin(w.tokens.admin).post(`/contracts/${c.id}/amendments`, {
      effectiveFrom: '2026-08',
      monthlyAmount: 5,
      reason: 'xato oy',
    });
    expect(r.status).toBe(400);
  });

  it('chegirma (faqat superadmin): kelajak oylarga qo‘llanadi, o‘tgan oy uchun needsRecalc', async () => {
    const { w, c, root } = await setup();
    const sa = fin(root, w.school.id);
    const d = await sa.post('/discounts', {
      contractId: c.id,
      percent: 50,
      periods: ['2026-12', '2027-01'],
      kind: 'achievement',
      reason: 'Chorak imtihoni natijasi',
    });
    expect(d.status).toBe(201);
    expect(d.body.data.status).toBe('active');
    expect(d.body.data.needsRecalc).toBe(true);
    expect((await fin(w.tokens.admin).get(`/contracts/${c.id}/recalc`)).body.data.total).toBe(
      -500_000,
    );
    const rv = await sa.post(`/discounts/${d.body.data.id}/revoke`, { reason: 'Xato kiritilgan' });
    expect(rv.status).toBe(200);
    expect(rv.body.data.status).toBe('revoked');
    expect(rv.body.data.needsRecalc).toBe(false);
    expect((await fin(w.tokens.admin).get(`/contracts/${c.id}/recalc`)).body.data.total).toBe(0);
    expect(
      (await sa.post(`/discounts/${d.body.data.id}/revoke`, { reason: 'Yana bekor' })).status,
    ).toBe(409);
    await sa.post('/discounts', {
      contractId: c.id,
      percent: 25,
      periods: ['2027-01'],
      kind: 'sibling',
      reason: 'Aka-uka',
    });
    at('2027-01-05');
    await runCharges();
    const ch = await Charge.findOne({ period: '2027-01' });
    expect(ch?.discountPercent).toBe(25);
    expect(ch?.discount).toBe(250_000);
    expect(ch?.net).toBe(750_000);
    expect(await LedgerEntry.collection.countDocuments({ type: 'discount' })).toBe(1);
    expect(ch?.ledgerEntryIds).toHaveLength(2);
  });

  it('chegirma validatsiyasi: foiz, oylar, sabab', async () => {
    const { w, c, root } = await setup();
    const sa = fin(root, w.school.id);
    const base = {
      contractId: c.id,
      percent: 10,
      periods: ['2027-01'],
      kind: 'sibling',
      reason: 'Aka-uka',
    };
    const thirteen = Array.from(
      { length: 13 },
      (_, i) => `${2026 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`,
    );
    for (const bad of [
      { percent: 0 },
      { percent: 101 },
      { percent: 12.345 },
      { periods: [] },
      { periods: ['2027-01', '2027-01'] },
      { periods: ['2027-13'] },
      { periods: ['2027-1'] },
      { periods: thirteen },
      { kind: 'boshqa' },
      { reason: '' },
    ]) {
      expect((await sa.post('/discounts', { ...base, ...bad })).status, JSON.stringify(bad)).toBe(
        400,
      );
    }
    expect((await sa.post('/discounts', { ...base, percent: 12.5 })).status).toBe(201);
    expect(
      (await sa.post('/discounts', { ...base, percent: 100, periods: ['2027-01', '2027-02'] }))
        .status,
    ).toBe(201);
  });

  it('chegaradan katta qayta hisob: maktab admini 403, superadmin o‘tadi', async () => {
    const { w, c, root } = await setup();
    await setFinance(w.school.id, { twoPersonThreshold: 150_000 });
    await fin(w.tokens.admin).post(`/contracts/${c.id}/amendments`, {
      effectiveFrom: '2026-11',
      monthlyAmount: 1_100_000,
      reason: 'Narx',
    });
    const pre = await fin(w.tokens.admin).get(`/contracts/${c.id}/recalc`);
    expect(pre.body.data.requiresSuperadmin).toBe(true);
    const denied = await fin(w.tokens.admin).post(`/contracts/${c.id}/recalc/confirm`, {
      idempotencyKey: 'big-recalc-1',
      expectedTotal: 200_000,
    });
    expect(denied.status).toBe(403);
    expect(await LedgerEntry.collection.countDocuments({ type: 'adjustment' })).toBe(0);
    const okr = await fin(root, w.school.id).post(`/contracts/${c.id}/recalc/confirm`, {
      idempotencyKey: 'big-recalc-1',
      expectedTotal: 200_000,
    });
    expect(okr.status).toBe(200);
    expect((await LedgerEntry.collection.findOne({ type: 'adjustment' }))?.actorRole).toBe(
      'superadmin',
    );
  });

  it('chegaraga teng qayta hisobni maktab admini ham tasdiqlaydi', async () => {
    const { w, c } = await setup();
    await setFinance(w.school.id, { twoPersonThreshold: 200_000 });
    await fin(w.tokens.admin).post(`/contracts/${c.id}/amendments`, {
      effectiveFrom: '2026-11',
      monthlyAmount: 1_100_000,
      reason: 'Narx',
    });
    const r = await fin(w.tokens.admin).post(`/contracts/${c.id}/recalc/confirm`, {
      idempotencyKey: 'eq-recalc-1',
      expectedTotal: 200_000,
    });
    expect(r.status).toBe(200);
  });

  it('parallel confirm (bir xil kalit): adjustment bir marta yoziladi', async () => {
    const { w, c } = await setup();
    await fin(w.tokens.admin).post(`/contracts/${c.id}/amendments`, {
      effectiveFrom: '2026-12',
      monthlyAmount: 1_300_000,
      reason: 'Narx',
    });
    const res = await Promise.all(
      Array.from({ length: 5 }, () =>
        fin(w.tokens.admin).post(`/contracts/${c.id}/recalc/confirm`, {
          idempotencyKey: 'parallel-key-1',
          expectedTotal: 300_000,
        }),
      ),
    );
    // Bir xil kalit: bittasi qo'llaydi, qolganlari xuddi shu natijani qaytaradi (hammasi 200, bir xil yozuv)
    for (const r of res) expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(res.filter((r) => r.body.data.applied)).toHaveLength(1);
    expect(new Set(res.map((r) => r.body.data.entries[0].id)).size).toBe(1);
    expect(await LedgerEntry.collection.countDocuments({ type: 'adjustment' })).toBe(1);
    expect((await StudentBalance.collection.findOne({}))?.balance).toBe(4_300_000);
  });
});

describe('replica set yo‘q holati', () => {
  it('yozuvchi endpointlar 503, o‘qish ishlaydi, cron o‘tkazib yuboradi', async () => {
    at('2026-12-15');
    const w = await financeWorld('a');
    const c = await makeActiveContract(w.tokens.admin, w);
    vi.spyOn(financeRuntime, 'hasReplicaSet').mockResolvedValue(false);
    const api = fin(w.tokens.admin);
    const w1 = await api.post('/contracts', {
      studentId: w.students[1]!.id,
      academicYearId: w.year.id,
      monthlyAmount: 1000,
      startDate: '2026-12-01',
    });
    expect(w1.status).toBe(503);
    expect(w1.body.error.message).toBe('Moliya uchun MongoDB replica set kerak');
    expect((await api.post('/charges/run', {})).status).toBe(503);
    expect(
      (await api.post('/fee-plans', { academicYearId: w.year.id, name: 'x', monthlyAmount: 5 }))
        .status,
    ).toBe(503);
    expect(
      (
        await api.post(`/contracts/${c.id}/recalc/confirm`, {
          idempotencyKey: 'no-replica-1',
          expectedTotal: 0,
        })
      ).status,
    ).toBe(503);
    expect((await api.get('/contracts')).status).toBe(200);
    expect((await api.get(`/students/${w.students[0]!.id}/balance`)).status).toBe(200);
    at('2027-01-05');
    const r = await chargesService.runCharges();
    expect(r.skipped).toBe('no_replica_set');
    expect(await Charge.collection.countDocuments({})).toBe(4);
  });
});

describe('qo‘lda hisoblash endpointi', () => {
  it('POST /charges/run catch-up qiladi; kelajak oyi 400', async () => {
    at('2026-12-15');
    const w = await financeWorld('a');
    await Contract.create({
      schoolId: w.school.id,
      studentId: w.students[0]!.id,
      academicYearId: w.year.id,
      number: '2026-0001',
      monthlyAmount: 1_000_000,
      startDate: '2026-09-01',
      startPeriod: '2026-09',
      status: 'active',
    });
    const api = fin(w.tokens.admin);
    expect((await api.post('/charges/run', { period: '2027-03' })).status).toBe(400);
    const r = await api.post('/charges/run', { period: '2026-10' });
    expect(r.status).toBe(200);
    expect(r.body.data.charged).toBe(2);
    expect((await api.post('/charges/run', {})).body.data.charged).toBe(2);
    expect((await api.post('/charges/run', {})).body.data.charged).toBe(0);
  });
});

describe('mustaqil ko‘rik tuzatishlari', () => {
  const adj = () => LedgerEntry.collection.countDocuments({ type: 'adjustment' });

  async function amended() {
    at('2026-12-15');
    const w = await financeWorld('a');
    const c = await makeActiveContract(w.tokens.admin, w);
    return { w, c, root: await superToken() };
  }

  it('[1] parallel recalc/confirm HAR XIL kalit bilan: farq bir marta qo‘llanadi, qolganlari 409', async () => {
    const { w, c } = await amended();
    await fin(w.tokens.admin).post(`/contracts/${c.id}/amendments`, {
      effectiveFrom: '2026-12',
      monthlyAmount: 1_300_000,
      reason: 'Narx',
    });
    const res = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        fin(w.tokens.admin).post(`/contracts/${c.id}/recalc/confirm`, {
          idempotencyKey: `different-key-${i}`,
          expectedTotal: 300_000,
        }),
      ),
    );
    expect(res.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of res.filter((x) => x.status !== 200))
      expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(await adj()).toBe(1);
    expect((await StudentBalance.collection.findOne({}))?.balance).toBe(4_300_000);
  });

  it('[5] recalc confirm: eski kalit + boshqa expectedTotal -> 409', async () => {
    const { w, c } = await amended();
    const api = fin(w.tokens.admin);
    await api.post(`/contracts/${c.id}/amendments`, {
      effectiveFrom: '2026-12',
      monthlyAmount: 1_300_000,
      reason: 'Narx',
    });
    const body = { idempotencyKey: 'same-key-0001', expectedTotal: 300_000 };
    expect((await api.post(`/contracts/${c.id}/recalc/confirm`, body)).status).toBe(200);
    expect((await api.post(`/contracts/${c.id}/recalc/confirm`, body)).status).toBe(200);
    const other = await api.post(`/contracts/${c.id}/recalc/confirm`, {
      ...body,
      expectedTotal: 0,
    });
    expect(other.status).toBe(409);
    expect(await adj()).toBe(1);
  });

  it('[2] kelajak endDate li tugatilgan shartnoma bilan kesishuvchi yangi shartnoma 409; kesishmaydigani 201', async () => {
    const { w, c } = await amended();
    const api = fin(w.tokens.admin);
    expect(
      (
        await api.post(`/contracts/${c.id}/terminate`, {
          endDate: '2027-02-28',
          reason: 'Kelajakda ketadi',
        })
      ).status,
    ).toBe(200);
    const mk = (startDate: string) => ({
      studentId: w.students[0]!.id,
      academicYearId: w.year.id,
      monthlyAmount: 1_000_000,
      startDate,
    });
    expect((await api.post('/contracts', mk('2027-01-01'))).status).toBe(409);
    expect((await api.post('/contracts', mk('2027-02-01'))).status).toBe(409);
    const ok = await api.post('/contracts', mk('2027-03-01'));
    expect(ok.status).toBe(201);
    expect((await api.post(`/contracts/${ok.body.data.id}/activate`)).status).toBe(200);
  });

  it('[2] hisoblash darajasida: boshqa shartnomada netto>0 Charge bor oy o‘tkazib yuboriladi', async () => {
    const { w, c } = await amended(); // 09..12 hisoblangan
    await fin(w.tokens.admin).post(`/contracts/${c.id}/terminate`, {
      endDate: '2027-03-31',
      reason: 'Kelajakda',
    });
    await Contract.create({
      schoolId: w.school.id,
      studentId: w.students[0]!.id,
      academicYearId: w.year.id,
      number: '2026-0099',
      monthlyAmount: 1_000_000,
      startDate: '2026-11-01',
      startPeriod: '2026-11',
      status: 'active',
    });
    const r = await runCharges();
    expect(r.charged).toBe(0);
    expect(await Charge.collection.countDocuments({})).toBe(4);
    expect((await StudentBalance.collection.findOne({}))?.balance).toBe(4_000_000);
  });

  it('[3] qayta hisob Charge snapshot bilan: rounding/midMonthRule/billableMonths o‘zgarishi needsRecalc=false', async () => {
    at('2026-09-25');
    const w = await financeWorld('a');
    await setFinance(w.school.id, { midMonthRule: { arriveMode: 'prorata' } });
    const c = await makeActiveContract(w.tokens.admin, w, { startDate: '2026-09-20' });
    const root = await superToken();
    await fin(root, w.school.id).post('/discounts', {
      contractId: c.id,
      percent: 33.33,
      periods: ['2026-09'],
      kind: 'other',
      reason: 'Sinov chegirmasi',
    });
    // chegirma charge'dan KEYIN qo'shilgani uchun farq bor; uni tasdiqlab nolga keltiramiz
    const pre = await fin(w.tokens.admin).get(`/contracts/${c.id}/recalc`);
    expect(pre.body.data.total).not.toBe(0);
    await setFinance(w.school.id, {
      midMonthRule: { arriveMode: 'none' },
      rounding: { step: 1000, mode: 'ceil' },
      billableMonths: [10, 11],
      twoPersonThreshold: 5_000_000,
    });
    // yaxlitlash sozlamasi o'zgargan, lekin hisob Charge snapshot'i (100, floor) bilan
    const rows = (await fin(w.tokens.admin).get(`/contracts/${c.id}/recalc`)).body.data;
    expect(rows.rows[0].newNet).toBe(366_700 - Math.floor((366_700 * 3333) / 10000 / 100) * 100);
    const ok = await fin(w.tokens.admin).post(`/contracts/${c.id}/recalc/confirm`, {
      idempotencyKey: 'snapshot-fix-1',
      expectedTotal: rows.total,
    });
    expect(ok.status).toBe(200);
    expect((await fin(w.tokens.admin).get(`/contracts/${c.id}/recalc`)).body.data.total).toBe(0);
    // sozlamani yana o'zgartirish needsRecalc'ni qo'zg'atmaydi
    await setFinance(w.school.id, { rounding: { step: 500, mode: 'round' }, billableMonths: [1] });
    const again = await fin(w.tokens.admin).post(`/contracts/${c.id}/amendments`, {
      effectiveFrom: '2026-10',
      monthlyAmount: 1_000_000,
      reason: 'Narx o‘zgarmadi',
    });
    expect(again.body.data.needsRecalc).toBe(false);
  });

  it('[4] chegara Σ|farq| bo‘yicha: +1.5M va -1.5M (jami 0) maktab adminiga 403, superadminga ruxsat', async () => {
    at('2026-12-15');
    const w = await financeWorld('a');
    const c = await makeActiveContract(w.tokens.admin, w, { monthlyAmount: 3_000_000 });
    const root = await superToken();
    await fin(w.tokens.admin).post(`/contracts/${c.id}/amendments`, {
      effectiveFrom: '2026-12',
      monthlyAmount: 4_500_000,
      reason: 'Narx oshdi',
    });
    await fin(root, w.school.id).post('/discounts', {
      contractId: c.id,
      percent: 50,
      periods: ['2026-10'],
      kind: 'achievement',
      reason: 'Chorak natijasi',
    });
    const pre = (await fin(w.tokens.admin).get(`/contracts/${c.id}/recalc`)).body.data;
    expect(pre.total).toBe(0);
    expect(pre.absTotal).toBe(3_000_000);
    expect(pre.requiresSuperadmin).toBe(true);
    const body = { idempotencyKey: 'abs-total-1', expectedTotal: 0 };
    expect((await fin(w.tokens.admin).post(`/contracts/${c.id}/recalc/confirm`, body)).status).toBe(
      403,
    );
    expect(await adj()).toBe(0);
    expect(
      (await fin(root, w.school.id).post(`/contracts/${c.id}/recalc/confirm`, body)).status,
    ).toBe(200);
    expect(await adj()).toBe(2);
  });

  it('[6] chegirma yaratish va hisoblash poygasi: Charge chegirmani hisobga oladi yoki needsRecalc=true', async () => {
    const { w, c, root } = await amended();
    at('2027-01-05');
    const [d] = await Promise.all([
      fin(root, w.school.id).post('/discounts', {
        contractId: c.id,
        percent: 25,
        periods: ['2027-01'],
        kind: 'sibling',
        reason: 'Aka-uka',
      }),
      runCharges(),
    ]);
    expect(d.status).toBe(201);
    await runCharges();
    const ch = await Charge.findOne({ period: '2027-01' });
    expect(ch).toBeTruthy();
    const pre = (await fin(w.tokens.admin).get(`/contracts/${c.id}/recalc`)).body.data;
    expect(ch!.discountPercent === 25 || pre.total !== 0).toBe(true);
    if (ch!.discountPercent === 25) expect(pre.total).toBe(0);
    else expect(pre.total).toBe(-250_000);
  });

  it('[7] tugatilgan shartnomaning hisoblanmagan oylari keyinroq ham catch-up qilinadi', async () => {
    at('2027-02-10');
    const w = await financeWorld('a');
    await Contract.create({
      schoolId: w.school.id,
      studentId: w.students[0]!.id,
      academicYearId: w.year.id,
      number: '2026-0001',
      monthlyAmount: 1_000_000,
      startDate: '2026-09-01',
      endDate: '2026-11-30',
      startPeriod: '2026-09',
      endPeriod: '2026-11',
      status: 'terminated',
    });
    const r = await runCharges();
    expect(r.charged).toBe(3);
    expect((await runCharges()).charged).toBe(0);
  });

  it('[9] chargeContract begona maktab konteksti bilan hech narsa qilmaydi', async () => {
    at('2026-12-15');
    const a = await financeWorld('a');
    const b = await financeWorld('b');
    const created = await Contract.create({
      schoolId: a.school.id,
      studentId: a.students[0]!.id,
      academicYearId: a.year.id,
      number: '2026-0001',
      monthlyAmount: 1_000_000,
      startDate: '2026-09-01',
      startPeriod: '2026-09',
      status: 'active',
    });
    expect((await chargeContract(created.id, '2026-12', systemCtx(b.school.id))).charged).toEqual(
      [],
    );
    expect(await Charge.collection.countDocuments({})).toBe(0);
  });

  it('[11] nofaol tarif 400; chegirma oylari shartnoma/yil/billableMonths ichida bo‘lishi shart', async () => {
    const { w, c, root } = await amended();
    const api = fin(w.tokens.admin);
    const plan = await api.post('/fee-plans', {
      academicYearId: w.year.id,
      name: 'Eski',
      monthlyAmount: 5000,
    });
    await api.patch(`/fee-plans/${plan.body.data.id}`, { isActive: false });
    const inactive = await api.post('/contracts', {
      studentId: w.students[1]!.id,
      academicYearId: w.year.id,
      feePlanId: plan.body.data.id,
      startDate: '2026-12-01',
    });
    expect(inactive.status).toBe(400);
    const sa = fin(root, w.school.id);
    const d = (periods: string[]) =>
      sa.post('/discounts', {
        contractId: c.id,
        percent: 10,
        periods,
        kind: 'other',
        reason: 'Sinov',
      });
    expect((await d(['2026-08'])).status).toBe(400); // shartnomadan oldin
    expect((await d(['2027-07'])).status).toBe(400); // yil oxiridan keyin
    expect((await d(['2027-06'])).status).toBe(400); // hisoblanmaydigan oy (iyun)
    expect((await d(['2027-01', '2027-07'])).status).toBe(400);
    expect((await d(['2027-01', '2027-02'])).status).toBe(201);
  });

  it('[12] amendment effectiveFrom o‘quv yili oxiridan keyin 400', async () => {
    const { w, c } = await amended();
    const api = fin(w.tokens.admin);
    const body = (effectiveFrom: string) => ({
      effectiveFrom,
      monthlyAmount: 1_100_000,
      reason: 'Narx',
    });
    expect((await api.post(`/contracts/${c.id}/amendments`, body('2027-07'))).status).toBe(400);
    expect((await api.post(`/contracts/${c.id}/amendments`, body('2027-05'))).status).toBe(201);
  });

  it('[13] qoralamani bekor qilish (cancelled); faol/bekor qilinganni qayta bekor qilib bo‘lmaydi', async () => {
    at('2026-12-15');
    const w = await financeWorld('a');
    const api = fin(w.tokens.admin);
    const draft = await api.post('/contracts', {
      studentId: w.students[0]!.id,
      academicYearId: w.year.id,
      monthlyAmount: 1000,
      startDate: '2026-12-01',
    });
    const cancelled = await api.post(`/contracts/${draft.body.data.id}/cancel`, {
      reason: 'Xato kiritilgan',
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.status).toBe('cancelled');
    expect(
      (await api.post(`/contracts/${draft.body.data.id}/cancel`, { reason: 'Yana' })).status,
    ).toBe(409);
    expect((await api.post(`/contracts/${draft.body.data.id}/activate`)).status).toBe(409);
    const active = await makeActiveContract(w.tokens.admin, w, { startDate: '2026-12-01' });
    expect(
      (await api.post(`/contracts/${active.id}/cancel`, { reason: 'Faol shartnoma' })).status,
    ).toBe(409);
    expect(await Charge.collection.countDocuments({})).toBe(1);
  });

  it('[13] o‘chirilgan (isDeleted) o‘quvchi shartnomasi hisoblanmaydi', async () => {
    at('2026-10-10');
    const w = await financeWorld('a');
    await makeActiveContract(w.tokens.admin, w);
    await Student.updateOne({ _id: w.students[0]!._id }, { isDeleted: true });
    at('2026-12-05');
    const r = await runCharges();
    expect(r.charged).toBe(0);
    expect(await Charge.collection.countDocuments({})).toBe(2);
  });
});

describe('qayta ko‘rik: kichik tuzatishlar', () => {
  const baseContract = (
    w: Awaited<ReturnType<typeof financeWorld>>,
    over: Record<string, unknown> = {},
  ) => ({
    schoolId: w.school.id,
    studentId: w.students[0]!.id,
    academicYearId: w.year.id,
    number: '2026-0001',
    monthlyAmount: 1_000_000,
    startDate: '2026-09-01',
    startPeriod: '2026-09',
    status: 'active' as 'active' | 'terminated',
    ...over,
  });
  const marker = (
    w: Awaited<ReturnType<typeof financeWorld>>,
    contractId: string,
    period: string,
  ) => ({
    schoolId: w.school.id,
    contractId,
    studentId: w.students[0]!.id,
    period,
    base: 1_000_000,
    factor: { num: 0, den: 1 },
    gross: 0,
    discountPercent: 0,
    discount: 0,
    net: 0,
  });

  it('[1] terminate: mavjud endDate dan keyingi sana 400, oldingisi 200', async () => {
    at('2026-10-10');
    const w = await financeWorld('a');
    const c = await makeActiveContract(w.tokens.admin, w, { endDate: '2026-12-31' });
    const api = fin(w.tokens.admin);
    expect(
      (
        await api.post(`/contracts/${c.id}/terminate`, {
          endDate: '2027-02-28',
          reason: 'Uzaytirish',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api.post(`/contracts/${c.id}/terminate`, {
          endDate: '2026-08-31',
          reason: 'Boshlanishdan oldin',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api.post(`/contracts/${c.id}/terminate`, {
          endDate: '2026-11-30',
          reason: 'Erta ketadi',
        })
      ).status,
    ).toBe(200);
  });

  it('[2] cron: son teng bo‘lsa ham yetishmagan oy ro‘yxat bo‘yicha topiladi', async () => {
    at('2026-12-15');
    const w = await financeWorld('a');
    const c = await Contract.create(baseContract(w));
    // 4 ta Charge bor (soni kutilgan 4 ga teng, oxirgisi ham 2026-12), lekin 2026-11 yo'q; 2026-08 ortiqcha
    for (const p of ['2026-08', '2026-09', '2026-10', '2026-12'])
      await Charge.create(marker(w, c.id, p));
    const r = await runCharges();
    expect(r.charged).toBe(1);
    expect(await Charge.exists({ contractId: c._id, period: '2026-11' })).toBeTruthy();
  });

  it('[4] boshqa shartnomada net=0 Charge ham to‘siq (mavjudlik bo‘yicha)', async () => {
    at('2026-11-15');
    const w = await financeWorld('a');
    const a = await Contract.create(
      baseContract(w, { status: 'terminated', endDate: '2027-03-31', endPeriod: '2027-03' }),
    );
    await Charge.create(marker(w, a.id, '2026-11'));
    const b = await Contract.create(
      baseContract(w, { number: '2026-0002', startDate: '2026-11-01', startPeriod: '2026-11' }),
    );
    await runCharges();
    // A ning o'z oylari (09, 10) hisoblanadi, lekin B 2026-11 ni A (net=0 marker) bilan band deb o'tkazadi
    expect(await Charge.collection.countDocuments({ contractId: b._id })).toBe(0);
  });

  it('[3] parallel terminate va chegirma/kelishuv: javob DB bilan mos, tugatilgan shartnomaga yozuv qolmaydi', async () => {
    at('2026-12-15');
    const w = await financeWorld('a', { students: 6 });
    const root = await superToken();
    for (let i = 0; i < 6; i++) {
      const c = await makeActiveContract(w.tokens.admin, w, {}, undefined, i);
      const kind = i % 2 === 0;
      const [t, x] = await Promise.all([
        fin(w.tokens.admin).post(`/contracts/${c.id}/terminate`, {
          endDate: '2026-12-31',
          reason: 'Parallel',
        }),
        kind
          ? fin(root, w.school.id).post('/discounts', {
              contractId: c.id,
              percent: 10,
              periods: ['2027-01'],
              kind: 'other',
              reason: 'Parallel',
            })
          : fin(w.tokens.admin).post(`/contracts/${c.id}/amendments`, {
              effectiveFrom: '2027-01',
              monthlyAmount: 5,
              reason: 'Parallel',
            }),
      ]);
      expect(t.status).toBe(200);
      expect([201, 409]).toContain(x.status);
      const count = kind
        ? await Discount.countDocuments({ contractId: c.id })
        : await ContractAmendment.countDocuments({ contractId: c.id });
      expect(count, `${i}`).toBe(x.status === 201 ? 1 : 0);
    }
  });
});
