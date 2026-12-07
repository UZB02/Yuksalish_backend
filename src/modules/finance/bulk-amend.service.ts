import mongoose, { type ClientSession } from 'mongoose';
import type { Ctx } from '../../core/context';
import { AppError } from '../../core/errors';
import { AcademicYear } from '../../models/AcademicYear';
import { BulkOperation } from '../../models/BulkOperation';
import { ClassModel } from '../../models/Class';
import { Contract, type ContractDoc } from '../../models/Contract';
import { ContractAmendment } from '../../models/ContractAmendment';
import { FeePlan } from '../../models/FeePlan';
import { Student } from '../../models/Student';
import { fmtDate } from '../../utils/dates';
import { isDuplicateKeyError } from '../../utils/helpers';
import {
  BULK_LIMIT,
  bulkResponse,
  findOperation,
  hashOf,
  isBulkKeyRace,
  replayOrConflict,
  sortedIds,
} from './bulk.shared';
import { baseFor, billablePeriodsOf } from './charges.compute';
import { nextSeq } from './contracts.service';
import { auditFinance } from './finance.audit';
import { getFinanceSettings } from './finance.config';
import { periodOf, periodsInRange } from './finance.period';
import { canApprove, financeCtx, isSuperadminCtx } from './finance.runtime';
import { isBalanceRace, ledgerService, type NewEntry } from './ledger.service';
import { computeRecalcRowsBatch, type RecalcRow } from './recalc.service';

export interface BulkAmendInput {
  feePlanId: string;
  effectiveFrom: string;
  monthlyAmount: number;
  reason: string;
  classIds?: string[];
  includeCustom: boolean;
  updatePlan: boolean;
}

const ses = (s?: ClientSession) => s ?? null;

const normalized = (i: BulkAmendInput) => ({
  kind: 'contracts.amend',
  feePlanId: i.feePlanId,
  effectiveFrom: i.effectiveFrom,
  monthlyAmount: i.monthlyAmount,
  reason: i.reason,
  classIds: i.classIds && i.classIds.length ? sortedIds(i.classIds) : null,
  includeCustom: i.includeCustom,
  updatePlan: i.updatePlan,
});

type SkipReason = 'same' | 'custom';

interface Target {
  contract: ContractDoc;
  studentName: string;
  className: string;
  currentAmount: number;
  /** Shu shartnoma uchun amal qilish oyi: max(effectiveFrom, startPeriod) (qaror: kech boshlanganlarga boshlanishidan) */
  effectiveFrom: string;
  /** effectiveFrom va undan keyingi hisoblangan oylar farqi (adjustment yoziladiganlar) */
  affected: RecalcRow[];
  /** effectiveFrom dan oldingi, bu operatsiyaga tegishli bo'lmagan farqlar soni */
  otherDiffs: number;
  touchesCharged: boolean;
  yearly: number;
}

/**
 * Dry-run va tasdiq UCHUN YAGONA hisob (hech narsa yozmaydi). Virtual kelishuv bilan recalc farqlari
 * N+1 siz (computeRecalcRowsBatch) olinadi.
 */
