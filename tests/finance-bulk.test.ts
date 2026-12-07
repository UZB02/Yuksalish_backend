import mongoose from 'mongoose';
import { afterEach, describe, expect, it } from 'vitest';
import { BulkOperation } from '../src/models/BulkOperation';
import { Contract } from '../src/models/Contract';
import { ContractAmendment } from '../src/models/ContractAmendment';
import { FeePlan } from '../src/models/FeePlan';
import { FinanceCounter } from '../src/models/FinanceCounter';
import { LedgerEntry } from '../src/models/LedgerEntry';
import { Student } from '../src/models/Student';
import { makeClass, makeStudent } from './helpers';
import {
  assertFinanceInvariants,
  at,
  fin,
  financeWorld,
  makeStaff,
  setFinance,
  superToken,
  useFinanceDb,
} from './helpers/finance';
import { linkParent, makeParent } from './helpers/parents';

useFinanceDb();
afterEach(assertFinanceInvariants);

let seq = 0;
const key = () => `bulk-key-${Date.now()}-${++seq}`;

type World = Awaited<ReturnType<typeof financeWorld>>;

async function setup(n = 3, slug = 'a') {
  at('2026-12-15');
  const w = await financeWorld(slug, { students: n });
  const api = fin(w.tokens.admin);
  const p = await api.post('/fee-plans', {
    academicYearId: w.year.id,
    name: 'Standart',
    classIds: [w.cls.id],
    monthlyAmount: 1_000_000,
  });
  expect(p.status, JSON.stringify(p.body)).toBe(201);
  return { w, api, planId: p.body.data.id as string };
}

const createBody = (w: World, planId: string, over: Record<string, unknown> = {}) => ({
  academicYearId: w.year.id,
  feePlanId: planId,
  classIds: [w.cls.id],
  ...over,
});

/** preview -> confirm (yangi kalit) */
async function bulkCreate(
  api: ReturnType<typeof fin>,
  w: World,
  planId: string,
  over: Record<string, unknown> = {},
  k = key(),
) {
  const body = createBody(w, planId, over);
  const pv = await api.post('/contracts/bulk/preview', body);
  expect(pv.status, JSON.stringify(pv.body)).toBe(200);
  const res = await api.post('/contracts/bulk/confirm', {
    ...body,
    previewHash: pv.body.data.previewHash,
    idempotencyKey: k,
  });
  return { pv, res, body };
}

