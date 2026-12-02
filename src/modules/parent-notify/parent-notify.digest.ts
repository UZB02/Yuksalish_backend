import { logger } from '../../core/logger';
import { AttendanceRecord } from '../../models/AttendanceRecord';
import { BehaviorType } from '../../models/BehaviorType';
import { ClassModel } from '../../models/Class';
import { School } from '../../models/School';
import { Score } from '../../models/Score';
import { Student } from '../../models/Student';
import { Subject } from '../../models/Subject';
import { SubjectGrade } from '../../models/SubjectGrade';
import { tashkentDate } from '../../utils/clock';
import { settingsService } from '../settings/settings.service';
import { parentTelegramManager } from '../telegram/telegram.parent-manager';
import { enqueueParentMessages, type ParentEnqueueItem } from '../telegram/telegram.parent-outbox';
import { quietAwareSendAfter } from '../telegram/telegram.parent-quiet';
import { getTelegramSettings } from '../telegram/telegram.schedule';
import { loadRecipients, VisibleCache } from './parent-notify.recipients';
import { digestText, type DigestChild } from './parent-notify.texts.grades';

/** Kunlik yakun tartibi: davomat (10) va darhol baho (5) dan keyin */
export const DIGEST_PRIORITY = 3;
/**
 * Yakun vaqtidan keyin shuncha daqiqagacha urinish (jarayon aynan shu daqiqada qayta ishga tushgan bo'lsa ham
 * yo'qolmasin). Takror yuborilmaydi: xotiradagi belgi + `pdig:` dedupe.
 */
const CATCHUP_MIN = 30;

export interface DigestStats {
  schools: number;
  messages: number;
}

const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const nowMinutes = (now: Date) => Math.floor(((now.getTime() + 5 * 3_600_000) % 86_400_000) / 60_000);

const doneToday = new Set<string>();

/** Faqat testlar uchun */
export const resetDigestMemory = () => doneToday.clear();

/**
 * Kunlik yakun (cron har daqiqa): `digestTime` kelgan maktablar uchun har ko'rinadigan farzandning BUGUNGI holati
 * YUBORISH PAYTIDA o'qiladi (tuzatilgan/o'chirilgan baho avtomatik to'g'ri). Yuborilmaydi: ish kuni emas, tungi soat
 * (21:00-07:00: yakun "bugungi" — ertasiga surish chalg'itadi), bot o'chiq, `gradeNotify` off/instant.
 */
export async function runParentDigests(now: Date = new Date()): Promise<DigestStats> {
  const stats: DigestStats = { schools: 0, messages: 0 };
  if (!parentTelegramManager.isRunning()) return stats;
  const date = tashkentDate(now);
  for (const k of doneToday) if (!k.endsWith(`:${date}`)) doneToday.delete(k);
  const m = nowMinutes(now);

  const schools = await School.find({ isActive: true, deletingAt: null }).select('_id').lean();
  for (const school of schools) {
    const schoolId = String(school._id);
    const key = `${schoolId}:${date}`;
    if (doneToday.has(key)) continue;
    try {
      const s = await settingsService.getEffectiveParents(schoolId);
      if (!s.enabled || (s.gradeNotify !== 'digest' && s.gradeNotify !== 'low_instant')) continue;
      const since = m - minutesOf(s.digestTime);
      if (since < 0 || since >= CATCHUP_MIN) continue;
      const tg = await getTelegramSettings(schoolId);
      // Ish kuni emas yoki tungi soat: shu kun yuborilmaydi
      if (quietAwareSendAfter(now, tg.workdays).getTime() !== now.getTime()) {
        doneToday.add(key);
        continue;
      }
      stats.schools++;
      stats.messages += await digestForSchool(schoolId, s, date, now);
      doneToday.add(key);
    } catch (err) {
      logger.error({ err, schoolId }, 'Ota-onalar kunlik yakuni xatosi');
    }
  }
  return stats;
}

