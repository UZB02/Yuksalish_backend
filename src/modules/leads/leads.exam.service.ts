import { AppError } from '../../core/errors';
import { logger } from '../../core/logger';
import { Lead, type LeadDoc } from '../../models/Lead';
import { ExamCandidate } from '../../models/ExamCandidate';
import { LeadActivity } from '../../models/LeadActivity';
import { clock } from '../../utils/clock';
import { fmtDate } from '../../utils/dates';
import { isId } from '../../utils/helpers';
import { auditService } from '../audit/audit.service';
import { candidatesService } from '../exams/sessions/candidates.service';
import { profileExamResults } from '../exams/results/results.profile';
import { EXAMS_KEY, type ExamsSettings } from '../settings/exams.settings';
import { settingsService } from '../settings/settings.service';
import type { LeadCtx } from './leads.gate';
import {
  assertNotPurged,
  findLead,
  leadDetail,
} from './leads.shared';
import { bumpMaxStage } from './leads.derived';

/** Avtomatik bosqichga o'tkaziladigan bosqichlar (qolganlariga tegilmaydi) */
const AUTO_STAGE_FROM = ['new', 'contacted', 'visit'] as const;

/**
 * Nomzodning YAKUNLANGAN imtihon natijasi birinchi marta aniqlanganda: `Lead.assessment` nusxasi +
 * `LeadActivity(type:'assessment')` + lid new|contacted|visit da bo'lsa `assessment` bosqichiga avtomatik o'tkazish
 * (muallif null = tizim). Imtihon moduliga hook yo'q: natija lid o'qilganda (GET, preview) tekshiriladi.
 * Idempotent: `assessment` allaqachon bor bo'lsa hech narsa qilmaydi. Xato lid o'qilishini to'xtatmaydi.
 * Lid hujjati (`lead`) joyida yangilanadi.
 */
export async function syncAssessment(lc: LeadCtx, lead: LeadDoc): Promise<boolean> {
  if (!lead.examCandidateId || lead.assessment || lead.piiPurgedAt) return false;
  try {
    const res = await profileExamResults(lc.schoolId, 'candidate', String(lead.examCandidateId));
    // Insho tekshirilmagan (essayPending) natija hali yakuniy emas
    const r = res.items.find((i) => i.essayPending === 0);
    if (!r) return false;
    const at = r.closedAt ?? r.heldAt ?? clock.now();
    const updated = await Lead.findOneAndUpdate(
      { _id: lead._id, schoolId: lc.schoolId, isDeleted: false, assessment: null },
      { $set: { assessment: { score: r.earned, maxScore: r.max, passed: r.passed, at } } },
      { returnDocument: 'after', timestamps: false },
    );
    if (!updated) return false; // parallel so'rov allaqachon yozgan
    lead.assessment = updated.assessment;
    const now = clock.now();
    await LeadActivity.create({
      schoolId: lc.schoolId,
      leadId: lead._id,
      type: 'assessment',
      text: `Kirish imtihoni: ${r.earned}/${r.max} (${r.percent}%)${
        r.passed === null ? '' : r.passed ? " — o'tdi" : " — o'tmadi"
      }`,
      by: null,
      at: now,
    });
    const from = updated.stage;
    if ((AUTO_STAGE_FROM as readonly string[]).includes(from)) {
      const mv = await Lead.updateOne(
        { _id: lead._id, schoolId: lc.schoolId, isDeleted: false, stage: from },
        { $set: { stage: 'assessment', stageChangedAt: now } },
        { timestamps: false },
      );
      if (mv.modifiedCount > 0) {
        lead.stage = 'assessment';
        lead.stageChangedAt = now;
        await bumpMaxStage(lc.schoolId, lead._id, 'assessment');
        await LeadActivity.create({
          schoolId: lc.schoolId,
          leadId: lead._id,
          type: 'stage',
          text: 'Avtomatik: kirish imtihoni natijasi keldi',
          fromStage: from,
          toStage: 'assessment',
          by: null,
          at: now,
        });
        await auditService.log({
          userId: null,
          schoolId: lc.schoolId,
          action: 'lead.stage',
          entity: 'lead',
          entityId: lead.id,
          before: { stage: from },
          after: { stage: 'assessment', auto: 'exam' },
        });
      }
    }
    return true;
  } catch (err) {
    logger.error({ err, leadId: String(lead._id) }, 'Lid imtihon natijasi nusxalanmadi');
    return false;
  }
}

