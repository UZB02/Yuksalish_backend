import mongoose, { type ClientSession } from 'mongoose';
import type { Ctx } from '../../core/context';
import { AppError } from '../../core/errors';
import { logger } from '../../core/logger';
import { AcademicYear } from '../../models/AcademicYear';
import { BulkOperation } from '../../models/BulkOperation';
import { ClassModel } from '../../models/Class';
import { Contract } from '../../models/Contract';
import { FeePlan, type FeePlanDoc } from '../../models/FeePlan';
import { Parent } from '../../models/Parent';
import { ParentLink } from '../../models/ParentLink';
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
  reserveSeq,
  sortedIds,
} from './bulk.shared';
import { billablePeriodsOf, computeMonth, monthFactor } from './charges.compute';
import { chargeContract } from './charges.service';
import { assertPastStartAllowed } from './contracts.service';
import { auditFinance } from './finance.audit';
import { getFinanceSettings } from './finance.config';
import { addMonths, currentPeriod, periodOf, periodsInRange } from './finance.period';
import { financeCtx } from './finance.runtime';

export interface BulkCreateInput {
  academicYearId: string;
  feePlanId: string;
  classIds: string[];
  startDate?: string;
}

const ses = (s?: ClientSession) => s ?? null;

/** Sinf tarifga mos: classIds da, yoki gradeLevels da; ikkalasi ham bo'sh tarif — cheklanmagan */
function planCoversClass(plan: FeePlanDoc, cls: { _id: unknown; grade: number }): boolean {
  if (plan.classIds.length === 0 && plan.gradeLevels.length === 0) return true;
  return (
    plan.classIds.some((id) => String(id) === String(cls._id)) ||
    plan.gradeLevels.includes(cls.grade)
  );
}

type SkipReason = 'active' | 'draft' | 'overlap';

/**
 * Dry-run va tasdiq UCHUN YAGONA hisob: hech narsa yozmaydi. `session` berilsa (tasdiq tranzaksiyasi) hamma
 * o'qish shu sessiyada. Natijadagi `previewHash` tasdiqda qayta hisoblanib solishtiriladi.
 */
