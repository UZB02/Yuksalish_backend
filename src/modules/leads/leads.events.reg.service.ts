import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import type { AdmissionEventDoc } from '../../models/AdmissionEvent';
import {
  AdmissionEventRegistration,
  type AdmissionEventRegistrationDoc,
  type IAdmissionEventRegistration,
  type RegistrationStatus,
} from '../../models/AdmissionEventRegistration';
import { Lead } from '../../models/Lead';
import { LeadTask } from '../../models/LeadTask';
import { clock } from '../../utils/clock';
import { isDuplicateKeyError, isId } from '../../utils/helpers';
import { maskPhoneValue } from '../../utils/phone';
import { auditService } from '../audit/audit.service';
import type { RegisterBody, RegistrationPatchBody, WalkInBody } from './leads.events.schema';
import { eventDto, findEvent } from './leads.events.service';
import {
  autoVisit,
  closeTask,
  createRegistrationTask,
  eventEnd,
  logEventActivity,
  releaseCapacity,
  reserveCapacity,
} from './leads.events.shared';
import type { LeadCtx } from './leads.gate';
import { leadsService } from './leads.service';
import { baseFilter, findLead, recomputeNextAction } from './leads.shared';

type RegLike = IAdmissionEventRegistration & { _id: Types.ObjectId };
type LeadBrief = {
  _id: Types.ObjectId;
  childFullName: string;
  contactName?: string;
  relation?: string;
  phone: string;
  targetGrade?: number | null;
  stage: string;
  examCandidateId?: Types.ObjectId | null;
};

function toRegDto(r: RegLike, l?: LeadBrief) {
  return {
    id: String(r._id),
    eventId: String(r.eventId),
    leadId: String(r.leadId),
    slotAt: r.slotAt ?? null,
    status: r.status,
    attendedAt: r.attendedAt ?? null,
    taskId: r.taskId ? String(r.taskId) : null,
    createdAt: r.createdAt,
    lead: l
      ? {
          id: String(l._id),
          childFullName: l.childFullName,
          contactName: l.contactName ?? '',
          relation: l.relation ?? null,
          phone: maskPhoneValue(l.phone),
          targetGrade: l.targetGrade ?? null,
          stage: l.stage,
          hasExamCandidate: !!l.examCandidateId,
        }
      : null,
  };
}

const LEAD_BRIEF = 'childFullName contactName relation phone targetGrade stage examCandidateId';

const fmtSlot = (d: Date | null) =>
  d ? ` (${new Date(d.getTime() + 5 * 3_600_000).toISOString().slice(11, 16)})` : '';

/** Slotni tekshiradi: slotli tadbirda majburiy va ro'yxatdan; slotsizda berilmaydi */
function resolveSlot(ev: AdmissionEventDoc, slotAt: Date | null | undefined, required: boolean) {
  if (!ev.slots.length) {
    if (slotAt) {
      throw AppError.validation("Bu tadbirda vaqt oraliqlari (slot) yo'q", [
        { path: 'slotAt', message: "Slot yo'q" },
      ]);
    }
    return null;
  }
  if (!slotAt) {
    if (!required) return null;
    throw AppError.validation('Vaqt oralig‘ini (slot) tanlang', [
      { path: 'slotAt', message: 'Slot majburiy' },
    ]);
  }
  if (!ev.slots.some((s) => s.at.getTime() === slotAt.getTime())) {
    throw AppError.validation("Bunday slot tadbirda yo'q", [
      { path: 'slotAt', message: "Slot ro'yxatda yo'q" },
    ]);
  }
  return slotAt;
}

/** Band qilish rad etilganda aniq sabab (holat yoki sig'im) bilan 409 */
async function capacityError(lc: LeadCtx, evId: Types.ObjectId, slotAt: Date | null): Promise<never> {
  const ev = await findEvent(lc, String(evId));
  if (ev.status !== 'planned') throw AppError.conflict('Tadbir rejalashtirilgan holatda emas');
  const slot = slotAt ? ev.slots.find((s) => s.at.getTime() === slotAt.getTime()) : null;
  if (slot && slot.registeredCount >= slot.capacity) {
    throw AppError.conflict(`Tanlangan vaqt oralig'ida joy yetarli emas (${slot.registeredCount}/${slot.capacity})`);
  }
  if (ev.capacity !== null) {
    throw AppError.conflict(
      `Tadbirda joy yetarli emas (qolgan: ${Math.max(0, ev.capacity - ev.registeredCount)})`,
    );
  }
  throw AppError.conflict('Joy band qilinmadi. Qayta urinib ko‘ring');
}

