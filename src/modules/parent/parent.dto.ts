import type { ResolvedChild } from './parent.access';
import type { examDetail, examsList } from './parent.exams.service';
import type {
  currentGradesSummary,
  gradesBySubject,
  gradesOverview,
  todayGrades,
} from './parent.grades.service';
import type { PeriodSel, YearInfo } from './parent.period';
import type { ratingOverview } from './parent.rating.service';
import type {
  attendanceDay,
  attendanceMonth,
  attendanceToday,
  conductMonth,
} from './parent.records.service';
import type {
  homeroomInfo,
  timetableDay,
  timetableWeek,
  tomorrowChanges,
} from './parent.timetable.service';

/**
 * OTA-ONA javoblari: har javob OQ RO'YXATLI maydonlar bilan quriladi (spread/`...doc` yo'q).
 * HECH QACHON: schoolId, studentId (linkId ishlatiladi), teacherId, markedBy, userId, studentCode,
 * `note`, boshqa ota-ona/o'quvchi ma'lumoti. `comment` faqat showComments, `teacherName` (xulq) faqat showConductTeacher.
 * Ichki id faqat fan, urinish va (showPastYears bo'lsa) o'quv yili uchun.
 */

type Settings = ResolvedChild['settings'];

export const toChildDto = (c: ResolvedChild) => ({
  linkId: c.linkId,
  fullName: c.fullName,
  className: c.className,
  schoolName: c.schoolName,
  relation: c.relation,
  hasPhoto: c.hasPhoto,
});

const toPeriodDto = (p: PeriodSel) => ({
  type: p.type,
  key: p.key,
  label: p.label,
  from: p.from,
  to: p.to,
});

const toYearDto = (y: YearInfo) => ({
  id: y.id,
  name: y.name,
  from: y.from,
  to: y.to,
  isActive: y.isActive,
});

type GradesOverview = Awaited<ReturnType<typeof gradesOverview>>;
export const toGradesOverviewDto = (r: GradesOverview) => ({
  year: toYearDto(r.year),
  years: r.years.map(toYearDto),
  period: toPeriodDto(r.period),
  options: r.options.map((o) => ({ key: o.key, label: o.label })),
  average: r.average,
  count: r.count,
  subjects: r.subjects.map((s) => ({
    subjectId: s.subjectId,
    name: s.name,
    average: s.average,
    count: s.count,
    lastDate: s.lastDate,
    recent: [...s.recent],
  })),
  distribution: {
    '2': r.distribution['2'],
    '3': r.distribution['3'],
    '4': r.distribution['4'],
    '5': r.distribution['5'],
  },
  previous: r.previous
    ? {
        type: r.previous.type,
        key: r.previous.key,
        label: r.previous.label,
        average: r.previous.average,
      }
    : null,
});

type GradeDetail = Awaited<ReturnType<typeof gradesBySubject>>;
export const toGradeDetailDto = (r: GradeDetail, s: Settings) => ({
  subject: { id: r.subject.id, name: r.subject.name },
  year: toYearDto(r.year),
  period: toPeriodDto(r.period),
  average: r.average,
  count: r.count,
  distribution: {
    '2': r.distribution['2'],
    '3': r.distribution['3'],
    '4': r.distribution['4'],
    '5': r.distribution['5'],
  },
  teacherNames: r.teacherNames,
  grades: r.grades.map((g) => ({
    date: g.date,
    value: g.value,
    lessonNo: g.lessonNo,
    ...(s.showComments && g.comment ? { comment: g.comment } : {}),
  })),
  truncated: r.truncated,
});

type TodayGrades = Awaited<ReturnType<typeof todayGrades>>;
export const toTodayGradesDto = (list: TodayGrades, s: Settings) =>
  list.map((g) => ({
    subjectId: g.subjectId,
    subject: g.subject,
    value: g.value,
    lessonNo: g.lessonNo,
    ...(s.showComments && g.comment ? { comment: g.comment } : {}),
  }));

type CurrentGrades = Awaited<ReturnType<typeof currentGradesSummary>>;
export const toGradesSummaryDto = (r: CurrentGrades) =>
  r ? { period: toPeriodDto(r.period), average: r.average, count: r.count } : null;

type AttMonth = Awaited<ReturnType<typeof attendanceMonth>>;
export const toAttendanceMonthDto = (
  r: Pick<AttMonth, 'days' | 'counts' | 'rate'> & { month?: string; from?: string; to?: string },
) => ({
  ...(r.month ? { month: r.month, from: r.from, to: r.to } : {}),
  days: r.days.map((d) => ({
    date: d.date,
    status: d.status,
    category: d.category,
    lessons: d.lessons,
  })),
  counts: {
    present: r.counts.present,
    late: r.counts.late,
    absent_excused: r.counts.absent_excused,
    absent_unexcused: r.counts.absent_unexcused,
    total: r.counts.total,
  },
  rate: r.rate,
});

