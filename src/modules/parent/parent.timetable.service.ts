import { AppError } from '../../core/errors';
import { ClassModel } from '../../models/Class';
import { ClassSubject } from '../../models/ClassSubject';
import { Photo, type PhotoDoc } from '../../models/Photo';
import { Student } from '../../models/Student';
import { Subject } from '../../models/Subject';
import { User } from '../../models/User';
import { addDaysStr, todayTashkent } from '../../utils/clock';
import { isoWeekday } from '../../utils/dates';
import { resolveClassesRange, type ResolvedLesson } from '../timetable/timetable.resolver';
import { requireSection, type ResolvedChild } from './parent.access';
import { loadYears, mondayOf, yearOfDate } from './parent.period';

async function namesOf(
  lessons: ResolvedLesson[],
  schoolId: string,
): Promise<{ subject: Map<string, string>; teacher: Map<string, string> }> {
  const subjectIds = new Set<string>();
  const teacherIds = new Set<string>();
  for (const l of lessons) {
    subjectIds.add(l.subjectId);
    if (l.originalSubjectId) subjectIds.add(l.originalSubjectId);
    if (l.teacherId) teacherIds.add(l.teacherId);
  }
  const [subjects, teachers] = await Promise.all([
    subjectIds.size
      ? Subject.find({ _id: { $in: [...subjectIds] } })
          .select('name')
          .lean()
      : [],
    teacherIds.size
      ? User.find({ _id: { $in: [...teacherIds] }, schoolId })
          .select('fullName')
          .lean()
      : [],
  ]);
  return {
    subject: new Map(subjects.map((s) => [String(s._id), s.name])),
    teacher: new Map(teachers.map((t) => [String(t._id), t.fullName])),
  };
}

/** Xona va o'qituvchi telefoni/id si chiqmaydi: faqat fan, o'qituvchi ismi va o'zgarish belgisi */
async function lessonRows(child: ResolvedChild, lessons: ResolvedLesson[]) {
  const names = await namesOf(lessons, child.schoolId);
  return lessons
    .sort((a, b) => a.date.localeCompare(b.date) || a.lessonNo - b.lessonNo)
    .map((l) => ({
      date: l.date,
      weekday: l.weekday,
      lessonNo: l.lessonNo,
      subject: names.subject.get(l.subjectId) ?? '',
      teacherName: names.teacher.get(l.teacherId) ?? null,
      change: l.source === 'override' ? (l.overrideType ?? null) : null,
      cancelled: l.cancelled,
      originalSubject: l.originalSubjectId
        ? (names.subject.get(l.originalSubjectId) ?? null)
        : null,
    }));
}

/** Farzand sinfining darslari: ruxsat etilgan yillar va ketgan sana bilan kesilgan */
async function allowedLessons(child: ResolvedChild, from: string, to: string) {
  const years = await loadYears(child);
  const lessons = (await resolveClassesRange(child.schoolId, [child.classId], from, to)).filter(
    (l) => yearOfDate(years, l.date) && (!child.dataUntil || l.date <= child.dataUntil),
  );
  return { years, lessons };
}

export async function timetableDay(child: ResolvedChild, date?: string) {
  requireSection(child, 'showTimetable');
  const d = date ?? todayTashkent();
  const { years, lessons } = await allowedLessons(child, d, d);
  if (!yearOfDate(years, d) || (child.dataUntil && d > child.dataUntil)) {
    throw AppError.notFound('Davr topilmadi');
  }
  return { date: d, weekday: isoWeekday(d), lessons: await lessonRows(child, lessons) };
}

