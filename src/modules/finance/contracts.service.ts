import mongoose, { type ClientSession } from 'mongoose';
import type { Ctx } from '../../core/context';
import { AppError } from '../../core/errors';
import { buildMeta, skipOf } from '../../core/pagination';
import { AcademicYear } from '../../models/AcademicYear';
import { Contract, type ContractDoc } from '../../models/Contract';
import { ContractAmendment } from '../../models/ContractAmendment';
import { Discount } from '../../models/Discount';
import { FeePlan } from '../../models/FeePlan';
import { FinanceCounter, type CounterKind } from '../../models/FinanceCounter';
import { ParentLink } from '../../models/ParentLink';
import { Student } from '../../models/Student';
import { todayTashkent } from '../../utils/clock';
import { fmtDate } from '../../utils/dates';
import { escapeRegex, isDuplicateKeyError, isId, uniq } from '../../utils/helpers';
import { billablePeriodsOf } from './charges.compute';
import { chargeContract } from './charges.service';
import { ClassModel } from '../../models/Class';
import { auditFinance } from './finance.audit';
import { toContractRichDto, type ContractExtra } from './finance.dto';
import { getFinanceSettings } from './finance.config';
import { addMonths, currentPeriod, periodOf, periodsInRange } from './finance.period';
import { canApprove, financeCtx } from './finance.runtime';
import { markRecalcPending, needsRecalc } from './recalc.service';

const snapshot = (c: ContractDoc) => ({
  number: c.number,
  studentId: String(c.studentId),
  status: c.status,
  monthlyAmount: c.monthlyAmount,
  startDate: c.startDate,
  endDate: c.endDate,
});

export async function nextSeq(
  schoolId: string,
  kind: CounterKind,
  key: string,
  session: ClientSession,
): Promise<number> {
  const c = await FinanceCounter.findOneAndUpdate(
    { schoolId, kind, key },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after', session },
  );
  return (c as NonNullable<typeof c>).seq;
}

/** Joriy oydan OLDINGI hisoblanadigan oylar soni (catch-up ko'rsatkichi) */
async function pastMonthsCount(schoolId: string, c: ContractDoc): Promise<number> {
  const prev = addMonths(currentPeriod(), -1);
  const last = c.endPeriod && c.endPeriod < prev ? c.endPeriod : prev;
  const settings = await getFinanceSettings(schoolId);
  return billablePeriodsOf(c, settings, periodsInRange(c.startPeriod, last)).length;
}

export function assertPastStartAllowed(ctx: Ctx, startPeriod: string) {
  if (startPeriod < currentPeriod() && !canApprove(financeCtx(ctx, '')))
    throw AppError.forbidden(
      "O'tgan oydan boshlangan shartnoma uchun finance.approve ruxsati kerak",
    );
}

/**
 * Shu o'quvchi+yil uchun BOSHQA faol/tugatilgan shartnoma (qoralama emas) oylari bilan kesishsa 409
 * (kelajak endDate li tugatilgan + yangi faol shartnoma bir oyni ikki marta hisoblamasligi uchun)
 */
async function assertNoPeriodOverlap(
  schoolId: string,
  c: { studentId: unknown; academicYearId: unknown; startPeriod: string; endPeriod: string | null },
  excludeId?: string,
) {
  const filter: Record<string, unknown> = {
    schoolId,
    studentId: c.studentId,
    academicYearId: c.academicYearId,
    status: { $in: ['active', 'terminated'] },
    $and: [
      { $or: [{ endPeriod: null }, { endPeriod: { $gte: c.startPeriod } }] },
      ...(c.endPeriod ? [{ startPeriod: { $lte: c.endPeriod } }] : []),
    ],
  };
  if (excludeId) filter._id = { $ne: excludeId };
  if (await Contract.exists(filter))
    throw AppError.conflict("Bu o'quvchida shu davrga to'g'ri keladigan boshqa shartnoma mavjud");
}

async function load(schoolId: string, id: string): Promise<ContractDoc> {
  if (!isId(id)) throw AppError.notFound('Shartnoma topilmadi');
  const c = await Contract.findOne({ _id: id, schoolId });
  if (!c) throw AppError.notFound('Shartnoma topilmadi');
  return c;
}