async function computeCreate(schoolId: string, input: BulkCreateInput, session?: ClientSession) {
  const s = ses(session);
  const classIds = sortedIds(input.classIds);
  const [year, plan] = await Promise.all([
    AcademicYear.findOne({ _id: input.academicYearId, schoolId }).session(s),
    FeePlan.findOne({ _id: input.feePlanId, schoolId }).session(s),
  ]);
  if (!year) throw AppError.notFound("O'quv yili topilmadi");
  if (!plan) throw AppError.notFound('Tarif topilmadi');
  if (!plan.isActive)
    throw AppError.validation('Tarif nofaol', [
      { path: 'feePlanId', message: 'Nofaol tarif bilan shartnoma tuzib bo‘lmaydi' },
    ]);
  if (String(plan.academicYearId) !== String(year._id))
    throw AppError.validation("Tarif boshqa o'quv yiliga tegishli", [
      { path: 'feePlanId', message: "Tarif shu o'quv yiliga tegishli emas" },
    ]);

  const startDate = input.startDate ?? `${currentPeriod()}-01`;
  const startPeriod = periodOf(startDate);
  const yStart = fmtDate(year.startDate) as string;
  const yEnd = fmtDate(year.endDate) as string;
  if (startDate < yStart || startDate > yEnd)
    throw AppError.validation("Boshlanish sanasi o'quv yili ichida bo'lishi kerak", [
      { path: 'startDate', message: `${yStart}..${yEnd}` },
    ]);

  const classes = await ClassModel.find({
    _id: { $in: classIds },
    schoolId,
    academicYearId: year._id,
  })
    .session(s)
    .select('name grade')
    .lean();
  if (classes.length !== classIds.length) throw AppError.notFound('Sinf topilmadi');
  const wrong = classes.filter((c) => !planCoversClass(plan, c));
  if (wrong.length > 0)
    throw AppError.validation('Tarif bu sinflarga tegishli emas', [
      {
        path: 'classIds',
        message: `Tarifga mos kelmaydigan sinflar: ${wrong.map((c) => c.name).join(', ')}`,
      },
    ]);
  const className = new Map(classes.map((c) => [String(c._id), c.name]));

  const students = await Student.find({
    schoolId,
    classId: { $in: classIds },
    status: 'active',
    isDeleted: false,
  })
    .session(s)
    .select('fullName classId')
    .lean();
  students.sort(
    (a, b) =>
      (className.get(String(a.classId)) ?? '').localeCompare(className.get(String(b.classId)) ?? '') ||
      a.fullName.localeCompare(b.fullName) ||
      String(a._id).localeCompare(String(b._id)),
  );

  // Bir so'rovda: shu yildagi barcha jonli shartnomalar (qoralama emas — terminated ham kesishishi mumkin)
  const existing = students.length
    ? await Contract.find({
        schoolId,
        academicYearId: year._id,
        studentId: { $in: students.map((x) => x._id) },
        status: { $in: ['active', 'draft', 'terminated'] },
      })
        .session(s)
        .select('studentId status endPeriod')
        .lean()
    : [];
  const reasonOf = new Map<string, SkipReason>();
  const rank: Record<SkipReason, number> = { active: 3, draft: 2, overlap: 1 };
  for (const c of existing) {
    let r: SkipReason | null = null;
    if (c.status === 'active') r = 'active';
    else if (c.status === 'draft') r = 'draft';
    // assertNoPeriodOverlap mantig'i: yangi shartnoma ochiq (endPeriod yo'q), shuning uchun faqat eski tugashi muhim
    else if (c.status === 'terminated' && (c.endPeriod === null || c.endPeriod >= startPeriod))
      r = 'overlap';
    if (!r) continue;
    const k = String(c.studentId);
    const cur = reasonOf.get(k);
    if (!cur || rank[r] > rank[cur]) reasonOf.set(k, r);
  }

  const skipped: {
    studentId: string;
    fullName: string;
    className: string;
    reason: SkipReason;
  }[] = [];
  const free: typeof students = [];
  for (const st of students) {
    const reason = reasonOf.get(String(st._id));
    if (reason)
      skipped.push({
        studentId: String(st._id),
        fullName: st.fullName,
        className: className.get(String(st.classId)) ?? '',
        reason,
      });
    else free.push(st);
  }
  if (free.length > BULK_LIMIT)
    throw AppError.validation(`Bitta operatsiyada eng ko'pi bilan ${BULK_LIMIT} ta shartnoma`, [
      {
        path: 'classIds',
        message: `${free.length} ta o'quvchi tanlandi; sinflarni kamaytiring`,
      },
    ]);

  // To'lovchi: AYNAN bitta isPayer havola bo'lsa shu, aks holda null (bloklangan havola hisobga olinmaydi)
  const links = free.length
    ? await ParentLink.find({
        schoolId,
        studentId: { $in: free.map((x) => x._id) },
        isPayer: true,
        status: { $ne: 'blocked' },
      })
        .session(s)
        .select('studentId parentId relation')
        .lean()
    : [];
  const linksBy = new Map<string, typeof links>();
  for (const l of links) {
    const k = String(l.studentId);
    (linksBy.get(k) ?? linksBy.set(k, []).get(k)!).push(l);
  }
  const payerLinks = [...linksBy.values()].filter((a) => a.length === 1).map((a) => a[0]!);
  const parents = payerLinks.length
    ? await Parent.find({ _id: { $in: payerLinks.map((l) => l.parentId) } })
        .session(s)
        .select('fullName')
        .lean()
    : [];
  const parentName = new Map(parents.map((p) => [String(p._id), p.fullName]));

  const toCreate = free.map((st) => {
    const arr = linksBy.get(String(st._id));
    const l = arr && arr.length === 1 ? arr[0]! : null;
    return {
      studentId: String(st._id),
      fullName: st.fullName,
      className: className.get(String(st.classId)) ?? '',
      payer: l
        ? {
            linkId: String(l._id),
            fullName: parentName.get(String(l.parentId)) ?? null,
            relation: l.relation,
          }
        : null,
    };
  });

  const settings = await getFinanceSettings(schoolId);
  const cc = { monthlyAmount: plan.monthlyAmount, startDate, endDate: null };
  const factor = monthFactor(cc, settings, startPeriod);
  const startBillable = billablePeriodsOf(cc, settings, [startPeriod]).length > 0;
  const cur = currentPeriod();
  const pastPeriods = billablePeriodsOf(
    cc,
    settings,
    periodsInRange(startPeriod, addMonths(cur, -1)),
  );
  const grossOf = (p: string) => computeMonth(cc, [], [], settings, p).gross;
  const n = toCreate.length;
  const catchUpTotal = pastPeriods.reduce((sum, p) => sum + grossOf(p), 0) * n;
  const currentMonthTotal =
    startPeriod <= cur && billablePeriodsOf(cc, settings, [cur]).length > 0 ? grossOf(cur) * n : 0;

  const previewHash = hashOf({
    v: 1,
    kind: 'contracts.create',
    academicYearId: String(year._id),
    feePlanId: String(plan._id),
    classIds,
    startDate,
    monthlyAmount: plan.monthlyAmount,
    toCreate: toCreate.map((t) => [t.studentId, t.payer?.linkId ?? null]),
  });

  return {
    year,
    plan,
    startDate,
    startPeriod,
    toCreate,
    skipped,
    studentsCount: students.length,
    preview: {
      academicYearId: String(year._id),
      feePlanId: String(plan._id),
      classIds,
      startDate,
      startPeriod,
      counts: { students: students.length, skipped: skipped.length, toCreate: n },
      skipped,
      toCreate,
      plan: { id: String(plan._id), name: plan.name, monthlyAmount: plan.monthlyAmount },
      firstMonthFactor: {
        num: factor.num,
        den: factor.den,
        billable: startBillable,
        note:
          factor.num === factor.den
            ? null
            : `Birinchi oy ${factor.num}/${factor.den} qismi hisoblanadi (o'rtada kelish qoidasi)`,
      },
      pastMonths: pastPeriods.length,
      catchUpTotal,
      currentMonthTotal,
      requiresApprove: startPeriod < cur,
      previewHash,
    },
  };
}

