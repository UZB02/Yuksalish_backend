import { Types } from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { CashDay } from '../src/models/CashDay';
import { systemCtx } from '../src/modules/finance/finance.runtime';
import { ledgerService } from '../src/modules/finance/ledger.service';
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
afterEach(async () => {
  await assertFinanceInvariants();
});

type W = Awaited<ReturnType<typeof financeWorld>>;

/** A (2 o'quvchi, 1 shartnoma), B (2 o'quvchi, 1 shartnoma), C (moliya o'chiq, qo'lda bitta charge) */
async function world() {
  at('2026-09-05T07:00:00Z');
  const a = await financeWorld('a', { students: 2 });
  const b = await financeWorld('b', { students: 2 });
  const c = await financeWorld('c', { students: 1, enabled: false });
  await makeActiveContract(a.tokens.admin, a);
  await makeActiveContract(b.tokens.admin, b, { monthlyAmount: 2_000_000 });
  at('2026-12-15T07:00:00Z');
  for (const w of [a, b])
    expect((await fin(w.tokens.admin).post('/charges/run', {})).status).toBe(200);
  await ledgerService.post(
    [
      {
        studentId: c.students[0]!.id,
        type: 'charge',
        amount: 500_000,
        period: '2026-12',
        idempotencyKey: 'c-charge',
      },
    ],
    systemCtx(c.school.id),
  );
  const root = await superToken();
  return { a, b, c, root };
}

const pay = async (
  w: W,
  studentIdx: number,
  amount: number,
  method = 'cash',
  token = w.tokens.admin,
) => {
  const r = await fin(token).post(
    '/payments',
    payBody(w.students[studentIdx]!.id, amount, { method }),
  );
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data.id as string;
};
const net = (root: string, q = '', schoolId?: string) => fin(root, schoolId).get(`/network${q}`);

describe('GET /finance/network: kirish', () => {
  it('superadmin X-School-Id siz ham, bilan ham barcha maktablarni oladi; boshqalar yopiq', async () => {
    const { a, root } = await world();
    const r1 = await net(root);
    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    expect(r1.body.data.schools.map((s: { name: string }) => s.name)).toHaveLength(3);
    const r2 = await net(root, '', a.school.id);
    expect(r2.status).toBe(200);
    expect(r2.body.data.schools).toHaveLength(3);
    // to'liq ruxsatli school_admin, o'qituvchi, tokensiz
    expect((await net(a.tokens.admin)).status).toBe(403);
    expect((await net(a.tokens.admin, '', a.school.id)).status).toBe(403);
    expect((await net(a.tokens.teacher)).status).toBe(403);
    expect((await request(app).get('/api/v1/finance/network')).status).toBe(401);
    // yozuv endpointi yo'q
    const post = await request(app).post('/api/v1/finance/network').set(bearer(root)).send({});
    expect(post.status).toBe(404);
    expect(typeof r1.body.data.tookMs).toBe('number');
    expect(r1.body.data.generatedAt).toBeTruthy();
  });
});

