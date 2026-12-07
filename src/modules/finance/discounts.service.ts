import type { Ctx } from '../../core/context';
import { AppError } from '../../core/errors';
import { buildMeta, skipOf } from '../../core/pagination';
import mongoose from 'mongoose';
import { AcademicYear } from '../../models/AcademicYear';
import { Contract } from '../../models/Contract';
import { Discount, type DiscountDoc, type DiscountKind } from '../../models/Discount';
import { fmtDate } from '../../utils/dates';
import { isId } from '../../utils/helpers';
import { getFinanceSettings } from './finance.config';
import { monthNo, periodOf } from './finance.period';
import { auditFinance } from './finance.audit';
import { financeCtx } from './finance.runtime';
import { markRecalcPending, needsRecalc } from './recalc.service';

const snapshot = (d: DiscountDoc) => ({
  contractId: String(d.contractId),
  percent: d.percent,
  periods: d.periods,
  kind: d.kind,
  reason: d.reason,
  status: d.status,
});

function assertSuperadmin(ctx: Ctx) {
  // Chegirmani FAQAT superadmin yaratadi va bekor qiladi (router ham authorize('superadmin') bilan himoyalaydi)
  if (ctx.actor.role !== 'superadmin')
    throw AppError.forbidden('Chegirmani faqat superadmin boshqaradi');
}

export const discountsService = {
  async list(
    schoolId: string,
    q: {
      contractId?: string;
      studentId?: string;
      status?: 'active' | 'revoked';
      page: number;
      limit: number;
    },
  ) {
    const filter: Record<string, unknown> = { schoolId };
    if (q.contractId) filter.contractId = q.contractId;
    if (q.studentId) filter.studentId = q.studentId;
    if (q.status) filter.status = q.status;
    const [items, total] = await Promise.all([
      Discount.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skipOf(q.page, q.limit))
        .limit(q.limit),
      Discount.countDocuments(filter),
    ]);
    return { items, meta: buildMeta(q.page, q.limit, total) };
  },

  async create(
    ctx: Ctx,
    schoolId: string,
    input: {
      contractId: string;
      percent: number;
      periods: string[];
      kind: DiscountKind;
      reason: string;
    },
  ) {
    assertSuperadmin(ctx);
    const contract = await Contract.findOne({ _id: input.contractId, schoolId });
    if (!contract) throw AppError.notFound('Shartnoma topilmadi');
    if (contract.status !== 'draft' && contract.status !== 'active')
      throw AppError.conflict('Bekor qilingan shartnomaga chegirma qo‘yib bo‘lmaydi');
    // Oylar shartnoma muddati (yoki o'quv yili oxiri) ichida va hisoblanadigan oylardan bo'lishi shart
    const year = await AcademicYear.findOne({ _id: contract.academicYearId, schoolId });
    const settings = await getFinanceSettings(schoolId);
    const lastPeriod =
      contract.endPeriod ?? (year ? periodOf(fmtDate(year.endDate) as string) : '9999-12');
    const bad = input.periods.filter(
      (p) =>
        p < contract.startPeriod || p > lastPeriod || !settings.billableMonths.includes(monthNo(p)),
    );
    if (bad.length)
      throw AppError.validation(
        'Chegirma oylari shartnoma muddati va hisoblanadigan oylar ichida bo‘lishi kerak',
        [{ path: 'periods', message: `Mos kelmaydi: ${bad.join(', ')}` }],
      );
    const discount = await mongoose.connection.transaction(async (session) => {
      const [d] = await Discount.create(
        [
          {
            schoolId,
            contractId: contract._id,
            studentId: contract.studentId,
            percent: input.percent,
            periods: [...input.periods].sort(),
            kind: input.kind,
            reason: input.reason,
            status: 'active',
            approvedBy: ctx.actor.id,
            createdBy: ctx.actor.id,
          },
        ],
        { session },
      );
      // Versiya oshadi: parallel hisoblash tranzaksiyasi to'qnashadi va chegirmani hisobga oladi
      const bump = await Contract.updateOne(
        { _id: contract._id, schoolId, status: { $in: ['draft', 'active'] } },
        { $inc: { version: 1 } },
        { session },
      );
      // Parallel tugatish/bekor qilish: chegirma yozilmaydi (tranzaksiya bekor)
      if (bump.modifiedCount !== 1)
        throw AppError.conflict('Shartnoma holati o‘zgargan, qayta urining');
      return d as NonNullable<typeof d>;
    });
    await auditFinance(
      financeCtx(ctx, schoolId),
      'finance.discount.create',
      'discount',
      discount.id,
      null,
      snapshot(discount),
    );
    return {
      discount,
      needsRecalc: await markRecalcPending(schoolId, contract._id, await needsRecalc(contract)),
    };
  },

  async revoke(ctx: Ctx, schoolId: string, id: string, reason: string) {
    assertSuperadmin(ctx);
    if (!isId(id)) throw AppError.notFound('Chegirma topilmadi');
    const before = await Discount.findOne({ _id: id, schoolId });
    if (!before) throw AppError.notFound('Chegirma topilmadi');
    const discount = await mongoose.connection.transaction(async (session) => {
      const d = await Discount.findOneAndUpdate(
        { _id: id, schoolId, status: 'active' },
        {
          $set: {
            status: 'revoked',
            revokedBy: ctx.actor.id,
            revokedAt: new Date(),
            revokeReason: reason,
          },
        },
        { returnDocument: 'after', session },
      );
      if (d) {
        const bump = await Contract.updateOne(
          { _id: d.contractId, schoolId, status: { $in: ['draft', 'active', 'terminated'] } },
          { $inc: { version: 1 } },
          { session },
        );
        if (bump.modifiedCount !== 1)
          throw AppError.conflict('Shartnoma holati o‘zgargan, qayta urining');
      }
      return d;
    });
    if (!discount) throw AppError.conflict('Chegirma allaqachon bekor qilingan');
    await auditFinance(
      financeCtx(ctx, schoolId),
      'finance.discount.revoke',
      'discount',
      discount.id,
      snapshot(before),
      snapshot(discount),
    );
    const contract = await Contract.findOne({ _id: discount.contractId, schoolId });
    return {
      discount,
      needsRecalc: contract
        ? await markRecalcPending(schoolId, contract._id, await needsRecalc(contract))
        : false,
    };
  },
};
