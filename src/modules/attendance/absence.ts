import { Types } from 'mongoose';
import { AttendanceRecord } from '../../models/AttendanceRecord';
import { Score } from '../../models/Score';
import { Student } from '../../models/Student';
import { Subject } from '../../models/Subject';
import { SubjectGrade } from '../../models/SubjectGrade';

/**
 * "Yo'q" qoidasi (yagona joy). Yo'q = category absent_excused | absent_unexcused ('late' TO'SMAYDI).
 *  - Fan bahosi: shu sanada kunlik (lessonNo=0) yo'q yozuvi bo'lsa butun kun yopiq; aks holda baho
 *    lessonNo>0 bo'lsa faqat o'sha darsdagi yo'q yozuvi to'sadi. lessonNo=0 (jadvalsiz) baho esa
 *    KUN BO'YI yo'q bo'lgandagina to'siladi.
 *  - Xulq bahosi (Score): faqat kun bo'yi yo'q bo'lganda (kunlik yo'q yozuvi yoki kamida bitta dars
 *    yozuvi bor va hammasi yo'q).
 */
export type AbsenceCategory = 'absent_excused' | 'absent_unexcused';
export const ABSENT_CATEGORIES: AbsenceCategory[] = ['absent_excused', 'absent_unexcused'];

export interface AbsenceEntry {
  /** Kunlik (lessonNo=0) yo'q yozuvi kategoriyasi */
  daily: AbsenceCategory | null;
  /** Dars (lessonNo>0) bo'yicha yo'q yozuvlari */
  lessons: Map<number, AbsenceCategory>;
  /** Shu kundagi barcha dars yozuvlari soni (yo'q va boshqa) */
  lessonTotal: number;
}

const catOf = (n: number): AbsenceCategory => (n === 2 ? 'absent_unexcused' : 'absent_excused');
const key = (studentId: unknown, date: string) => `${String(studentId)}|${date}`;

/** Kun bo'yi yo'q: kunlik yozuv yoki barcha dars yozuvlari yo'q. Aks holda null */
export function dayAbsence(e: AbsenceEntry | undefined): AbsenceCategory | null {
  if (!e) return null;
  if (e.daily) return e.daily;
  if (e.lessonTotal > 0 && e.lessons.size === e.lessonTotal) {
    return [...e.lessons.values()].includes('absent_unexcused')
      ? 'absent_unexcused'
      : 'absent_excused';
  }
  return null;
}

/** Fan bahosi (lessonNo) uchun yo'qlik kategoriyasi yoki null (baho qo'yish mumkin) */
export function gradeAbsence(
  e: AbsenceEntry | undefined,
  lessonNo: number,
): AbsenceCategory | null {
  if (!e) return null;
  if (e.daily) return e.daily;
  if (lessonNo > 0) return e.lessons.get(lessonNo) ?? null;
  return dayAbsence(e);
}

export class AbsenceMap {
  private readonly m = new Map<string, AbsenceEntry>();
  set(studentId: unknown, date: string, e: AbsenceEntry) {
    this.m.set(key(studentId, date), e);
  }
  get(studentId: unknown, date: string): AbsenceEntry | undefined {
    return this.m.get(key(studentId, date));
  }
  entries(): [string, AbsenceEntry][] {
    return [...this.m.entries()];
  }
}

export const absenceLabel = (c: AbsenceCategory) =>
  c === 'absent_excused' ? 'sababli' : 'sababsiz';

/**
 * Bitta aggregation (indeks: schoolId+studentId+date): faqat yo'qligi bor (o'quvchi, kun) juftliklari
 * qaytadi. `studentIds` berilmasa butun maktab (davr bo'yicha).
 */
