import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { Lead } from '../../models/Lead';
import { LeadActivity } from '../../models/LeadActivity';
import {
  LeadTask,
  type ILeadTask,
  type LeadTaskDoc,
  type LeadTaskStatus,
} from '../../models/LeadTask';
import { addDaysStr, clock, todayTashkent } from '../../utils/clock';
import { isId } from '../../utils/helpers';
import { maskPhoneValue } from '../../utils/phone';
import { auditService } from '../audit/audit.service';
import type { LeadCtx } from './leads.gate';
import type { CompleteBody, TaskCreateBody, TaskUpdateBody } from './leads.schema';
import {
  assertNotPurged,
  assertStaffUser,
  findLead,
  recomputeNextAction,
  userNames,
} from './leads.shared';

const TASHKENT_OFFSET_MS = 5 * 3_600_000;
/** Toshkent kuni (YYYY-MM-DD) boshlanishi, UTC Date sifatida */
const dayStart = (date: string) =>
  new Date(new Date(`${date}T00:00:00Z`).getTime() - TASHKENT_OFFSET_MS);

type TaskLike = ILeadTask & { _id: Types.ObjectId };

function toTaskDto(t: TaskLike, names: Map<string, string>) {
  const assignee = t.assigneeId ? String(t.assigneeId) : null;
  return {
    id: String(t._id),
    leadId: String(t.leadId),
    type: t.type,
    dueAt: t.dueAt,
    assigneeId: assignee,
    assignee: assignee ? { id: assignee, fullName: names.get(assignee) ?? null } : null,
    note: t.note ?? '',
    status: t.status,
    doneAt: t.doneAt ?? null,
    doneBy: t.doneBy ? String(t.doneBy) : null,
    result: t.result ?? '',
    isOverdue: t.status === 'open' && t.dueAt.getTime() < clock.now().getTime(),
    createdAt: t.createdAt,
  };
}

async function oneDto(t: TaskLike) {
  return toTaskDto(t, await userNames([t.assigneeId]));
}

async function findTask(lc: LeadCtx, taskId: string, leadId?: string): Promise<LeadTaskDoc> {
  const t = isId(taskId)
    ? await LeadTask.findOne({
        _id: taskId,
        schoolId: lc.schoolId,
        ...(leadId ? { leadId } : {}),
      })
    : null;
  if (!t) throw AppError.notFound('Vazifa topilmadi');
  // Lidga kirish huquqi (maktab, o'chirilmagan, ownerScope) tekshiriladi
  await findLead(lc, String(t.leadId));
  return t;
}