describe('GET /finance/network: raqamlar', () => {
  it('har maktab overview va oylik hisobot bilan teng; totals yig‘indi; o‘chiq maktab ham bor', async () => {
    const { a, b, c, root } = await world();
    await pay(a, 0, 400_000);
    await pay(a, 1, 300_000, 'card_terminal');
    await pay(b, 0, 2_500_000, 'bank');
    const refundless = await net(root);
    const d = refundless.body.data;
    expect(d.period).toBe('2026-12');
    expect(d.from).toBe('2026-09');
    expect(d.to).toBe('2027-08');
    expect(d.months).toHaveLength(12);

    for (const w of [a, b]) {
      const row = d.schools.find((s: { schoolId: string }) => s.schoolId === w.school.id);
      const sa = fin(root, w.school.id);
      const ov = (await sa.get('/overview')).body.data;
      const mr = (await sa.get('/reports/monthly?from=2026-09&to=2027-08')).body.data;
      const m = mr.months.find((x: { period: string }) => x.period === '2026-12');
      expect(row.enabled).toBe(true);
      expect(row).toMatchObject({
        debt: ov.totals.debt,
        debtorsCount: ov.totals.debtorsCount,
        overdue: ov.totals.overdue,
        advance: ov.totals.advance,
        advanceCount: ov.totals.advanceCount,
        activeContracts: ov.totals.activeContracts,
        studentsCount: 2,
        charged: m.charged,
        discount: m.discount,
        adjustment: m.adjustment,
        accrualNet: m.accrualNet,
        collected: m.collected,
        refunds: m.refunds,
        netCollected: m.netCollected,
        byMethod: m.byMethod,
      });
      expect(row.accrualNet).toBeGreaterThan(0);
      const nm = d.months.find((x: { period: string }) => x.period === '2026-12');
      const cell = nm.bySchool.find((x: { schoolId: string }) => x.schoolId === w.school.id);
      expect(cell).toEqual({
        schoolId: w.school.id,
        charged: m.accrualNet,
        collected: m.netCollected,
      });
    }
    const rowA = d.schools.find((s: { schoolId: string }) => s.schoolId === a.school.id);
    expect(rowA.collected).toBe(700_000);
    expect(rowA.cashShare).toBe(57); // 400k / 700k
    expect(rowA.collectionRate).toBe(Math.round((700_000 / rowA.accrualNet) * 100));

    const rowC = d.schools.find((s: { schoolId: string }) => s.schoolId === c.school.id);
    expect(rowC).toMatchObject({
      enabled: false,
      accrualNet: 500_000,
      debt: 500_000,
      collected: 0,
    });
    expect(rowC.cashShare).toBeNull();
    expect(rowC.collectionRate).toBe(0);

    const sum = (k: string) =>
      d.schools.reduce((t: number, s: Record<string, number>) => t + s[k]!, 0);
    for (const k of [
      'accrualNet',
      'netCollected',
      'collected',
      'debt',
      'overdue',
      'advance',
      'studentsCount',
      'activeContracts',
    ])
      expect(d.totals[k], k).toBe(sum(k));
    expect(d.totals.cashShare).toBe(
      Math.round((d.totals.byMethod.cash / d.totals.collected) * 100),
    );
    const mTotal = d.months.reduce((t: number, x: { charged: number }) => t + x.charged, 0);
    expect(mTotal).toBe(
      d.months.reduce(
        (t: number, x: { bySchool: { charged: number }[] }) =>
          t + x.bySchool.reduce((u, y) => u + y.charged, 0),
        0,
      ),
    );
  });
});