/**
 * Shartnomalar uchun ko'rsatish maydonlari: o'quvchi/sinf/tarif/joriy oy chegirmasi.
 * N+1 yo'q: har biri bitta `$in` so'rov, hammasi schoolId bilan cheklangan.
 */
async function extrasOf(schoolId: string, contracts: ContractDoc[]) {
  const studentIds = uniq(contracts.map((c) => String(c.studentId)));
  const planIds = uniq(contracts.flatMap((c) => (c.feePlanId ? [String(c.feePlanId)] : [])));
  const contractIds = contracts.map((c) => c._id);
  const [students, plans, discounts] = await Promise.all([
    Student.find({ _id: { $in: studentIds }, schoolId })
      .select('fullName classId')
      .lean(),
    planIds.length
      ? FeePlan.find({ _id: { $in: planIds }, schoolId })
          .select('name')
          .lean()
      : Promise.resolve([]),
    Discount.find({
      schoolId,
      contractId: { $in: contractIds },
      status: 'active',
      periods: currentPeriod(),
    })
      .select('contractId percent')
      .lean(),
  ]);
  const classIds = uniq(students.map((s) => String(s.classId)));
  const classes = classIds.length
    ? await ClassModel.find({ _id: { $in: classIds }, schoolId })
        .select('name')
        .lean()
    : [];
  const className = new Map(classes.map((c) => [String(c._id), c.name]));
  const studentOf = new Map(students.map((s) => [String(s._id), s]));
  const planName = new Map(plans.map((p) => [String(p._id), p.name]));
  const bp = new Map<string, number>();
  for (const d of discounts)
    bp.set(String(d.contractId), (bp.get(String(d.contractId)) ?? 0) + Math.round(d.percent * 100));
  return new Map<string, ContractExtra>(
    contracts.map((c) => {
      const s = studentOf.get(String(c.studentId));
      return [
        c.id,
        {
          student: {
            id: String(c.studentId),
            fullName: s?.fullName ?? '',
            className: s ? (className.get(String(s.classId)) ?? null) : null,
          },
          feePlanName: c.feePlanId ? (planName.get(String(c.feePlanId)) ?? null) : null,
          currentDiscountPercent: Math.min(bp.get(c.id) ?? 0, 10000) / 100,
        },
      ] as const;
    }),
  );
}

