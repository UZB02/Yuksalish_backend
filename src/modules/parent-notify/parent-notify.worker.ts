import type { Types } from 'mongoose';
import { logger } from '../../core/logger';
import { AttendanceRecord } from '../../models/AttendanceRecord';
import { ClassModel } from '../../models/Class';
import { Parent, type ParentLocale } from '../../models/Parent';
import { ParentLink } from '../../models/ParentLink';
import { ParentNotifyJob } from '../../models/ParentNotifyJob';
import { ParentTelegramOutbox } from '../../models/ParentTelegramOutbox';
import { Student } from '../../models/Student';
import { Subject } from '../../models/Subject';
import { clock, tashkentDate } from '../../utils/clock';
import { listVisibleChildren } from '../parent/parent.access';
import { settingsService } from '../settings/settings.service';
import { backoffMs, MAX_ATTEMPTS } from '../telegram/telegram.outbox';
import { parentTelegramManager } from '../telegram/telegram.parent-manager';
import { enqueueParentMessages, type ParentEnqueueItem } from '../telegram/telegram.parent-outbox';
import { quietAwareSendAfter } from '../telegram/telegram.parent-quiet';
import { getTelegramSettings } from '../telegram/telegram.schedule';
import { isNotifyCategory } from './parent-notify.events';
import { processParentGradeJobsOnce } from './parent-notify.grades';
import {
  fixText,
  moreText,
  noticeText,
  type ChildLabelInput,
  type FixKind,
  type LessonInfo,
} from './parent-notify.texts';

/** Bir o'quvchi uchun bir ota-onaga kuniga ko'pi bilan shuncha davomat xabari (bo'ronga qarshi) */
export const MAX_MESSAGES_PER_STUDENT_DAY = 6;
/** Davomat xabarlari ketadigan tartib: xodim/yakun xabarlaridan oldin */
export const ATTENDANCE_PRIORITY = 10;
const BATCH = 500;
/** Bu muddatdan eski (bot uzoq o'chiq turgan) ish eskirgan hisoblanadi */
const STALE_MS = 48 * 3_600_000;

export interface NotifyStats {
  processed: number;
  dropped: number;
  messages: number;
}

type Job = Awaited<ReturnType<typeof loadDue>>[number];
const loadDue = (now: Date) =>
  ParentNotifyJob.find({ status: 'pending', dueAt: { $lte: now } })
    .sort({ dueAt: 1, _id: 1 })
    .limit(BATCH);

const suffix = (rev: number) => (rev > 0 ? `:r${rev}` : '');
const fixKind = (cat: string | null): FixKind =>
  cat === 'present' ? 'attended' : cat === 'absent_excused' ? 'excused' : 'cancelled';

let busy = false;

