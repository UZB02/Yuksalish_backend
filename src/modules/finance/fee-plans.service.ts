import type { Ctx } from '../../core/context';
import { AppError } from '../../core/errors';
import { buildMeta, skipOf } from '../../core/pagination';
import { AcademicYear } from '../../models/AcademicYear';
import { ClassModel } from '../../models/Class';
import { FeePlan, type FeePlanDoc } from '../../models/FeePlan';
import { isId, uniq } from '../../utils/helpers';
import { auditFinance } from './finance.audit';
import { financeCtx } from './finance.runtime';

const snapshot = (p: FeePlanDoc) => ({
  name: p.name,
  academicYearId: String(p.academicYearId),
  classIds: p.classIds.map(String),
  gradeLevels: p.gradeLevels,
  monthlyAmount: p.monthlyAmount,
  dueDay: p.dueDay,
  isActive: p.isActive,
});

async function assertClassesInYear(schoolId: string, yearId: string, classIds: string[]) {
  if (classIds.length === 0) return;
  const n = await ClassModel.countDocuments({
    _id: { $in: classIds },
    schoolId,
    academicYearId: yearId,
  });
  if (n !== classIds.length) throw AppError.notFound('Sinf topilmadi');
}

/** Tariflardagi sinf nomlari (bitta so'rov, faqat shu maktab) */
export async function classNamesOf(schoolId: string, plans: FeePlanDoc[]) {
  const ids = uniq(plans.flatMap((p) => p.classIds.map(String)));
  const map = new Map<string, string>();
  if (ids.length === 0) return map;
  const rows = await ClassModel.find({ _id: { $in: ids }, schoolId })
    .select('name')
    .lean();
  for (const r of rows) map.set(String(r._id), r.name);
  return map;
}

export const feePlansService = {
  async list(
    schoolId: string,
    q: { academicYearId?: string; isActive?: boolean; page: number; limit: number },
  ) {
    const filter: Record<string, unknown> = { schoolId };
    if (q.academicYearId) filter.academicYearId = q.academicYearId;
    if (q.isActive !== undefined) filter.isActive = q.isActive;
    const [items, total] = await Promise.all([
      FeePlan.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skipOf(q.page, q.limit))
        .limit(q.limit),
      FeePlan.countDocuments(filter),
    ]);
    return { items, meta: buildMeta(q.page, q.limit, total) };
  },

  async create(
    ctx: Ctx,
    schoolId: string,
    input: {
      academicYearId: string;
      name: string;
      classIds: string[];
      gradeLevels: number[];
      monthlyAmount: number;
      dueDay?: number | null;
    },
  ) {
    if (!(await AcademicYear.exists({ _id: input.academicYearId, schoolId })))
      throw AppError.notFound("O'quv yili topilmadi");
    const classIds = uniq(input.classIds);
    await assertClassesInYear(schoolId, input.academicYearId, classIds);
    const plan = await FeePlan.create({
      schoolId,
      academicYearId: input.academicYearId,
      name: input.name,
      classIds,
      gradeLevels: uniq(input.gradeLevels),
      monthlyAmount: input.monthlyAmount,
      dueDay: input.dueDay ?? null,
      createdBy: ctx.actor.id,
    });
    await auditFinance(
      financeCtx(ctx, schoolId),
      'finance.fee_plan.create',
      'fee_plan',
      plan.id,
      null,
      snapshot(plan),
    );
    return plan;
  },

  async update(
    ctx: Ctx,
    schoolId: string,
    id: string,
    input: {
      name?: string;
      classIds?: string[];
      gradeLevels?: number[];
      monthlyAmount?: number;
      dueDay?: number | null;
      isActive?: boolean;
    },
  ) {
    if (!isId(id)) throw AppError.notFound('Tarif topilmadi');
    const plan = await FeePlan.findOne({ _id: id, schoolId });
    if (!plan) throw AppError.notFound('Tarif topilmadi');
    const before = snapshot(plan);
    if (input.classIds) {
      const classIds = uniq(input.classIds);
      await assertClassesInYear(schoolId, String(plan.academicYearId), classIds);
      plan.set('classIds', classIds);
    }
    if (input.name !== undefined) plan.name = input.name;
    if (input.gradeLevels) plan.set('gradeLevels', uniq(input.gradeLevels));
    if (input.monthlyAmount !== undefined) plan.monthlyAmount = input.monthlyAmount;
    if (input.dueDay !== undefined) plan.dueDay = input.dueDay;
    if (input.isActive !== undefined) plan.isActive = input.isActive;
    await plan.save();
    await auditFinance(
      financeCtx(ctx, schoolId),
      'finance.fee_plan.update',
      'fee_plan',
      plan.id,
      before,
      snapshot(plan),
    );
    return plan;
  },
};