export async function assertExamsEnabled(schoolId: string) {
  const s = await settingsService.getEffective<ExamsSettings>(EXAMS_KEY, schoolId);
  if (!s.enabled) {
    throw AppError.forbidden(
      "Imtihon moduli bu maktab uchun yoqilmagan. Kirish imtihoni uchun avval imtihon modulini yoqing",
    );
  }
}

export const leadExamService = {
  /** Nomzod yaratish (lid ma'lumotidan) yoki shu maktabning mavjud nomzodiga bog'lash */
  async link(lc: LeadCtx, id: string, input: { candidateId?: string }) {
    const { ctx, schoolId } = lc;
    const lead = await findLead(lc, id);
    assertNotPurged(lead);
    await assertExamsEnabled(schoolId);

    if (lead.examCandidateId) {
      if (input.candidateId && String(lead.examCandidateId) !== input.candidateId) {
        throw AppError.conflict("Lid allaqachon boshqa nomzodga bog'langan");
      }
      await syncAssessment(lc, lead);
      return { created: false, lead: await leadDetail(lc, lead) };
    }

    let candidateId: string;
    let created = false;
    if (input.candidateId) {
      const c = isId(input.candidateId)
        ? await ExamCandidate.findOne({ _id: input.candidateId, schoolId }).select('_id').lean()
        : null;
      if (!c) throw AppError.notFound('Nomzod topilmadi');
      candidateId = String(c._id);
      if (await Lead.exists({ schoolId, examCandidateId: c._id, isDeleted: false })) {
        throw AppError.conflict("Bu nomzod boshqa lidga bog'langan");
      }
    } else {
      const grade = lead.targetGrade ?? null;
      const c = await candidatesService.create(ctx, schoolId, {
        fullName: lead.childFullName,
        birthDate: fmtDate(lead.birthDate),
        targetGrade: grade !== null && grade >= 1 ? grade : null,
        parentPhone: lead.phone,
        notes: '',
      });
      candidateId = c.id;
      created = true;
    }

    // Poyga himoyasi: faqat hali bog'lanmagan lidga yoziladi
    const upd = await Lead.updateOne(
      { _id: lead._id, schoolId, isDeleted: false, examCandidateId: null },
      { $set: { examCandidateId: candidateId } },
    );
    if (upd.modifiedCount === 0) {
      if (created) await candidatesService.remove(ctx, schoolId, candidateId).catch(() => undefined);
      const fresh = await findLead(lc, id);
      if (String(fresh.examCandidateId) === candidateId) {
        return { created: false, lead: await leadDetail(lc, fresh) };
      }
      throw AppError.conflict("Lid allaqachon boshqa nomzodga bog'langan");
    }
    lead.examCandidateId = candidateId as unknown as typeof lead.examCandidateId;
    await LeadActivity.create({
      schoolId,
      leadId: lead._id,
      type: 'system',
      text: created ? 'Kirish imtihoni nomzodi yaratildi' : "Kirish imtihoni nomzodiga bog'landi",
      by: ctx.actor.id,
      at: clock.now(),
    });
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'lead.exam_candidate',
      entity: 'lead',
      entityId: lead.id,
      after: { examCandidateId: candidateId, created },
      ip: ctx.ip,
    });
    const fresh = await findLead(lc, id);
    await syncAssessment(lc, fresh);
    return { created, lead: await leadDetail(lc, fresh) };
  },
};
