import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import {
  AdmissionEvent,
  type AdmissionEventDoc,
  type IAdmissionEvent,
} from '../../models/AdmissionEvent';
import { AdmissionEventRegistration } from '../../models/AdmissionEventRegistration';
import { ExamSession } from '../../models/ExamSession';
import { Lead } from '../../models/Lead';
import { LeadTask } from '../../models/LeadTask';
import { clock } from '../../utils/clock';
import { isId } from '../../utils/helpers';
import { auditService } from '../audit/audit.service';
import { resolveExamScope } from '../exams/exams.scope';
import { sessionsService } from '../exams/sessions/sessions.service';
import { assertExamsEnabled, leadExamService } from './leads.exam.service';
import type {
  EventCreateBody,
  EventListQuery,
  EventPatchBody,
} from './leads.events.schema';
import { closeTask, logEventActivity } from './leads.events.shared';
import type { LeadCtx } from './leads.gate';
import { recomputeNextAction } from './leads.shared';

const TASHKENT_OFFSET_MS = 5 * 3_600_000;
const dayStart = (date: string) =>
  new Date(new Date(`${date}T00:00:00Z`).getTime() - TASHKENT_OFFSET_MS);

type EventLike = IAdmissionEvent & { _id: Types.ObjectId };
type Counts = { attended: number; noShow: number };

export function toEventDto(e: EventLike, c: Counts = { attended: 0, noShow: 0 }) {
  return {
    id: String(e._id),
    type: e.type,
    title: e.title,
    startsAt: e.startsAt,
    endsAt: e.endsAt ?? null,
    place: e.place ?? '',
    note: e.note ?? '',
    capacity: e.capacity ?? null,
    slots: (e.slots ?? []).map((s) => ({
      at: s.at,
      capacity: s.capacity,
      registeredCount: s.registeredCount,
    })),
    targetGrades: e.targetGrades ?? [],
    examSessionId: e.examSessionId ? String(e.examSessionId) : null,
    status: e.status,
    registeredCount: e.registeredCount,
    attendedCount: c.attended,
    noShowCount: c.noShow,
    createdAt: e.createdAt,
  };
}

async function countsOf(schoolId: string, ids: Types.ObjectId[]) {
  const out = new Map<string, Counts>();
  if (!ids.length) return out;
  const agg = await AdmissionEventRegistration.aggregate<{
    _id: { e: Types.ObjectId; s: string };
    n: number;
  }>([
    {
      $match: {
        schoolId: new Types.ObjectId(schoolId),
        eventId: { $in: ids },
        status: { $in: ['attended', 'no_show'] },
      },
    },
    { $group: { _id: { e: '$eventId', s: '$status' }, n: { $sum: 1 } } },
  ]);
  for (const r of agg) {
    const k = String(r._id.e);
    const c = out.get(k) ?? { attended: 0, noShow: 0 };
    if (r._id.s === 'attended') c.attended = r.n;
    else c.noShow = r.n;
    out.set(k, c);
  }
  return out;
}

export async function findEvent(lc: LeadCtx, id: string): Promise<AdmissionEventDoc> {
  const ev = isId(id) ? await AdmissionEvent.findOne({ _id: id, schoolId: lc.schoolId }) : null;
  if (!ev) throw AppError.notFound('Tadbir topilmadi');
  return ev;
}

export async function eventDto(lc: LeadCtx, ev: EventLike) {
  const counts = await countsOf(lc.schoolId, [ev._id]);
  return toEventDto(ev, counts.get(String(ev._id)));
}

/** Bekor qilingan tadbirdan keyin sanoqlarni haqiqiy yozilishlardan qayta hisoblaydi */
async function recount(schoolId: string, ev: AdmissionEventDoc) {
  const agg = await AdmissionEventRegistration.aggregate<{ _id: Date | null; n: number }>([
    {
      $match: {
        schoolId: new Types.ObjectId(schoolId),
        eventId: ev._id,
        status: { $ne: 'cancelled' },
      },
    },
    { $group: { _id: '$slotAt', n: { $sum: 1 } } },
  ]);
  const bySlot = new Map(agg.filter((a) => a._id).map((a) => [a._id!.getTime(), a.n]));
  const total = agg.reduce((s, a) => s + a.n, 0);
  const slots = ev.slots.map((s) => ({
    at: s.at,
    capacity: s.capacity,
    registeredCount: bySlot.get(s.at.getTime()) ?? 0,
  }));
  await AdmissionEvent.updateOne(
    { _id: ev._id, schoolId },
    { $set: { registeredCount: total, slots } },
    { timestamps: false },
  );
}