export async function timetableWeek(child: ResolvedChild, anyDate: string) {
  requireSection(child, 'showTimetable');
  const from = mondayOf(anyDate);
  const to = addDaysStr(from, 6);
  const { years, lessons } = await allowedLessons(child, from, to);
  const anyAllowed = Array.from({ length: 7 }, (_, i) => addDaysStr(from, i)).some(
    (d) => yearOfDate(years, d) && (!child.dataUntil || d <= child.dataUntil),
  );
  if (!anyAllowed) throw AppError.notFound('Davr topilmadi');
  const rows = await lessonRows(child, lessons);
  return {
    from,
    to,
    days: Array.from({ length: 7 }, (_, i) => {
      const date = addDaysStr(from, i);
      return { date, weekday: i + 1, lessons: rows.filter((r) => r.date === date) };
    }),
  };
}

/** Bosh sahifa: ertangi almashtirish / bekor / qo'shimcha darslar */
export async function tomorrowChanges(child: ResolvedChild, today: string) {
  const date = addDaysStr(today, 1);
  if (child.dataUntil && date > child.dataUntil) return { date, changes: [] };
  const lessons = (await resolveClassesRange(child.schoolId, [child.classId], date, date)).filter(
    (l) => l.source === 'override' || l.cancelled,
  );
  return { date, changes: await lessonRows(child, lessons) };
}

async function homeroomTeacher(child: ResolvedChild) {
  const cls = await ClassModel.findOne({ _id: child.classId, schoolId: child.schoolId })
    .select('homeroomTeacherId academicYearId')
    .lean();
  if (!cls?.homeroomTeacherId) return null;
  const teacher = await User.findOne({
    _id: cls.homeroomTeacherId,
    schoolId: child.schoolId,
    isActive: true,
  })
    .select('fullName phone photoId')
    .lean();
  if (!teacher) return null;
  const cs = await ClassSubject.find({
    schoolId: child.schoolId,
    classId: child.classId,
    teacherId: teacher._id,
    academicYearId: cls.academicYearId,
  })
    .select('subjectId')
    .lean();
  const subjects = cs.length
    ? await Subject.find({ _id: { $in: cs.map((c) => c.subjectId) } })
        .select('name')
        .lean()
    : [];
  return { teacher, subjects: subjects.map((s) => s.name) };
}

export async function homeroomInfo(child: ResolvedChild) {
  requireSection(child, 'showHomeroom');
  const h = await homeroomTeacher(child);
  if (!h) return null;
  return {
    fullName: h.teacher.fullName,
    subjects: h.subjects,
    hasPhoto: child.settings.showPhoto && !!h.teacher.photoId,
    contactPhone: child.settings.showHomeroomPhone ? (h.teacher.phone ?? null) : undefined,
  };
}

type PhotoBytes = Pick<PhotoDoc, 'data' | 'contentType' | 'hash'>;

async function loadPhoto(
  schoolId: string,
  ownerType: 'student' | 'user',
  ownerId: string,
  photoId: unknown,
): Promise<PhotoBytes> {
  if (!photoId) throw AppError.notFound('Rasm topilmadi');
  const photo = await Photo.findOne({
    _id: photoId as string,
    schoolId,
    ownerType,
    ownerId,
  }).select('+data hash contentType');
  if (!photo) throw AppError.notFound('Rasm topilmadi');
  return photo;
}

/** Farzand rasmi baytlari (imzolangan havola emas: har so'rovda link holati qayta tekshiriladi) */
export async function childPhoto(child: ResolvedChild): Promise<PhotoBytes> {
  requireSection(child, 'showPhoto');
  const st = await Student.findOne({ _id: child.studentId, schoolId: child.schoolId })
    .select('photoId')
    .lean();
  return loadPhoto(child.schoolId, 'student', child.studentId, st?.photoId);
}

export async function homeroomPhoto(child: ResolvedChild): Promise<PhotoBytes> {
  requireSection(child, 'showHomeroom');
  requireSection(child, 'showPhoto');
  const h = await homeroomTeacher(child);
  if (!h) throw AppError.notFound('Rasm topilmadi');
  return loadPhoto(child.schoolId, 'user', String(h.teacher._id), h.teacher.photoId);
}
