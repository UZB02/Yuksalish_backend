import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { AcademicYear } from '../../models/AcademicYear';
import { Lead, LEAD_OPEN_STAGES, type LeadDocStatus } from '../../models/Lead';
import { LeadActivity } from '../../models/LeadActivity';
import { clock } from '../../utils/clock';
import { isId } from '../../utils/helpers';
import { auditService } from '../audit/audit.service';
import type { LeadCtx } from './leads.gate';
import {
  assertNotPurged,
  findLead,
  leadDetail,
} from './leads.shared';

const STATUS_LABEL: Record<LeadDocStatus, string> = {
  pending: 'kutilmoqda',
  received: 'olindi',
  not_needed: 'kerak emas',
};

async function activity(lc: LeadCtx, leadId: Types.ObjectId, text: string) {
  await LeadActivity.create({
    schoolId: lc.schoolId,
    leadId,
    type: 'system',
    text,
    by: lc.ctx.actor.id,
    at: clock.now(),
  });
}

function assertOpen(stage: string) {
  if (!(LEAD_OPEN_STAGES as readonly string[]).includes(stage)) {
    throw AppError.conflict('Yopilgan (qabul qilingan yoki rad etilgan) lid uchun bu amal mumkin emas');
  }
}

export const leadAdmissionService = {
  /** Hujjat holati: faqat sozlamadagi `documents` kalitlari */
  async setDocument(lc: LeadCtx, id: string, key: string, status: LeadDocStatus) {
    const lead = await findLead(lc, id);
    assertNotPurged(lead);
    const def = lc.settings.documents.find((d) => d.key === key);
    if (!def) {
      throw AppError.validation("Hujjat sozlamalardagi ro'yxatda yo'q", [
        { path: 'key', message: "Hujjat kaliti ro'yxatda yo'q" },
      ]);
    }
    const now = clock.now();
    const by = lc.ctx.actor.id;
    const entry = { key, status, by, at: now };
    const upd = await Lead.updateOne(
      { _id: lead._id, schoolId: lc.schoolId, 'documents.key': key },
      { $set: { 'documents.$.status': status, 'documents.$.by': by, 'documents.$.at': now } },
      { timestamps: false },
    );
    if (upd.matchedCount === 0) {
      // Yo'q bo'lsa qo'shiladi; parallel qo'shilgan bo'lsa ikkinchi urinish mavjudini yangilaydi
      const push = await Lead.updateOne(
        { _id: lead._id, schoolId: lc.schoolId, 'documents.key': { $ne: key } },
        { $push: { documents: entry } },
        { timestamps: false },
      );
      if (push.matchedCount === 0) {
        await Lead.updateOne(
          { _id: lead._id, schoolId: lc.schoolId, 'documents.key': key },
          { $set: { 'documents.$.status': status, 'documents.$.by': by, 'documents.$.at': now } },
          { timestamps: false },
        );
      }
    }
    await activity(lc, lead._id, `Hujjat: ${def.title} — ${STATUS_LABEL[status]}`);
    return leadDetail(lc, await findLead(lc, id));
  },

  /** Suhbat: mezonlar sozlamadagi `interviewCriteria` dan; total = ballar yig'indisi */
  async setInterview(
    lc: LeadCtx,
    id: string,
    input: { scores: { key: string; value: number }[]; comment: string },
  ) {
    const lead = await findLead(lc, id);
    assertNotPurged(lead);
    const allowed = new Set(lc.settings.interviewCriteria.map((c) => c.key));
    const seen = new Set<string>();
    input.scores.forEach((s, i) => {
      if (!allowed.has(s.key) || seen.has(s.key)) {
        const message = seen.has(s.key) ? 'Mezon takrorlangan' : "Mezon sozlamalardagi ro'yxatda yo'q";
        throw AppError.validation(message, [{ path: `scores.${i}.key`, message }]);
      }
      seen.add(s.key);
    });
    const total = input.scores.reduce((sum, s) => sum + s.value, 0);
    const now = clock.now();
    await Lead.updateOne(
      { _id: lead._id, schoolId: lc.schoolId, isDeleted: false },
      {
        $set: {
          interview: {
            scores: input.scores,
            total,
            comment: input.comment,
            by: lc.ctx.actor.id,
            at: now,
          },
        },
      },
      { timestamps: false },
    );
    await activity(lc, lead._id, `Suhbat baholandi: jami ${total} ball (${input.scores.length} mezon)`);
    return leadDetail(lc, await findLead(lc, id));
  },

  /** Kutish ro'yxatiga qo'shish/yangilash. Shu sinf+yilda qayta bosilsa navbat o'rni (addedAt) saqlanadi */
  async setWaitlist(lc: LeadCtx, id: string, input: { grade: number; academicYearId: string }) {
    const lead = await findLead(lc, id);
    assertNotPurged(lead);
    assertOpen(lead.stage);
    if (lead.studentId) throw AppError.conflict("Lid allaqachon o'quvchiga aylantirilgan");
    if (
      !isId(input.academicYearId) ||
      !(await AcademicYear.exists({ _id: input.academicYearId, schoolId: lc.schoolId }))
    ) {
      const message = "O'quv yili topilmadi";
      throw AppError.validation(message, [{ path: 'academicYearId', message }]);
    }
    const same =
      lead.waitlist &&
      lead.waitlist.grade === input.grade &&
      String(lead.waitlist.academicYearId) === input.academicYearId;
    if (!same) {
      await Lead.updateOne(
        { _id: lead._id, schoolId: lc.schoolId, isDeleted: false },
        {
          $set: {
            waitlist: {
              grade: input.grade,
              academicYearId: new Types.ObjectId(input.academicYearId),
              addedAt: clock.now(),
            },
          },
        },
        { timestamps: false },
      );
      await activity(lc, lead._id, `Kutish ro'yxatiga qo'shildi (${input.grade}-sinf)`);
      await auditService.log({
        userId: lc.ctx.actor.id,
        schoolId: lc.schoolId,
        action: 'lead.waitlist.add',
        entity: 'lead',
        entityId: lead.id,
        after: { grade: input.grade, academicYearId: input.academicYearId },
        ip: lc.ctx.ip,
      });
    }
    return leadDetail(lc, await findLead(lc, id));
  },

  async clearWaitlist(lc: LeadCtx, id: string) {
    const lead = await findLead(lc, id);
    assertNotPurged(lead);
    if (lead.waitlist) {
      await Lead.updateOne(
        { _id: lead._id, schoolId: lc.schoolId },
        { $set: { waitlist: null } },
        { timestamps: false },
      );
      await activity(lc, lead._id, "Kutish ro'yxatidan chiqarildi");
      await auditService.log({
        userId: lc.ctx.actor.id,
        schoolId: lc.schoolId,
        action: 'lead.waitlist.remove',
        entity: 'lead',
        entityId: lead.id,
        ip: lc.ctx.ip,
      });
    }
    return leadDetail(lc, await findLead(lc, id));
  },
};