export async function loadAbsence(
  schoolId: string,
  when: { dates: string[] } | { from: string; to: string },
  studentIds?: (Types.ObjectId | string)[],
): Promise<AbsenceMap> {
  const out = new AbsenceMap();
  if (studentIds && studentIds.length === 0) return out;
  if ('dates' in when && when.dates.length === 0) return out;
  const match: Record<string, unknown> = {
    schoolId: new Types.ObjectId(schoolId),
    isDeleted: false,
    date: 'dates' in when ? { $in: when.dates } : { $gte: when.from, $lte: when.to },
  };
  if (studentIds) match.studentId = { $in: studentIds.map((i) => new Types.ObjectId(String(i))) };
  const isAbs = { $in: ['$category', ABSENT_CATEGORIES] };
  const rank = { $cond: [{ $eq: ['$category', 'absent_unexcused'] }, 2, 1] };
  const rows = await AttendanceRecord.aggregate<{
    _id: { s: Types.ObjectId; d: string };
    daily: number;
    total: number;
    absN: number;
    abs: ({ n: number; r: number } | null)[];
  }>([
    { $match: match },
    {
      $group: {
        _id: { s: '$studentId', d: '$date' },
        daily: { $max: { $cond: [{ $and: [{ $eq: ['$lessonNo', 0] }, isAbs] }, rank, 0] } },
        total: { $sum: { $cond: [{ $gt: ['$lessonNo', 0] }, 1, 0] } },
        absN: { $sum: { $cond: [{ $and: [{ $gt: ['$lessonNo', 0] }, isAbs] }, 1, 0] } },
        abs: {
          $push: {
            $cond: [
              { $and: [{ $gt: ['$lessonNo', 0] }, isAbs] },
              { n: '$lessonNo', r: rank },
              null,
            ],
          },
        },
      },
    },
    { $match: { $or: [{ daily: { $gt: 0 } }, { absN: { $gt: 0 } }] } },
  ] as never).allowDiskUse(true);
  for (const r of rows) {
    const lessons = new Map<number, AbsenceCategory>();
    for (const a of r.abs) if (a) lessons.set(a.n, catOf(a.r));
    out.set(r._id.s, r._id.d, {
      daily: r.daily > 0 ? catOf(r.daily) : null,
      lessons,
      lessonTotal: r.total,
    });
  }
  return out;
}

export interface AbsenceWarning {
  studentId: string;
  fullName: string;
  kind: 'grade' | 'score';
  subject?: string;
  lessonNo: number;
}

/**
 * Davomat saqlangandan keyin: yo'q bo'lib qolgan o'quvchilarning shu sanadagi mavjud baholari
 * (hech narsa o'chirilmaydi, faqat ogohlantirish). Yo'q bo'lmagan o'quvchi uchun ogohlantirish yo'q.
 */
export async function findAbsenceWarnings(
  schoolId: string,
  studentIds: (Types.ObjectId | string)[],
  date: string,
): Promise<AbsenceWarning[]> {
  if (studentIds.length === 0) return [];
  const ids = studentIds.map((i) => new Types.ObjectId(String(i)));
  const map = await loadAbsence(schoolId, { dates: [date] }, ids);
  if (map.entries().length === 0) return [];
  const sid = new Types.ObjectId(schoolId);
  const [grades, scores] = await Promise.all([
    SubjectGrade.find({ schoolId: sid, studentId: { $in: ids }, date, isDeleted: false })
      .select('studentId subjectId lessonNo')
      .lean(),
    Score.find({
      schoolId: sid,
      studentId: { $in: ids },
      date,
      isDeleted: false,
      value: { $ne: null },
    })
      .select('studentId')
      .lean(),
  ]);
  const hitGrades = grades.filter((g) => gradeAbsence(map.get(g.studentId, date), g.lessonNo));
  const hitScores = scores.filter((s) => dayAbsence(map.get(s.studentId, date)));
  if (hitGrades.length + hitScores.length === 0) return [];
  const [students, subjects] = await Promise.all([
    Student.find({ _id: { $in: ids } })
      .select('fullName')
      .lean(),
    Subject.find({ _id: { $in: hitGrades.map((g) => g.subjectId) } })
      .select('name')
      .lean(),
  ]);
  const nameOf = new Map(students.map((s) => [String(s._id), s.fullName]));
  const subjOf = new Map(subjects.map((s) => [String(s._id), s.name]));
  const out: AbsenceWarning[] = [];
  for (const g of hitGrades) {
    out.push({
      studentId: String(g.studentId),
      fullName: nameOf.get(String(g.studentId)) ?? '',
      kind: 'grade',
      subject: subjOf.get(String(g.subjectId)) ?? '',
      lessonNo: g.lessonNo,
    });
  }
  const seen = new Set<string>();
  for (const s of hitScores) {
    const id = String(s.studentId);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ studentId: id, fullName: nameOf.get(id) ?? '', kind: 'score', lessonNo: 0 });
  }
  return out;
}