const SESSION_STATUS_MSG: Record<string, string> = {
  pending_approval: 'Imtihon tasdiq kutmoqda: tasdiqlangach nomzod qo‘shish mumkin',
  closed: 'Imtihon yopilgan: yopiq imtihonga nomzod qo‘shib bo‘lmaydi',
  cancelled: 'Imtihon bekor qilingan: bekor qilingan imtihonga nomzod qo‘shib bo‘lmaydi',
};
const ADDABLE = ['draft', 'scheduled', 'open'];

async function loadSession(lc: LeadCtx, sessionId: string) {
  const s = isId(sessionId)
    ? await ExamSession.findOne({ _id: sessionId, schoolId: lc.schoolId, isDeleted: { $ne: true } })
        .select('title type status')
        .lean()
    : null;
  if (!s) throw AppError.notFound('Imtihon sessiyasi topilmadi');
  return s;
}

function assertSessionUsable(s: { type: string; status: string }) {
  if (s.type !== 'admission') {
    throw AppError.validation('Faqat kirish imtihoni (admission) sessiyasi bog‘lanadi', [
      { path: 'examSessionId', message: `Sessiya turi: ${s.type}, kirish imtihoni emas` },
    ]);
  }
  if (!ADDABLE.includes(s.status)) {
    throw AppError.conflict(
      SESSION_STATUS_MSG[s.status] ?? 'Bu holatdagi imtihonga nomzod qo‘shib bo‘lmaydi',
    );
  }
}

