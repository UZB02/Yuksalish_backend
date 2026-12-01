import { AttendanceRecord } from '../../src/models/AttendanceRecord';
import type { AttendanceCategory } from '../../src/modules/settings/attendance.settings';
import type { ResultsMode } from '../../src/models/ExamSession';
import { ExamAttempt } from '../../src/models/ExamAttempt';
import { ExamSession } from '../../src/models/ExamSession';
import { LessonOverride } from '../../src/models/LessonOverride';
import { Photo } from '../../src/models/Photo';
import { Setting } from '../../src/models/Setting';
import { TimetableVersion } from '../../src/models/TimetableVersion';
import { clock } from '../../src/utils/clock';
import {
  assignSubject,
  makeBehaviorType,
  makeClass,
  makeSchool,
  makeStatus,
  makeStudent,
  makeSubject,
  makeUser,
  makeYear,
  Score,
  SubjectGrade,
} from './index';
import { enableParents, linkParent, makeParent, parentBearer, parentLogin } from './parents';

/** Chorshanba, Toshkent 12:00 (o'quv yili 2026-09-01..2027-06-01 ichida) */
export const NOW = '2026-11-18T07:00:00Z';
export const TODAY = '2026-11-18';
export const TOMORROW = '2026-11-19';

export const SECRETS = {
  attendanceNote: 'ADMIN-NOTE-SECRET',
  comment: 'COMMENT-SECRET',
  room: 'ROOM-SECRET',
  studentCode: 'CODE-SECRET-777',
};

const entry = (weekday: number, lessonNo: number, subjectId: string, teacherId: string) => ({
  weekday,
  lessonNo,
  subjectId,
  teacherId,
  groupKey: null,
  room: SECRETS.room,
});

const oid = (x: { id: string }) => x.id;

/**
 * 2 maktab, 3 ota-ona, aka-ukalar:
 *  A maktab: a1 Aziz, a2 Botir (aka-uka, ikkalasi p1 da), a3 Sardor (boshqa oila, p2)
 *  B maktab: b1 Omar (p3)
 * a1 va a3 da baho/davomat/xulq/imtihon/reyting ma'lumoti bor (a3 NING MA'LUMOTI a1 ko'rinishida chiqmasligi kerak).
 */