async function digestForSchool(
  schoolId: string,
  s: Awaited<ReturnType<typeof settingsService.getEffectiveParents>>,
  date: string,
  now: Date,
): Promise<number> {
  const showGrades = s.showGrades;
  const showConduct = s.showConduct && s.digestIncludeConduct;
  const showAttendance = s.showAttendance && s.digestIncludeAttendance;
  const [grades, scores, att] = await Promise.all([
    showGrades
      ? SubjectGrade.find({ schoolId, date, isDeleted: false })
          .select('studentId subjectId value lessonNo createdAt')
          .sort({ lessonNo: 1, createdAt: 1 })
          .lean()
      : [],
    showConduct
      ? Score.find({ schoolId, date, isDeleted: false })
          .select('studentId behaviorTypeId value createdAt')
          .sort({ createdAt: 1 })
          .lean()
      : [],
    showAttendance
      ? AttendanceRecord.find({
          schoolId,
          date,
          isDeleted: false,
          category: { $in: ['late', 'absent_excused', 'absent_unexcused'] },
        })
          .select('studentId lessonNo category')
          .lean()
      : [],
  ]);
  const studentIds = [
    ...new Set([...grades, ...scores, ...att].map((r) => String(r.studentId))),
  ];
  if (!studentIds.length) return 0; // bugun hech narsa yo'q: xabar yo'q

  const [subjects, types, students] = await Promise.all([
    grades.length
      ? Subject.find({ _id: { $in: [...new Set(grades.map((g) => String(g.subjectId)))] } })
          .select('name')
          .lean()
      : [],
    scores.length
      ? BehaviorType.find({
          _id: { $in: [...new Set(scores.flatMap((x) => (x.behaviorTypeId ? [String(x.behaviorTypeId)] : [])))] },
        })
          .select('name')
          .lean()
      : [],
    Student.find({ _id: { $in: studentIds }, schoolId, isDeleted: false })
      .select('fullName classId')
      .lean(),
  ]);
  const subjName = new Map(subjects.map((x) => [String(x._id), x.name]));
  const typeName = new Map(types.map((x) => [String(x._id), x.name]));
  const studentBy = new Map(students.map((x) => [String(x._id), x]));
  const classes = await ClassModel.find({ _id: { $in: students.map((x) => x.classId) } })
    .select('name')
    .lean();
  const className = new Map(classes.map((c) => [String(c._id), c.name]));

  const gradesOf = (sid: string) => {
    const by = new Map<string, number[]>();
    for (const g of grades) {
      if (String(g.studentId) !== sid) continue;
      const n = subjName.get(String(g.subjectId)) ?? '—';
      by.set(n, [...(by.get(n) ?? []), g.value]);
    }
    return [...by.entries()].map(([subject, values]) => ({ subject, values }));
  };
  const conductOf = (sid: string) =>
    scores
      .filter((x) => String(x.studentId) === sid)
      .map((x) => ({
        type: x.behaviorTypeId ? (typeName.get(String(x.behaviorTypeId)) ?? null) : null,
        value: x.value,
      }));
  const attendanceOf = (sid: string) => {
    const mine = att.filter((x) => String(x.studentId) === sid);
    if (!mine.length) return null;
    const pick = (c: string) => mine.filter((x) => x.category === c).map((x) => x.lessonNo);
    return {
      absent: pick('absent_unexcused'),
      late: pick('late'),
      excused: pick('absent_excused'),
    };
  };

  const recipients = await loadRecipients(schoolId, studentIds, 'digest');
  const byParent = new Map<string, typeof recipients>();
  for (const r of recipients) byParent.set(r.parentId, [...(byParent.get(r.parentId) ?? []), r]);

  const cache = new VisibleCache();
  const items: ParentEnqueueItem[] = [];
  for (const [parentId, recs] of byParent) {
    const multiSchool = await cache.multiSchool(parentId);
    const children: DigestChild[] = [];
    let locale = recs[0]?.locale ?? 'uz-Latn';
    for (const r of recs) {
      locale = r.locale;
      const kid = await cache.kid(parentId, r.linkId);
      const st = studentBy.get(r.studentId);
      if (!kid || !st || kid.schoolId !== schoolId) continue; // yagona ko'rinish qoidasi
      if (kid.dataUntil && date > kid.dataUntil) continue;
      const c: DigestChild = {
        child: {
          fullName: st.fullName,
          className: className.get(String(st.classId)) ?? null,
          schoolName: multiSchool ? kid.schoolName : null,
        },
        grades: kid.settings.showGrades ? gradesOf(r.studentId) : [],
        conduct: kid.settings.showConduct && s.digestIncludeConduct ? conductOf(r.studentId) : [],
        attendance:
          kid.settings.showAttendance && s.digestIncludeAttendance ? attendanceOf(r.studentId) : null,
      };
      if (c.grades.length || c.conduct.length || c.attendance) children.push(c);
    }
    if (!children.length) continue;
    items.push({
      parentId,
      kind: 'digest',
      parseMode: 'HTML',
      priority: DIGEST_PRIORITY,
      sendAfter: now,
      text: digestText(locale, date, children),
      // Ko'p maktabli ota-onada har maktab o'z vaqtida alohida xabar oladi: kalitga maktab qo'shiladi
      dedupeKey: `pdig:${parentId}:${date}${multiSchool ? `:${schoolId}` : ''}`,
    });
  }
  return enqueueParentMessages(items);
}
