import { Types } from 'mongoose';
import { logger } from '../../core/logger';
import { ClassModel } from '../../models/Class';
import { ParentGradeJob } from '../../models/ParentGradeJob';
import { ParentTelegramOutbox } from '../../models/ParentTelegramOutbox';
import { Student } from '../../models/Student';
import { Subject } from '../../models/Subject';
import { SubjectGrade } from '../../models/SubjectGrade';
import { clock, tashkentDate } from '../../utils/clock';
import { isDuplicateKeyError } from '../../utils/helpers';
import { settingsService } from '../settings/settings.service';
import { backoffMs, MAX_ATTEMPTS } from '../telegram/telegram.outbox';
import { parentTelegramManager } from '../telegram/telegram.parent-manager';
import { enqueueParentMessages, type ParentEnqueueItem } from '../telegram/telegram.parent-outbox';
import { quietAwareSendAfter } from '../telegram/telegram.parent-quiet';
import { getTelegramSettings } from '../telegram/telegram.schedule';
import { loadRecipients, VisibleCache } from './parent-notify.recipients';
import { gradeText } from './parent-notify.texts.grades';

/** Baho qo'yilgach/o'zgargach shuncha daqiqa kutiladi (o'qituvchi tuzatish oynasi), so'ng baho QAYTA o'qiladi */
export const GRADE_DELAY_MINUTES = 5;
/** Bir o'quvchi uchun bir ota-onaga bir baho-sanasida ko'pi bilan shuncha darhol xabar (bo'ronga qarshi) */
export const MAX_GRADE_MESSAGES_PER_STUDENT_DAY = 10;
/** Baho xabari tartibi: davomat (10) dan keyin, kunlik yakun (3) dan oldin */
export const GRADE_PRIORITY = 5;
const BATCH = 500;
const STALE_MS = 48 * 3_600_000;
const KEEP_MS = 14 * 86_400_000;

const isInstant = (mode: string) => mode === 'instant' || mode === 'low_instant';
/** low_instant: faqat "2" */
const qualifies = (mode: string, value: number) => mode === 'instant' || (mode === 'low_instant' && value === 2);

/** Baho yaratilganda/o'zgartirilganda (grades.service). Xatosi bahoni buzmasligi uchun chaqiruvchi `void` qiladi */
export async function handleGradeChanged(schoolId: string, gradeIds: string[]): Promise<void> {
  if (!gradeIds.length) return;
  const settings = await settingsService.getEffectiveParents(schoolId);
  if (!settings.enabled || !settings.showGrades || !isInstant(settings.gradeNotify)) return;

  const grades = await SubjectGrade.find({
    _id: { $in: gradeIds },
    schoolId,
    isDeleted: false,
  })
    .select('studentId value date')
    .lean();
  const wanted = grades.filter((g) => qualifies(settings.gradeNotify, g.value));
  if (!wanted.length) return;
  const recipients = await loadRecipients(
    schoolId,
    [...new Set(wanted.map((g) => String(g.studentId)))],
    'grades',
  );
  const eligible = new Set(recipients.map((r) => r.studentId));
  const tg = await getTelegramSettings(schoolId);
  const now = clock.now();
  const dueAt = quietAwareSendAfter(new Date(now.getTime() + GRADE_DELAY_MINUTES * 60_000), tg.workdays);

  for (const g of wanted) {
    if (!eligible.has(String(g.studentId))) continue;
    try {
      await ParentGradeJob.create({
        schoolId,
        gradeId: g._id,
        studentId: g.studentId,
        dueAt,
        cleanupAt: new Date(now.getTime() + KEEP_MS),
      });
    } catch (e) {
      if (!isDuplicateKeyError(e)) throw e;
      // pending: tegmaymiz (kechikish oynasi cheksiz uzaymasin; worker baribir qayta o'qiydi).
      // done: yuborilgan, keyingi o'zgarish alohida xabar qilinmaydi. dropped: (masalan 4 -> 2) qayta ochiladi.
      await ParentGradeJob.updateOne(
        { gradeId: g._id, status: 'dropped' },
        { $set: { status: 'pending', dueAt, attempts: 0, lastError: null, cleanupAt: new Date(now.getTime() + KEEP_MS) } },
      );
    }
  }
}

export interface GradeNotifyStats {
  processed: number;
  dropped: number;
  messages: number;
}

let busy = false;