export async function buildWorld() {
  clock.set(() => new Date(NOW));

  const schoolA = await makeSchool('pwa');
  const schoolB = await makeSchool('pwb');
  const yearA = await makeYear(schoolA.id);
  const yearB = await makeYear(schoolB.id);
  await yearA.updateOne({
    periods: [
      { name: '1-chorak', startDate: new Date('2026-09-01'), endDate: new Date('2026-11-01') },
      { name: '2-chorak', startDate: new Date('2026-11-02'), endDate: new Date('2026-12-31') },
    ],
  });

  const teacher = await makeUser({
    username: 'pw_teacher',
    role: 'teacher',
    schoolId: schoolA.id,
  });
  await teacher.updateOne({ phone: '+998901112233' });
  const teacher2 = await makeUser({
    username: 'pw_teacher2',
    role: 'teacher',
    schoolId: schoolA.id,
  });
  const admin = await makeUser({
    username: 'pw_admin',
    role: 'school_admin',
    schoolId: schoolA.id,
  });

  const clsA = await makeClass(schoolA.id, yearA.id, '5-A', [teacher.id], {
    homeroomTeacherId: teacher._id,
  });
  const clsB = await makeClass(schoolB.id, yearB.id, '7-B');

  const a1 = await makeStudent(schoolA.id, clsA.id, 'Karimov Aziz', {
    studentCode: SECRETS.studentCode,
    parentPhone: '+998909998877',
  });
  const a2 = await makeStudent(schoolA.id, clsA.id, 'Karimov Botir');
  const a3 = await makeStudent(schoolA.id, clsA.id, 'Saidov Sardor');
  const b1 = await makeStudent(schoolB.id, clsB.id, 'Olimov Omar');

  const math = await makeSubject('Matematika');
  const phys = await makeSubject('Fizika');
  await assignSubject(schoolA.id, clsA, math.id, teacher.id);
  await assignSubject(schoolA.id, clsA, phys.id, teacher2.id);

  // --- Baholar: a1 3 kun (reytingga kirishi uchun), a3 3 kun (boshqa ball) ---
  const grade = (s: { id: string }, subjectId: string, date: string, value: number) =>
    SubjectGrade.create({
      schoolId: schoolA.id,
      studentId: s.id,
      classId: clsA.id,
      subjectId,
      teacherId: teacher.id,
      academicYearId: yearA.id,
      value,
      comment: SECRETS.comment,
      date,
      lessonNo: 0,
    });
  await grade(a1, math.id, '2026-11-16', 5);
  await grade(a1, math.id, '2026-11-17', 4);
  await grade(a1, phys.id, '2026-11-18', 5);
  await grade(a3, math.id, '2026-11-16', 2);
  await grade(a3, math.id, '2026-11-17', 2);
  await grade(a3, math.id, '2026-11-18', 3);

  // --- Davomat ---
  const present = await makeStatus('Keldi', 'present', { shortName: 'K', isDefault: true });
  const late = await makeStatus('Kechikdi', 'late', { shortName: 'Kech' });
  const absent = await makeStatus("Yo'q", 'absent_unexcused', { shortName: 'Y' });
  const att = (
    s: { id: string },
    date: string,
    lessonNo: number,
    st: { id: string; category: AttendanceCategory },
    extra: Record<string, unknown> = {},
  ) =>
    AttendanceRecord.create({
      schoolId: schoolA.id,
      studentId: s.id,
      classId: clsA.id,
      academicYearId: yearA.id,
      date,
      lessonNo,
      subjectId: math.id,
      statusId: st.id,
      category: st.category,
      note: SECRETS.attendanceNote,
      markedBy: admin.id,
      updatedBy: admin.id,
      ...extra,
    });
  await att(a1, '2026-11-17', 1, present);
  await att(a1, '2026-11-17', 2, absent);
  await att(a1, TODAY, 1, late, { minutesLate: 10 });
  await att(a3, '2026-11-10', 1, absent);

  // --- Xulq ---
  const faol = await makeBehaviorType('Faol', 'positive');
  const conduct = (s: { id: string }, date: string, value: number) =>
    Score.create({
      schoolId: schoolA.id,
      studentId: s.id,
      classId: clsA.id,
      teacherId: teacher.id,
      academicYearId: yearA.id,
      behaviorTypeId: faol.id,
      value,
      comment: SECRETS.comment,
      date,
    });
  await conduct(a1, '2026-11-16', 80);
  await conduct(a1, TODAY, 90);
  await conduct(a3, TODAY, 40);

  // --- Dars jadvali: chorshanba (3) va payshanba (4); ertaga 1-dars bekor ---
  await TimetableVersion.create({
    schoolId: schoolA.id,
    academicYearId: yearA.id,
    classId: clsA.id,
    status: 'active',
    validFrom: '2026-09-01',
    activatedAt: new Date(),
    entries: [
      entry(3, 1, math.id, teacher.id),
      entry(3, 2, phys.id, teacher2.id),
      entry(4, 1, math.id, teacher.id),
    ],
  });
  await LessonOverride.create({
    schoolId: schoolA.id,
    classId: clsA.id,
    date: TOMORROW,
    lessonNo: 1,
    type: 'cancel',
    targetTeacherId: teacher.id,
    targetSubjectId: math.id,
    reason: 'ICHKI-SABAB',
  });

  // --- Imtihonlar: a1 va a3 ishtirokchi; 'score' va 'never' ---
  const exam = async (title: string, resultsMode: ResultsMode, published = false) => {
    const session = await ExamSession.create({
      schoolId: schoolA.id,
      title,
      type: 'quiz',
      academicYearId: yearA.id,
      scheduledStart: new Date('2026-11-10T05:00:00Z'),
      durationMin: 30,
      status: 'closed',
      resultsMode,
      resultsPublished: published,
      passPercent: 60,
      pinSalt: 'salt',
      createdBy: admin.id,
      participants: [a1, a3].map((s, i) => ({
        key: `${title}-k${i}`,
        kind: 'student',
        refId: s.id,
        fullName: s.fullName,
        pinHash: 'x',
        pinEnc: 'x',
      })),
    });
    const attempts = await Promise.all(
      [a1, a3].map((s, i) =>
        ExamAttempt.create({
          schoolId: schoolA.id,
          sessionId: session.id,
          participantKey: `${title}-k${i}`,
          participantKind: 'student',
          fullName: s.fullName,
          tokenHash: `${title}-h${i}`,
          tokenExpiresAt: new Date('2027-01-01'),
          deviceId: 'd',
          status: 'submitted',
          startedAt: new Date('2026-11-10T05:00:00Z'),
          submittedAt: new Date('2026-11-10T05:20:00Z'),
          order: [{ qid: 'q1' }, { qid: 'q2' }, { qid: 'q3' }, { qid: 'q4' }],
          score: {
            earned: i === 0 ? 3 : 1,
            max: 4,
            autoMax: 4,
            essayPending: 0,
            items: [
              { qid: 'q1', got: 1, max: 1, ok: true },
              { qid: 'q2', got: 1, max: 1, ok: true },
              { qid: 'q3', got: i === 0 ? 1 : 0, max: 1, ok: i === 0 },
              { qid: 'q4', got: 0, max: 1, ok: false },
            ],
          },
        }),
      ),
    );
    return { session, a1Attempt: attempts[0], a3Attempt: attempts[1] };
  };
  const examScore = await exam('Quiz-score', 'score');
  const examNever = await exam('Quiz-never', 'never');
  const examAfter = await exam('Quiz-after', 'after_publish', false);

  // --- Rasm (a1 va sinf rahbari) ---
  const jpeg = Buffer.from('PHOTO-BYTES');
  const photo = await Photo.create({
    schoolId: schoolA.id,
    ownerType: 'student',
    ownerId: a1.id,
    data: jpeg,
    contentType: 'image/webp',
    width: 1,
    height: 1,
    size: jpeg.length,
    hash: 'hash-a1',
  });
  await a1.updateOne({ photoId: photo._id });
  const tPhoto = await Photo.create({
    schoolId: schoolA.id,
    ownerType: 'user',
    ownerId: teacher.id,
    data: Buffer.from('TEACHER-BYTES'),
    contentType: 'image/webp',
    width: 1,
    height: 1,
    size: 13,
    hash: 'hash-t',
  });
  await teacher.updateOne({ photoId: tPhoto._id });

  await enableParents(schoolA.id);
  await enableParents(schoolB.id);

  const p1 = await makeParent({ phone: '+998901000001', fullName: 'Ota Bir' });
  const p2 = await makeParent({ phone: '+998901000002', fullName: 'Ota Ikki' });
  const p3 = await makeParent({ phone: '+998901000003', fullName: 'Ota Uch' });
  const l11 = await linkParent(p1.id, a1);
  const l12 = await linkParent(p1.id, a2);
  const l2 = await linkParent(p2.id, a3);
  const l3 = await linkParent(p3.id, b1);

  const tokens = {
    p1: (await parentLogin('+998901000001')).token,
    p2: (await parentLogin('+998901000002')).token,
    p3: (await parentLogin('+998901000003')).token,
  };
  const as = (who: keyof typeof tokens) => parentBearer(tokens[who]);

  return {
    schoolA,
    schoolB,
    yearA,
    clsA,
    a1,
    a2,
    a3,
    b1,
    p1,
    p2,
    p3,
    l11,
    l12,
    l2,
    l3,
    math,
    phys,
    teacher,
    tokens,
    as,
    exams: { score: examScore, never: examNever, after: examAfter },
    /** Maktab sozlamasini yangilaydi (qiymat kaliti `parents`) */
    setParents: (schoolId: string, patch: Record<string, unknown>) =>
      Setting.updateOne(
        { scope: 'school', schoolId, key: 'parents' },
        Object.fromEntries(Object.entries(patch).map(([k, v]) => [`value.${k}`, v])),
      ),
    oid,
  };
}

export type World = Awaited<ReturnType<typeof buildWorld>>;