describe('GET /finance/network: ogohlantirishlar', () => {
  it('to‘rt tur chiqadi; chegaradan kichik storno va eski voqealar chiqmaydi', async () => {
    const { a, root } = await world();
    const cashier2 = await makeStaff(a.school.id, 'kassir2', ['finance.cash', 'finance.view']);
    const sid = a.students[0]!.id;
    const aid = new Types.ObjectId(a.school.id);

    // eski (>7 kun) kassa farqi va eski katta storno
    at('2026-12-01T07:00:00Z');
    const oldPay = await pay(a, 0, 1_500_000);
    expect(
      (await fin(root, a.school.id).post(`/entries/${oldPay}/reverse`, { reason: 'eski storno' }))
        .status,
    ).toBe(200);
    await pay(a, 0, 100_000);
    expect(
      (await fin(a.tokens.admin).post('/cash-days/close', { countedCash: 90_000 })).status,
    ).toBe(200);

    // yangi: kassa farqi (12-14), katta + kichik storno (12-12)
    at('2026-12-12T07:00:00Z');
    const bigPay = await pay(a, 0, 1_500_000);
    const smallPay = await pay(a, 1, 200_000);
    expect(
      (await fin(root, a.school.id).post(`/entries/${bigPay}/reverse`, { reason: 'katta storno' }))
        .status,
    ).toBe(200);
    expect(
      (
        await fin(root, a.school.id).post(`/entries/${smallPay}/reverse`, {
          reason: 'kichik storno',
        })
      ).status,
    ).toBe(200);
    at('2026-12-13T07:00:00Z');
    await pay(a, 1, 50_000, 'cash', cashier2.token); // yopilmagan kun
    at('2026-12-14T07:00:00Z');
    await pay(a, 1, 120_000);
    expect(
      (await fin(a.tokens.admin).post('/cash-days/close', { countedCash: 100_000 })).status,
    ).toBe(200);

    // sverka: yangi (12-10) va eski (2026-10-01)
    const ins = (createdAt: Date, studentId: string, before: number, after: number) =>
      AuditLog.collection.insertOne({
        userId: null,
        schoolId: aid,
        action: 'finance.reconcile_mismatch',
        entity: 'student_balance',
        entityId: studentId,
        before: { balance: before },
        after: { balance: after, actorRole: 'system' },
        createdAt,
      });
    await ins(new Date('2026-12-10T07:00:00Z'), sid, 5, 7);
    await ins(new Date('2026-10-01T07:00:00Z'), sid, 1, 2);

    at('2026-12-15T07:00:00Z');
    const d = (await net(root)).body.data;
    const al = d.alerts as { type: string; schoolId: string; schoolName: string; at: string }[];
    const of = (t: string) => al.filter((x) => x.type === t);
    expect(of('reconcile_fix')).toHaveLength(1);
    expect(of('reconcile_fix')[0]).toMatchObject({
      studentId: sid,
      before: 5,
      after: 7,
      schoolId: a.school.id,
    });
    const rev = of('big_reversal');
    expect(rev).toHaveLength(1);
    expect(rev[0]).toMatchObject({ amount: 1_500_000, createdByName: expect.any(String) });
    expect((rev[0] as unknown as { receiptNo: string }).receiptNo).toBeTruthy();
    const diff = of('cash_diff');
    expect(diff).toHaveLength(1);
    expect(diff[0]).toMatchObject({ date: '2026-12-14', diff: -20_000 });
    // 12-01 kuni yopilgan, ochiq kun: 12-13 (kassir2) va 12-12/… yopilmagan kunlar
    const open = of('open_cash_day') as unknown as { date: string }[];
    expect(open.map((x) => x.date)).toContain('2026-12-13');
    expect(open.map((x) => x.date)).not.toContain('2026-12-15');
    // vaqt bo'yicha kamayish
    const times = al.map((x) => Date.parse(x.at));
    expect([...times].sort((x, y) => y - x)).toEqual(times);
    // shaxsiy ma'lumot yo'q
    expect(JSON.stringify(al)).not.toContain('Talaba');
    const rowA = d.schools.find((s: { schoolId: string }) => s.schoolId === a.school.id);
    expect(rowA.openCashDays.count).toBeGreaterThanOrEqual(1);
    expect(rowA.openCashDays.items.length).toBeLessThanOrEqual(5);
    expect(rowA.openCashDays.items[0]).toHaveProperty('cashierName');
    // ochiq kunni qo'lda yopmasdan: bugungi (12-15) ochiq kun hisobga olinmaydi
    expect(await CashDay.countDocuments({ status: 'open' })).toBeGreaterThanOrEqual(1);
  });

  it('twoPersonThreshold maktabga xos: past chegarada kichik storno ham chiqadi', async () => {
    const { a, root } = await world();
    await setFinance(a.school.id, { twoPersonThreshold: 100_000 });
    at('2026-12-12T07:00:00Z');
    const p = await pay(a, 1, 200_000);
    expect(
      (await fin(root, a.school.id).post(`/entries/${p}/reverse`, { reason: 'kichik storno' }))
        .status,
    ).toBe(200);
    at('2026-12-15T07:00:00Z');
    const al = (await net(root)).body.data.alerts as { type: string; amount?: number }[];
    expect(al.filter((x) => x.type === 'big_reversal')).toEqual([
      expect.objectContaining({ amount: 200_000 }),
    ]);
  });
});

describe('GET /finance/network: validatsiya', () => {
  it('400 holatlari va aniq oraliq', async () => {
    const { root } = await world();
    for (const q of [
      '?period=2026-13',
      '?period=abc',
      '?from=2026-10&to=2026-09',
      '?from=2024-01&to=2026-06&period=2025-01', // 30 oy
      '?from=2026-09&to=2027-08&period=2027-09',
      '?from=2026-01&to=2026-06', // period (2026-12) oraliqdan tashqarida
    ])
      expect((await net(root, q)).status, q).toBe(400);
    const ok = await net(root, '?period=2027-03&from=2026-09&to=2027-08');
    expect(ok.status).toBe(200);
    expect(ok.body.data.period).toBe('2027-03');
    // period yanvar bo'lsa o'quv yili avvalgi sentyabrdan
    const jan = await net(root, '?period=2027-01');
    expect(jan.body.data).toMatchObject({ from: '2026-09', to: '2027-08' });
    const sep = await net(root, '?period=2027-09');
    expect(sep.body.data).toMatchObject({ from: '2027-09', to: '2028-08' });
  });
});