/** `dueAt` kelgan ishlarni bir partiya qayta ishlaydi. Bot ishlamasa tegmaydi (ish pending qoladi) */
export async function processParentNotifyOnce(now: Date = clock.now()): Promise<NotifyStats> {
  const stats: NotifyStats = { processed: 0, dropped: 0, messages: 0 };
  if (busy || !parentTelegramManager.isRunning()) return stats;
  busy = true;
  try {
    const jobs = await loadDue(now);
    const groups = new Map<string, Job[]>();
    for (const j of jobs) {
      if (now.getTime() - j.dueAt.getTime() > STALE_MS) {
        await ParentNotifyJob.updateOne({ _id: j._id }, { $set: { status: 'dropped' } });
        stats.dropped++;
        continue;
      }
      const key = `${String(j.studentId)}|${j.date}`;
      groups.set(key, [...(groups.get(key) ?? []), j]);
    }
    for (const group of groups.values()) {
      try {
        await processGroup(group, now, stats);
      } catch (err) {
        logger.error({ err }, 'Ota-ona davomat xabari xatosi');
        for (const j of group) {
          const attempts = j.attempts + 1;
          await ParentNotifyJob.updateOne(
            { _id: j._id },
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
    }
  } finally {
    busy = false;
  }
  return stats;
}

type Outcome =
  | { job: Job; kind: 'drop' }
  | { job: Job; kind: 'noop' }
  | { job: Job; kind: 'notice'; cat: 'late' | 'absent_unexcused'; lesson: LessonInfo }
  | { job: Job; kind: 'fix'; fix: FixKind; lesson: LessonInfo };

async function processGroup(group: Job[], now: Date, stats: NotifyStats) {
  const first = group[0] as Job;
  const schoolId = String(first.schoolId);
  const studentId = String(first.studentId);
  const date = first.date;

  const finish = async (
    job: Job,
    status: 'done' | 'dropped',
    patch: { notifiedCategory?: 'late' | 'absent_unexcused' | null; rev?: number } = {},
  ) => {
    const set = { status, lastError: null, ...patch };
    // updatedAt sharti: hodisa (hook) o'rtada ishni qayta "pending" qilgan bo'lsa, ustidan yozilmaydi
    const res = await ParentNotifyJob.updateOne(
      { _id: job._id, updatedAt: job.updatedAt },
      { $set: set },
    );
    if (res.matchedCount === 0 && Object.keys(patch).length) {
      // Xabar ketdi: tuzatish uchun "ketgan" belgisi baribir saqlanadi, holat esa pending qoladi
      await ParentNotifyJob.updateOne({ _id: job._id }, { $set: patch });
    }
    if (status === 'dropped') stats.dropped++;
    stats.processed++;
  };
  const dropAll = async () => {
    for (const j of group) await finish(j, 'dropped');
  };

  const settings = await settingsService.getEffectiveParents(schoolId);
  if (!settings.enabled || !settings.showAttendance || settings.absenceNotify.mode === 'off')
    return dropAll();
  const student = await Student.findOne({ _id: studentId, schoolId, isDeleted: false })
    .select('fullName classId')
    .lean();
  if (!student) return dropAll();

  // Yozuvni QAYTA o'qish: holat hozirgi
  const recs = await AttendanceRecord.find({
    schoolId,
    studentId,
    date,
    isDeleted: false,
    lessonNo: { $in: group.map((j) => j.lessonNo) },
  })
    .select('lessonNo category minutesLate subjectId')
    .lean();
  const recBy = new Map(recs.map((r) => [r.lessonNo, r]));
  const subjectIds = recs.map((r) => r.subjectId).filter((x): x is Types.ObjectId => !!x);
  const subjects = subjectIds.length
    ? await Subject.find({ _id: { $in: subjectIds } })
        .select('name')
        .lean()
    : [];
  const subjName = new Map(subjects.map((s) => [String(s._id), s.name]));

  const outcomes: Outcome[] = group.map((job) => {
    const rec = recBy.get(job.lessonNo);
    const lesson: LessonInfo = {
      lessonNo: job.lessonNo,
      subject: rec?.subjectId ? (subjName.get(String(rec.subjectId)) ?? null) : null,
      minutes: rec?.minutesLate ?? null,
    };
    const cat = rec?.category ?? null;
    if (isNotifyCategory(cat)) {
      return job.notifiedCategory === cat
        ? { job, kind: 'noop' }
        : { job, kind: 'notice', cat, lesson };
    }
    if (job.notifiedCategory) return { job, kind: 'fix', fix: fixKind(cat), lesson };
    return { job, kind: 'drop' };
  });

  const notices = outcomes.filter((o): o is Extract<Outcome, { kind: 'notice' }> => o.kind === 'notice');
  const fixes = outcomes.filter((o): o is Extract<Outcome, { kind: 'fix' }> => o.kind === 'fix');

  // Qabul qiluvchilar: faol link, faol Telegram ota-ona, yoqilgan sozlama
  const links = await ParentLink.find({ schoolId, studentId, status: 'active' })
    .select('parentId notify')
    .lean();
  const parents = links.length
    ? await Parent.find({
        _id: { $in: links.map((l) => l.parentId) },
        isActive: true,
        'telegram.chatId': { $ne: null },
        'notifyPrefs.attendance': { $ne: false },
      })
        .select('locale')
        .lean()
    : [];
  const parentBy = new Map(parents.map((p) => [String(p._id), p]));

  const cls = await ClassModel.findById(student.classId).select('name').lean();
  const today = tashkentDate(now);
  const tg = await getTelegramSettings(schoolId);
  const sendAfter = quietAwareSendAfter(now, tg.workdays);

  const items: ParentEnqueueItem[] = [];
  let anyRecipient = false;
  if (notices.length || fixes.length) {
    for (const link of links) {
      const parent = parentBy.get(String(link.parentId));
      if (!parent || link.notify?.attendance === false) continue;
      // resolveChild qoidasi (link active, maktab enabled, showAttendance) — jim o'tkazib yuboriladi
      const kids = await listVisibleChildren(String(link.parentId));
      const kid = kids.find((k) => k.linkId === String(link._id));
      if (!kid || !kid.settings.showAttendance) continue;
      anyRecipient = true;
      const multiSchool = new Set(kids.map((k) => k.schoolId)).size > 1;
      const child: ChildLabelInput = {
        fullName: student.fullName,
        className: cls?.name ?? null,
        schoolName: multiSchool ? kid.schoolName : null,
      };
      const locale = (parent as { locale?: ParentLocale }).locale ?? 'uz-Latn';
      const pid = String(parent._id);
      const rev = Math.max(...group.map((j) => j.rev));

      const parts: ParentEnqueueItem[] = [];
      if (notices.length) {
        const absent = notices.filter((n) => n.cat === 'absent_unexcused').map((n) => n.lesson);
        const late = notices.filter((n) => n.cat === 'late').map((n) => n.lesson);
        const cats = [absent.length ? 'absent_unexcused' : null, late.length ? 'late' : null]
          .filter(Boolean)
          .join('+');
        const nos = notices.map((n) => n.lesson.lessonNo).sort((a, b) => a - b).join('-');
        parts.push({
          parentId: pid,
          kind: 'attendance',
          parseMode: 'HTML',
          priority: ATTENDANCE_PRIORITY,
          sendAfter,
          text: noticeText(locale, { child, date, today, absent, late }),
          dedupeKey: `pabs:${studentId}:${date}:${nos}:${cats}:${pid}${suffix(rev)}`,
        });
      }
      if (fixes.length) {
        const kinds = [...new Set(fixes.map((f) => f.fix))];
        const nos = fixes.map((f) => f.lesson.lessonNo).sort((a, b) => a - b).join('-');
        parts.push({
          parentId: pid,
          kind: 'attendance_fix',
          parseMode: 'HTML',
          priority: ATTENDANCE_PRIORITY,
          sendAfter,
          text: fixText(locale, {
            child,
            date,
            today,
            items: kinds.map((kind) => ({
              kind,
              lessons: fixes.filter((f) => f.fix === kind).map((f) => f.lesson),
            })),
          }),
          dedupeKey: `pfix:${studentId}:${date}:${nos}:${kinds.join('+')}:${pid}${suffix(rev)}`,
        });
      }

      // Kunlik cheklov: oshsa bitta yig'ma xabar (kuniga bir marta), qolganlari tashlanadi
      const sentToday = await ParentTelegramOutbox.countDocuments({
        parentId: pid,
        dedupeKey: { $regex: `^p(abs|fix):${studentId}:${date}:` },
      });
      if (sentToday + parts.length > MAX_MESSAGES_PER_STUDENT_DAY) {
        items.push({
          parentId: pid,
          kind: 'attendance_more',
          parseMode: 'HTML',
          priority: ATTENDANCE_PRIORITY,
          sendAfter,
          text: moreText(locale, child),
          dedupeKey: `pmore:${studentId}:${date}:${pid}`,
        });
      } else {
        items.push(...parts);
      }
    }
  }

  if (items.length) {
    const inserted = await enqueueParentMessages(items);
    stats.messages += inserted;
    if (!inserted) {
      // Hammasi takror (dedupe) bo'lishi mumkin; aks holda navbatga yozilmagan: qayta urinish
      const dup = await ParentTelegramOutbox.exists({ dedupeKey: items[0]?.dedupeKey });
      if (!dup) throw new Error('enqueue_failed');
    }
  }

  for (const o of outcomes) {
    if (o.kind === 'drop') await finish(o.job, 'dropped');
    else if (o.kind === 'noop') await finish(o.job, 'done');
    else if (o.kind === 'notice')
      await finish(o.job, 'done', {
        notifiedCategory: anyRecipient ? o.cat : null,
        rev: o.job.rev + (anyRecipient ? 1 : 0),
      });
    else await finish(o.job, 'done', { notifiedCategory: null, rev: o.job.rev + 1 });
  }
}

let timer: NodeJS.Timeout | null = null;

/** Bitta jarayon taxmini (xodim worker'i kabi); `JOBS_ENABLED` bilan jobs/index.ts dan ishga tushadi */
export function startParentNotifyWorker(intervalMs = 15_000): void {
  if (timer) return;
  timer = setInterval(() => {
    processParentNotifyOnce().catch((err) => logger.error({ err }, 'Ota-ona davomat worker xatosi'));
    processParentGradeJobsOnce().catch((err) => logger.error({ err }, 'Ota-ona baho worker xatosi'));
  }, intervalMs);
  timer.unref();
}

export function stopParentNotifyWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
