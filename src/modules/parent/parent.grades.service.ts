import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { ClassSubject } from '../../models/ClassSubject';
import { Subject } from '../../models/Subject';
import { SubjectGrade } from '../../models/SubjectGrade';
import { User } from '../../models/User';
import { round2 } from '../../utils/dayScore';
import { isId } from '../../utils/helpers';
import { requireSection, type ResolvedChild } from './parent.access';
import {
  currentPeriod,
  loadYears,
  periodOptions,
  pickYear,
  resolvePeriod,
  type PeriodSel,
} from './parent.period';

/** Ro'yxat chegarasi: bir davr (yil) ichida ham so'rov cheklangan */
const MAX_GRADES = 500;

const oid = (s: string) => new Types.ObjectId(s);
const avg = (sum: number, count: number): number | null => (count > 0 ? round2(sum / count) : null);

interface SubjectAgg {
  subjectId: string;
  name: string;
  average: number | null;
  count: number;
  lastDate: string | null;
}

/** Davr bo'yicha fanlar: o'rtacha va soni (bitta aggregate, N+1 yo'q). Bahosiz sinf fanlari ham chiqadi */
export async function subjectAverages(
  child: ResolvedChild,
  period: PeriodSel,
  yearId: string,
): Promise<{ subjects: SubjectAgg[]; average: number | null; count: number }> {
  const rows = await SubjectGrade.aggregate<{
    _id: Types.ObjectId;
    count: number;
    sum: number;
    last: string;
  }>([
    {
      $match: {
        schoolId: oid(child.schoolId),
        studentId: oid(child.studentId),
        isDeleted: false,
        date: { $gte: period.from, $lte: period.to },
      },
    },
    {
      $group: {
        _id: '$subjectId',
        count: { $sum: 1 },
        sum: { $sum: '$value' },
        last: { $max: '$date' },
      },
    },
  ]);
  const classSubjects = await ClassSubject.find({
    schoolId: child.schoolId,
    classId: child.classId,
    academicYearId: yearId,
  })
    .select('subjectId')
    .lean();
  const ids = new Set<string>([
    ...rows.map((r) => String(r._id)),
    ...classSubjects.map((c) => String(c.subjectId)),
  ]);
  const docs = ids.size
    ? await Subject.find({ _id: { $in: [...ids] } })
        .select('name order')
        .lean()
    : [];
  const byId = new Map(rows.map((r) => [String(r._id), r]));
  const subjects = docs
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'uz'))
    .map((d) => {
      const r = byId.get(String(d._id));
      return {
        subjectId: String(d._id),
        name: d.name,
        average: r ? avg(r.sum, r.count) : null,
        count: r?.count ?? 0,
        lastDate: r?.last ?? null,
      };
    });
  const total = rows.reduce((s, r) => s + r.count, 0);
  const sum = rows.reduce((s, r) => s + r.sum, 0);
  return { subjects, average: avg(sum, total), count: total };
}

export async function gradesOverview(
  child: ResolvedChild,
  q: { period?: string; yearId?: string },
) {
  requireSection(child, 'showGrades');
  const years = await loadYears(child);
  const year = pickYear(years, q.yearId);
  const period = resolvePeriod(child, year, q.period);
  const agg = await subjectAverages(child, period, year.id);
  return {
    year,
    years: child.settings.showPastYears ? years : [],
    period,
    options: periodOptions(year),
    ...agg,
  };
}

export async function gradesBySubject(
  child: ResolvedChild,
  subjectId: string,
  q: { period?: string; yearId?: string },
) {
  requireSection(child, 'showGrades');
  if (!isId(subjectId)) throw AppError.notFound('Fan topilmadi');
  const years = await loadYears(child);
  const year = pickYear(years, q.yearId);
  const period = resolvePeriod(child, year, q.period);

  const [subject, hasGrades, inClass] = await Promise.all([
    Subject.findById(subjectId).select('name').lean(),
    SubjectGrade.exists({
      schoolId: child.schoolId,
      studentId: child.studentId,
      subjectId,
      isDeleted: false,
    }),
    ClassSubject.find({
      schoolId: child.schoolId,
      classId: child.classId,
      subjectId,
      academicYearId: year.id,
    })
      .select('teacherId')
      .lean(),
  ]);
  if (!subject || (!hasGrades && inClass.length === 0)) throw AppError.notFound('Fan topilmadi');

  const grades = await SubjectGrade.find({
    schoolId: child.schoolId,
    studentId: child.studentId,
    subjectId,
    isDeleted: false,
    date: { $gte: period.from, $lte: period.to },
  })
    .select('value date lessonNo comment teacherId')
    .sort({ date: 1, lessonNo: 1 })
    .limit(MAX_GRADES + 1)
    .lean();
  const truncated = grades.length > MAX_GRADES;
  const list = truncated ? grades.slice(0, MAX_GRADES) : grades;

  const teacherIds = new Set(inClass.map((c) => String(c.teacherId)));
  if (teacherIds.size === 0) for (const g of list) teacherIds.add(String(g.teacherId));
  const teachers = teacherIds.size
    ? await User.find({ _id: { $in: [...teacherIds] }, schoolId: child.schoolId })
        .select('fullName')
        .lean()
    : [];

  const distribution: Record<'2' | '3' | '4' | '5', number> = { '2': 0, '3': 0, '4': 0, '5': 0 };
  let sum = 0;
  for (const g of list) {
    distribution[String(g.value) as '2' | '3' | '4' | '5']++;
    sum += g.value;
  }
  return {
    subject: { id: String(subject._id), name: subject.name },
    year,
    period,
    average: avg(sum, list.length),
    count: list.length,
    distribution,
    teacherNames: teachers.map((t) => t.fullName).sort((a, b) => a.localeCompare(b, 'uz')),
    grades: list.map((g) => ({
      date: g.date,
      value: g.value,
      lessonNo: g.lessonNo,
      comment: g.comment ?? null,
    })),
    truncated,
  };
}

/** Bosh sahifa uchun: joriy davr o'rtachasi (yil topilmasa yoki bo'lim o'chiq bo'lsa null) */
export async function currentGradesSummary(child: ResolvedChild) {
  const years = await loadYears(child);
  const year = years.find((y) => y.isActive);
  if (!year) return null;
  let period: PeriodSel;
  try {
    period = currentPeriod(child, year);
  } catch {
    return null;
  }
  const agg = await subjectAverages(child, period, year.id);
  return { period, average: agg.average, count: agg.count };
}

/** Bugungi baholar (fan nomi bilan) */
export async function todayGrades(child: ResolvedChild, date: string) {
  const grades = await SubjectGrade.find({
    schoolId: child.schoolId,
    studentId: child.studentId,
    isDeleted: false,
    date,
  })
    .select('subjectId value lessonNo comment')
    .sort({ lessonNo: 1 })
    .lean();
  const subjects = grades.length
    ? await Subject.find({ _id: { $in: [...new Set(grades.map((g) => String(g.subjectId)))] } })
        .select('name')
        .lean()
    : [];
  const name = new Map(subjects.map((s) => [String(s._id), s.name]));
  return grades.map((g) => ({
    subjectId: String(g.subjectId),
    subject: name.get(String(g.subjectId)) ?? '',
    value: g.value,
    lessonNo: g.lessonNo,
    comment: g.comment ?? null,
  }));
}
