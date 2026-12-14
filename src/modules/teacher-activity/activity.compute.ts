import { Types } from 'mongoose';
import { AttendanceRecord } from '../../models/AttendanceRecord';
import { ClassModel } from '../../models/Class';
import { SchoolCalendarDay } from '../../models/SchoolCalendarDay';
import { Score } from '../../models/Score';
import { SubjectGrade } from '../../models/SubjectGrade';
import {
  TeacherActivityDaily,
  type ActivityExcluded,
  type IActivitySlot,
  type ILateBuckets,
} from '../../models/TeacherActivityDaily';
import { TeacherLeave } from '../../models/TeacherLeave';
import { User } from '../../models/User';
import { addDaysStr, clock } from '../../utils/clock';
import { isoWeekday } from '../../utils/dates';
import { ATTENDANCE_KEY, type AttendanceSettings } from '../settings/attendance.settings';
import { settingsService } from '../settings/settings.service';
import { resolveClassesRange, type ResolvedLesson } from '../timetable/timetable.resolver';

/**
 * O'qituvchi x kun faollik hisobi (docs/OQITUVCHI_FAOLLIGI_REJA.md 1-3, 11.4).
 * Faqat O'QIYDI (SubjectGrade, AttendanceRecord, Score, jadval) va faqat TeacherActivityDaily ga yozadi.
 * Idempotent: bir xil davrni qayta hisoblash bir xil natija beradi (computedAt dan tashqari).
 */

export interface GradeGroup {
  /** bahoni qo'ygan kishi */
  t: string;
  c: string;
  s: string;
  /** dars sanasi */
  d: string;
  l: number;
  /** yozilgan kun (Toshkent) */
  cd: string;
  n: number;
}
export interface AttGroup {
  m: string;
  c: string;
  d: string;
  l: number;
  cd: string;
  n: number;
}
export interface ScoreGroup {
  t: string;
  cd: string;
  n: number;
}

export interface ComputeInput {
  from: string;
  to: string;
  lessons: ResolvedLesson[];
  grades: GradeGroup[];
  attendance: AttGroup[];
  scores: ScoreGroup[];
  mode: 'daily' | 'lesson';
  workingWeekdays: number[];
  /** kalendar bo'yicha dam olish kunlari */
  calendarDates: Set<string>;
  leaves: { teacherId: string; from: string; to: string }[];
  /** maktabning o'qituvchi rolidagi foydalanuvchilari (faoliyati yozilishi mumkin bo'lganlar) */
  teacherIds: Set<string>;
}

export interface ComputedRow {
  teacherId: string;
  date: string;
  planned: number;
  graded: number;
  gradedByOthers: number;
  attended: number | null;
  attendedByOthers: number;
  gradesCount: number;
  lateBuckets: ILateBuckets;
  lateDaysSum: number;
  unplannedGrades: number;
  writeActions: number;
  excluded: ActivityExcluded | null;
  noTimetable: boolean;
  slots: {
    classId: string;
    subjectId: string;
    planned: number;
    graded: number;
    attended: number | null;
  }[];
}

const dayDiff = (later: string, earlier: string): number =>
  Math.max(
    0,
    Math.round(
      (Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / 86_400_000,
    ),
  );

export const datesInclusive = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDaysStr(d, 1)) out.push(d);
  return out;
};