export const leadTasksService = {
  async list(lc: LeadCtx, leadId: string, status?: LeadTaskStatus) {
    const lead = await findLead(lc, leadId);
    const docs = await LeadTask.find({
      schoolId: lc.schoolId,
      leadId: lead._id,
      ...(status ? { status } : {}),
    })
      .sort({ dueAt: 1, _id: 1 })
      .lean();
    const names = await userNames(docs.map((d) => d.assigneeId));
    return { items: docs.map((d) => toTaskDto(d, names)) };
  },

  async create(lc: LeadCtx, leadId: string, input: TaskCreateBody) {
    const lead = await findLead(lc, leadId);
    assertNotPurged(lead);
    const assigneeId = input.assigneeId ?? (lead.ownerId ? String(lead.ownerId) : lc.ctx.actor.id);
    await assertStaffUser(lc.schoolId, assigneeId, 'assigneeId');
    const t = await LeadTask.create({
      schoolId: lc.schoolId,
      leadId: lead._id,
      type: input.type,
      dueAt: input.dueAt,
      assigneeId,
      note: input.note,
      createdBy: lc.ctx.actor.id,
    });
    await recomputeNextAction(lc.schoolId, lead._id);
    await auditService.log({
      userId: lc.ctx.actor.id,
      schoolId: lc.schoolId,
      action: 'lead.task.create',
      entity: 'lead',
      entityId: lead.id,
      after: { taskId: t.id, type: t.type, dueAt: t.dueAt, assigneeId },
      ip: lc.ctx.ip,
    });
    return oneDto(t);
  },

  async update(lc: LeadCtx, leadId: string, taskId: string, patch: TaskUpdateBody) {
    const t = await findTask(lc, taskId, leadId);
    if (t.status !== 'open') throw AppError.conflict('Faqat ochiq vazifani tahrirlash mumkin');
    if (patch.type !== undefined) t.type = patch.type;
    if (patch.dueAt !== undefined) t.dueAt = patch.dueAt;
    if (patch.note !== undefined) t.note = patch.note;
    if (patch.assigneeId !== undefined) {
      await assertStaffUser(lc.schoolId, patch.assigneeId, 'assigneeId');
      t.assigneeId = new Types.ObjectId(patch.assigneeId);
    }
    await t.save();
    await recomputeNextAction(lc.schoolId, t.leadId);
    return oneDto(t);
  },

  /** "O'chirish" = bekor qilish (status: cancelled): tarix saqlanadi, ro'yxat va "Mening vazifalarim" dan chiqadi */
  async cancel(lc: LeadCtx, leadId: string, taskId: string) {
    const t = await findTask(lc, taskId, leadId);
    if (t.status !== 'open') throw AppError.conflict('Faqat ochiq vazifani bekor qilish mumkin');
    t.status = 'cancelled';
    await t.save();
    await recomputeNextAction(lc.schoolId, t.leadId);
    return oneDto(t);
  },

  async complete(lc: LeadCtx, taskId: string, input: CompleteBody) {
    const t0 = await findTask(lc, taskId);
    const now = clock.now();
    // Poyga himoyasi: ikki marta bajarilmasin
    const t = await LeadTask.findOneAndUpdate(
      { _id: t0._id, schoolId: lc.schoolId, status: 'open' },
      { $set: { status: 'done', doneAt: now, doneBy: lc.ctx.actor.id, result: input.result } },
      { returnDocument: 'after' },
    );
    if (!t) throw AppError.conflict('Vazifa allaqachon bajarilgan yoki bekor qilingan');

    const isCall = t.type === 'call';
    await LeadActivity.create({
      schoolId: lc.schoolId,
      leadId: t.leadId,
      type: isCall ? 'call' : t.type === 'meeting' || t.type === 'trial' ? 'meeting' : 'note',
      outcome: isCall ? (input.outcome ?? null) : null,
      text: input.result,
      by: lc.ctx.actor.id,
      at: now,
    });

    let next: Awaited<ReturnType<typeof oneDto>> | null = null;
    if (input.next) {
      const lead = await Lead.findOne({ _id: t.leadId, schoolId: lc.schoolId })
        .select('ownerId')
        .lean();
      const assigneeId =
        input.next.assigneeId ?? (lead?.ownerId ? String(lead.ownerId) : lc.ctx.actor.id);
      await assertStaffUser(lc.schoolId, assigneeId, 'next.assigneeId');
      const n = await LeadTask.create({
        schoolId: lc.schoolId,
        leadId: t.leadId,
        type: input.next.type,
        dueAt: input.next.dueAt,
        assigneeId,
        note: input.next.note,
        createdBy: lc.ctx.actor.id,
      });
      next = await oneDto(n);
    }
    await recomputeNextAction(lc.schoolId, t.leadId);
    return { task: await oneDto(t), next };
  },

  /** Mening ochiq vazifalarim (Asia/Tashkent kunlari) + tab sonlari */
  async my(lc: LeadCtx, bucket?: 'overdue' | 'today' | 'tomorrow' | 'week') {
    const me = lc.ctx.actor.id;
    const now = clock.now();
    const today = todayTashkent();
    const start = dayStart(today);
    const ranges = {
      overdue: { $lt: now },
      today: { $gte: start, $lt: dayStart(addDaysStr(today, 1)) },
      tomorrow: { $gte: dayStart(addDaysStr(today, 1)), $lt: dayStart(addDaysStr(today, 2)) },
      week: { $gte: start, $lt: dayStart(addDaysStr(today, 7)) },
    } as const;
    const base = { schoolId: lc.schoolId, assigneeId: me, status: 'open' as const };

    const [docs, overdue, todayN, tomorrow, week] = await Promise.all([
      LeadTask.find({ ...base, ...(bucket ? { dueAt: ranges[bucket] } : {}) })
        .sort({ dueAt: 1, _id: 1 })
        .limit(200)
        .lean(),
      LeadTask.countDocuments({ ...base, dueAt: ranges.overdue }),
      LeadTask.countDocuments({ ...base, dueAt: ranges.today }),
      LeadTask.countDocuments({ ...base, dueAt: ranges.tomorrow }),
      LeadTask.countDocuments({ ...base, dueAt: ranges.week }),
    ]);
    const leads = await Lead.find({
      _id: { $in: docs.map((d) => d.leadId) },
      schoolId: lc.schoolId,
      isDeleted: false,
    })
      .select('childFullName phone stage ownerId')
      .lean();
    const leadOf = new Map(leads.map((l) => [String(l._id), l]));
    const names = await userNames(docs.map((d) => d.assigneeId));
    return {
      items: docs
        .filter((d) => leadOf.has(String(d.leadId)))
        .map((d) => {
          const l = leadOf.get(String(d.leadId))!;
          return {
            ...toTaskDto(d, names),
            lead: {
              id: String(l._id),
              childFullName: l.childFullName,
              phone: maskPhoneValue(l.phone),
              stage: l.stage,
            },
          };
        }),
      counts: { overdue, today: todayN, tomorrow, week },
    };
  },
};