export const leadEventsService = {
  async list(lc: LeadCtx, q: EventListQuery) {
    const f: Record<string, unknown> = { schoolId: new Types.ObjectId(lc.schoolId) };
    if (q.status) f.status = q.status;
    if (q.type) f.type = q.type;
    if (q.from || q.to) {
      const r: Record<string, Date> = {};
      if (q.from) r.$gte = dayStart(q.from);
      if (q.to) r.$lt = new Date(dayStart(q.to).getTime() + 24 * 3_600_000);
      f.startsAt = r;
    }
    const docs = await AdmissionEvent.find(f).sort({ startsAt: 1, _id: 1 }).limit(300).lean();
    const counts = await countsOf(lc.schoolId, docs.map((d) => d._id));
    return { items: docs.map((d) => toEventDto(d, counts.get(String(d._id)))) };
  },

  async get(lc: LeadCtx, id: string) {
    return eventDto(lc, await findEvent(lc, id));
  },

  async create(lc: LeadCtx, input: EventCreateBody) {
    const ev = await AdmissionEvent.create({
      schoolId: lc.schoolId,
      type: input.type,
      title: input.title,
      startsAt: input.startsAt,
      endsAt: input.endsAt ?? null,
      place: input.place,
      note: input.note,
      capacity: input.capacity ?? null,
      slots: input.slots.map((s) => ({ at: s.at, capacity: s.capacity, registeredCount: 0 })),
      targetGrades: [...new Set(input.targetGrades)].sort((a, b) => a - b),
      createdBy: lc.ctx.actor.id,
    });
    await auditService.log({
      userId: lc.ctx.actor.id,
      schoolId: lc.schoolId,
      action: 'lead.event.create',
      entity: 'admission_event',
      entityId: ev.id,
      after: { type: ev.type, title: ev.title, startsAt: ev.startsAt, capacity: ev.capacity },
      ip: lc.ctx.ip,
    });
    return eventDto(lc, ev);
  },

  async update(lc: LeadCtx, id: string, patch: EventPatchBody) {
    const ev = await findEvent(lc, id);
    if (ev.status !== 'planned') {
      throw AppError.conflict('Faqat rejalashtirilgan tadbirni tahrirlash mumkin');
    }
    const set: Record<string, unknown> = {};
    if (patch.title !== undefined) set.title = patch.title;
    if (patch.place !== undefined) set.place = patch.place;
    if (patch.note !== undefined) set.note = patch.note;
    if (patch.targetGrades !== undefined) {
      set.targetGrades = [...new Set(patch.targetGrades)].sort((a, b) => a - b);
    }
    const startsAt = patch.startsAt ?? ev.startsAt;
    const endsAt = patch.endsAt === undefined ? ev.endsAt : patch.endsAt;
    if (endsAt && endsAt.getTime() <= startsAt.getTime()) {
      throw AppError.validation("Tugash vaqti boshlanishdan keyin bo'lishi kerak", [
        { path: 'endsAt', message: "Tugash vaqti boshlanishdan keyin bo'lishi kerak" },
      ]);
    }
    if (patch.startsAt) set.startsAt = patch.startsAt;
    if (patch.endsAt !== undefined) set.endsAt = patch.endsAt;
    if (patch.capacity !== undefined) {
      if (patch.capacity !== null && patch.capacity < ev.registeredCount) {
        throw AppError.conflict(
          `Sig'im yozilganlar sonidan (${ev.registeredCount}) kam bo'lmasin`,
        );
      }
      set.capacity = patch.capacity;
    }
    if (patch.slots !== undefined) {
      if (ev.type === 'open_day' && patch.slots.length) {
        throw AppError.validation("Ochiq eshiklar kunida slot bo'lmaydi", [
          { path: 'slots', message: "Slot bo'lmaydi" },
        ]);
      }
      const old = new Map(ev.slots.map((s) => [s.at.getTime(), s]));
      const next = patch.slots.map((s) => {
        const prev = old.get(s.at.getTime());
        if (prev && s.capacity < prev.registeredCount) {
          throw AppError.conflict(
            `Slot sig'imi yozilganlar sonidan (${prev.registeredCount}) kam bo'lmasin`,
          );
        }
        return { at: s.at, capacity: s.capacity, registeredCount: prev?.registeredCount ?? 0 };
      });
      const kept = new Set(next.map((s) => s.at.getTime()));
      for (const [ms, s] of old) {
        if (s.registeredCount > 0 && !kept.has(ms)) {
          throw AppError.conflict("Yozilgan lidlari bor slotni olib tashlab bo'lmaydi");
        }
      }
      set.slots = next;
    }
    if (!Object.keys(set).length) return eventDto(lc, ev);

    // Poyga himoyasi: tahrir paytida yozilish/bekor bo'lmagan bo'lsagina
    const res = await AdmissionEvent.updateOne(
      { _id: ev._id, schoolId: lc.schoolId, status: 'planned', registeredCount: ev.registeredCount },
      { $set: set },
    );
    if (res.matchedCount === 0) {
      throw AppError.conflict("Tadbir shu payt o'zgardi. Yangilab qayta urinib ko'ring");
    }
    // Slotsiz yozilganlarning vazifa muddati tadbir boshlanishi bilan birga ko'chadi
    if (patch.startsAt) {
      const regs = await AdmissionEventRegistration.find({
        schoolId: lc.schoolId,
        eventId: ev._id,
        status: 'registered',
        slotAt: null,
        taskId: { $ne: null },
      })
        .select('taskId leadId')
        .lean();
      if (regs.length) {
        await LeadTask.updateMany(
          { _id: { $in: regs.map((r) => r.taskId) }, schoolId: lc.schoolId, status: 'open' },
          { $set: { dueAt: patch.startsAt } },
        );
        for (const r of regs) await recomputeNextAction(lc.schoolId, r.leadId);
      }
    }
    await auditService.log({
      userId: lc.ctx.actor.id,
      schoolId: lc.schoolId,
      action: 'lead.event.update',
      entity: 'admission_event',
      entityId: ev.id,
      after: Object.keys(set),
      ip: lc.ctx.ip,
    });
    return eventDto(lc, await findEvent(lc, id));
  },

  /** Bekor qilish: yozilishlar `cancelled`, vazifalar bekor, har lidga faoliyat */
  async cancel(lc: LeadCtx, id: string) {
    const cur = await findEvent(lc, id);
    const ev = await AdmissionEvent.findOneAndUpdate(
      { _id: cur._id, schoolId: lc.schoolId, status: 'planned' },
      { $set: { status: 'cancelled' } },
      { returnDocument: 'after' },
    );
    if (!ev) throw AppError.conflict('Faqat rejalashtirilgan tadbirni bekor qilish mumkin');
    const regs = await AdmissionEventRegistration.find({
      schoolId: lc.schoolId,
      eventId: ev._id,
      status: 'registered',
    });
    let cancelled = 0;
    for (const r of regs) {
      const upd = await AdmissionEventRegistration.updateOne(
        { _id: r._id, status: 'registered' },
        { $set: { status: 'cancelled' } },
      );
      if (upd.modifiedCount === 0) continue;
      cancelled++;
      await closeTask(lc, r.taskId, r.leadId, { status: 'cancelled' });
      await logEventActivity(lc, r.leadId, 'system', `Tadbir bekor qilindi: ${ev.title}`, lc.ctx.actor.id);
    }
    await recount(lc.schoolId, ev);
    await auditService.log({
      userId: lc.ctx.actor.id,
      schoolId: lc.schoolId,
      action: 'lead.event.cancel',
      entity: 'admission_event',
      entityId: ev.id,
      after: { title: ev.title, cancelledRegistrations: cancelled },
      ip: lc.ctx.ip,
    });
    return { event: await eventDto(lc, (await findEvent(lc, id))), cancelledRegistrations: cancelled };
  },

  /** Yakunlash: boshlangan tadbir; "yozilgan"da qolganlar `no_show`, vazifalari natija bilan yopiladi */
  async done(lc: LeadCtx, id: string) {
    const cur = await findEvent(lc, id);
    if (cur.status !== 'planned') {
      throw AppError.conflict('Faqat rejalashtirilgan tadbirni yakunlash mumkin');
    }
    if (cur.startsAt.getTime() > clock.now().getTime()) {
      throw AppError.conflict('Tadbir hali boshlanmagan: yakunlab bo‘lmaydi (bekor qilish mumkin)');
    }
    const ev = await AdmissionEvent.findOneAndUpdate(
      { _id: cur._id, schoolId: lc.schoolId, status: 'planned' },
      { $set: { status: 'done' } },
      { returnDocument: 'after' },
    );
    if (!ev) throw AppError.conflict('Tadbir shu payt o‘zgardi. Yangilab qayta urinib ko‘ring');
    const regs = await AdmissionEventRegistration.find({
      schoolId: lc.schoolId,
      eventId: ev._id,
      status: 'registered',
    });
    let noShow = 0;
    for (const r of regs) {
      const upd = await AdmissionEventRegistration.updateOne(
        { _id: r._id, status: 'registered' },
        { $set: { status: 'no_show' } },
      );
      if (upd.modifiedCount === 0) continue;
      noShow++;
      await closeTask(lc, r.taskId, r.leadId, {
        status: 'done',
        result: `Kelmadi (tadbir yakunlandi): ${ev.title}`,
      });
      await logEventActivity(lc, r.leadId, 'system', `Tadbirga kelmadi: ${ev.title}`, lc.ctx.actor.id);
    }
    await auditService.log({
      userId: lc.ctx.actor.id,
      schoolId: lc.schoolId,
      action: 'lead.event.done',
      entity: 'admission_event',
      entityId: ev.id,
      after: { title: ev.title, noShow },
      ip: lc.ctx.ip,
    });
    return { event: await eventDto(lc, await findEvent(lc, id)), noShowMarked: noShow };
  },

  /** Test kuniga imtihon sessiyasini bog'lash (null = ajratish) */
  async setExamSession(lc: LeadCtx, id: string, examSessionId: string | null) {
    const ev = await findEvent(lc, id);
    if (ev.type !== 'test_day') {
      throw AppError.validation('Imtihon sessiyasi faqat test kuniga bog‘lanadi', [
        { path: 'examSessionId', message: `Tadbir turi: ${ev.type}` },
      ]);
    }
    if (ev.status !== 'planned') {
      throw AppError.conflict('Faqat rejalashtirilgan tadbirga sessiya bog‘lash mumkin');
    }
    if (examSessionId) {
      await assertExamsEnabled(lc.schoolId);
      assertSessionUsable(await loadSession(lc, examSessionId));
    }
    ev.examSessionId = examSessionId ? new Types.ObjectId(examSessionId) : null;
    await ev.save();
    await auditService.log({
      userId: lc.ctx.actor.id,
      schoolId: lc.schoolId,
      action: 'lead.event.exam_session',
      entity: 'admission_event',
      entityId: ev.id,
      after: { examSessionId },
      ip: lc.ctx.ip,
    });
    return eventDto(lc, ev);
  },

  /**
   * Test kunidagi yozilganlarni (bekor qilinmagan) imtihon sessiyasiga nomzod sifatida qo'shadi.
   * Nomzodi yo'q lidlarga L2 `leadExamService.link` orqali nomzod yaratiladi. Ikkinchi marta = `skipped`.
   */
  async pushToExam(lc: LeadCtx, id: string, opts: { attendedOnly: boolean }) {
    const { ctx, schoolId } = lc;
    const ev = await findEvent(lc, id);
    if (ev.type !== 'test_day') {
      throw AppError.validation('Imtihonga qo‘shish faqat test kunida', [
        { path: 'id', message: `Tadbir turi: ${ev.type}` },
      ]);
    }
    if (ev.status === 'cancelled') throw AppError.conflict('Bekor qilingan tadbir');
    if (!ev.examSessionId) {
      throw AppError.conflict('Avval tadbirga imtihon sessiyasini bog‘lang');
    }
    await assertExamsEnabled(schoolId);
    assertSessionUsable(await loadSession(lc, String(ev.examSessionId)));
    // Nomzodlarni yaratishdan oldin: faqat ma'muriyat qo'sha oladi (addParticipants ham tekshiradi)
    const scope = await resolveExamScope(ctx.actor, schoolId);
    if (!scope.all) throw AppError.forbidden("Nomzodlarni faqat ma'muriyat qo'shadi");

    const regs = await AdmissionEventRegistration.find({
      schoolId,
      eventId: ev._id,
      status: opts.attendedOnly ? 'attended' : { $in: ['registered', 'attended'] },
    }).lean();
    const leads = await Lead.find({
      _id: { $in: regs.map((r) => r.leadId) },
      schoolId,
      isDeleted: false,
    });
    const errors: { leadId: string; childFullName: string; message: string }[] = [];
    const skippedLeads: { leadId: string; childFullName: string; reason: string }[] = [];
    const candidateIds: string[] = [];
    let candidatesCreated = 0;
    for (const lead of leads) {
      if (lead.stage === 'lost' || lead.stage === 'won') {
        skippedLeads.push({
          leadId: lead.id,
          childFullName: lead.childFullName,
          reason: lead.stage === 'lost' ? 'Lid rad etilgan' : 'Lid allaqachon qabul qilingan',
        });
        continue;
      }
      try {
        let cid = lead.examCandidateId ? String(lead.examCandidateId) : null;
        if (!cid) {
          const r = await leadExamService.link(lc, lead.id as string, {});
          if (r.created) candidatesCreated++;
          cid = r.lead.examCandidateId;
        }
        if (cid) candidateIds.push(cid);
      } catch (err) {
        errors.push({
          leadId: lead.id as string,
          childFullName: lead.childFullName,
          message: err instanceof AppError ? err.message : 'Nomzod yaratilmadi',
        });
      }
    }
    let added = 0;
    let skipped = 0;
    let total: number | null = null;
    if (candidateIds.length) {
      const r = await sessionsService.addParticipants(ctx, schoolId, String(ev.examSessionId), {
        classIds: [],
        studentIds: [],
        guests: [],
        candidateIds,
      });
      added = r.added;
      skipped = r.skipped;
      total = r.total;
    }
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'lead.event.push_exam',
      entity: 'admission_event',
      entityId: ev.id,
      after: {
        examSessionId: String(ev.examSessionId),
        added,
        skipped,
        candidatesCreated,
        errors: errors.length,
      },
      ip: ctx.ip,
    });
    return {
      examSessionId: String(ev.examSessionId),
      added,
      skipped,
      total,
      candidatesCreated,
      skippedLeads,
      errors,
    };
  },
};
