import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { ClassModel } from '../../models/Class';
import { RefreshToken } from '../../models/RefreshToken';
import { School } from '../../models/School';
import { Subject } from '../../models/Subject';
import {
  TeacherActivityDaily,
  type ILateBuckets,
  type ITeacherActivityDaily,
} from '../../models/TeacherActivityDaily';
import { TeacherActivityRun } from '../../models/TeacherActivityRun';
import { User } from '../../models/User';
import { addDaysStr, todayTashkent } from '../../utils/clock';
import { isoWeekday } from '../../utils/dates';
import { isId } from '../../utils/helpers';
import { ATTENDANCE_KEY, type AttendanceSettings } from '../settings/attendance.settings';
import { settingsService } from '../settings/settings.service';
import { rangeDays } from './activity.schema';

/** Faqat O'QISH: tayyor TeacherActivityDaily qatorlaridan yig'ma (jonli so'rov yo'q) */

/** Haftasiga shuncha dars bo'lmasa foiz "kam ma'lumot" hisoblanadi */
export const MIN_WEEKLY_LESSONS = 4;

type Row = Pick<
  ITeacherActivityDaily,
  | 'date'
  | 'planned'
  | 'graded'
  | 'gradedByOthers'
  | 'attended'
  | 'attendedByOthers'
  | 'gradesCount'
  | 'lateBuckets'
  | 'lateDaysSum'
  | 'unplannedGrades'
  | 'writeActions'
  | 'excluded'
  | 'noTimetable'
  | 'slots'
> & { teacherId: Types.ObjectId };

const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (a: number, b: number) => (b > 0 ? round1((a / b) * 100) : null);

export interface Summary {
  planned: number;
  graded: number;
  gradedPct: number | null;
  gradedByOthers: number;
  attended: number | null;
  attendedPct: number | null;
  attendedByOthers: number;
  gradesCount: number;
  lateBuckets: ILateBuckets;
  avgLateDays: number | null;
  unplannedGrades: number;
  activeDays: number;
  noTimetable: boolean;
  lowData: boolean;
  /** davrdagi hali yakunlanmagan (backdate oynasi) kunlar soni; yig'maga kirmaydi */
  pendingDays: number;
}

export interface SlotFilter {
  classId?: string;
  subjectId?: string;
}

/** Yakunlangan kunlar bo'yicha yig'ma. `filter` berilsa planned/graded/attended slotlardan olinadi */
export function summarize(
  rows: Row[],
  pendingFrom: string,
  days: number,
  filter: SlotFilter = {},
): Summary {
  const filtered = !!(filter.classId || filter.subjectId);
  const s = {
    planned: 0,
    graded: 0,
    gradedByOthers: 0,
    attended: 0,
    attendedPlanned: 0,
    attendedByOthers: 0,
    gradesCount: 0,
    unplannedGrades: 0,
    lateDaysSum: 0,
    activeDays: 0,
    pendingDays: 0,
  };
  const lb: ILateBuckets = { d0: 0, d1: 0, d2_3: 0, d4p: 0 };
  let noTimetable = rows.length > 0;
  for (const r of rows) {
    if (r.date >= pendingFrom) {
      s.pendingDays++;
      continue;
    }
    if (!r.noTimetable) noTimetable = false;
    if (r.writeActions > 0) s.activeDays++;
    s.gradesCount += r.gradesCount;
    s.unplannedGrades += r.unplannedGrades;
    s.lateDaysSum += r.lateDaysSum;
    s.gradedByOthers += r.gradedByOthers;
    s.attendedByOthers += r.attendedByOthers;
    lb.d0 += r.lateBuckets.d0;
    lb.d1 += r.lateBuckets.d1;
    lb.d2_3 += r.lateBuckets.d2_3;
    lb.d4p += r.lateBuckets.d4p;
    if (filtered) {
      for (const sl of r.slots) {
        if (filter.classId && String(sl.classId) !== filter.classId) continue;
        if (filter.subjectId && String(sl.subjectId) !== filter.subjectId) continue;
        s.planned += sl.planned;
        s.graded += sl.graded;
        if (sl.attended !== null && sl.attended !== undefined) {
          s.attended += sl.attended;
          s.attendedPlanned += sl.planned;
        }
      }
    } else {
      s.planned += r.planned;
      s.graded += r.graded;
      if (r.attended !== null && r.attended !== undefined) {
        s.attended += r.attended;
        s.attendedPlanned += r.planned;
      }
    }
  }
  const lateN = lb.d0 + lb.d1 + lb.d2_3 + lb.d4p;
  return {
    planned: s.planned,
    graded: s.graded,
    gradedPct: pct(s.graded, s.planned),
    gradedByOthers: s.gradedByOthers,
    attended: s.attendedPlanned > 0 || rows.some((r) => r.attended !== null) ? s.attended : null,
    attendedPct: pct(s.attended, s.attendedPlanned),
    attendedByOthers: s.attendedByOthers,
    gradesCount: s.gradesCount,
    lateBuckets: lb,
    avgLateDays: lateN > 0 ? Math.round((s.lateDaysSum / lateN) * 100) / 100 : null,
    unplannedGrades: s.unplannedGrades,
    activeDays: s.activeDays,
    noTimetable,
    lowData: s.planned < (MIN_WEEKLY_LESSONS * days) / 7,
    pendingDays: s.pendingDays,
  };
}

