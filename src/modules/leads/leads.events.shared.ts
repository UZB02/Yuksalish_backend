import { Types } from 'mongoose';
import {
  AdmissionEvent,
  type AdmissionEventType,
  type IAdmissionEvent,
} from '../../models/AdmissionEvent';
import { AdmissionEventRegistration } from '../../models/AdmissionEventRegistration';
import { Lead, type ILead } from '../../models/Lead';
import { LeadActivity } from '../../models/LeadActivity';
import { LeadTask, type LeadTaskType } from '../../models/LeadTask';
import { clock, tashkentDate } from '../../utils/clock';
import { auditService } from '../audit/audit.service';
import type { LeadCtx } from './leads.gate';
import { recomputeNextAction } from './leads.shared';
import { bumpMaxStage } from './leads.derived';

const TASHKENT_OFFSET_MS = 5 * 3_600_000;

/** Tadbir tugashi: endsAt, bo'lmasa boshlangan Toshkent kunining oxiri */
export function eventEnd(ev: Pick<IAdmissionEvent, 'startsAt' | 'endsAt'>): Date {
  if (ev.endsAt) return ev.endsAt;
  const day = tashkentDate(ev.startsAt);
  return new Date(new Date(`${day}T00:00:00Z`).getTime() - TASHKENT_OFFSET_MS + 24 * 3_600_000);
}

/** Tadbir turiga mos mavjud vazifa turi */
export const TASK_TYPE_OF: Record<AdmissionEventType, LeadTaskType> = {
  open_day: 'meeting',
  test_day: 'test',
  trial_lesson: 'trial',
  interview_day: 'meeting',
};

export const EVENT_TYPE_LABEL: Record<AdmissionEventType, string> = {
  open_day: 'Ochiq eshiklar kuni',
  test_day: 'Test kuni',
  trial_lesson: 'Sinov darsi',
  interview_day: 'Suhbat kuni',
};

/**
 * Sig'imni atomik band qiladi: tadbir (`countEvent`) va/yoki slot uchun BITTA shartli yangilanish.
 * Shart bajarilmasa hech narsa o'zgarmaydi (false). Faqat `planned` tadbirda ishlaydi.
 */
export async function reserveCapacity(
  schoolId: string,
  eventId: Types.ObjectId | string,
  n: number,
  opts: { slotAt: Date | null; countEvent: boolean },
): Promise<boolean> {
  if (n <= 0) return true;
  const conds: Record<string, unknown>[] = [];
  const inc: Record<string, number> = {};
  if (opts.countEvent) {
    conds.push({
      $or: [{ $eq: ['$capacity', null] }, { $lte: [{ $add: ['$registeredCount', n] }, '$capacity'] }],
    });
    inc.registeredCount = n;
  }
  if (opts.slotAt) {
    conds.push({
      $gt: [
        {
          $size: {
            $filter: {
              input: '$slots',
              as: 's',
              cond: {
                $and: [
                  { $eq: ['$$s.at', opts.slotAt] },
                  { $lte: [{ $add: ['$$s.registeredCount', n] }, '$$s.capacity'] },
                ],
              },
            },
          },
        },
        0,
      ],
    });
    inc['slots.$[s].registeredCount'] = n;
  }
  if (!conds.length) return true;
  const res = await AdmissionEvent.updateOne(
    { _id: eventId, schoolId, status: 'planned', $expr: { $and: conds } },
    { $inc: inc },
    opts.slotAt ? { arrayFilters: [{ 's.at': opts.slotAt }] } : {},
  );
  return res.modifiedCount === 1;
}

/** Band qilingan sig'imni qaytaradi (yozilish bekor bo'lganda yoki xato yo'lida) */
export async function releaseCapacity(
  schoolId: string,
  eventId: Types.ObjectId | string,
  n: number,
  opts: { slotAt: Date | null; countEvent: boolean },
) {
  if (n <= 0) return;
  const inc: Record<string, number> = {};
  if (opts.countEvent) inc.registeredCount = -n;
  if (opts.slotAt) inc['slots.$[s].registeredCount'] = -n;
  if (!Object.keys(inc).length) return;
  await AdmissionEvent.updateOne(
    { _id: eventId, schoolId },
    { $inc: inc },
    opts.slotAt ? { arrayFilters: [{ 's.at': opts.slotAt }] } : {},
  );
}

/** Faoliyat jurnaliga tadbir yozuvi */
export async function logEventActivity(
  lc: Pick<LeadCtx, 'schoolId'>,
  leadId: Types.ObjectId | string,
  type: 'meeting' | 'system',
  text: string,
  by: string | null,
) {
  await LeadActivity.create({
    schoolId: lc.schoolId,
    leadId,
    type,
    text,
    by,
    at: clock.now(),
  });
}