async function computeAmend(schoolId: string, input: BulkAmendInput, session?: ClientSession) {
  const s = ses(session);
  const plan = await FeePlan.findOne({ _id: input.feePlanId, schoolId }).session(s);
  if (!plan) throw AppError.notFound('Tarif topilmadi');
  const year = await AcademicYear.findOne({ _id: plan.academicYearId, schoolId }).session(s);
  const yearEndPeriod = year ? periodOf(fmtDate(year.endDate) as string) : null;
  if (yearEndPeriod && input.effectiveFrom > yearEndPeriod)
    throw AppError.validation("Amal qilish oyi o'quv yili tugagandan keyin bo'lishi mumkin emas", [
      { path: 'effectiveFrom', message: `Eng ko'pi bilan ${yearEndPeriod}` },
    ]);

  const eff = input.effectiveFrom;
  const classIds = input.classIds && input.classIds.length ? sortedIds(input.classIds) : null;
  const base: Record<string, unknown> = {
    schoolId,
    feePlanId: plan._id,
    status: { $in: ['draft', 'active'] },
  };
  if (classIds) {
    const n = await ClassModel.countDocuments({ _id: { $in: classIds }, schoolId }).session(s);
    if (n !== classIds.length) throw AppError.notFound('Sinf topilmadi');
    const ids = await Student.find({ schoolId, classId: { $in: classIds } })
      .session(s)
      .select('_id')
      .lean();
    base.studentId = { $in: ids.map((x) => x._id) };
  }
  const [candidates, inPlanTotal] = await Promise.all([
    Contract.find({
      ...base,
      // effectiveFrom dan KEYIN boshlanganlar ham kiradi: ularga o'z boshlanish oyidan qo'llanadi
      $or: [{ endPeriod: null }, { endPeriod: { $gte: eff } }],
    }).session(s),
    Contract.countDocuments(base).session(s),
  ]);

  const settings = await getFinanceSettings(schoolId);
  const amendAll = candidates.length
    ? await ContractAmendment.find({
        schoolId,
        contractId: { $in: candidates.map((c) => c._id) },
      })
        .session(s)
        .lean()
    : [];
  const amendBy = new Map<string, typeof amendAll>();
  for (const a of amendAll) {
    const k = String(a.contractId);
    (amendBy.get(k) ?? amendBy.set(k, []).get(k)!).push(a);
  }

  const studentIds = candidates.map((c) => c.studentId);
  const students = studentIds.length
    ? await Student.find({ _id: { $in: studentIds }, schoolId })
        .session(s)
        .select('fullName classId')
        .lean()
    : [];
  const classes = students.length
    ? await ClassModel.find({ _id: { $in: students.map((x) => x.classId) }, schoolId })
        .session(s)
        .select('name')
        .lean()
    : [];
  const className = new Map(classes.map((c) => [String(c._id), c.name]));
  const studentOf = new Map(students.map((x) => [String(x._id), x]));
  const label = (c: ContractDoc) => {
    const st = studentOf.get(String(c.studentId));
    return {
      studentName: st?.fullName ?? '',
      className: st ? (className.get(String(st.classId)) ?? '') : '',
    };
  };

  const skipped: {
    contractId: string;
    number: string;
    studentName: string;
    className: string;
    currentAmount: number;
    reason: SkipReason;
  }[] = [];
  const picked: { contract: ContractDoc; currentAmount: number; effectiveFrom: string }[] = [];
  const effOf = (c: ContractDoc) => (c.startPeriod > eff ? c.startPeriod : eff);
  for (const c of candidates) {
    const ce = effOf(c);
    const currentAmount = baseFor(c, amendBy.get(c.id) ?? [], ce);
    let reason: SkipReason | null = null;
    if (currentAmount === input.monthlyAmount) reason = 'same';
    else if (!input.includeCustom && currentAmount !== plan.monthlyAmount) reason = 'custom';
    if (reason)
      skipped.push({
        contractId: c.id,
        number: c.number,
        ...label(c),
        currentAmount,
        reason,
      });
    else picked.push({ contract: c, currentAmount, effectiveFrom: ce });
  }
  if (picked.length > BULK_LIMIT)
    throw AppError.validation(`Bitta operatsiyada eng ko'pi bilan ${BULK_LIMIT} ta shartnoma`, [
      { path: 'classIds', message: `${picked.length} ta shartnoma tanlandi; sinflar bilan toraytiring` },
    ]);

  // Virtual kelishuv bilan recalc (batch)
  const virtual = new Map(
    picked.map(({ contract: c, effectiveFrom: ce }) => [
      c.id,
      {
        effectiveFrom: ce,
        monthlyAmount: input.monthlyAmount,
        number: Math.max(0, ...(amendBy.get(c.id) ?? []).map((a) => a.number)) + 1,
      },
    ]),
  );
  const rowsBy = await computeRecalcRowsBatch(
    picked.map((p) => p.contract),
    session,
    virtual,
  );

  const yearEnd = yearEndPeriod ?? eff;
  const targets: Target[] = picked
    .map(({ contract: c, currentAmount, effectiveFrom: ce }) => {
      const rows = rowsBy.get(c.id) ?? [];
      const affected = rows.filter((r) => r.period >= ce && r.delta !== 0);
      const otherDiffs = rows.filter((r) => r.period < ce && r.delta !== 0).length;
      const touchesCharged = rows.some((r) => r.period >= ce);
      // Taxminiy yillik ta'sir: qolgan hisoblanadigan oylar bo'yicha (kelishuv summasi farqi, koeffitsientsiz)
      const am = amendBy.get(c.id) ?? [];
      const withNew = [...am, virtual.get(c.id)!];
      const last = c.endPeriod && c.endPeriod < yearEnd ? c.endPeriod : yearEnd;
      const yearly = billablePeriodsOf(c, settings, periodsInRange(ce, last)).reduce(
        (sum, p) => sum + baseFor(c, withNew, p) - baseFor(c, am, p),
        0,
      );
      return {
        contract: c,
        ...label(c),
        currentAmount,
        effectiveFrom: ce,
        affected, otherDiffs, touchesCharged, yearly };
    })
    .sort(
      (a, b) =>
        a.className.localeCompare(b.className) ||
        a.studentName.localeCompare(b.studentName) ||
        a.contract.number.localeCompare(b.contract.number),
    );

  let months = 0;
  let total = 0;
  let absTotal = 0;
  let contractsWithDelta = 0;
  for (const t of targets) {
    if (t.affected.length) contractsWithDelta++;
    for (const r of t.affected) {
      months++;
      total += r.delta;
      absTotal += Math.abs(r.delta);
    }
  }
  const touchesCharged = targets.some((t) => t.touchesCharged);
  const threshold = settings.twoPersonThreshold;
  const requiresApprove = absTotal > 0 || touchesCharged;
  const requiresSuperadmin = absTotal > threshold;
  const yearlyDelta = targets.reduce((sum, t) => sum + t.yearly, 0);

  const previewHash = hashOf({
    v: 2,
    input: normalized(input),
    planAmount: plan.monthlyAmount,
    targets: targets.map((t) => [
      t.contract.id,
      t.contract.version,
      t.effectiveFrom,
      t.currentAmount,
      t.affected.map((r) => [r.period, r.delta]),
    ]),
  });

  return {
    plan,
    targets,
    skipped,
    requiresApprove,
    requiresSuperadmin,
    recalc: { contracts: contractsWithDelta, months, total, absTotal },
    preview: {
      feePlanId: String(plan._id),
      effectiveFrom: eff,
      newAmount: input.monthlyAmount,
      counts: {
        candidates: candidates.length,
        targets: targets.length,
        skipped: skipped.length,
        same: skipped.filter((x) => x.reason === 'same').length,
        custom: skipped.filter((x) => x.reason === 'custom').length,
        outOfTerm: inPlanTotal - candidates.length,
      },
      plan: { id: String(plan._id), name: plan.name, monthlyAmount: plan.monthlyAmount },
      targets: targets.map((t) => ({
        contractId: t.contract.id as string,
        number: t.contract.number,
        status: t.contract.status,
        studentId: String(t.contract.studentId),
        studentName: t.studentName,
        className: t.className,
        currentAmount: t.currentAmount,
        effectiveFrom: t.effectiveFrom,
        newAmount: input.monthlyAmount,
        recalcDelta: t.affected.reduce((sum, r) => sum + r.delta, 0),
        recalcMonths: t.affected.length,
      })),
      skipped,
      recalc: { contracts: contractsWithDelta, months, total, absTotal },
      threshold,
      requiresApprove,
      requiresSuperadmin,
      yearlyDelta,
      previewHash,
    },
  };
}

