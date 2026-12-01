import { AttendanceRecord } from '../../models/AttendanceRecord';
import { AttendanceStatus } from '../../models/AttendanceStatus';
import { BehaviorType } from '../../models/BehaviorType';
import { Score } from '../../models/Score';
import { Subject } from '../../models/Subject';
import { User } from '../../models/User';
import { dailyScore, round2 } from '../../utils/dayScore';
import { requireSection, type ResolvedChild } from './parent.access';
import { dayStatus, worstCategory } from '../attendance/attendance.stats';
import type { AttendanceCategory } from '../settings/attendance.settings';
import { settingsService } from '../settings/settings.service';
import { assertDayAllowed, loadYears, monthWindow, type Range } from './parent.period';

const cats = (): Record<AttendanceCategory, number> => ({
  present: 0,
  late: 0,
  absent_excused: 0,
  absent_unexcused: 0,
});

const rateOf = (present: number, late: number, total: number): number | null =>
  total > 0 ? round2(((present + late) / total) * 100) : null;

/** Oraliq uchun davomat: kunlik holat (eng yomon/qisman), sanoqlar va foiz. Indeks: {schoolId,studentId,date} */
export async function attendanceRange(child: ResolvedChild, range: Range) {
  const records = await AttendanceRecord.find({
    schoolId: child.schoolId,
    studentId: child.studentId,
    isDeleted: false,
    date: { $gte: range.from, $lte: range.to },
  })
    .select('date category')
    .sort({ date: 1 })
    .lean();
  const counts = cats();
  const byDate = new Map<string, AttendanceCategory[]>();
  for (const r of records) {
    counts[r.category]++;
    byDate.set(r.date, [...(byDate.get(r.date) ?? []), r.category]);
  }
  const total = records.length;
  return {
    days: [...byDate.entries()].map(([date, list]) => ({
      date,
      category: worstCategory(list),
      status: dayStatus(list),
      lessons: list.length,
    })),
    counts: { ...counts, total },
    rate: rateOf(counts.present, counts.late, total),
  };
}

export async function attendanceMonth(child: ResolvedChild, month: string) {
  requireSection(child, 'showAttendance');
  const years = await loadYears(child);
  const { range } = monthWindow(child, years, month);
  return { month, ...range, ...(await attendanceRange(child, range)) };
}

/** Bitta kun: darslar bo'yicha holat (fan, holat nomi va rangi, kechikish daqiqasi). `note` HECH QACHON */
export async function attendanceDay(child: ResolvedChild, date: string) {
  requireSection(child, 'showAttendance');
  assertDayAllowed(child, await loadYears(child), date);
  const records = await AttendanceRecord.find({
    schoolId: child.schoolId,
    studentId: child.studentId,
    isDeleted: false,
    date,
  })
    .select('lessonNo subjectId statusId category minutesLate')
    .sort({ lessonNo: 1 })
    .lean();
  const [statuses, subjects] = await Promise.all([
    records.length
      ? AttendanceStatus.find({
          _id: { $in: [...new Set(records.map((r) => String(r.statusId)))] },
        })
          .select('name shortName color')
          .lean()
      : [],
    records.some((r) => r.subjectId)
      ? Subject.find({
          _id: {
            $in: [...new Set(records.flatMap((r) => (r.subjectId ? [String(r.subjectId)] : [])))],
          },
        })
          .select('name')
          .lean()
      : [],
  ]);
  const st = new Map(statuses.map((s) => [String(s._id), s]));
  const sub = new Map(subjects.map((s) => [String(s._id), s.name]));
  const list = records.map((r) => ({
    lessonNo: r.lessonNo,
    subject: r.subjectId ? (sub.get(String(r.subjectId)) ?? null) : null,
    statusName: st.get(String(r.statusId))?.name ?? '',
    shortName: st.get(String(r.statusId))?.shortName ?? '',
    color: st.get(String(r.statusId))?.color ?? '#6B7280',
    category: r.category,
    minutesLate: r.minutesLate ?? null,
  }));
  return {
    date,
    status: list.length ? dayStatus(list.map((l) => l.category)) : null,
    lessons: list,
  };
}

/** Bugungi holat (bosh sahifa): darslar soni, kelgan, kechikkan, yo'q */
export async function attendanceToday(child: ResolvedChild, date: string) {
  const records = await AttendanceRecord.find({
    schoolId: child.schoolId,
    studentId: child.studentId,
    isDeleted: false,
    date,
  })
    .select('category')
    .lean();
  const c = cats();
  for (const r of records) c[r.category]++;
  return {
    date,
    recorded: records.length > 0,
    status: records.length ? dayStatus(records.map((r) => r.category)) : null,
    lessons: records.length,
    attended: c.present + c.late,
    late: c.late,
    absent: c.absent_excused + c.absent_unexcused,
  };
}

/** Xulq yozuvlari oraliq uchun; izoh va o'qituvchi ismi faqat sozlama yoqilgan bo'lsa */
export async function conductRange(child: ResolvedChild, range: Range) {
  const scoring = await settingsService.getEffectiveScoring(child.schoolId);
  const scores = await Score.find({
    schoolId: child.schoolId,
    studentId: child.studentId,
    isDeleted: false,
    date: { $gte: range.from, $lte: range.to },
  })
    .select('date value behaviorTypeId teacherId comment createdAt')
    .sort({ date: 1, createdAt: 1 })
    .lean();
  const typeIds = [
    ...new Set(scores.flatMap((s) => (s.behaviorTypeId ? [String(s.behaviorTypeId)] : []))),
  ];
  const types = typeIds.length
    ? await BehaviorType.find({ _id: { $in: typeIds } })
        .select('name kind color')
        .lean()
    : [];
  const typeById = new Map(types.map((t) => [String(t._id), t]));
  const teacherNames = new Map<string, string>();
  if (child.settings.showConductTeacher && scores.length) {
    const users = await User.find({
      _id: { $in: [...new Set(scores.map((s) => String(s.teacherId)))] },
      schoolId: child.schoolId,
    })
      .select('fullName')
      .lean();
    for (const u of users) teacherNames.set(String(u._id), u.fullName);
  }
  const byDay = new Map<string, { value: number | null; createdAt: Date }[]>();
  for (const s of scores) {
    byDay.set(s.date, [...(byDay.get(s.date) ?? []), { value: s.value, createdAt: s.createdAt }]);
  }
  const dayScores = [...byDay.values()]
    .map((v) => dailyScore(v, scoring.dailyAggregation))
    .filter((v): v is number => v !== null);
  return {
    monthScore: dayScores.length
      ? round2(dayScores.reduce((a, b) => a + b, 0) / dayScores.length)
      : null,
    records: scores.map((s) => {
      const t = s.behaviorTypeId ? typeById.get(String(s.behaviorTypeId)) : undefined;
      return {
        date: s.date,
        typeName: t?.name ?? null,
        kind: t?.kind ?? null,
        color: t?.color ?? null,
        value: s.value,
        comment: s.comment ?? null,
        teacherName: teacherNames.get(String(s.teacherId)) ?? null,
      };
    }),
  };
}

export async function conductMonth(child: ResolvedChild, month: string) {
  requireSection(child, 'showConduct');
  const { range } = monthWindow(child, await loadYears(child), month);
  return { month, ...range, ...(await conductRange(child, range)) };
}