describe('ommaviy yaratish: preview', () => {
  it('sonlar, skipped sabablari va to‘lovchi', async () => {
    const { w, api, planId } = await setup(7);
    const [s0, s1, s2, s3, s4, s5, s6] = w.students;
    // s0: faol; s1: qoralama; s2: tugatilgan (dekabrgacha: kesishadi)
    for (const [i, st] of [s0!, s2!].entries()) {
      const c = await api.post('/contracts', {
        studentId: st.id,
        academicYearId: w.year.id,
        monthlyAmount: 1_000_000,
        startDate: '2026-09-01',
      });
      await api.post(`/contracts/${c.body.data.id}/activate`);
      if (i === 1)
        await api.post(`/contracts/${c.body.data.id}/terminate`, {
          endDate: '2026-12-31',
          reason: 'Ketdi',
        });
    }
    await api.post('/contracts', {
      studentId: s1!.id,
      academicYearId: w.year.id,
      monthlyAmount: 1_000_000,
      startDate: '2026-09-01',
    });
    // s3: boshqa holat (o'tkazilgan), s4: o'chirilgan -> umuman sanalmaydi
    await Student.updateOne({ _id: s3!.id }, { $set: { status: 'transferred' } });
    await Student.updateOne({ _id: s4!.id }, { $set: { isDeleted: true } });
    // to'lovchi: s5 da bitta, s6 da ikkita
    const m1 = await makeParent({ phone: '+998901110001', fullName: 'Ona Bir' });
    const m2 = await makeParent({ phone: '+998901110002' });
    const l5 = await linkParent(m1.id, s5!, { isPayer: true });
    await linkParent(m1.id, s6!, { isPayer: true });
    await linkParent(m2.id, s6!, { isPayer: true });
    // boshqa sinf o'quvchisi tanlanmaydi
    const other = await makeClass(w.school.id, w.year.id, '6-A');
    await makeStudent(w.school.id, other.id, 'Boshqa sinf');

    const pv = await api.post('/contracts/bulk/preview', createBody(w, planId));
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    const d = pv.body.data;
    expect(d.counts).toEqual({ students: 5, skipped: 3, toCreate: 2 });
    expect(
      Object.fromEntries(d.skipped.map((x: { studentId: string; reason: string }) => [x.studentId, x.reason])),
    ).toEqual({ [s0!.id]: 'active', [s1!.id]: 'draft', [s2!.id]: 'overlap' });
    expect(d.toCreate.map((x: { studentId: string }) => x.studentId).sort()).toEqual(
      [s5!.id, s6!.id].sort(),
    );
    const t5 = d.toCreate.find((x: { studentId: string }) => x.studentId === s5!.id);
    const t6 = d.toCreate.find((x: { studentId: string }) => x.studentId === s6!.id);
    expect(t5.payer.linkId).toBe(l5.id);
    expect(t5.payer.fullName).toBe('Ona Bir');
    expect(t6.payer).toBeNull();
    expect(d.plan).toMatchObject({ name: 'Standart', monthlyAmount: 1_000_000 });
    expect(d.startPeriod).toBe('2026-12');
    expect(d.startDate).toBe('2026-12-01');
    expect(d.firstMonthFactor).toMatchObject({ num: 1, den: 1, note: null });
    expect(d.pastMonths).toBe(0);
    expect(d.catchUpTotal).toBe(0);
    expect(d.requiresApprove).toBe(false);
    expect(d.previewHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('o‘rtada kelish (16-kun, yarim oy) va o‘tgan oylar hisobi', async () => {
    const { w, api, planId } = await setup(2);
    const half = await api.post(
      '/contracts/bulk/preview',
      createBody(w, planId, { startDate: '2026-12-16' }),
    );
    expect(half.body.data.firstMonthFactor).toMatchObject({ num: 1, den: 2 });
    expect(half.body.data.firstMonthFactor.note).toBeTruthy();

    const past = await api.post(
      '/contracts/bulk/preview',
      createBody(w, planId, { startDate: '2026-10-01' }),
    );
    expect(past.body.data.requiresApprove).toBe(true);
    expect(past.body.data.pastMonths).toBe(2);
    expect(past.body.data.catchUpTotal).toBe(2 * 2 * 1_000_000);
  });

  it('tarifga mos kelmagan sinf -> 400; gradeLevels mos kelsa o‘tadi; boshqa maktab sinfi 404', async () => {
    const { w, api, planId } = await setup(1);
    const six = await makeClass(w.school.id, w.year.id, '6-A');
    await makeStudent(w.school.id, six.id, 'Olti');
    const bad = await api.post(
      '/contracts/bulk/preview',
      createBody(w, planId, { classIds: [w.cls.id, six.id] }),
    );
    expect(bad.status).toBe(400);
    await FeePlan.updateOne({ _id: planId }, { $set: { gradeLevels: [6] } });
    const ok = await api.post(
      '/contracts/bulk/preview',
      createBody(w, planId, { classIds: [w.cls.id, six.id] }),
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.counts.toCreate).toBe(2);

    const x = await financeWorld('b', { students: 1 });
    const iso = await api.post(
      '/contracts/bulk/preview',
      createBody(w, planId, { classIds: [x.cls.id] }),
    );
    expect(iso.status).toBe(404);
  });

  it('500 dan ortiq -> 400', async () => {
    const { w, api, planId } = await setup(0);
    const docs = Array.from({ length: 501 }, (_, i) => ({
      schoolId: w.school.id,
      classId: w.cls.id,
      fullName: `Ko'p ${i}`,
      nameKey: `kop-${i}`,
      classHistory: [{ classId: w.cls.id, from: new Date(), to: null }],
    }));
    await Student.insertMany(docs);
    const r = await api.post('/contracts/bulk/preview', createBody(w, planId));
    expect(r.status).toBe(400);
  });
});

describe('ommaviy yaratish: confirm', () => {
  it('shartnomalarni yaratadi: ketma-ket raqam, faol, nusxa summa, to‘lovchi, joriy oy hisoblandi', async () => {
    const { w, api, planId } = await setup(3);
    const mom = await makeParent({ phone: '+998901110003' });
    const link = await linkParent(mom.id, w.students[1]!, { isPayer: true });
    const { res } = await bulkCreate(api, w, planId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.idempotent).toBe(false);
    const r = res.body.data.result;
    expect(r.counts).toEqual({ students: 3, skipped: 0, created: 3 });
    expect(r.numbers).toEqual({ first: '2026-0001', last: '2026-0003' });
    expect(r.chargeStatus).toBe('done');
    expect(r.chargeErrors).toEqual([]);
    expect(r.charged).toEqual({ contracts: 3, months: 3 });

    const cs = await Contract.find({}).sort({ number: 1 }).lean();
    expect(cs.map((c) => c.number)).toEqual(['2026-0001', '2026-0002', '2026-0003']);
    for (const c of cs) {
      expect(c.status).toBe('active');
      expect(c.signedAt).toBeTruthy();
      expect(c.monthlyAmount).toBe(1_000_000);
      expect(String(c.feePlanId)).toBe(planId);
      expect(c.startDate).toBe('2026-12-01');
    }
    const withPayer = cs.filter((c) => c.payerLinkId);
    expect(withPayer).toHaveLength(1);
    expect(String(withPayer[0]!.payerLinkId)).toBe(link.id);
    expect(await LedgerEntry.collection.countDocuments({ type: 'charge' })).toBe(3);
    expect((await FinanceCounter.findOne({ kind: 'contract' }))?.seq).toBe(3);
  });

  it('20x parallel bir kalit: 1 operatsiya, bir xil natija', async () => {
    const { w, api, planId } = await setup(4);
    const body = createBody(w, planId);
    const pv = await api.post('/contracts/bulk/preview', body);
    const k = key();
    const payload = { ...body, previewHash: pv.body.data.previewHash, idempotencyKey: k };
    const rs = await Promise.all(
      Array.from({ length: 20 }, () => api.post('/contracts/bulk/confirm', payload)),
    );
    for (const r of rs) expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(new Set(rs.map((r) => r.body.data.operationId)).size).toBe(1);
    expect(rs.filter((r) => r.body.data.idempotent === false)).toHaveLength(1);
    expect(new Set(rs.map((r) => JSON.stringify(r.body.data.result.contractIds))).size).toBe(1);
    expect(await BulkOperation.countDocuments()).toBe(1);
    expect(await Contract.countDocuments()).toBe(4);
    expect(await LedgerEntry.collection.countDocuments({ type: 'charge' })).toBe(4);
  });

  it('bir kalit boshqa kirish bilan -> 409', async () => {
    const { w, api, planId } = await setup(2);
    const k = key();
    const first = await bulkCreate(api, w, planId, {}, k);
    expect(first.res.status).toBe(200);
    const body = createBody(w, planId, { startDate: '2026-12-02' });
    const pv = await api.post('/contracts/bulk/preview', body);
    const again = await api.post('/contracts/bulk/confirm', {
      ...body,
      previewHash: pv.body.data.previewHash,
      idempotencyKey: k,
    });
    expect(again.status).toBe(409);
    expect(await BulkOperation.countDocuments()).toBe(1);
  });

  it('preview va confirm orasida shartnoma qo‘shilsa -> 409, hech narsa yozilmaydi', async () => {
    const { w, api, planId } = await setup(3);
    const body = createBody(w, planId);
    const pv = await api.post('/contracts/bulk/preview', body);
    await api.post('/contracts', {
      studentId: w.students[0]!.id,
      academicYearId: w.year.id,
      monthlyAmount: 900_000,
      startDate: '2026-12-01',
    });
    const counterBefore = (await FinanceCounter.findOne({ kind: 'contract' }))?.seq;
    const res = await api.post('/contracts/bulk/confirm', {
      ...body,
      previewHash: pv.body.data.previewHash,
      idempotencyKey: key(),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(await Contract.countDocuments()).toBe(1);
    expect(await BulkOperation.countDocuments()).toBe(0);
    expect((await FinanceCounter.findOne({ kind: 'contract' }))?.seq).toBe(counterBefore);
  });

  it('o‘tgan startDate: manage -> 403, approve -> catch-up hisoblanadi', async () => {
    const { w, api, planId } = await setup(2);
    const mgr = await makeStaff(w.school.id, 'mgr_a', ['finance.manage']);
    const body = createBody(w, planId, { startDate: '2026-10-01' });
    const pv = await api.post('/contracts/bulk/preview', body);
    const denied = await fin(mgr.token).post('/contracts/bulk/confirm', {
      ...body,
      previewHash: pv.body.data.previewHash,
      idempotencyKey: key(),
    });
    expect(denied.status).toBe(403);
    expect(await Contract.countDocuments()).toBe(0);
    expect(await BulkOperation.countDocuments()).toBe(0);

    const ok = await api.post('/contracts/bulk/confirm', {
      ...body,
      previewHash: pv.body.data.previewHash,
      idempotencyKey: key(),
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.result.charged).toEqual({ contracts: 2, months: 6 });
    expect(await LedgerEntry.collection.countDocuments({ type: 'charge' })).toBe(6);
  });

  it('o‘rtada kelish: 16-kun yarim oy hisoblanadi', async () => {
    const { w, api, planId } = await setup(2);
    const { res } = await bulkCreate(api, w, planId, { startDate: '2026-12-16' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const charges = await LedgerEntry.collection.find({ type: 'charge' }).toArray();
    expect(charges).toHaveLength(2);
    for (const c of charges) expect(c.amount).toBe(500_000);
  });

  it('ruxsatsiz (view) 403; boshqa maktab tarifi 404', async () => {
    const { w, api, planId } = await setup(1);
    const body = createBody(w, planId);
    const v = await fin(w.tokens.viewer).post('/contracts/bulk/preview', body);
    expect(v.status).toBe(403);
    const x = await financeWorld('b', { students: 1 });
    const xa = fin(x.tokens.admin);
    const xr = await xa.post('/contracts/bulk/preview', {
      academicYearId: x.year.id,
      feePlanId: planId,
      classIds: [x.cls.id],
    });
    expect(xr.status).toBe(404);
    void api;
  });
});

/** 3 o'quvchi, tarifdagi faol shartnomalar sentyabrdan (sen-dek: 4 oy hisoblangan) */
async function amendSetup(n = 3) {
  const s = await setup(n);
  const { res } = await bulkCreate(s.api, s.w, s.planId, { startDate: '2026-09-01' });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return s;
}
const amendBody = (planId: string, over: Record<string, unknown> = {}) => ({
  feePlanId: planId,
  effectiveFrom: '2027-01',
  monthlyAmount: 1_200_000,
  reason: 'Narx oshdi',
  ...over,
});
async function amend(
  token: string,
  planId: string,
  over: Record<string, unknown> = {},
  schoolId?: string,
  k = key(),
) {
  const a = fin(token, schoolId);
  const body = amendBody(planId, over);
  const pv = await a.post('/contracts/bulk-amend/preview', body);
  expect(pv.status, JSON.stringify(pv.body)).toBe(200);
  const res = await a.post('/contracts/bulk-amend/confirm', {
    ...body,
    previewHash: pv.body.data.previewHash,
    idempotencyKey: k,
  });
  return { pv, res, body };
}

describe('ommaviy summa yangilash', () => {
  it('kelajak oy: faqat kelishuv, jurnal yozuvi yo‘q, manage yetadi, tarif narxi yangilanadi', async () => {
    const { w, planId } = await amendSetup(3);
    const mgr = await makeStaff(w.school.id, 'mgr_b', ['finance.manage']);
    const ledgerBefore = await LedgerEntry.collection.countDocuments({});
    const { pv, res } = await amend(mgr.token, planId);
    const d = pv.body.data;
    expect(d.counts).toMatchObject({ targets: 3, skipped: 0 });
    expect(d.recalc).toEqual({ contracts: 0, months: 0, total: 0, absTotal: 0 });
    expect(d.requiresApprove).toBe(false);
    expect(d.requiresSuperadmin).toBe(false);
    // Yanvar..may = 5 oy x 200k x 3
    expect(d.yearlyDelta).toBe(5 * 200_000 * 3);
    expect(d.targets[0]).toMatchObject({
      currentAmount: 1_000_000,
      newAmount: 1_200_000,
      recalcDelta: 0,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.result.counts).toMatchObject({ amendments: 3, adjustments: 0 });
    expect(await ContractAmendment.countDocuments()).toBe(3);
    expect(await LedgerEntry.collection.countDocuments({})).toBe(ledgerBefore);
    expect((await FeePlan.findById(planId))?.monthlyAmount).toBe(1_200_000);
    for (const c of await Contract.find({})) expect(c.version).toBe(1);
  });

  it('effectiveFrom dan keyin boshlangan shartnoma: o‘z boshlanish oyidan kelishuv', async () => {
    const s = await setup(3);
    const { res: cr } = await bulkCreate(s.api, s.w, s.planId, { startDate: '2027-02-01' });
    expect(cr.status, JSON.stringify(cr.body)).toBe(200);
    const { pv, res } = await amend(s.w.tokens.admin, s.planId, { effectiveFrom: '2027-01' });
    const d = pv.body.data;
    expect(d.counts).toMatchObject({ targets: 3, skipped: 0, outOfTerm: 0 });
    expect(d.targets.every((t: { effectiveFrom: string }) => t.effectiveFrom === '2027-02')).toBe(
      true,
    );
    // Fevral..may = 4 oy x 200k x 3
    expect(d.yearlyDelta).toBe(4 * 200_000 * 3);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const am = await ContractAmendment.find({}).lean();
    expect(am).toHaveLength(3);
    expect(am.every((a) => a.effectiveFrom === '2027-02')).toBe(true);
  });

  it('hisoblangan oy: adjustment; manage 403 (hech narsa yozilmaydi); approve ok; takror kalit', async () => {
    const { w, planId } = await amendSetup(3);
    const mgr = await makeStaff(w.school.id, 'mgr_c', ['finance.manage']);
    const over = { effectiveFrom: '2026-11', monthlyAmount: 1_100_000 };
    const denied = await amend(mgr.token, planId, over);
    expect(denied.pv.body.data.requiresApprove).toBe(true);
    expect(denied.pv.body.data.recalc).toEqual({
      contracts: 3,
      months: 6,
      total: 600_000,
      absTotal: 600_000,
    });
    expect(denied.res.status).toBe(403);
    expect(await ContractAmendment.countDocuments()).toBe(0);
    expect(await BulkOperation.countDocuments({ kind: 'contracts.amend' })).toBe(0);
    expect((await FeePlan.findById(planId))?.monthlyAmount).toBe(1_000_000);

    const k = key();
    const ok = await amend(w.tokens.admin, planId, over, undefined, k);
    expect(ok.res.status, JSON.stringify(ok.res.body)).toBe(200);
    expect(ok.res.body.data.result.counts).toMatchObject({ amendments: 3, adjustments: 6 });
    expect(await LedgerEntry.collection.countDocuments({ type: 'adjustment' })).toBe(6);
    const adj = await LedgerEntry.collection.find({ type: 'adjustment' }).toArray();
    expect(adj.every((e) => e.amount === 100_000)).toBe(true);
    expect(adj.map((e) => e.period).sort()).toEqual(
      ['2026-11', '2026-11', '2026-11', '2026-12', '2026-12', '2026-12'],
    );
    for (const c of await Contract.find({})) expect(c.recalcPendingAt ?? null).toBeNull();

    // Takror: o'sha kalit -> birinchi natija, yangi yozuv yo'q
    const again = await fin(w.tokens.admin).post('/contracts/bulk-amend/confirm', {
      ...amendBody(planId, over),
      previewHash: ok.pv.body.data.previewHash,
      idempotencyKey: k,
    });
    expect(again.status).toBe(200);
    expect(again.body.data.idempotent).toBe(true);
    expect(again.body.data.operationId).toBe(ok.res.body.data.operationId);
    expect(await LedgerEntry.collection.countDocuments({ type: 'adjustment' })).toBe(6);
    expect(await ContractAmendment.countDocuments()).toBe(3);

    // Hisoblash holati endi yangi summaga mos: qayta preview farqsiz ("same")
    const pv2 = await fin(w.tokens.admin).post(
      '/contracts/bulk-amend/preview',
      amendBody(planId, over),
    );
    expect(pv2.body.data.counts).toMatchObject({ targets: 0, same: 3 });
  });

  it('jami > chegara: approve 403, superadmin ok', async () => {
    const { w, planId } = await amendSetup(3);
    await setFinance(w.school.id, { twoPersonThreshold: 500_000 });
    const over = { effectiveFrom: '2026-11', monthlyAmount: 1_100_000 };
    const r = await amend(w.tokens.admin, planId, over);
    expect(r.pv.body.data.requiresSuperadmin).toBe(true);
    expect(r.res.status).toBe(403);
    expect(await ContractAmendment.countDocuments()).toBe(0);
    const root = await superToken();
    const sa = await amend(root, planId, over, w.school.id);
    expect(sa.res.status, JSON.stringify(sa.res.body)).toBe(200);
    expect(await LedgerEntry.collection.countDocuments({ type: 'adjustment' })).toBe(6);
  });

  it('individual summa o‘tkaziladi, includeCustom qo‘shadi; allaqachon shu summa -> same', async () => {
    const { w, api, planId } = await amendSetup(3);
    const cs = await Contract.find({}).sort({ number: 1 });
    // c0: individual (900k), c1: allaqachon 1_200_000
    await api.post(`/contracts/${cs[0]!.id}/amendments`, {
      effectiveFrom: '2026-09',
      monthlyAmount: 900_000,
      reason: 'Individual narx',
    });
    await api.post(`/contracts/${cs[1]!.id}/amendments`, {
      effectiveFrom: '2026-12',
      monthlyAmount: 1_200_000,
      reason: 'Oldindan oshgan',
    });
    const base = await api.post('/contracts/bulk-amend/preview', amendBody(planId));
    const d = base.body.data;
    expect(d.counts).toMatchObject({ targets: 1, skipped: 2, same: 1, custom: 1 });
    expect(
      Object.fromEntries(
        d.skipped.map((x: { contractId: string; reason: string }) => [x.contractId, x.reason]),
      ),
    ).toEqual({ [cs[0]!.id]: 'custom', [cs[1]!.id]: 'same' });
    const withCustom = await api.post(
      '/contracts/bulk-amend/preview',
      amendBody(planId, { includeCustom: true }),
    );
    expect(withCustom.body.data.counts).toMatchObject({ targets: 2, same: 1, custom: 0 });
    const r = await amend(w.tokens.admin, planId, { includeCustom: true, updatePlan: false });
    expect(r.res.status, JSON.stringify(r.res.body)).toBe(200);
    expect((await FeePlan.findById(planId))?.monthlyAmount).toBe(1_000_000);
    expect(await ContractAmendment.countDocuments()).toBe(2 + 2);
  });

  it('preview dan keyin shartnomaga kelishuv qo‘shilsa -> 409, hammasi bekor', async () => {
    const { w, api, planId } = await amendSetup(3);
    const body = amendBody(planId);
    const pv = await api.post('/contracts/bulk-amend/preview', body);
    const c = await Contract.findOne({});
    const single = await api.post(`/contracts/${c!.id}/amendments`, {
      effectiveFrom: '2027-03',
      monthlyAmount: 1_500_000,
      reason: 'Boshqa admin',
    });
    expect(single.status).toBe(201);
    const res = await api.post('/contracts/bulk-amend/confirm', {
      ...body,
      previewHash: pv.body.data.previewHash,
      idempotencyKey: key(),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(await ContractAmendment.countDocuments()).toBe(1);
    expect(await BulkOperation.countDocuments({ kind: 'contracts.amend' })).toBe(0);
    expect((await FeePlan.findById(planId))?.monthlyAmount).toBe(1_000_000);
    void w;
  });

  it('parallel: bitta kelishuv bilan bir vaqtda — yo hammasi, yo hech narsa', async () => {
    const { w, api, planId } = await amendSetup(3);
    const body = amendBody(planId);
    const pv = await api.post('/contracts/bulk-amend/preview', body);
    const c = await Contract.findOne({});
    const [single, bulk] = await Promise.all([
      api.post(`/contracts/${c!.id}/amendments`, {
        effectiveFrom: '2027-03',
        monthlyAmount: 1_500_000,
        reason: 'Boshqa admin',
      }),
      api.post('/contracts/bulk-amend/confirm', {
        ...body,
        previewHash: pv.body.data.previewHash,
        idempotencyKey: key(),
      }),
    ]);
    expect(single.status).toBe(201);
    expect([200, 409]).toContain(bulk.status);
    const n = await ContractAmendment.countDocuments();
    expect(n).toBe(bulk.status === 200 ? 4 : 1);
    void w;
  });

  it('boshqa maktab izolyatsiyasi: tarif 404, ro‘yxatda boshqa maktab shartnomasi yo‘q', async () => {
    const a = await amendSetup(2);
    const x = await financeWorld('z', { students: 1 });
    const r = await fin(x.tokens.admin).post('/contracts/bulk-amend/preview', amendBody(a.planId));
    expect(r.status).toBe(404);
    const cls = await fin(a.w.tokens.admin).post(
      '/contracts/bulk-amend/preview',
      amendBody(a.planId, { classIds: [x.cls.id] }),
    );
    expect(cls.status).toBe(404);
  });

  it('classIds filtri o‘quvchining sinfi bo‘yicha; 500 dan ortiq -> 400', async () => {
    const { w, api, planId } = await amendSetup(2);
    const other = await makeClass(w.school.id, w.year.id, '6-A');
    const none = await api.post(
      '/contracts/bulk-amend/preview',
      amendBody(planId, { classIds: [other.id] }),
    );
    expect(none.body.data.counts.targets).toBe(0);
    const one = await api.post(
      '/contracts/bulk-amend/preview',
      amendBody(planId, { classIds: [w.cls.id] }),
    );
    expect(one.body.data.counts.targets).toBe(2);

    const docs = Array.from({ length: 501 }, (_, i) => ({
      schoolId: new mongoose.Types.ObjectId(w.school.id),
      studentId: new mongoose.Types.ObjectId(),
      academicYearId: new mongoose.Types.ObjectId(w.year.id),
      number: `X-${i}`,
      feePlanId: new mongoose.Types.ObjectId(planId),
      monthlyAmount: 1_000_000,
      startDate: '2026-09-01',
      startPeriod: '2026-09',
      status: 'draft',
      version: 0,
    }));
    await Contract.collection.insertMany(docs);
    const big = await api.post('/contracts/bulk-amend/preview', amendBody(planId));
    expect(big.status).toBe(400);
  });
});