async function eventDtoFresh(lc: LeadCtx, id: string) {
  return eventDto(lc, await findEvent(lc, id));
}

export const leadEventRegService = {
  async list(lc: LeadCtx, eventId: string, status?: RegistrationStatus) {
    const ev = await findEvent(lc, eventId);
    const regs = await AdmissionEventRegistration.find({
      schoolId: lc.schoolId,
      eventId: ev._id,
      ...(status ? { status } : {}),
    })
      .sort({ slotAt: 1, createdAt: 1, _id: 1 })
      .lean();
    const leads = await Lead.find({ ...baseFilter(lc), _id: { $in: regs.map((r) => r.leadId) } })
      .select(LEAD_BRIEF)
      .lean();
    const leadOf = new Map(leads.map((l) => [String(l._id), l as LeadBrief]));
    return {
      items: regs.filter((r) => leadOf.has(String(r.leadId))).map((r) => toRegDto(r, leadOf.get(String(r.leadId)))),
    };
  },

  async register(lc: LeadCtx, eventId: string, input: RegisterBody) {
    const { ctx, schoolId } = lc;
    const ev = await findEvent(lc, eventId);
    if (ev.status !== 'planned') {
      throw AppError.conflict(
        ev.status === 'cancelled' ? 'Tadbir bekor qilingan' : 'Tadbir yakunlangan',
      );
    }
    if (eventEnd(ev).getTime() < clock.now().getTime()) {
      throw AppError.conflict("Tadbir o'tib ketgan: unga yozib bo'lmaydi");
    }
    const slotAt = resolveSlot(ev, input.slotAt, true);

    const ids = [...new Set(input.leadIds)];
    const leads = await Lead.find({ ...baseFilter(lc), _id: { $in: ids } });
    if (leads.length !== ids.length) throw AppError.notFound('Lid topilmadi');
    if (leads.some((l) => l.piiPurgedAt)) throw AppError.conflict("Ma'lumot tozalangan");
    const closed = leads.filter((l) => l.stage === 'lost' || l.stage === 'won');
    if (closed.length) {
      throw AppError.validation(
        `Rad etilgan yoki qabul qilingan lidni tadbirga yozib bo'lmaydi: ${closed.map((l) => l.childFullName).join(', ')}`,
        closed.map((l) => ({ path: 'leadIds', message: `${l.childFullName}: bosqich ${l.stage}` })),
      );
    }

    const existing = await AdmissionEventRegistration.find({
      schoolId,
      eventId: ev._id,
      leadId: { $in: ids },
    });
    const regOf = new Map(existing.map((r) => [String(r.leadId), r]));
    const skipped: { leadId: string; reason: string }[] = [];
    const todo = leads.filter((l) => {
      const r = regOf.get(l.id as string);
      if (r && r.status !== 'cancelled') {
        skipped.push({ leadId: l.id as string, reason: 'already_registered' });
        return false;
      }
      return true;
    });

    const registered: ReturnType<typeof toRegDto>[] = [];
    if (todo.length) {
      const ok = await reserveCapacity(schoolId, ev._id, todo.length, { slotAt, countEvent: true });
      if (!ok) await capacityError(lc, ev._id, slotAt);
      let left = todo.length;
      try {
        for (const lead of todo) {
          let reg: AdmissionEventRegistrationDoc | null = null;
          const prev = regOf.get(lead.id as string);
          try {
            if (prev) {
              reg = await AdmissionEventRegistration.findOneAndUpdate(
                { _id: prev._id, status: 'cancelled' },
                {
                  $set: {
                    status: 'registered',
                    slotAt,
                    taskId: null,
                    attendedAt: null,
                    registeredBy: ctx.actor.id,
                  },
                },
                { returnDocument: 'after' },
              );
            } else {
              reg = await AdmissionEventRegistration.create({
                schoolId,
                eventId: ev._id,
                leadId: lead._id,
                slotAt,
                status: 'registered',
                registeredBy: ctx.actor.id,
              });
            }
          } catch (err) {
            if (!isDuplicateKeyError(err)) throw err;
          }
          left--;
          if (!reg) {
            // Parallel so'rov oldin yozgan: band qilingan joy qaytariladi
            await releaseCapacity(schoolId, ev._id, 1, { slotAt, countEvent: true });
            skipped.push({ leadId: lead.id as string, reason: 'already_registered' });
            continue;
          }
          const taskId = await createRegistrationTask(lc, lead, ev, slotAt);
          reg.taskId = taskId;
          await AdmissionEventRegistration.updateOne({ _id: reg._id }, { $set: { taskId } });
          await logEventActivity(
            lc,
            lead._id,
            'system',
            `Tadbirga yozildi: ${ev.title}${fmtSlot(slotAt)}`,
            ctx.actor.id,
          );
          registered.push(toRegDto(reg, lead as unknown as LeadBrief));
        }
      } catch (err) {
        // Qolgan (qayta ishlanmagan) joylar qaytariladi
        await releaseCapacity(schoolId, ev._id, left, { slotAt, countEvent: true });
        throw err;
      }
    }
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'lead.event.register',
      entity: 'admission_event',
      entityId: ev.id,
      after: { registered: registered.length, skipped: skipped.length, slotAt },
      ip: ctx.ip,
    });
    return { registered, skipped, event: await eventDtoFresh(lc, eventId) };
  },

  /** Kelib qolgan yangi oila: sig'im band -> lid yaratiladi (L1 takror tekshiruvi) -> darhol "keldi" */
  async walkIn(lc: LeadCtx, eventId: string, input: WalkInBody) {
    const { ctx, schoolId } = lc;
    const ev = await findEvent(lc, eventId);
    if (ev.status !== 'planned') {
      throw AppError.conflict(
        ev.status === 'cancelled' ? 'Tadbir bekor qilingan' : 'Tadbir yakunlangan',
      );
    }
    const { slotAt: rawSlot, ...leadInput } = input;
    const slotAt = resolveSlot(ev, rawSlot, false);
    const ok = await reserveCapacity(schoolId, ev._id, 1, { slotAt, countEvent: true });
    if (!ok) await capacityError(lc, ev._id, slotAt);

    let leadId: string;
    try {
      const lead = await leadsService.create(lc, { ...leadInput, source: 'open_day' });
      leadId = lead.id;
    } catch (err) {
      // Takror (409) yoki tekshiruv xatosi: joy qaytariladi
      await releaseCapacity(schoolId, ev._id, 1, { slotAt, countEvent: true });
      throw err;
    }
    const leadOid = new Types.ObjectId(leadId);
    const now = clock.now();
    let reg: AdmissionEventRegistrationDoc;
    try {
      reg = await AdmissionEventRegistration.create({
        schoolId,
        eventId: ev._id,
        leadId: leadOid,
        slotAt,
        status: 'attended',
        attendedAt: now,
        registeredBy: ctx.actor.id,
      });
    } catch (err) {
      await releaseCapacity(schoolId, ev._id, 1, { slotAt, countEvent: true });
      throw err;
    }
    await logEventActivity(lc, leadOid, 'meeting', `Tadbirga kelib qoldi: ${ev.title}`, ctx.actor.id);
    await autoVisit(lc, leadOid, ev.title);
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'lead.event.walk_in',
      entity: 'admission_event',
      entityId: ev.id,
      after: { leadId, registrationId: reg.id },
      ip: ctx.ip,
    });
    return {
      lead: await leadsService.get(lc, leadId),
      registration: toRegDto(reg),
      event: await eventDtoFresh(lc, eventId),
    };
  },

  /** Keldi / kelmadi / bekor yoki slotni ko'chirish */
  async patch(lc: LeadCtx, eventId: string, regId: string, input: RegistrationPatchBody) {
    const { ctx, schoolId } = lc;
    const ev = await findEvent(lc, eventId);
    const reg = isId(regId)
      ? await AdmissionEventRegistration.findOne({ _id: regId, schoolId, eventId: ev._id })
      : null;
    if (!reg) throw AppError.notFound('Yozilish topilmadi');
    const lead = await findLead(lc, String(reg.leadId));
    const brief = lead as unknown as LeadBrief;
    const dto = () => toRegDto(reg, brief);

    if (input.slotAt) {
      if (reg.status !== 'registered') {
        throw AppError.conflict("Faqat 'yozilgan' holatdagi yozilish slotini o'zgartirish mumkin");
      }
      if (ev.status !== 'planned') throw AppError.conflict('Tadbir rejalashtirilgan holatda emas');
      const to = resolveSlot(ev, input.slotAt, true);
      if (!to) throw AppError.validation("Bu tadbirda slot yo'q");
      const from = reg.slotAt;
      if (from && from.getTime() === to.getTime()) return dto();
      const ok = await reserveCapacity(schoolId, ev._id, 1, { slotAt: to, countEvent: false });
      if (!ok) await capacityError(lc, ev._id, to);
      const upd = await AdmissionEventRegistration.findOneAndUpdate(
        { _id: reg._id, status: 'registered', slotAt: from },
        { $set: { slotAt: to } },
        { returnDocument: 'after' },
      );
      if (!upd) {
        await releaseCapacity(schoolId, ev._id, 1, { slotAt: to, countEvent: false });
        throw AppError.conflict("Yozilish shu payt o'zgardi. Yangilab qayta urinib ko'ring");
      }
      await releaseCapacity(schoolId, ev._id, 1, { slotAt: from, countEvent: false });
      if (reg.taskId) {
        await LeadTask.updateOne(
          { _id: reg.taskId, schoolId, status: 'open' },
          { $set: { dueAt: to } },
        );
        await recomputeNextAction(schoolId, reg.leadId);
      }
      await logEventActivity(lc, reg.leadId, 'system', `Tadbir vaqti o'zgardi: ${ev.title}${fmtSlot(to)}`, ctx.actor.id);
      reg.slotAt = to;
      return dto();
    }

    const to = input.status!;
    if (to === 'cancelled') {
      const upd = await AdmissionEventRegistration.updateOne(
        { _id: reg._id, schoolId, status: 'registered' },
        { $set: { status: 'cancelled' } },
      );
      if (upd.modifiedCount === 0) {
        throw AppError.conflict("Faqat 'yozilgan' holatdagi yozilishni bekor qilish mumkin");
      }
      await releaseCapacity(schoolId, ev._id, 1, { slotAt: reg.slotAt, countEvent: true });
      await closeTask(lc, reg.taskId, reg.leadId, { status: 'cancelled' });
      await logEventActivity(lc, reg.leadId, 'system', `Tadbirga yozilish bekor qilindi: ${ev.title}`, ctx.actor.id);
      reg.status = 'cancelled';
    } else {
      if (ev.status === 'cancelled') throw AppError.conflict('Tadbir bekor qilingan');
      if (reg.status === to) return dto();
      const now = clock.now();
      const upd = await AdmissionEventRegistration.findOneAndUpdate(
        { _id: reg._id, schoolId, status: { $in: ['registered', 'attended', 'no_show'] } },
        { $set: { status: to, attendedAt: to === 'attended' ? now : null } },
        { returnDocument: 'after' },
      );
      if (!upd) throw AppError.conflict('Bekor qilingan yozilish holatini o‘zgartirib bo‘lmaydi');
      const first = reg.status === 'registered';
      reg.status = to;
      reg.attendedAt = upd.attendedAt;
      if (first) {
        await closeTask(lc, reg.taskId, reg.leadId, {
          status: 'done',
          result: `${to === 'attended' ? 'Keldi' : 'Kelmadi'}: ${ev.title}`,
        });
      }
      if (to === 'attended') {
        await logEventActivity(lc, reg.leadId, 'meeting', `Tadbirga keldi: ${ev.title}`, ctx.actor.id);
        await autoVisit(lc, reg.leadId, ev.title);
      } else {
        await logEventActivity(lc, reg.leadId, 'system', `Tadbirga kelmadi: ${ev.title}`, ctx.actor.id);
      }
    }
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'lead.event.registration',
      entity: 'admission_event',
      entityId: ev.id,
      after: { registrationId: reg.id, leadId: String(reg.leadId), status: reg.status },
      ip: ctx.ip,
    });
    const fresh = await Lead.findOne({ _id: reg.leadId, schoolId }).select(LEAD_BRIEF).lean();
    return toRegDto(reg, (fresh as LeadBrief | null) ?? brief);
  },
};