type AttDay = Awaited<ReturnType<typeof attendanceDay>>;
export const toAttendanceDayDto = (r: AttDay) => ({
  date: r.date,
  status: r.status,
  lessons: r.lessons.map((l) => ({
    lessonNo: l.lessonNo,
    subject: l.subject,
    statusName: l.statusName,
    shortName: l.shortName,
    color: l.color,
    category: l.category,
    minutesLate: l.minutesLate,
  })),
});

type AttToday = Awaited<ReturnType<typeof attendanceToday>>;
export const toAttendanceTodayDto = (r: AttToday) => ({
  date: r.date,
  recorded: r.recorded,
  status: r.status,
  lessons: r.lessons,
  attended: r.attended,
  late: r.late,
  absent: r.absent,
});

type Conduct = Awaited<ReturnType<typeof conductMonth>>;
type ConductRows = Pick<Conduct, 'monthScore' | 'records'>;
const toConductRecords = (r: ConductRows, s: Settings) =>
  r.records.map((x) => ({
    date: x.date,
    typeName: x.typeName,
    kind: x.kind,
    color: x.color,
    value: x.value,
    ...(s.showComments && x.comment ? { comment: x.comment } : {}),
    ...(s.showConductTeacher && x.teacherName ? { teacherName: x.teacherName } : {}),
  }));
export const toConductDto = (r: Conduct, s: Settings) => ({
  month: r.month,
  from: r.from,
  to: r.to,
  monthScore: r.monthScore,
  records: toConductRecords(r, s),
});
export const toConductTodayDto = (r: ConductRows, s: Settings) => toConductRecords(r, s);

type LessonRow = Awaited<ReturnType<typeof timetableDay>>['lessons'][number];
const toLessonDto = (l: LessonRow) => ({
  date: l.date,
  weekday: l.weekday,
  lessonNo: l.lessonNo,
  subject: l.subject,
  teacherName: l.teacherName,
  change: l.change,
  cancelled: l.cancelled,
  originalSubject: l.originalSubject,
});
export const toTimetableDayDto = (r: Awaited<ReturnType<typeof timetableDay>>) => ({
  date: r.date,
  weekday: r.weekday,
  lessons: r.lessons.map(toLessonDto),
});
export const toTimetableWeekDto = (r: Awaited<ReturnType<typeof timetableWeek>>) => ({
  from: r.from,
  to: r.to,
  days: r.days.map((d) => ({
    date: d.date,
    weekday: d.weekday,
    lessons: d.lessons.map(toLessonDto),
  })),
});
export const toTomorrowDto = (r: Awaited<ReturnType<typeof tomorrowChanges>>) => ({
  date: r.date,
  changes: r.changes.map(toLessonDto),
});

type Exams = Awaited<ReturnType<typeof examsList>>['items'][number];
type ExamFull = Awaited<ReturnType<typeof examDetail>>;
export function toExamDto(r: Exams | ExamFull) {
  const base = {
    attemptId: r.attemptId,
    title: r.title,
    type: r.type,
    date: r.date,
    resultStatus: r.resultStatus,
  };
  if (r.resultStatus !== 'available') return base;
  const full = r as Extract<ExamFull, { resultStatus: 'available' }> & {
    questions?: number;
    correct?: number;
    wrong?: number;
    spentSeconds?: number | null;
  };
  return {
    ...base,
    earned: full.earned,
    max: full.max,
    percent: full.percent,
    passed: full.passed,
    essayPending: full.essayPending,
    ...(full.questions !== undefined
      ? {
          questions: full.questions,
          correct: full.correct,
          wrong: full.wrong,
          spentSeconds: full.spentSeconds,
        }
      : {}),
  };
}

type RatingOv = Awaited<ReturnType<typeof ratingOverview>>;
export const toRatingDto = (r: RatingOv) => ({
  period: { type: r.period.type, label: r.period.label, from: r.period.from, to: r.period.to },
  calculatedAt: r.calculatedAt,
  rated: r.rated,
  score: r.score,
  schoolRank: r.schoolRank,
  classRank: r.classRank,
  schoolTotal: r.schoolTotal,
  classTotal: r.classTotal,
  change: r.change,
  history: r.history.map((h) => ({
    label: h.label,
    from: h.from,
    to: h.to,
    announcedAt: h.announcedAt,
    rank: h.rank,
    score: h.score,
    total: h.total,
  })),
});

type Homeroom = NonNullable<Awaited<ReturnType<typeof homeroomInfo>>>;
export const toHomeroomDto = (h: Homeroom | null) =>
  h
    ? {
        fullName: h.fullName,
        subjects: h.subjects,
        hasPhoto: h.hasPhoto,
        ...(h.contactPhone ? { contactPhone: h.contactPhone } : {}),
      }
    : null;