/** `dueAt` kelgan baho ishlarini bir partiya qayta ishlaydi. Bot ishlamasa tegmaydi */
export async function processParentGradeJobsOnce(now: Date = clock.now()): Promise<GradeNotifyStats> {
  const stats: GradeNotifyStats = { processed: 0, dropped: 0, messages: 0 };
  if (busy || !parentTelegramManager.isRunning()) return stats;
  busy = true;
  try {
    const jobs = await ParentGradeJob.find({ status: 'pending', dueAt: { $lte: now } })
      .sort({ dueAt: 1, _id: 1 })
      .limit(BATCH);
    const cache = new VisibleCache();
    for (const job of jobs) {
      if (now.getTime() - job.dueAt.getTime() > STALE_MS) {
        await ParentGradeJob.updateOne({ _id: job._id }, { $set: { status: 'dropped' } });
        stats.dropped++;
        continue;
      }
      try {
        const outcome = await processJob(job.schoolId, job.gradeId, job.studentId, now, cache, stats);
        await ParentGradeJob.updateOne(
          { _id: job._id, status: 'pending' },
          { $set: { status: outcome, lastError: null } },
        );
        stats.processed++;
        if (outcome === 'dropped') stats.dropped++;
      } catch (err) {
        logger.error({ err }, 'Ota-ona baho xabari xatosi');
        const attempts = job.attempts + 1;
        await ParentGradeJob.updateOne(
          { _id: job._id },
          attempts >= MAX_ATTEMPTS
            ? { $set: { status: 'dropped', lastError: 'error' }, $inc: { attempts: 1 } }
            : {
                $set: {
                  dueAt: new Date(now.getTime() + backoffMs(attempts)),
                  lastError: String((err as Error).message).slice(0, 200),
                },
                $inc: { attempts: 1 },
              },
        );
      }
    }
  } finally {
    busy = false;
  }
  return stats;
}

async function processJob(
  schoolOid: Types.ObjectId,
  gradeOid: Types.ObjectId,
  studentOid: Types.ObjectId,
  now: Date,
  cache: VisibleCache,
  stats: GradeNotifyStats,
): Promise<'done' | 'dropped'> {
  const schoolId = String(schoolOid);
  const studentId = String(studentOid);
  const settings = await settingsService.getEffectiveParents(schoolId);
  if (!settings.enabled || !settings.showGrades || !isInstant(settings.gradeNotify)) return 'dropped';

  // Bahoni QAYTA o'qish: o'chirilgan -> jim; o'zgargan -> joriy qiymat (low_instant da endi "2" bo'lmasa jim)
  const grade = await SubjectGrade.findOne({ _id: gradeOid, schoolId, studentId, isDeleted: false })
    .select('value date subjectId')
    .lean();
  if (!grade || !qualifies(settings.gradeNotify, grade.value)) return 'dropped';
  const student = await Student.findOne({ _id: studentId, schoolId, isDeleted: false })
    .select('fullName classId')
    .lean();
  if (!student) return 'dropped';

  const recipients = await loadRecipients(schoolId, [studentId], 'grades');
  if (!recipients.length) return 'done';
  const [subject, cls, tg] = await Promise.all([
    Subject.findById(grade.subjectId).select('name').lean(),
    ClassModel.findById(student.classId).select('name').lean(),
    getTelegramSettings(schoolId),
  ]);
  const today = tashkentDate(now);
  const sendAfter = quietAwareSendAfter(now, tg.workdays);

  const items: ParentEnqueueItem[] = [];
  for (const r of recipients) {
    const kid = await cache.kid(r.parentId, r.linkId);
    if (!kid || !kid.settings.showGrades) continue;
    if (kid.dataUntil && grade.date > kid.dataUntil) continue;
    const prefix = `pgr:${studentId}:${grade.date}:`;
    const sent = await ParentTelegramOutbox.countDocuments({
      parentId: r.parentId,
      dedupeKey: { $regex: `^${prefix}` },
    });
    if (sent >= MAX_GRADE_MESSAGES_PER_STUDENT_DAY) continue;
    items.push({
      parentId: r.parentId,
      kind: 'grade',
      parseMode: 'HTML',
      priority: GRADE_PRIORITY,
      sendAfter,
      text: gradeText(r.locale, {
        child: {
          fullName: student.fullName,
          className: cls?.name ?? null,
          schoolName: (await cache.multiSchool(r.parentId)) ? kid.schoolName : null,
        },
        date: grade.date,
        today,
        subject: subject?.name ?? '—',
        value: grade.value,
      }),
      dedupeKey: `${prefix}${String(gradeOid)}:${r.parentId}`,
    });
  }
  if (items.length) {
    const inserted = await enqueueParentMessages(items);
    stats.messages += inserted;
    if (!inserted) {
      const dup = await ParentTelegramOutbox.exists({ dedupeKey: items[0]?.dedupeKey });
      if (!dup) throw new Error('enqueue_failed');
    }
  }
  return 'done';
}