export const contractsService = {
  async list(
    schoolId: string,
    q: {
      studentId?: string;
      academicYearId?: string;
      status?: string;
      q?: string;
      classId?: string;
      recalcPending?: boolean;
      page: number;
      limit: number;
    },
  ) {
    const filter: Record<string, unknown> = { schoolId };
    if (q.studentId) filter.studentId = q.studentId;
    if (q.academicYearId) filter.academicYearId = q.academicYearId;
    if (q.status) filter.status = q.status;
    if (q.recalcPending === true) filter.recalcPendingAt = { $ne: null };
    if (q.recalcPending === false) filter.recalcPendingAt = null;
    if (q.q || q.classId) {
      // O'quvchi bo'yicha qidiruv (regex ESCAPE qilingan) va/yoki sinf
      const sf: Record<string, unknown> = { schoolId };
      if (q.q) sf.fullName = { $regex: escapeRegex(q.q), $options: 'i' };
      if (q.classId) sf.classId = q.classId;
      const ids = (await Student.find(sf).select('_id').lean()).map((s) => s._id);
      filter.$and = [{ studentId: { $in: ids } }];
    }
    const [items, total] = await Promise.all([
      Contract.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skipOf(q.page, q.limit))
        .limit(q.limit),
      Contract.countDocuments(filter),
    ]);
    const extras = await extrasOf(schoolId, items);
    return {
      items: items.map((c) => toContractRichDto(c, extras.get(c.id) as ContractExtra)),
      meta: buildMeta(q.page, q.limit, total),
    };
  },

  async get(schoolId: string, id: string) {
    const contract = await load(schoolId, id);
    const [amendments, discounts] = await Promise.all([
      ContractAmendment.find({ schoolId, contractId: contract._id }).sort({ number: 1 }),
      Discount.find({ schoolId, contractId: contract._id }).sort({ createdAt: 1 }),
    ]);
    const extra = (await extrasOf(schoolId, [contract])).get(contract.id) as ContractExtra;
    return { contract, amendments, discounts, extra };
  },

  async create(
    ctx: Ctx,
    schoolId: string,
    input: {
      studentId: string;
      academicYearId: string;
      feePlanId?: string | null;
      monthlyAmount?: number;
      startDate: string;
      endDate?: string | null;
      payerLinkId?: string | null;
    },
  ) {
    const startPeriod = periodOf(input.startDate);
    assertPastStartAllowed(ctx, startPeriod);

    const [student, year] = await Promise.all([
      Student.findOne({ _id: input.studentId, schoolId, isDeleted: false }).select('_id'),
      AcademicYear.findOne({ _id: input.academicYearId, schoolId }),
    ]);
    if (!student) throw AppError.notFound("O'quvchi topilmadi");
    if (!year) throw AppError.notFound("O'quv yili topilmadi");

    let amount = input.monthlyAmount;
    if (input.feePlanId) {
      const plan = await FeePlan.findOne({ _id: input.feePlanId, schoolId });
      if (!plan) throw AppError.notFound('Tarif topilmadi');
      if (!plan.isActive)
        throw AppError.validation('Tarif nofaol', [
          { path: 'feePlanId', message: 'Nofaol tarif bilan shartnoma tuzib bo‘lmaydi' },
        ]);
      if (String(plan.academicYearId) !== String(year._id))
        throw AppError.validation("Tarif boshqa o'quv yiliga tegishli", [
          { path: 'feePlanId', message: "Tarif shu o'quv yiliga tegishli emas" },
        ]);
      amount ??= plan.monthlyAmount; // shartnomada NUSXA saqlanadi
    }
    if (amount === undefined)
      throw AppError.validation('Oylik summa kerak', [
        { path: 'monthlyAmount', message: 'monthlyAmount yoki feePlanId berilishi kerak' },
      ]);

    const yStart = fmtDate(year.startDate) as string;
    const yEnd = fmtDate(year.endDate) as string;
    const endDate = input.endDate ?? null;
    if (input.startDate < yStart || input.startDate > yEnd)
      throw AppError.validation("Boshlanish sanasi o'quv yili ichida bo'lishi kerak", [
        { path: 'startDate', message: `${yStart}..${yEnd}` },
      ]);
    if (endDate && (endDate < input.startDate || endDate > yEnd))
      throw AppError.validation(
        "Tugash sanasi boshlanishdan keyin va o'quv yili ichida bo'lishi kerak",
        [{ path: 'endDate', message: `${input.startDate}..${yEnd}` }],
      );

    if (input.payerLinkId) {
      const link = await ParentLink.findOne({
        _id: input.payerLinkId,
        schoolId,
        studentId: input.studentId,
      });
      if (!link) throw AppError.notFound("To'lovchi bog'lanishi topilmadi");
    }
    await assertNoPeriodOverlap(schoolId, {
      studentId: input.studentId,
      academicYearId: year._id,
      startPeriod,
      endPeriod: endDate ? periodOf(endDate) : null,
    });

    const contract = await mongoose.connection.transaction(async (session) => {
      const seq = await nextSeq(
        schoolId,
        'contract',
        String(year.startDate.getUTCFullYear()),
        session,
      );
      const [c] = await Contract.create(
        [
          {
            schoolId,
            studentId: input.studentId,
            academicYearId: year._id,
            number: `${year.startDate.getUTCFullYear()}-${String(seq).padStart(4, '0')}`,
            feePlanId: input.feePlanId ?? null,
            monthlyAmount: amount,
            startDate: input.startDate,
            endDate,
            startPeriod,
            endPeriod: endDate ? periodOf(endDate) : null,
            status: 'draft',
            payerLinkId: input.payerLinkId ?? null,
            createdBy: ctx.actor.id,
          },
        ],
        { session },
      );
      return c as ContractDoc;
    });
    await auditFinance(
      financeCtx(ctx, schoolId),
      'finance.contract.create',
      'contract',
      contract.id,
      null,
      snapshot(contract),
    );
    return { contract, pastMonthsToCharge: await pastMonthsCount(schoolId, contract) };
  },

  /** draft -> active; o'tgan oylar avtomatik hisoblanadi (catch-up) */
  async activate(ctx: Ctx, schoolId: string, id: string) {
    const existing = await load(schoolId, id);
    if (existing.status !== 'draft')
      throw AppError.conflict('Faqat qoralama shartnoma faollashtiriladi');
    assertPastStartAllowed(ctx, existing.startPeriod);
    await assertNoPeriodOverlap(schoolId, existing, id);
    const pastMonthsToCharge = await pastMonthsCount(schoolId, existing);

    let contract: ContractDoc | null;
    try {
      contract = await Contract.findOneAndUpdate(
        { _id: id, schoolId, status: 'draft' },
        { $set: { status: 'active', signedAt: new Date() } },
        { returnDocument: 'after' },
      );
    } catch (err) {
      if (isDuplicateKeyError(err))
        throw AppError.conflict("Bu o'quvchida shu o'quv yili uchun faol shartnoma mavjud");
      throw err;
    }
    if (!contract) throw AppError.conflict('Faqat qoralama shartnoma faollashtiriladi');
    const fctx = financeCtx(ctx, schoolId);
    await auditFinance(
      fctx,
      'finance.contract.activate',
      'contract',
      contract.id,
      snapshot(existing),
      snapshot(contract),
    );
    const r = await chargeContract(contract.id, currentPeriod(), fctx);
    return { contract, charged: r.charged, pastMonthsToCharge };
  },

  /** Shartnomani tugatish: endDate dan keyingi oylar hisoblanmaydi. Allaqachon hisoblanganlar uchun needsRecalc */
  async terminate(
    ctx: Ctx,
    schoolId: string,
    id: string,
    input: { endDate?: string; reason: string },
  ) {
    const existing = await load(schoolId, id);
    if (existing.status !== 'active') throw AppError.conflict('Faqat faol shartnoma tugatiladi');
    const endDate = input.endDate ?? todayTashkent();
    const year = await AcademicYear.findOne({ _id: existing.academicYearId, schoolId });
    const yEnd = year ? (fmtDate(year.endDate) as string) : null;
    if (existing.endDate && endDate > existing.endDate)
      throw AppError.validation(
        "Tugash sanasi shartnomadagi tugash sanasidan keyin bo'lishi mumkin emas",
        [{ path: 'endDate', message: `Eng ko'pi bilan ${existing.endDate}` }],
      );
    if (endDate < existing.startDate || (yEnd && endDate > yEnd))
      throw AppError.validation(
        "Tugash sanasi boshlanishdan keyin va o'quv yili ichida bo'lishi kerak",
        [{ path: 'endDate', message: `${existing.startDate}..${yEnd ?? ''}` }],
      );

    const contract = await Contract.findOneAndUpdate(
      { _id: id, schoolId, status: 'active' },
      {
        $set: {
          status: 'terminated',
          endDate,
          endPeriod: periodOf(endDate),
          terminatedAt: new Date(),
          terminationReason: input.reason,
        },
        $inc: { version: 1 },
      },
      { returnDocument: 'after' },
    );
    if (!contract) throw AppError.conflict('Faqat faol shartnoma tugatiladi');
    const fctx = financeCtx(ctx, schoolId);
    await auditFinance(
      fctx,
      'finance.contract.terminate',
      'contract',
      contract.id,
      snapshot(existing),
      {
        ...snapshot(contract),
        reason: input.reason,
      },
    );
    // Tugash oyigacha (joriy oydan oshmagan) hisoblanmaganlarini hisoblab qo'yamiz
    const upTo =
      contract.endPeriod && contract.endPeriod < currentPeriod()
        ? contract.endPeriod
        : currentPeriod();
    await chargeContract(contract.id, upTo, fctx);
    const pending = await markRecalcPending(schoolId, contract._id, await needsRecalc(contract));
    if (pending) {
      const fresh = await Contract.findOne({ _id: contract._id, schoolId });
      if (fresh) contract.recalcPendingAt = fresh.recalcPendingAt ?? null;
    }
    return { contract, needsRecalc: pending };
  },

  /** Qoralamani bekor qilish (faqat draft; hisoblash bo'lmagani uchun xavfsiz) */
  async cancel(ctx: Ctx, schoolId: string, id: string, reason: string) {
    const existing = await load(schoolId, id);
    if (existing.status !== 'draft')
      throw AppError.conflict('Faqat qoralama shartnoma bekor qilinadi');
    const contract = await Contract.findOneAndUpdate(
      { _id: id, schoolId, status: 'draft' },
      { $set: { status: 'cancelled', terminatedAt: new Date(), terminationReason: reason } },
      { returnDocument: 'after' },
    );
    if (!contract) throw AppError.conflict('Faqat qoralama shartnoma bekor qilinadi');
    await auditFinance(
      financeCtx(ctx, schoolId),
      'finance.contract.cancel',
      'contract',
      contract.id,
      snapshot(existing),
      { ...snapshot(contract), reason },
    );
    return contract;
  },

  /** Qo'shimcha kelishuv: effectiveFrom dan yangi oylik summa. O'tgan oylar uchun needsRecalc */
  async addAmendment(
    ctx: Ctx,
    schoolId: string,
    id: string,
    input: { effectiveFrom: string; monthlyAmount: number; reason: string },
  ) {
    const contract = await load(schoolId, id);
    if (contract.status === 'terminated' || contract.status === 'cancelled')
      throw AppError.conflict('Bekor qilingan shartnomaga qo‘shimcha kelishuv qo‘shib bo‘lmaydi');
    const year = await AcademicYear.findOne({ _id: contract.academicYearId, schoolId });
    const yearEndPeriod = year ? periodOf(fmtDate(year.endDate) as string) : null;
    if (yearEndPeriod && input.effectiveFrom > yearEndPeriod)
      throw AppError.validation(
        "Amal qilish oyi o'quv yili tugagandan keyin bo'lishi mumkin emas",
        [{ path: 'effectiveFrom', message: `Eng ko'pi bilan ${yearEndPeriod}` }],
      );
    if (
      input.effectiveFrom < contract.startPeriod ||
      (contract.endPeriod && input.effectiveFrom > contract.endPeriod)
    )
      throw AppError.validation('Amal qilish oyi shartnoma muddati ichida bo‘lishi kerak', [
        { path: 'effectiveFrom', message: `${contract.startPeriod}..${contract.endPeriod ?? ''}` },
      ]);
    const amendment = await mongoose.connection.transaction(async (session) => {
      const number = await nextSeq(schoolId, 'amendment', contract.id, session);
      const [a] = await ContractAmendment.create(
        [
          {
            schoolId,
            contractId: contract._id,
            number,
            effectiveFrom: input.effectiveFrom,
            monthlyAmount: input.monthlyAmount,
            reason: input.reason,
            createdBy: ctx.actor.id,
          },
        ],
        { session },
      );
      const bump = await Contract.updateOne(
        { _id: contract._id, schoolId, status: { $in: ['draft', 'active'] } },
        { $inc: { version: 1 } },
        { session },
      );
      // Parallel tugatish/bekor qilish: kelishuv yozilmaydi (tranzaksiya bekor)
      if (bump.modifiedCount !== 1)
        throw AppError.conflict('Shartnoma holati o‘zgargan, qayta urining');
      return a as NonNullable<typeof a>;
    });
    await auditFinance(
      financeCtx(ctx, schoolId),
      'finance.amendment.create',
      'contract',
      contract.id,
      null,
      {
        number: amendment.number,
        effectiveFrom: amendment.effectiveFrom,
        monthlyAmount: amendment.monthlyAmount,
        reason: amendment.reason,
      },
    );
    return {
      amendment,
      needsRecalc: await markRecalcPending(schoolId, contract._id, await needsRecalc(contract)),
    };
  },
};
