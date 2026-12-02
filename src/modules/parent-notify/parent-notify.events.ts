import { Types } from 'mongoose';
import { logger } from '../../core/logger';
import { AttendanceRecord } from '../../models/AttendanceRecord';
import { Parent } from '../../models/Parent';
import { ParentLink } from '../../models/ParentLink';
import { ParentNotifyJob } from '../../models/ParentNotifyJob';
import { isDuplicateKeyError } from '../../utils/helpers';
import { clock } from '../../utils/clock';
import { settingsService } from '../settings/settings.service';
import type { ParentsSettings } from '../settings/parents.settings';
import { getTelegramSettings } from '../telegram/telegram.schedule';
import { quietAwareSendAfter, tashkentAt } from '../telegram/telegram.parent-quiet';

export const NOTIFY_CATEGORIES = ['late', 'absent_unexcused'] as const;
export const isNotifyCategory = (c: string | null | undefined): c is 'late' | 'absent_unexcused' =>
  c === 'late' || c === 'absent_unexcused';

/** Tuzatish xabari uchun holat saqlanadigan muddat (sana + shuncha kun) */
const JOB_KEEP_DAYS = 45;
export const jobCleanupAt = (date: string) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + (JOB_KEEP_DAYS + 1) * 86_400_000);

export interface AttendanceKey {
  studentId: string | Types.ObjectId;
  date: string;
  lessonNo: number;
}

/**
 * Xabar eng erta qachon ketishi (sof funksiya, so'ng tungi soat/dam olish kuniga suriladi — chaqiruvchi).
 * immediate: hozir; delayed: +delayMinutes; end_of_day: shu sananing endOfDayTime i (o'tib ketgan bo'lsa hozir).
 */
export function dueAtFor(
  cfg: ParentsSettings['absenceNotify'],
  now: Date,
  date: string,
): Date | null {
  switch (cfg.mode) {
    case 'immediate':
      return now;
    case 'delayed':
      return new Date(now.getTime() + cfg.delayMinutes * 60_000);
    case 'end_of_day': {
      const [h, m] = cfg.endOfDayTime.split(':').map(Number) as [number, number];
      const eod = tashkentAt(date, h + m / 60);
      return eod.getTime() > now.getTime() ? eod : now;
    }
    default:
      return null;
  }
}

const keyOf = (k: { studentId: unknown; date: string; lessonNo: number }) =>
  `${String(k.studentId)}|${k.date}|${k.lessonNo}`;

/** Faol link + Telegram ulangan, davomat xabari yoqilgan ota-onasi bor o'quvchilar */
async function studentsWithRecipients(schoolId: string, studentIds: string[]): Promise<Set<string>> {
  const links = await ParentLink.find({ schoolId, studentId: { $in: studentIds }, status: 'active' })
    .select('studentId parentId notify')
    .lean();
  if (!links.length) return new Set();
  const parents = await Parent.find({
    _id: { $in: links.map((l) => l.parentId) },
    isActive: true,
    'telegram.chatId': { $ne: null },
    'notifyPrefs.attendance': { $ne: false },
  })
    .select('_id')
    .lean();
  const ok = new Set(parents.map((p) => String(p._id)));
  return new Set(
    links
      .filter((l) => ok.has(String(l.parentId)) && l.notify?.attendance !== false)
      .map((l) => String(l.studentId)),
  );
}

