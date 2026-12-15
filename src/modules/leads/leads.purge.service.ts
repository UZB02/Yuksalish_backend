import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { logger } from '../../core/logger';
import { AdmissionEvent } from '../../models/AdmissionEvent';
import { AdmissionEventRegistration } from '../../models/AdmissionEventRegistration';
import { Lead, LEAD_OPEN_STAGES } from '../../models/Lead';
import { LeadActivity } from '../../models/LeadActivity';
import { LeadTask } from '../../models/LeadTask';
import { School } from '../../models/School';
import { clock } from '../../utils/clock';
import { nameKeyOf } from '../../utils/text';
import { auditService } from '../audit/audit.service';
import { LEADS_KEY, type LeadsSettings } from '../settings/leads.settings';
import { settingsService } from '../settings/settings.service';
import { releaseLeadRegistrations, eventEnd } from './leads.events.shared';
import type { LeadCtx } from './leads.gate';
import { assertNotPurged, findLead, leadDetail, recomputeNextAction } from './leads.shared';

/** Bir maktab uchun bir kunda tozalanadigan (va alohida: eskirgan deb rad etiladigan) lidlar ko'pi bilan */
export const PURGE_BATCH = 500;
export const PURGED_NAME = 'Tozalangan lid';
export const STALE_REASON = 'Eskirgan';
export const PARENT_REQUEST_REASON = "Ota-ona so'rovi";

const DAY = 86_400_000;
const CHUNK = 500;

/** Tozalangan lidda `contactName`, telefon va boshqa shaxsiy maydonlar bo'sh qoladi */
function wipePipeline(wipeName: boolean, now: Date) {
  const set: Record<string, unknown> = {
    phone: '',
    phone2: null,
    contactName: '',
    birthDate: null,
    currentSchool: null,
    sourceDetail: null,
    utm: null,
    lostNote: '',
    nextActionNote: '',
    // interview null bo'lsa o'zgarishsiz (null) qoladi; aks holda faqat comment bo'shatiladi
    interview: {
      $cond: [
        { $eq: [{ $type: '$interview' }, 'object'] },
        { $mergeObjects: ['$interview', { comment: '' }] },
        '$interview',
      ],
    },
    piiPurgedAt: now,
  };
  if (wipeName) {
    set.childFullName = PURGED_NAME;
    set.nameKey = nameKeyOf(PURGED_NAME);
  }
  return [{ $set: set }];
}

/** Faqat allaqachon tozalangan (`piiPurgedAt` qo'yilgan) lidlarning faoliyat va vazifa matnlarini bo'shatadi */
async function wipeTexts(schoolId: string, ids: Types.ObjectId[]): Promise<void> {
  if (!ids.length) return;
  await LeadActivity.updateMany(
    { schoolId, leadId: { $in: ids }, text: { $ne: '' } },
    { $set: { text: '' } },
  );
  await LeadTask.updateMany(
    { schoolId, leadId: { $in: ids }, $or: [{ note: { $ne: '' } }, { result: { $ne: '' } }] },
    { $set: { note: '', result: '' } },
  );
}

/**
 * Berilgan lidlarning shaxsiy ma'lumotini tozalaydi (QAYTARIB BO'LMAYDI). Tartib: avval lidning o'zi — `extra`
 * bosqich/sana shartini shu paytda qayta tekshiradi (poyga himoyasi: oraliqda qayta ochilgan lid tegilmaydi);
 * so'ng faoliyat/vazifa matnlari FAQAT haqiqatan tozalangan lidlar uchun. Oraliqda to'xtasa, qolgan matnlarni
 * keyingi yurgizishdagi `sweepPurgedTexts` tozalaydi.
 */