/** Yozilishga vazifa yaratadi (mas'ul, bo'lmasa yozgan xodim). taskId qaytadi */
export async function createRegistrationTask(
  lc: LeadCtx,
  lead: Pick<ILead, 'ownerId'> & { _id: Types.ObjectId },
  ev: Pick<IAdmissionEvent, 'type' | 'title' | 'startsAt'>,
  slotAt: Date | null,
): Promise<Types.ObjectId> {
  const t = await LeadTask.create({
    schoolId: lc.schoolId,
    leadId: lead._id,
    type: TASK_TYPE_OF[ev.type],
    dueAt: slotAt ?? ev.startsAt,
    assigneeId: lead.ownerId ?? lc.ctx.actor.id,
    note: ev.title,
    createdBy: lc.ctx.actor.id,
  });
  await recomputeNextAction(lc.schoolId, lead._id);
  return t._id;
}

/** Ochiq vazifani yopadi (done natija bilan yoki cancelled) va nextActionAt ni qayta hisoblaydi */
export async function closeTask(
  lc: Pick<LeadCtx, 'schoolId'> & { ctx?: LeadCtx['ctx'] },
  taskId: Types.ObjectId | null,
  leadId: Types.ObjectId,
  to: { status: 'cancelled' } | { status: 'done'; result: string },
) {
  if (taskId) {
    const set =
      to.status === 'done'
        ? {
            status: 'done',
            doneAt: clock.now(),
            doneBy: lc.ctx?.actor.id ?? null,
            result: to.result,
          }
        : { status: 'cancelled' };
    await LeadTask.updateOne({ _id: taskId, schoolId: lc.schoolId, status: 'open' }, { $set: set });
  }
  await recomputeNextAction(lc.schoolId, leadId);
}

/** "Keldi": lid new|contacted bo'lsa visit ga (faoliyat + audit). Boshqa bosqichlarga tegilmaydi */
export async function autoVisit(lc: LeadCtx, leadId: Types.ObjectId, eventTitle: string) {
  const from = await Lead.findOne({ _id: leadId, schoolId: lc.schoolId, isDeleted: false })
    .select('stage')
    .lean();
  if (!from || (from.stage !== 'new' && from.stage !== 'contacted')) return;
  const now = clock.now();
  const mv = await Lead.updateOne(
    { _id: leadId, schoolId: lc.schoolId, isDeleted: false, stage: from.stage },
    { $set: { stage: 'visit', stageChangedAt: now } },
  );
  if (mv.modifiedCount === 0) return;
  await bumpMaxStage(lc.schoolId, leadId, 'visit');
  await LeadActivity.create({
    schoolId: lc.schoolId,
    leadId,
    type: 'stage',
    text: `Avtomatik: tadbirga keldi — ${eventTitle}`,
    fromStage: from.stage,
    toStage: 'visit',
    by: lc.ctx.actor.id,
    at: now,
  });
  await auditService.log({
    userId: lc.ctx.actor.id,
    schoolId: lc.schoolId,
    action: 'lead.stage',
    entity: 'lead',
    entityId: String(leadId),
    before: { stage: from.stage },
    after: { stage: 'visit', auto: 'event' },
    ip: lc.ctx.ip,
  });
}

/**
 * Lid o'chirilganda yoki `lost` bo'lganda: rejalashtirilgan tadbirlardagi "yozilgan" yozilishlar bekor
 * qilinadi va sig'im qaytariladi (o'rin band bo'lib qolmasin). Vazifalar chaqiruvchida yopiladi.
 */
export async function releaseLeadRegistrations(
  schoolId: string,
  leadId: Types.ObjectId,
  by: string | null,
) {
  const regs = await AdmissionEventRegistration.find({ schoolId, leadId, status: 'registered' });
  for (const r of regs) {
    const ev = await AdmissionEvent.findOne({ _id: r.eventId, schoolId, status: 'planned' })
      .select('title')
      .lean();
    if (!ev) continue;
    const upd = await AdmissionEventRegistration.updateOne(
      { _id: r._id, status: 'registered' },
      { $set: { status: 'cancelled' } },
    );
    if (upd.modifiedCount === 0) continue;
    await releaseCapacity(schoolId, r.eventId, 1, { slotAt: r.slotAt, countEvent: true });
    await LeadActivity.create({
      schoolId,
      leadId,
      type: 'system',
      text: `Tadbirga yozilish bekor qilindi (lid yopildi): ${ev.title}`,
      by,
      at: clock.now(),
    });
  }
}