async function handleAttendanceChanged(schoolId: string, records: AttendanceKey[]) {
  if (!records.length) return;
  const settings = await settingsService.getEffectiveParents(schoolId);
  const cfg = settings.absenceNotify;
  if (!settings.enabled || !settings.showAttendance || cfg.mode === 'off') return;

  const eligible = await studentsWithRecipients(schoolId, [
    ...new Set(records.map((r) => String(r.studentId))),
  ]);
  const keys = records.filter((r) => eligible.has(String(r.studentId)));
  if (!keys.length) return;

  const studentIds = [...new Set(keys.map((k) => String(k.studentId)))];
  const dates = [...new Set(keys.map((k) => k.date))];
  const lessonNos = [...new Set(keys.map((k) => k.lessonNo))];
  const [recs, jobs, tg] = await Promise.all([
    AttendanceRecord.find({
      schoolId,
      isDeleted: false,
      studentId: { $in: studentIds },
      date: { $in: dates },
      lessonNo: { $in: lessonNos },
    })
      .select('studentId date lessonNo category')
      .lean(),
    ParentNotifyJob.find({
      studentId: { $in: studentIds },
      date: { $in: dates },
      lessonNo: { $in: lessonNos },
    }),
    getTelegramSettings(schoolId),
  ]);
  const catByKey = new Map(recs.map((r) => [keyOf(r), r.category]));
  const jobByKey = new Map(jobs.map((j) => [keyOf(j), j]));
  const now = clock.now();
  const seen = new Set<string>();

  for (const k of keys) {
    const key = keyOf(k);
    if (seen.has(key)) continue;
    seen.add(key);
    const cat = catByKey.get(key) ?? null;
    const job = jobByKey.get(key);
    const base = { cleanupAt: jobCleanupAt(k.date) };
    const normalDue = () => {
      const due = dueAtFor(cfg, now, k.date) ?? now;
      return quietAwareSendAfter(due, tg.workdays);
    };

    if (isNotifyCategory(cat)) {
      if (!job) {
        try {
          await ParentNotifyJob.create({
            schoolId,
            studentId: k.studentId,
            date: k.date,
            lessonNo: k.lessonNo,
            dueAt: normalDue(),
            ...base,
          });
        } catch (e) {
          if (!isDuplicateKeyError(e)) throw e; // parallel yozuvchi allaqachon yaratgan
        }
      } else if (job.status === 'pending') {
        // dueAt SURILMAYDI: takroriy saqlash kechikish oynasini cheksiz uzaytirmasin; worker baribir qayta o'qiydi
      } else if (job.status === 'dropped' || job.notifiedCategory !== cat) {
        // Tuzatilib tashlangan edi yoki xabar ketgan holatdan boshqa (late <-> absent): yangi xabar
        await ParentNotifyJob.updateOne(
          { _id: job._id },
          { $set: { status: 'pending', dueAt: normalDue(), attempts: 0, lastError: null, ...base } },
        );
      }
      // done va notifiedCategory === cat: xabar allaqachon ketgan (dedupe)
    } else if (job && job.status === 'done' && job.notifiedCategory) {
      // Xabar ketgan edi, endi present/sababli/o'chirilgan: "Tuzatish" (tungi soatdan boshqa kechiktirilmaydi)
      await ParentNotifyJob.updateOne(
        { _id: job._id },
        {
          $set: {
            status: 'pending',
            dueAt: quietAwareSendAfter(now, tg.workdays),
            attempts: 0,
            lastError: null,
            ...base,
          },
        },
      );
    }
    // pending job + present/o'chirilgan: worker yozuvni qayta o'qib jim tashlaydi
  }
}

const inflight = new Set<Promise<void>>();

/* Baho/imtihon ishlovchilari dinamik import qilinadi: ular ota-onalar bot menejerini (telegram.manager) tortadi,
   u esa imtihon xizmatlari orqali shu fayl bilan davra (cycle) hosil qilardi. */

/** Hodisa xatosi asosiy amalni buzmaydi: hamma xato yutiladi; testlar `idle()` bilan kutadi */
function track(work: Promise<unknown>, label: string): Promise<void> {
  const p = work.then(
    () => undefined,
    (err) => logger.error({ err }, label),
  );
  const tracked: Promise<void> = p.finally(() => inflight.delete(tracked));
  inflight.add(tracked);
  return tracked;
}

export const parentEvents = {
  /**
   * Davomat saqlanganda/o'zgarganda/o'chirilganda (bulk, update, delete). Asosiy amalni sekinlashtirmaydi va
   * xatosi davomatni buzmaydi: chaqiruvchi `void` qiladi, bu yerda hamma xato yutiladi.
   */
  attendanceChanged(input: { schoolId: string; records: AttendanceKey[] }): Promise<void> {
    return track(
      handleAttendanceChanged(input.schoolId, input.records),
      'Ota-ona davomat hodisasi xatosi',
    );
  },
  /** Baho yaratilganda/o'zgartirilganda (grades.service): darhol-baho rejimlarida kechiktirilgan ish yoziladi */
  gradeChanged(input: { schoolId: string; gradeIds: string[] }): Promise<void> {
    return track(import('./parent-notify.grades.js').then((m) => m.handleGradeChanged(input.schoolId, input.gradeIds)), 'Ota-ona baho hodisasi xatosi');
  },
  /** Imtihon sessiyasi yopilganda va natija e'lon qilinganda: ota-onalarga natija (bir marta, dedupe) */
  examResultsReady(input: { sessionId: string }): Promise<void> {
    return track(import('./parent-notify.exams.js').then((m) => m.handleExamResultsReady(input.sessionId)), 'Ota-ona imtihon natijasi hodisasi xatosi');
  },
  /** Faqat testlar uchun: yo'lda turgan hodisalar tugashini kutadi */
  async idle(): Promise<void> {
    while (inflight.size) await Promise.all([...inflight]);
  },
};