export const pendingFromOf = async (schoolId: string) => {
  const att = await settingsService.getEffective<AttendanceSettings>(ATTENDANCE_KEY, schoolId);
  return {
    pendingFrom: addDaysStr(todayTashkent(), -Math.max(0, Number(att.backdateDays ?? 3))),
    mode: att.mode === 'lesson' ? ('lesson' as const) : ('daily' as const),
  };
};

const loadRows = (schoolId: string, from: string, to: string, teacherId?: string) =>
  TeacherActivityDaily.find({
    schoolId: new Types.ObjectId(schoolId),
    date: { $gte: from, $lte: to },
    ...(teacherId ? { teacherId: new Types.ObjectId(teacherId) } : {}),
  })
    .select('-schoolId -computedAt -_id')
    .lean<Row[]>();

export async function lastRun() {
  const r = await TeacherActivityRun.findOne().sort({ startedAt: -1 }).lean();
  return r
    ? {
        kind: r.kind,
        from: r.from,
        to: r.to,
        startedAt: r.startedAt,
        finishedAt: r.finishedAt ?? null,
        schools: r.schools,
        errors: (r.errors ?? []).length,
      }
    : null;
}

/** Oxirgi faollik = max(lastLoginAt, oxirgi RefreshToken, oxirgi yozuv kuni). Auth kodiga tegilmaydi */
async function lastActivity(
  schoolId: string,
  users: { _id: Types.ObjectId; lastLoginAt?: Date | null }[],
) {
  const ids = users.map((u) => u._id);
  const [tokens, writes] = await Promise.all([
    RefreshToken.aggregate<{ _id: Types.ObjectId; at: Date }>([
      { $match: { userId: { $in: ids } } },
      { $group: { _id: '$userId', at: { $max: '$createdAt' } } },
    ]),
    TeacherActivityDaily.aggregate<{ _id: Types.ObjectId; date: string }>([
      {
        $match: {
          schoolId: new Types.ObjectId(schoolId),
          teacherId: { $in: ids },
          writeActions: { $gt: 0 },
        },
      },
      { $group: { _id: '$teacherId', date: { $max: '$date' } } },
    ]),
  ]);
  const tok = new Map(tokens.map((t) => [String(t._id), t.at]));
  const wr = new Map(writes.map((w) => [String(w._id), w.date]));
  const out = new Map<string, { lastActivityAt: Date | null; lastWriteDate: string | null }>();
  for (const u of users) {
    const id = String(u._id);
    const cand = [u.lastLoginAt ?? null, tok.get(id) ?? null].filter((x): x is Date => !!x);
    const wd = wr.get(id) ?? null;
    // yozuv kuni aniq soatsiz: o'sha Toshkent kunining boshi (kunlik aniqlik)
    if (wd) cand.push(new Date(`${wd}T00:00:00+05:00`));
    out.set(id, {
      lastActivityAt: cand.length ? new Date(Math.max(...cand.map((d) => d.getTime()))) : null,
      lastWriteDate: wd,
    });
  }
  return out;
}

