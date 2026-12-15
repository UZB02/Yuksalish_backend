import { buildMeta, skipOf } from '../../core/pagination';
import { LeadActivity } from '../../models/LeadActivity';
import { clock } from '../../utils/clock';
import type { LeadCtx } from './leads.gate';
import type { ActivityBody } from './leads.schema';
import { assertNotPurged, findLead, userNames } from './leads.shared';

export const leadActivityService = {
  /** Yangi birinchi. Tahrir/o'chirish yo'q */
  async list(lc: LeadCtx, leadId: string, q: { page: number; limit: number }) {
    const lead = await findLead(lc, leadId);
    const filter = { schoolId: lc.schoolId, leadId: lead._id };
    const [docs, total] = await Promise.all([
      LeadActivity.find(filter)
        .sort({ at: -1, _id: -1 })
        .skip(skipOf(q.page, q.limit))
        .limit(q.limit)
        .lean(),
      LeadActivity.countDocuments(filter),
    ]);
    const names = await userNames(docs.map((d) => d.by));
    return {
      items: docs.map((d) => ({
        id: String(d._id),
        type: d.type,
        outcome: d.outcome ?? null,
        text: d.text ?? '',
        fromStage: d.fromStage ?? null,
        toStage: d.toStage ?? null,
        by: d.by ? { id: String(d.by), fullName: names.get(String(d.by)) ?? null } : null,
        at: d.at,
      })),
      meta: buildMeta(q.page, q.limit, total),
    };
  },

  async add(lc: LeadCtx, leadId: string, input: ActivityBody) {
    const lead = await findLead(lc, leadId);
    assertNotPurged(lead);
    const a = await LeadActivity.create({
      schoolId: lc.schoolId,
      leadId: lead._id,
      type: input.type,
      outcome: input.type === 'call' ? (input.outcome ?? null) : null,
      text: input.text,
      by: lc.ctx.actor.id,
      at: clock.now(),
    });
    return {
      id: a.id as string,
      type: a.type,
      outcome: a.outcome ?? null,
      text: a.text,
      fromStage: null,
      toStage: null,
      by: { id: lc.ctx.actor.id, fullName: lc.ctx.actor.fullName },
      at: a.at,
    };
  },
};