/** Sof hisob: bazaga tegmaydi */
export function computeRows(inp: ComputeInput): ComputedRow[] {
  const lessonMode = inp.mode === 'lesson';
  const inRange = (d: string) => d >= inp.from && d <= inp.to;
  const rows = new Map<string, ComputedRow>();
  const rowOf = (teacherId: string, date: string): ComputedRow => {
    const k = `${teacherId}|${date}`;
    let r = rows.get(k);
    if (!r) {
      r = {
        teacherId,
        date,
        planned: 0,
        graded: 0,
        gradedByOthers: 0,
        attended: lessonMode ? 0 : null,
        attendedByOthers: 0,
        gradesCount: 0,
        lateBuckets: { d0: 0, d1: 0, d2_3: 0, d4p: 0 },
        lateDaysSum: 0,
        unplannedGrades: 0,
        writeActions: 0,
        excluded: null,
        noTimetable: false,
        slots: [],
      };
      rows.set(k, r);
    }
    return r;
  };

  const leavesBy = new Map<string, { from: string; to: string }[]>();
  for (const l of inp.leaves) {
    const arr = leavesBy.get(l.teacherId) ?? [];
    arr.push(l);
    leavesBy.set(l.teacherId, arr);
  }
  const excludedOf = (teacherId: string, date: string): ActivityExcluded | null => {
    if (inp.calendarDates.has(date) || !inp.workingWeekdays.includes(isoWeekday(date)))
      return 'holiday';
    if (leavesBy.get(teacherId)?.some((l) => l.from <= date && date <= l.to)) return 'leave';
    return null;
  };

  // Baholar: dars kaliti -> kim necha baho qo'ygan
  const gradersByKey = new Map<string, Map<string, number>>();
  for (const g of inp.grades) {
    if (!inRange(g.d)) continue;
    const k = `${g.c}|${g.s}|${g.d}|${g.l}`;
    const m = gradersByKey.get(k) ?? new Map<string, number>();
    m.set(g.t, (m.get(g.t) ?? 0) + g.n);
    gradersByKey.set(k, m);
  }
  const markersByKey = new Map<string, Set<string>>();
  if (lessonMode) {
    for (const a of inp.attendance) {
      if (a.l < 1 || !inRange(a.d)) continue;
      const k = `${a.c}|${a.d}|${a.l}`;
      const set = markersByKey.get(k) ?? new Set<string>();
      set.add(a.m);
      markersByKey.set(k, set);
    }
  }

  // Rejadagi darslar (bekor qilinmagani), dars o'qituvchisiga yoziladi
  const plannedKeys = new Set<string>();
  const lessonTeachers = new Set<string>();
  const slotMaps = new Map<string, Map<string, IActivitySlotLike>>();
  type IActivitySlotLike = ComputedRow['slots'][number];
  for (const les of inp.lessons) {
    if (les.cancelled || !inRange(les.date)) continue;
    plannedKeys.add(`${les.classId}|${les.subjectId}|${les.date}|${les.lessonNo}`);
    lessonTeachers.add(les.teacherId);
    const row = rowOf(les.teacherId, les.date);
    const ex = excludedOf(les.teacherId, les.date);
    if (ex) {
      row.excluded = ex;
      continue;
    }
    row.planned++;
    const sk = `${les.teacherId}|${les.date}`;
    const sm = slotMaps.get(sk) ?? new Map<string, IActivitySlotLike>();
    slotMaps.set(sk, sm);
    const slotKey = `${les.classId}|${les.subjectId}`;
    let slot = sm.get(slotKey);
    if (!slot) {
      slot = {
        classId: les.classId,
        subjectId: les.subjectId,
        planned: 0,
        graded: 0,
        attended: lessonMode ? 0 : null,
      };
      sm.set(slotKey, slot);
    }
    slot.planned++;

    const graders = gradersByKey.get(`${les.classId}|${les.subjectId}|${les.date}|${les.lessonNo}`);
    if (graders && graders.size) {
      row.graded++;
      slot.graded++;
      if (!graders.has(les.teacherId)) row.gradedByOthers++;
    }
    if (lessonMode) {
      const markers = markersByKey.get(`${les.classId}|${les.date}|${les.lessonNo}`);
      if (markers && markers.size) {
        row.attended = (row.attended ?? 0) + 1;
        slot.attended = (slot.attended ?? 0) + 1;
        if (!markers.has(les.teacherId)) row.attendedByOthers++;
      }
    }
  }

  const isTeacher = (id: string) => inp.teacherIds.has(id) || lessonTeachers.has(id);

  // Qo'ygan baholar: soni, kechikish, rejasizlar (faqat o'qituvchi qo'ygan baholar)
  for (const g of inp.grades) {
    if (!isTeacher(g.t)) continue;
    if (inRange(g.d)) {
      const row = rowOf(g.t, g.d);
      row.gradesCount += g.n;
      const planned = g.l > 0 && plannedKeys.has(`${g.c}|${g.s}|${g.d}|${g.l}`);
      if (!planned) row.unplannedGrades += g.n;
      else {
        const diff = dayDiff(g.cd, g.d);
        const b = row.lateBuckets;
        if (diff === 0) b.d0 += g.n;
        else if (diff === 1) b.d1 += g.n;
        else if (diff <= 3) b.d2_3 += g.n;
        else b.d4p += g.n;
        row.lateDaysSum += diff * g.n;
      }
    }
    if (inRange(g.cd)) rowOf(g.t, g.cd).writeActions += g.n;
  }
  for (const a of inp.attendance) {
    if (isTeacher(a.m) && inRange(a.cd)) rowOf(a.m, a.cd).writeActions += a.n;
  }
  for (const s of inp.scores) {
    if (isTeacher(s.t) && inRange(s.cd)) rowOf(s.t, s.cd).writeActions += s.n;
  }

  // Yakun: istisno belgisi, jadvalsiz belgisi, slotlar (barqaror tartibda)
  for (const row of rows.values()) {
    row.excluded = excludedOf(row.teacherId, row.date);
    if (row.excluded) {
      row.planned = 0;
      row.graded = 0;
      row.gradedByOthers = 0;
      row.attended = lessonMode ? 0 : null;
      row.attendedByOthers = 0;
      row.slots = [];
    } else {
      const sm = slotMaps.get(`${row.teacherId}|${row.date}`);
      row.slots = sm
        ? [...sm.values()].sort((a, b) =>
            `${a.classId}|${a.subjectId}`.localeCompare(`${b.classId}|${b.subjectId}`),
          )
        : [];
    }
    row.noTimetable = !lessonTeachers.has(row.teacherId);
  }
  return [...rows.values()].sort((a, b) =>
    `${a.teacherId}|${a.date}`.localeCompare(`${b.teacherId}|${b.date}`),
  );
}

