import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { AdmissionTarget } from '../../models/AdmissionTarget';
import { LeadSourceCost } from '../../models/LeadSourceCost';
import { isId } from '../../utils/helpers';
import { addDaysStr, todayTashkent } from '../../utils/clock';
import { auditService } from '../audit/audit.service';
import { periodsInRange } from '../finance/finance.period';
import type { LeadCtx } from './leads.gate';
import { resolveYear } from './leads.reports.service';
import type { CostBody, TargetsBody } from './leads.reports.schema';

const targetDto = (t: { grade: number; targetCount: number }) => ({
  grade: t.grade,
  targetCount: t.targetCount,
});

const costDto = (c: {
  _id: Types.ObjectId;
  source: string;
  period: string;
  amount: number;
  note?: string;
}) => ({
  id: String(c._id),
  source: c.source,
  period: c.period,
  amount: c.amount,
  note: c.note ?? '',
});

export const leadPlanService = {
  /** Reja: 0..11 sinflar (kiritilmagani 0). O'quv yili berilmasa faol yil */
  async listTargets(lc: LeadCtx, academicYearId?: string) {
    const year = await resolveYear(lc.schoolId, academicYearId);
    const rows = year
      ? await AdmissionTarget.find({ schoolId: lc.schoolId, academicYearId: year.id }).lean()
      : [];
    const m = new Map(rows.map((r) => [r.grade, r.targetCount]));
    return {
      academicYear: year,
      items: Array.from({ length: 12 }, (_, grade) =>
        targetDto({ grade, targetCount: m.get(grade) ?? 0 }),
      ),
    };
  },

  /** Faqat superadmin (marshrutda). Berilgan sinflar upsert, qolganlariga tegilmaydi */
  async putTargets(lc: LeadCtx, body: TargetsBody) {
    const year = await resolveYear(lc.schoolId, body.academicYearId); // boshqa maktab yili -> 404
    const before = await leadPlanService.listTargets(lc, year!.id);
    await AdmissionTarget.bulkWrite(
      body.items.map((i) => ({
        updateOne: {
          filter: { schoolId: lc.schoolId, academicYearId: year!.id, grade: i.grade },
          update: { $set: { targetCount: i.targetCount } },
          upsert: true,
        },
      })),
    );
    const after = await leadPlanService.listTargets(lc, year!.id);
    await auditService.log({
      userId: lc.ctx.actor.id,
      schoolId: lc.schoolId,
      action: 'lead.target.update',
      entity: 'admissionTarget',
      entityId: year!.id,
      before: { items: before.items.filter((i) => i.targetCount) },
      after: { items: after.items.filter((i) => i.targetCount) },
      ip: lc.ctx.ip,
    });
    return after;
  },

  /** from/to (kun) -> oylar; standart oxirgi 12 oy */
  async listCosts(lc: LeadCtx, q: { from?: string; to?: string }) {
    const to = (q.to ?? todayTashkent()).slice(0, 7);
    const from = (q.from ?? addDaysStr(todayTashkent(), -365)).slice(0, 7);
    if (from > to) throw AppError.validation("Davr boshi oxiridan keyin bo'lmasligi kerak");
    const periods = periodsInRange(from, to);
    if (periods.length > 36) throw AppError.validation('Davr ko`pi bilan 36 oy bo`lishi mumkin');
    const rows = await LeadSourceCost.find({
      schoolId: lc.schoolId,
      period: { $in: periods },
    })
      .sort({ period: -1, source: 1 })
      .lean();
    return rows.map(costDto);
  },

  /** Upsert (source+period bo'yicha) */
  async putCost(lc: LeadCtx, body: CostBody) {
    const filter = { schoolId: lc.schoolId, source: body.source, period: body.period };
    const prev = await LeadSourceCost.findOne(filter).lean();
    const doc = await LeadSourceCost.findOneAndUpdate(
      filter,
      { $set: { amount: body.amount, note: body.note, updatedBy: lc.ctx.actor.id } },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    ).lean();
    await auditService.log({
      userId: lc.ctx.actor.id,
      schoolId: lc.schoolId,
      action: 'lead.cost.upsert',
      entity: 'leadSourceCost',
      entityId: String(doc!._id),
      before: prev ? { amount: prev.amount, note: prev.note } : null,
      after: { source: body.source, period: body.period, amount: body.amount, note: body.note },
      ip: lc.ctx.ip,
    });
    return costDto(doc!);
  },

  async deleteCost(lc: LeadCtx, id: string) {
    const doc = isId(id)
      ? await LeadSourceCost.findOneAndDelete({ _id: id, schoolId: lc.schoolId }).lean()
      : null;
    if (!doc) throw AppError.notFound('Xarajat yozuvi topilmadi');
    await auditService.log({
      userId: lc.ctx.actor.id,
      schoolId: lc.schoolId,
      action: 'lead.cost.delete',
      entity: 'leadSourceCost',
      entityId: id,
      before: { source: doc.source, period: doc.period, amount: doc.amount },
      after: null,
      ip: lc.ctx.ip,
    });
  },
};