async function wipeLeads(
  schoolId: string,
  ids: Types.ObjectId[],
  wipeName: boolean,
  now: Date,
  extra: Record<string, unknown>,
): Promise<number> {
  if (!ids.length) return 0;
  const r = await Lead.updateMany(
    { _id: { $in: ids }, schoolId, piiPurgedAt: null, ...extra } as never,
    wipePipeline(wipeName, now) as never,
    { timestamps: false, updatePipeline: true },
  );
  if (r.modifiedCount > 0) {
    const done = await Lead.find({ _id: { $in: ids }, schoolId, piiPurgedAt: now })
      .select('_id')
      .lean();
    await wipeTexts(
      schoolId,
      done.map((d) => d._id),
    );
  }
  return r.modifiedCount;
}

/** Yaqinda tozalangan lidlarda qolib ketgan matnlar (masalan, server lid va matn tozalash orasida to'xtagan) */
const SWEEP_DAYS = 7;
async function sweepPurgedTexts(schoolId: string, now: Date): Promise<void> {
  const since = new Date(now.getTime() - SWEEP_DAYS * DAY);
  const recent = await Lead.find({ schoolId, piiPurgedAt: { $gte: since } })
    .select('_id')
    .lean();
  for (let i = 0; i < recent.length; i += CHUNK) {
    await wipeTexts(
      schoolId,
      recent.slice(i, i + CHUNK).map((d) => d._id),
    );
  }
}

interface Cutoffs {
  lost: Date;
  won: Date;
  stale: Date;
}

function cutoffsOf(s: LeadsSettings, now: Date): Cutoffs {
  return {
    lost: new Date(now.getTime() - s.retentionDays * DAY),
    won: new Date(now.getTime() - s.wonRetentionDays * DAY),
    stale: new Date(now.getTime() - s.staleDays * DAY),
  };
}

const lostFilter = (schoolId: string, c: Cutoffs) => ({
  schoolId: new Types.ObjectId(schoolId),
  stage: 'lost' as const,
  stageChangedAt: { $lte: c.lost },
  piiPurgedAt: null,
});
const wonFilter = (schoolId: string, c: Cutoffs) => ({
  schoolId: new Types.ObjectId(schoolId),
  stage: 'won' as const,
  convertedAt: { $ne: null, $lte: c.won },
  piiPurgedAt: null,
});

/**
 * Eskirgan ochiq lidlar: oxirgi faoliyati `staleDays` dan eski, kelgusi ochiq vazifasi ham, kelgusi tadbirga
 * yozilishi ham yo'q. `limit` berilmasa hammasi (oldindan ko'rish uchun), berilsa shuncha lid id si.
 */
async function findStaleLeadIds(
  schoolId: string,
  c: Cutoffs,
  now: Date,
  limit: number | null,
): Promise<{ id: Types.ObjectId; stage: string }[]> {
  const out: { id: Types.ObjectId; stage: string }[] = [];
  const base = {
    schoolId: new Types.ObjectId(schoolId),
    isDeleted: false,
    stage: { $in: [...LEAD_OPEN_STAGES] },
    piiPurgedAt: null,
    createdAt: { $lte: c.stale },
  };
  let after: Types.ObjectId | null = null;
  for (;;) {
    const chunk: { _id: Types.ObjectId; stage: string; createdAt: Date }[] = await Lead.find({
      ...base,
      ...(after ? { _id: { $gt: after } } : {}),
    })
      .sort({ _id: 1 })
      .limit(CHUNK)
      .select('stage createdAt')
      .lean();
    if (!chunk.length) break;
    after = chunk[chunk.length - 1]!._id;
    const ids = chunk.map((l) => l._id);
    const [lastActs, futureTasks, regs] = await Promise.all([
      LeadActivity.aggregate<{ _id: Types.ObjectId; at: Date }>([
        { $match: { schoolId: base.schoolId, leadId: { $in: ids } } },
        { $group: { _id: '$leadId', at: { $max: '$at' } } },
      ]),
      LeadTask.distinct('leadId', {
        schoolId,
        leadId: { $in: ids },
        status: 'open',
        dueAt: { $gt: now },
      }),
      AdmissionEventRegistration.find({
        schoolId,
        leadId: { $in: ids },
        status: 'registered',
      })
        .select('leadId eventId')
        .lean(),
    ]);
    const lastOf = new Map(lastActs.map((a) => [String(a._id), a.at]));
    const taskSet = new Set(futureTasks.map(String));
    const evs = regs.length
      ? await AdmissionEvent.find({
          schoolId,
          _id: { $in: regs.map((r) => r.eventId) },
          status: 'planned',
        })
          .select('startsAt endsAt')
          .lean()
      : [];
    const liveEvents = new Set(
      evs.filter((e) => eventEnd(e).getTime() > now.getTime()).map((e) => String(e._id)),
    );
    const regSet = new Set(
      regs.filter((r) => liveEvents.has(String(r.eventId))).map((r) => String(r.leadId)),
    );
    for (const l of chunk) {
      const k = String(l._id);
      const last = lastOf.get(k) ?? l.createdAt;
      if (last.getTime() > c.stale.getTime()) continue;
      if (taskSet.has(k) || regSet.has(k)) continue;
      out.push({ id: l._id, stage: l.stage });
      if (limit !== null && out.length >= limit) return out;
    }
  }
  return out;
}