export const bulkAmendService = {
  async preview(schoolId: string, input: BulkAmendInput) {
    return (await computeAmend(schoolId, input)).preview;
  },

  /**
   * BITTA tranzaksiya: BulkOperation, qayta hisob + previewHash tekshiruvi (409), ruxsat (approve / superadmin),
   * har shartnomaga kelishuv (nextSeq) + version sharti, hisoblangan oylar uchun adjustment, tarif narxi.
   * Biror shartnoma versiyasi mos kelmasa hammasi bekor (409).
   */
  async confirm(
    ctx: Ctx,
    schoolId: string,
    input: BulkAmendInput & { previewHash: string; idempotencyKey: string },
  ) {
    const fctx = financeCtx(ctx, schoolId);
    const inputHash = hashOf(normalized(input));

    const prior = await findOperation(schoolId, input.idempotencyKey);
    if (prior) return replayOrConflict(prior, 'contracts.amend', inputHash);

    let done: {
      opId: string;
      count: number;
      planBefore: number;
      planUpdated: boolean;
      recalc: { contracts: number; months: number; total: number; absTotal: number };
      planName: string;
    };
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          done = await mongoose.connection.transaction(async (session) => {
            const [op] = await BulkOperation.create(
              [
                {
                  schoolId,
                  kind: 'contracts.amend',
                  idempotencyKey: input.idempotencyKey,
                  inputHash,
                  result: {},
                  createdBy: ctx.actor.id,
                },
              ],
              { session },
            );
            const c = await computeAmend(schoolId, input, session);
            if (c.preview.previewHash !== input.previewHash)
              throw AppError.conflict(
                "Ro'yxat yoki farqlar o'zgargan, qaytadan ko'rib chiqing (yangi preview oling)",
                [{ path: 'previewHash', message: `Hozirgi: ${c.preview.previewHash}` }],
              );
            if (c.targets.length === 0)
              throw AppError.validation('Yangilanadigan shartnoma yo‘q', [
                { path: 'feePlanId', message: "Barcha shartnomalar o'tkazib yuborildi" },
              ]);
            if (c.requiresApprove && !canApprove(fctx))
              throw AppError.forbidden(
                'Hisoblangan oyga ta’sir qiluvchi yangilash uchun finance.approve ruxsati kerak',
              );
            if (c.requiresSuperadmin && !isSuperadminCtx(fctx))
              throw AppError.forbidden(
                `Jami farq chegaradan (${c.preview.threshold}) katta: faqat superadmin tasdiqlaydi`,
              );

            // Kelishuvlar: har shartnoma uchun o'z hisoblagichidan raqam
            const amendDocs = [];
            for (const t of c.targets) {
              const number = await nextSeq(schoolId, 'amendment', t.contract.id, session);
              amendDocs.push({
                schoolId,
                contractId: t.contract._id,
                number,
                effectiveFrom: t.effectiveFrom,
                monthlyAmount: input.monthlyAmount,
                reason: input.reason,
                createdBy: ctx.actor.id,
              });
            }
            const amendments = await ContractAmendment.create(amendDocs, {
              session,
              ordered: true,
            });

            // Version sharti bilan bump (+ qolgan farq bo'lmasa belgini tozalash)
            for (const t of c.targets) {
              const clear = t.affected.length > 0 && t.otherDiffs === 0;
              const bump = await Contract.updateOne(
                {
                  _id: t.contract._id,
                  schoolId,
                  status: { $in: ['draft', 'active'] },
                  version: t.contract.version,
                },
                { $inc: { version: 1 }, ...(clear ? { $set: { recalcPendingAt: null } } : {}) },
                { session },
              );
              if (bump.modifiedCount !== 1)
                throw AppError.conflict('Shartnoma o‘zgargan, qaytadan ko‘rib chiqing');
            }

            // Hisoblangan oylar: adjustment (recalc.confirm naqshi)
            const entries: NewEntry[] = [];
            for (const t of c.targets)
              for (const r of t.affected)
                entries.push({
                  studentId: t.contract.studentId,
                  contractId: t.contract._id,
                  type: 'adjustment',
                  amount: r.delta,
                  period: r.period,
                  idempotencyKey: `bulkamend:${input.idempotencyKey}:${t.contract.id}:${r.period}`,
                  requestKey: input.idempotencyKey,
                  note: `Ommaviy yangilash ${r.period}: ${r.currentNet} -> ${r.newNet}`,
                });
            const posted = await ledgerService.post(entries, fctx, session);

            // Tarif narxi (yangi shartnomalar uchun)
            const planBefore = c.plan.monthlyAmount;
            const planUpdated = input.updatePlan && planBefore !== input.monthlyAmount;
            if (planUpdated)
              await FeePlan.updateOne(
                { _id: c.plan._id, schoolId },
                { $set: { monthlyAmount: input.monthlyAmount } },
                { session },
              );

            op.result = {
              counts: {
                candidates: c.preview.counts.candidates,
                targets: c.targets.length,
                skipped: c.skipped.length,
                same: c.preview.counts.same,
                custom: c.preview.counts.custom,
                amendments: amendments.length,
                adjustments: posted.length,
              },
              contractIds: c.targets.map((t) => t.contract.id as string),
              amendmentIds: amendments.map((a) => a.id as string),
              recalc: c.recalc,
              newAmount: input.monthlyAmount,
              effectiveFrom: input.effectiveFrom,
              planUpdated,
              plan: { id: String(c.plan._id), name: c.plan.name },
            };
            op.markModified('result');
            await op.save({ session });
            return {
              opId: op.id as string,
              count: c.targets.length,
              planBefore,
              planUpdated,
              recalc: c.recalc,
              planName: c.plan.name,
            };
          });
          break;
        } catch (err) {
          if (isBalanceRace(err) && attempt < 3) continue;
          throw err;
        }
      }
    } catch (err) {
      if (isBulkKeyRace(err)) {
        const again = await findOperation(schoolId, input.idempotencyKey);
        if (again) return replayOrConflict(again, 'contracts.amend', inputHash);
      }
      if (isDuplicateKeyError(err))
        throw AppError.conflict('Ma’lumot o‘zgargan (takroriy yozuv), qaytadan ko‘rib chiqing');
      throw err;
    }

    await auditFinance(fctx, 'finance.amendment.bulk_create', 'bulk_operation', done!.opId, null, {
      count: done!.count,
      feePlanId: input.feePlanId,
      effectiveFrom: input.effectiveFrom,
      monthlyAmount: input.monthlyAmount,
      reason: input.reason,
      recalc: done!.recalc,
    });
    if (done!.planUpdated)
      await auditFinance(fctx, 'finance.fee_plan.update', 'fee_plan', input.feePlanId, {
        monthlyAmount: done!.planBefore,
      }, { monthlyAmount: input.monthlyAmount, bulkOperationId: done!.opId });
    const op = await findOperation(schoolId, input.idempotencyKey);
    return bulkResponse(op as NonNullable<typeof op>, false);
  },
};