const oid = (v: string) => new Types.ObjectId(v);
const TZ_DAY = { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: '+05:00' } };

export interface RecomputeResult {
  rows: number;
  removed: number;
}

/** Maktab uchun [from, to] kunlarini qayta hisoblaydi (idempotent upsert + eskirgan qatorlarni olib tashlash) */
export async function recomputeSchool(
  schoolId: string,
  from: string,
  to: string,
): Promise<RecomputeResult> {
  const sid = oid(schoolId);
  const att = await settingsService.getEffective<AttendanceSettings>(ATTENDANCE_KEY, schoolId);
  const backdate = Math.max(0, Math.min(30, Number(att.backdateDays ?? 3)));
  const lookFrom = addDaysStr(from, -backdate);

  const classes = await ClassModel.find({ schoolId: sid, isArchived: { $ne: true } })
    .select('_id')
    .lean();
  const classIds = classes.map((c) => String(c._id));

  const [lessons, teachers, calendar, leaves, grades, scores, attendance] = await Promise.all([
    resolveClassesRange(schoolId, classIds, from, to),
    User.find({ schoolId: sid, role: 'teacher' }).select('_id').lean(),
    SchoolCalendarDay.find({
      $or: [{ scope: 'global' }, { scope: 'school', schoolId: sid }],
      from: { $lte: to },
      to: { $gte: from },
    })
      .select('from to')
      .lean(),
    TeacherLeave.find({ schoolId: sid, from: { $lte: to }, to: { $gte: from } })
      .select('teacherId from to')
      .lean(),
    SubjectGrade.aggregate<{ _id: Record<string, unknown>; n: number }>([
      { $match: { schoolId: sid, date: { $gte: lookFrom, $lte: to }, isDeleted: { $ne: true } } },
      {
        $group: {
          _id: {
            t: '$teacherId',
            c: '$classId',
            s: '$subjectId',
            d: '$date',
            l: { $ifNull: ['$lessonNo', 0] },
            cd: TZ_DAY,
          },
          n: { $sum: 1 },
        },
      },
    ]),
    Score.aggregate<{ _id: { t: Types.ObjectId; cd: string }; n: number }>([
      { $match: { schoolId: sid, date: { $gte: lookFrom, $lte: to }, isDeleted: { $ne: true } } },
      { $group: { _id: { t: '$teacherId', cd: TZ_DAY }, n: { $sum: 1 } } },
    ]),
    classIds.length
      ? AttendanceRecord.aggregate<{ _id: Record<string, unknown>; n: number }>([
          {
            $match: {
              schoolId: sid,
              classId: { $in: classIds.map(oid) },
              date: { $gte: lookFrom, $lte: to },
              isDeleted: { $ne: true },
            },
          },
          {
            $group: {
              _id: {
                m: '$markedBy',
                c: '$classId',
                d: '$date',
                l: { $ifNull: ['$lessonNo', 0] },
                cd: TZ_DAY,
              },
              n: { $sum: 1 },
            },
          },
        ])
      : Promise.resolve([]),
  ]);

  const calendarDates = new Set<string>();
  for (const c of calendar)
    for (const d of datesInclusive(c.from < from ? from : c.from, c.to > to ? to : c.to))
      calendarDates.add(d);

  const s = (v: unknown) => String(v);
  const computed = computeRows({
    from,
    to,
    lessons: lessons.filter((l) => !l.cancelled),
    grades: grades.map((g) => ({
      t: s(g._id.t),
      c: s(g._id.c),
      s: s(g._id.s),
      d: g._id.d as string,
      l: g._id.l as number,
      cd: g._id.cd as string,
      n: g.n,
    })),
    attendance: attendance.map((a) => ({
      m: s(a._id.m),
      c: s(a._id.c),
      d: a._id.d as string,
      l: a._id.l as number,
      cd: a._id.cd as string,
      n: a.n,
    })),
    scores: scores.map((x) => ({ t: s(x._id.t), cd: x._id.cd, n: x.n })),
    mode: att.mode === 'lesson' ? 'lesson' : 'daily',
    workingWeekdays: att.workingWeekdays,
    calendarDates,
    leaves: leaves.map((l) => ({ teacherId: s(l.teacherId), from: l.from, to: l.to })),
    teacherIds: new Set(teachers.map((t) => s(t._id))),
  });

  const now = clock.now();
  const ops = computed.map((r) => ({
    updateOne: {
      filter: { schoolId: sid, teacherId: oid(r.teacherId), date: r.date },
      update: {
        $set: {
          planned: r.planned,
          graded: r.graded,
          gradedByOthers: r.gradedByOthers,
          attended: r.attended,
          attendedByOthers: r.attendedByOthers,
          gradesCount: r.gradesCount,
          lateBuckets: r.lateBuckets,
          lateDaysSum: r.lateDaysSum,
          unplannedGrades: r.unplannedGrades,
          writeActions: r.writeActions,
          excluded: r.excluded,
          noTimetable: r.noTimetable,
          slots: r.slots.map((x): IActivitySlot => ({
            classId: oid(x.classId),
            subjectId: oid(x.subjectId),
            planned: x.planned,
            graded: x.graded,
            attended: x.attended,
          })),
          computedAt: now,
        },
      },
      upsert: true,
    },
  }));
  for (let i = 0; i < ops.length; i += 500) {
    await TeacherActivityDaily.bulkWrite(ops.slice(i, i + 500), { ordered: false });
  }

  // Endi hosil bo'lmaydigan qatorlar (masalan, dars keyin bekor qilingan): davrdagi eskirganlarni olib tashlaymiz
  const keep = new Set(computed.map((r) => `${r.teacherId}|${r.date}`));
  const existing = await TeacherActivityDaily.find({
    schoolId: sid,
    date: { $gte: from, $lte: to },
  })
    .select('teacherId date')
    .lean();
  const stale = existing.filter((e) => !keep.has(`${e.teacherId}|${e.date}`)).map((e) => e._id);
  if (stale.length) await TeacherActivityDaily.deleteMany({ schoolId: sid, _id: { $in: stale } });
  return { rows: computed.length, removed: stale.length };
}