const normalized = (i: BulkCreateInput, startDate: string) => ({
  kind: 'contracts.create',
  academicYearId: i.academicYearId,
  feePlanId: i.feePlanId,
  classIds: sortedIds(i.classIds),
  startDate,
});

export const bulkContractsService = {
  async preview(schoolId: string, input: BulkCreateInput) {
    return (await computeCreate(schoolId, input)).preview;
  },

  /**
   * Hammasi yoki hech biri: BulkOperation, raqam diapazoni va shartnomalar BITTA tranzaksiyada. Tranzaksiya
   * ichida ro'yxat qayta hisoblanadi va previewHash bilan solishtiriladi (eskirgan bo'lsa 409, hech narsa yozilmaydi).
   * Oylik hisoblash (catch-up) COMMITdan keyin, har shartnomaga alohida (xato natijada, operatsiya yiqilmaydi).
   */
  async confirm(
    ctx: Ctx,
    schoolId: string,
    input: BulkCreateInput & { previewHash: string; idempotencyKey: string },
  ) {
    const startDate = input.startDate ?? `${currentPeriod()}-01`;
    assertPastStartAllowed(ctx, periodOf(startDate));
    const fctx = financeCtx(ctx, schoolId);
    const inputHash = hashOf(normalized(input, startDate));

    const prior = await findOperation(schoolId, input.idempotencyKey);
    if (prior) return replayOrConflict(prior, 'contracts.create', inputHash);

    let done: {
      opId: string;
      contractIds: string[];
      plan: FeePlanDoc;
      startPeriod: string;
      count: number;
    };
    try {
      done = await mongoose.connection.transaction(async (session) => {
        const [op] = await BulkOperation.create(
          [
            {
              schoolId,
              kind: 'contracts.create',
              idempotencyKey: input.idempotencyKey,
              inputHash,
              result: {},
              createdBy: ctx.actor.id,
            },
          ],
          { session },
        );
        const c = await computeCreate(schoolId, { ...input, startDate }, session);
        if (c.preview.previewHash !== input.previewHash)
          throw AppError.conflict("Ro'yxat o'zgargan, qaytadan ko'rib chiqing (yangi preview oling)", [
            { path: 'previewHash', message: `Hozirgi: ${c.preview.previewHash}` },
          ]);
        if (c.toCreate.length === 0)
          throw AppError.validation('Yaratiladigan shartnoma yo‘q', [
            { path: 'classIds', message: "Barcha o'quvchilarda shartnoma bor yoki sinflar bo'sh" },
          ]);

        const yearNo = c.year.startDate.getUTCFullYear();
        const first = await reserveSeq(schoolId, 'contract', String(yearNo), c.toCreate.length, session);
        const now = new Date();
        const docs = c.toCreate.map((t, i) => ({
          schoolId,
          studentId: t.studentId,
          academicYearId: c.year._id,
          number: `${yearNo}-${String(first + i).padStart(4, '0')}`,
          feePlanId: c.plan._id,
          monthlyAmount: c.plan.monthlyAmount, // shartnomada NUSXA
          startDate: c.startDate,
          endDate: null,
          startPeriod: c.startPeriod,
          endPeriod: null,
          status: 'active' as const,
          signedAt: now,
          payerLinkId: t.payer?.linkId ?? null,
          createdBy: ctx.actor.id,
        }));
        const created = await Contract.create(docs, { session, ordered: true });
        const result = {
          counts: {
            students: c.studentsCount,
            skipped: c.skipped.length,
            created: created.length,
          },
          contractIds: created.map((x) => x.id as string),
          numbers: { first: created[0]!.number, last: created[created.length - 1]!.number },
          plan: c.preview.plan,
          startDate: c.startDate,
          startPeriod: c.startPeriod,
          chargeStatus: 'pending',
          charged: { contracts: 0, months: 0 },
          chargeErrors: [] as { contractId: string; message: string }[],
        };
        op.result = result;
        op.markModified('result');
        await op.save({ session });
        return {
          opId: op.id as string,
          contractIds: result.contractIds,
          plan: c.plan,
          startPeriod: c.startPeriod,
          count: created.length,
        };
      });
    } catch (err) {
      if (isBulkKeyRace(err)) {
        // Parallel xuddi shu kalit: boshqa so'rov ulgurdi -> birinchi natija
        const again = await findOperation(schoolId, input.idempotencyKey);
        if (again) return replayOrConflict(again, 'contracts.create', inputHash);
      }
      if (isDuplicateKeyError(err))
        throw AppError.conflict(
          "Shartnomalar o'zgargan (o'quvchida faol shartnoma yoki raqam to'qnashuvi), qaytadan ko'rib chiqing",
        );
      throw err;
    }

    // Commitdan keyin: joriy oygacha hisoblash (idempotent; yiqilganlarni cron/qo'lda hisoblash yopadi)
    const errors: { contractId: string; message: string }[] = [];
    let months = 0;
    let okContracts = 0;
    const upTo = currentPeriod();
    for (let i = 0; i < done.contractIds.length; i += 5) {
      await Promise.all(
        done.contractIds.slice(i, i + 5).map(async (id) => {
          try {
            const r = await chargeContract(id, upTo, fctx);
            months += r.charged.length;
            okContracts++;
          } catch (err) {
            logger.error({ err, contractId: id }, 'Ommaviy shartnoma: hisoblash xatosi');
            errors.push({
              contractId: id,
              message: err instanceof Error ? err.message.slice(0, 200) : 'Xato',
            });
          }
        }),
      );
    }
    await BulkOperation.updateOne(
      { _id: done.opId, schoolId },
      {
        $set: {
          'result.chargeStatus': errors.length ? 'partial' : 'done',
          'result.charged': { contracts: okContracts, months },
          'result.chargeErrors': errors,
        },
      },
    );
    await auditFinance(fctx, 'finance.contract.bulk_create', 'bulk_operation', done.opId, null, {
      count: done.count,
      feePlanId: String(done.plan._id),
      planName: done.plan.name,
      monthlyAmount: done.plan.monthlyAmount,
      startPeriod: done.startPeriod,
      chargeErrors: errors.length,
    });
    const op = await findOperation(schoolId, input.idempotencyKey);
    return bulkResponse(op as NonNullable<typeof op>, false);
  },
};