/** Bitta lidni `lost` ga o'tkazadi (tizim sababi bilan): faoliyat, vazifalar, tadbir yozilishlari. false = poyga */
async function closeLead(
  schoolId: string,
  leadId: Types.ObjectId,
  from: string,
  reason: string,
  text: string,
  by: string | null,
  now: Date,
): Promise<boolean> {
  const res = await Lead.updateOne(
    { _id: leadId, schoolId, isDeleted: false, stage: from as never, piiPurgedAt: null },
    { $set: { stage: 'lost', stageChangedAt: now, lostReason: reason, lostNote: '' } },
  );
  if (res.modifiedCount === 0) return false;
  await LeadActivity.create({
    schoolId,
    leadId,
    type: 'stage',
    text,
    fromStage: from as never,
    toStage: 'lost',
    by,
    at: now,
  });
  await LeadTask.updateMany(
    { schoolId, leadId, status: 'open' },
    { $set: { status: 'cancelled' } },
  );
  await releaseLeadRegistrations(schoolId, leadId, by);
  await recomputeNextAction(schoolId, leadId);
  return true;
}

export interface LeadPurgeResult {
  schools: number;
  stale: number;
  lost: number;
  won: number;
}

/** Bir maktab uchun kunlik ish. `s` — samarali sozlama (purgeEnabled tekshirilgan) */
async function purgeSchool(schoolId: string, s: LeadsSettings, now: Date) {
  const c = cutoffsOf(s, now);

  // 1) Eskirgan ochiq lidlar -> lost "Eskirgan"
  let stale = 0;
  const staleLeads = await findStaleLeadIds(schoolId, c, now, PURGE_BATCH);
  for (const l of staleLeads) {
    const done = await closeLead(
      schoolId,
      l.id,
      l.stage,
      STALE_REASON,
      `Rad etildi: ${STALE_REASON} (${s.staleDays} kundan beri harakatsiz)`,
      null,
      now,
    );
    if (done) stale += 1;
  }

  // 2) Oldingi yurgizishda qolib ketgan matnlar (lid tozalangan, matn tozalanmasdan to'xtagan holat)
  await sweepPurgedTexts(schoolId, now);

  // 3) Tozalash: rad etilgan (ism ham) va qabul qilingan (ism qoladi). Jami <= PURGE_BATCH
  const lostIds = (
    await Lead.find(lostFilter(schoolId, c))
      .sort({ stageChangedAt: 1, _id: 1 })
      .limit(PURGE_BATCH)
      .select('_id')
      .lean()
  ).map((l) => l._id);
  const wonIds = (
    await Lead.find(wonFilter(schoolId, c))
      .sort({ convertedAt: 1, _id: 1 })
      .limit(PURGE_BATCH - lostIds.length)
      .select('_id')
      .lean()
  ).map((l) => l._id);
  const lost = await wipeLeads(schoolId, lostIds, true, now, {
    stage: 'lost',
    stageChangedAt: { $lte: c.lost },
  });
  const won = await wipeLeads(schoolId, wonIds, false, now, {
    stage: 'won',
    convertedAt: { $ne: null, $lte: c.won },
  });

  if (stale || lost || won) {
    await auditService.log({
      userId: null,
      schoolId,
      action: 'lead.pii_purge',
      entity: 'lead',
      entityId: schoolId,
      before: null,
      after: {
        purged: lost + won,
        lost,
        won,
        stale,
        retentionDays: s.retentionDays,
        wonRetentionDays: s.wonRetentionDays,
        staleDays: s.staleDays,
      },
    });
  }
  return { stale, lost, won };
}