export interface TeacherRow extends Summary {
  teacherId: string;
  fullName: string;
  isActive: boolean;
  lastActivityAt: Date | null;
  lastWriteDate: string | null;
}

export const activityReadService = {
  async teachers(
    schoolId: string,
    q: { from: string; to: string; subjectId?: string; classId?: string },
  ) {
    const { pendingFrom, mode } = await pendingFromOf(schoolId);
    const days = rangeDays(q.from, q.to);
    const [rows, users] = await Promise.all([
      loadRows(schoolId, q.from, q.to),
      User.find({ schoolId: new Types.ObjectId(schoolId), role: 'teacher' })
        .select('fullName isActive lastLoginAt')
        .sort({ fullName: 1, _id: 1 })
        .lean(),
    ]);
    const by = new Map<string, Row[]>();
    for (const r of rows) {
      const k = String(r.teacherId);
      const arr = by.get(k) ?? [];
      arr.push(r);
      by.set(k, arr);
    }
    const filtered = !!(q.classId || q.subjectId);
    const shown = users.filter((u) => u.isActive || by.has(String(u._id)));
    const last = await lastActivity(schoolId, shown);
    const out: TeacherRow[] = [];
    for (const u of shown) {
      const id = String(u._id);
      const sum = summarize(by.get(id) ?? [], pendingFrom, days, q);
      // sinf/fan filtri: shu sinf/fanda darsi bo'lmagan o'qituvchi ro'yxatda ko'rinmaydi
      if (filtered && sum.planned === 0 && sum.pendingDays === 0) continue;
      const la = last.get(id);
      out.push({
        teacherId: id,
        fullName: u.fullName,
        isActive: u.isActive,
        ...sum,
        lastActivityAt: la?.lastActivityAt ?? null,
        lastWriteDate: la?.lastWriteDate ?? null,
      });
    }
    return {
      from: q.from,
      to: q.to,
      mode,
      pendingFrom,
      filtered,
      minWeeklyLessons: MIN_WEEKLY_LESSONS,
      teachers: out,
      lastRun: await lastRun(),
    };
  },

  async teacherDetail(schoolId: string, teacherId: string, q: { from: string; to: string }) {
    const user = isId(teacherId)
      ? await User.findOne({ _id: teacherId, schoolId, role: 'teacher' })
          .select('fullName isActive lastLoginAt')
          .lean()
      : null;
    if (!user) throw AppError.notFound("O'qituvchi topilmadi");
    const { pendingFrom, mode } = await pendingFromOf(schoolId);
    const days = rangeDays(q.from, q.to);
    const rows = (await loadRows(schoolId, q.from, q.to, teacherId)).sort((a, b) =>
      a.date.localeCompare(b.date),
    );
    const summary = summarize(rows, pendingFrom, days);
    const la = (await lastActivity(schoolId, [user])).get(teacherId);

    // Haftalik trend (dushanbadan boshlanadi)
    const weekMap = new Map<string, Row[]>();
    for (const r of rows) {
      const ws = addDaysStr(r.date, -(isoWeekday(r.date) - 1));
      const arr = weekMap.get(ws) ?? [];
      arr.push(r);
      weekMap.set(ws, arr);
    }
    const weeks = [...weekMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([weekStart, wr]) => {
        const w = summarize(wr, pendingFrom, 7);
        return {
          weekStart,
          planned: w.planned,
          graded: w.graded,
          gradedPct: w.gradedPct,
          attended: w.attended,
          attendedPct: w.attendedPct,
          gradesCount: w.gradesCount,
          avgLateDays: w.avgLateDays,
          activeDays: w.activeDays,
          hasPending: w.pendingDays > 0,
        };
      });

    // Sinf x fan kesimi (yakunlangan kunlar)
    const cs = new Map<
      string,
      {
        classId: string;
        subjectId: string;
        planned: number;
        graded: number;
        attended: number | null;
      }
    >();
    for (const r of rows) {
      if (r.date >= pendingFrom) continue;
      for (const sl of r.slots) {
        const k = `${sl.classId}|${sl.subjectId}`;
        const e = cs.get(k) ?? {
          classId: String(sl.classId),
          subjectId: String(sl.subjectId),
          planned: 0,
          graded: 0,
          attended: null,
        };
        e.planned += sl.planned;
        e.graded += sl.graded;
        if (sl.attended !== null && sl.attended !== undefined)
          e.attended = (e.attended ?? 0) + sl.attended;
        cs.set(k, e);
      }
    }
    const [classes, subjects] = await Promise.all([
      ClassModel.find({ schoolId, _id: { $in: [...cs.values()].map((x) => x.classId) } })
        .select('name')
        .lean(),
      Subject.find({ _id: { $in: [...cs.values()].map((x) => x.subjectId) } })
        .select('name')
        .lean(),
    ]);
    const cn = new Map(classes.map((c) => [String(c._id), c.name]));
    const sn = new Map(subjects.map((c) => [String(c._id), c.name]));
    const classSubjects = [...cs.values()]
      .map((x) => ({
        ...x,
        className: cn.get(x.classId) ?? null,
        subjectName: sn.get(x.subjectId) ?? null,
        gradedPct: pct(x.graded, x.planned),
        attendedPct: x.attended === null ? null : pct(x.attended, x.planned),
      }))
      .sort((a, b) =>
        `${a.className}|${a.subjectName}`.localeCompare(`${b.className}|${b.subjectName}`),
      );

    return {
      teacher: { id: teacherId, fullName: user.fullName, isActive: user.isActive },
      from: q.from,
      to: q.to,
      mode,
      pendingFrom,
      summary,
      lastActivityAt: la?.lastActivityAt ?? null,
      lastWriteDate: la?.lastWriteDate ?? null,
      weeks,
      classSubjects,
      lateness: { buckets: summary.lateBuckets, avgLateDays: summary.avgLateDays },
      days: rows.map((r) => ({
        date: r.date,
        planned: r.planned,
        graded: r.graded,
        attended: r.attended ?? null,
        gradesCount: r.gradesCount,
        writeActions: r.writeActions,
        excluded: r.excluded ?? null,
        pending: r.date >= pendingFrom,
      })),
      lastRun: await lastRun(),
    };
  },

  /** Superadmin: barcha maktablar (ketma-ket). Hech narsaga yozmaydi */
  async network(q: { from: string; to: string }) {
    const t0 = Date.now();
    const days = rangeDays(q.from, q.to);
    const schools = await School.find({ deletingAt: null })
      .select('name isActive')
      .sort({ name: 1, _id: 1 })
      .lean();
    const rows: NetworkRow[] = [];
    for (const sch of schools) {
      const schoolId = String(sch._id);
      const { pendingFrom, mode } = await pendingFromOf(schoolId);
      const upTo = addDaysStr(pendingFrom, -1) < q.to ? addDaysStr(pendingFrom, -1) : q.to;
      const sid = sch._id as Types.ObjectId;
      const [agg, teachersCount, lastAt] = await Promise.all([
        upTo < q.from
          ? Promise.resolve([] as AggRow[])
          : TeacherActivityDaily.aggregate<AggRow>([
              { $match: { schoolId: sid, date: { $gte: q.from, $lte: upTo } } },
              {
                $group: {
                  _id: '$teacherId',
                  planned: { $sum: '$planned' },
                  graded: { $sum: '$graded' },
                  gradedByOthers: { $sum: '$gradedByOthers' },
                  attended: { $sum: { $ifNull: ['$attended', 0] } },
                  attendedPlanned: {
                    $sum: {
                      $cond: [{ $eq: [{ $ifNull: ['$attended', null] }, null] }, 0, '$planned'],
                    },
                  },
                  gradesCount: { $sum: '$gradesCount' },
                  unplannedGrades: { $sum: '$unplannedGrades' },
                  lateDaysSum: { $sum: '$lateDaysSum' },
                  lateN: {
                    $sum: {
                      $add: [
                        '$lateBuckets.d0',
                        '$lateBuckets.d1',
                        '$lateBuckets.d2_3',
                        '$lateBuckets.d4p',
                      ],
                    },
                  },
                  noTimetable: { $max: '$noTimetable' },
                },
              },
              {
                $group: {
                  _id: null,
                  planned: { $sum: '$planned' },
                  graded: { $sum: '$graded' },
                  gradedByOthers: { $sum: '$gradedByOthers' },
                  attended: { $sum: '$attended' },
                  attendedPlanned: { $sum: '$attendedPlanned' },
                  gradesCount: { $sum: '$gradesCount' },
                  unplannedGrades: { $sum: '$unplannedGrades' },
                  lateDaysSum: { $sum: '$lateDaysSum' },
                  lateN: { $sum: '$lateN' },
                  teachers: { $sum: 1 },
                  noTimetable: { $sum: { $cond: ['$noTimetable', 1, 0] } },
                  lowData: {
                    $sum: { $cond: [{ $lt: ['$planned', (MIN_WEEKLY_LESSONS * days) / 7] }, 1, 0] },
                  },
                },
              },
            ]),
        User.countDocuments({ schoolId: sid, role: 'teacher', isActive: true }),
        TeacherActivityDaily.findOne({ schoolId: sid })
          .sort({ date: -1 })
          .select('computedAt')
          .lean(),
      ]);
      const a = agg[0];
      rows.push({
        schoolId,
        name: sch.name,
        isActive: sch.isActive,
        attendanceMode: mode,
        teachers: teachersCount,
        teachersWithData: a?.teachers ?? 0,
        planned: a?.planned ?? 0,
        graded: a?.graded ?? 0,
        gradedPct: pct(a?.graded ?? 0, a?.planned ?? 0),
        gradedByOthers: a?.gradedByOthers ?? 0,
        attendedPct: pct(a?.attended ?? 0, a?.attendedPlanned ?? 0),
        avgLateDays: a && a.lateN > 0 ? Math.round((a.lateDaysSum / a.lateN) * 100) / 100 : null,
        unplannedGrades: a?.unplannedGrades ?? 0,
        noTimetableTeachers: a?.noTimetable ?? 0,
        lowDataTeachers: a?.lowData ?? 0,
        pendingFrom,
        lastComputedAt: lastAt?.computedAt ?? null,
      });
    }
    const sum = (f: (r: NetworkRow) => number) => rows.reduce((s, r) => s + f(r), 0);
    return {
      from: q.from,
      to: q.to,
      schools: rows,
      totals: {
        schools: rows.length,
        teachers: sum((r) => r.teachers),
        planned: sum((r) => r.planned),
        graded: sum((r) => r.graded),
        gradedPct: pct(
          sum((r) => r.graded),
          sum((r) => r.planned),
        ),
        unplannedGrades: sum((r) => r.unplannedGrades),
        noTimetableTeachers: sum((r) => r.noTimetableTeachers),
      },
      lastRun: await lastRun(),
      generatedAt: new Date(),
      tookMs: Date.now() - t0,
    };
  },
};

interface AggRow {
  planned: number;
  graded: number;
  gradedByOthers: number;
  attended: number;
  attendedPlanned: number;
  gradesCount: number;
  unplannedGrades: number;
  lateDaysSum: number;
  lateN: number;
  teachers: number;
  noTimetable: number;
  lowData: number;
}

export interface NetworkRow {
  schoolId: string;
  name: string;
  isActive: boolean;
  attendanceMode: 'daily' | 'lesson';
  teachers: number;
  teachersWithData: number;
  planned: number;
  graded: number;
  gradedPct: number | null;
  gradedByOthers: number;
  attendedPct: number | null;
  avgLateDays: number | null;
  unplannedGrades: number;
  noTimetableTeachers: number;
  lowDataTeachers: number;
  pendingFrom: string;
  lastComputedAt: Date | null;
}