/**
 * Kunlik job (03:00): faqat `leads.enabled` va `purgeEnabled` maktablar. Idempotent. Bir maktabdagi xato
 * boshqalarni to'xtatmaydi. ExamCandidate ga tegilmaydi (uning o'z jobi bor).
 */
export async function runLeadPurge(now: Date = new Date()): Promise<LeadPurgeResult> {
  const total: LeadPurgeResult = { schools: 0, stale: 0, lost: 0, won: 0 };
  const schools = await School.find({ isActive: true }).select('_id').lean();
  for (const sc of schools) {
    const schoolId = String(sc._id);
    try {
      const s = await settingsService.getEffective<LeadsSettings>(LEADS_KEY, schoolId);
      if (!s.enabled || !s.purgeEnabled) continue;
      const r = await purgeSchool(schoolId, s, now);
      total.schools += 1;
      total.stale += r.stale;
      total.lost += r.lost;
      total.won += r.won;
    } catch (err) {
      logger.error({ err, schoolId }, 'Lid PII tozalash xatosi');
    }
  }
  return total;
}

export const leadPurgeService = {
  /** Yoqishdan oldin ko'rish: `purgeEnabled` o'chiq bo'lsa ham hisoblaydi (hech narsa o'zgarmaydi) */
  async preview(lc: LeadCtx) {
    const { schoolId, settings } = lc;
    const c = cutoffsOf(settings, clock.now());
    const [lost, won, stale] = await Promise.all([
      Lead.countDocuments(lostFilter(schoolId, c)),
      Lead.countDocuments(wonFilter(schoolId, c)),
      findStaleLeadIds(schoolId, c, clock.now(), null).then((r) => r.length),
    ]);
    return {
      enabled: settings.purgeEnabled,
      stale,
      lost,
      won,
      total: stale + lost + won,
      retentionDays: settings.retentionDays,
      wonRetentionDays: settings.wonRetentionDays,
      staleDays: settings.staleDays,
    };
  },

  /** "Unutilish huquqi": bola ismini yozib tasdiqlash; ochiq lid avval `lost` ("Ota-ona so'rovi"); ism ham tozalanadi */
  async purgeOne(lc: LeadCtx, id: string, confirmName: string) {
    const { ctx, schoolId } = lc;
    const lead = await findLead(lc, id);
    assertNotPurged(lead);
    if (nameKeyOf(confirmName) !== lead.nameKey) {
      throw AppError.validation('Bola ismi mos kelmadi', [
        { path: 'confirmName', message: 'Tasdiqlash uchun bola ismini aynan yozing' },
      ]);
    }
    const now = clock.now();
    const from = lead.stage;
    if ((LEAD_OPEN_STAGES as readonly string[]).includes(from)) {
      const closed = await closeLead(
        schoolId,
        lead._id,
        from,
        PARENT_REQUEST_REASON,
        `Rad etildi: ${PARENT_REQUEST_REASON}`,
        ctx.actor.id,
        now,
      );
      if (!closed) {
        throw AppError.conflict("Lid bosqichi o'zgargan. Ma'lumotni yangilang");
      }
    }
    const done = await wipeLeads(schoolId, [lead._id], true, now, {});
    if (done === 0) throw AppError.conflict("Ma'lumot tozalangan");
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'lead.pii_purge',
      entity: 'lead',
      entityId: lead.id,
      before: { stage: from },
      after: { purged: 1, manual: true, stage: from === 'won' ? 'won' : 'lost' },
      ip: ctx.ip,
    });
    return leadDetail(lc, await findLead(lc, id));
  },
};
