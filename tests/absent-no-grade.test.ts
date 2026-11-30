import mongoose from 'mongoose';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { TimetableVersion } from '../src/models/TimetableVersion';
import { loadAbsence } from '../src/modules/attendance/absence';
import { computeLive, loadGradeAggs } from '../src/modules/ratings/ratings.service';
import { clock } from '../src/utils/clock';
import {
  ADMIN_PERMS,
  AttendanceRecord,
  Score,
  SubjectGrade,
  app,
  assignSubject,
  bearer,
  login,
  makeBehaviorType,
  makeClass,
  makeSchool,
  makeStatus,
  makeStudent,
  makeSubject,
  makeUser,
  makeYear,
  useTestDb,
} from './helpers';

useTestDb();

type Doc = { id: string; _id: mongoose.Types.ObjectId };
const NOW = '2026-10-14T07:00:00Z'; // chorshanba
const WED = '2026-10-14'; // jadval: 1 eng, 2 math, 3 eng
const FRI = '2026-10-12'; // dushanba, jadvalsiz (lessonNo 0)

let school: Doc, year: Doc, c8: Awaited<ReturnType<typeof makeClass>>;
let math: Doc, eng: Doc, a1: Doc, a2: Doc, admin: Doc;
let tok: string;
let pos: Doc;
let present: Doc, late: Doc, excused: Doc, unexcused: Doc;

const entry = (weekday: number, lessonNo: number, subjectId: string, teacherId: string) => ({
  weekday,
  lessonNo,
  subjectId,
  teacherId,
  groupKey: null,
  room: null,
});

beforeEach(async () => {
  clock.set(() => new Date(NOW));
  school = await makeSchool('ab');
  year = await makeYear(school.id);
  const tMath = await makeUser({ username: 'tmath', role: 'teacher', schoolId: school.id });
  admin = await makeUser({
    username: 'gadmin',
    role: 'school_admin',
    schoolId: school.id,
    permissions: [
      ...ADMIN_PERMS,
      'grades.create',
      'grades.edit',
      'scores.create',
      'scores.edit',
      'attendance.take',
      'attendance.edit',
    ],
  });
  math = await makeSubject('Matematika');
  eng = await makeSubject('Ingliz tili');
  c8 = await makeClass(school.id, year.id, '8-B', []);
  await assignSubject(school.id, c8, math.id, tMath.id);
  await assignSubject(school.id, c8, eng.id, tMath.id);
  a1 = await makeStudent(school.id, c8.id, 'Aliyev Ali');
  a2 = await makeStudent(school.id, c8.id, 'Valiyev Vali');
  await TimetableVersion.create({
    schoolId: school.id,
    academicYearId: year.id,
    classId: c8.id,
    status: 'active',
    validFrom: '2026-09-01',
    activatedAt: new Date(),
    entries: [
      entry(3, 1, eng.id, tMath.id),
      entry(3, 2, math.id, tMath.id),
      entry(3, 3, eng.id, tMath.id),
    ],
  });
  [present, late, excused, unexcused] = await Promise.all([
    makeStatus('Keldi', 'present'),
    makeStatus('Kechikdi', 'late'),
    makeStatus('Sababli', 'absent_excused'),
    makeStatus('Sababsiz', 'absent_unexcused'),
  ]);
  pos = await makeBehaviorType('Tartib');
  tok = (await login('gadmin')).token;
});

const att = (
  s: Doc,
  status: Doc,
  category: 'present' | 'late' | 'absent_excused' | 'absent_unexcused',
  date: string,
  lessonNo = 0,
) =>
  AttendanceRecord.create({
    schoolId: school.id,
    studentId: s.id,
    classId: c8.id,
    academicYearId: year.id,
    date,
    lessonNo,
    statusId: status.id,
    category,
    markedBy: admin.id,
    updatedBy: admin.id,
  });
const grade = (body: object) => request(app).post('/api/v1/grades').set(bearer(tok)).send(body);
const gbulk = (body: object) =>
  request(app).post('/api/v1/grades/bulk').set(bearer(tok)).send(body);
const score = (body: object) => request(app).post('/api/v1/scores').set(bearer(tok)).send(body);
const sbulk = (body: object) =>
  request(app).post('/api/v1/scores/bulk').set(bearer(tok)).send(body);

describe("Yo'q o'quvchiga fan bahosi", () => {
  it('kunlik yo`q (sababli): baho rad, xabar va path studentId', async () => {
    await att(a1, excused, 'absent_excused', FRI);
    const r = await grade({ studentId: a1.id, subjectId: math.id, value: 5, date: FRI });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('VALIDATION_ERROR');
    expect(r.body.error.details[0].path).toBe('studentId');
    expect(r.body.error.message).toContain('sababli');
    expect(await SubjectGrade.countDocuments({})).toBe(0);
    const ok = await grade({ studentId: a2.id, subjectId: math.id, value: 5, date: FRI });
    expect(ok.status).toBe(201);
  });

  it('kunlik yo`q (sababsiz) butun kunni yopadi (jadvalli dars ham)', async () => {
    await att(a1, unexcused, 'absent_unexcused', WED);
    const r = await grade({
      studentId: a1.id,
      subjectId: math.id,
      value: 4,
      date: WED,
      lessonNo: 2,
    });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toContain('sababsiz');
  });

  it('late (kechikdi) to`smaydi', async () => {
    await att(a1, late, 'late', FRI);
    const r = await grade({ studentId: a1.id, subjectId: math.id, value: 5, date: FRI });
    expect(r.status).toBe(201);
  });

  it('dars rejimi: o`sha dars yo`q -> rad, boshqa dars -> ruxsat', async () => {
    await att(a1, excused, 'absent_excused', WED, 1);
    await att(a1, present, 'present', WED, 2);
    const bad = await grade({
      studentId: a1.id,
      subjectId: eng.id,
      value: 5,
      date: WED,
      lessonNo: 1,
    });
    expect(bad.status).toBe(400);
    const okRes = await grade({
      studentId: a1.id,
      subjectId: math.id,
      value: 5,
      date: WED,
      lessonNo: 2,
    });
    expect(okRes.status).toBe(201);
  });

  it('mavjud bahoni o`chirish ruxsat, qiymat o`zgartirish rad (keyin yo`q belgilangan)', async () => {
    const c = await grade({ studentId: a1.id, subjectId: math.id, value: 5, date: FRI });
    expect(c.status).toBe(201);
    await att(a1, excused, 'absent_excused', FRI);
    const up = await request(app)
      .patch(`/api/v1/grades/${c.body.data.id}`)
      .set(bearer(tok))
      .send({ value: 3 });
    expect(up.status).toBe(400);
    const del = await request(app).delete(`/api/v1/grades/${c.body.data.id}`).set(bearer(tok));
    expect(del.status).toBe(200);
  });

  it('ommaviy: yo`q o`quvchi bor -> butun so`rov rad, details, hech narsa yozilmaydi', async () => {
    await att(a1, excused, 'absent_excused', FRI);
    const r = await gbulk({
      classId: c8.id,
      subjectId: math.id,
      date: FRI,
      items: [
        { studentId: a1.id, value: 5 },
        { studentId: a2.id, value: 4 },
      ],
    });
    expect(r.status).toBe(400);
    expect(r.body.error.details).toHaveLength(1);
    expect(r.body.error.details[0].path).toBe(`items.${a1.id}`);
    expect(r.body.error.details[0].message).toContain('Aliyev Ali');
    expect(await SubjectGrade.countDocuments({})).toBe(0);
    const ok = await gbulk({
      classId: c8.id,
      subjectId: math.id,
      date: FRI,
      items: [{ studentId: a2.id, value: 4 }],
    });
    expect(ok.status).toBe(200);
    expect(ok.body.data.created).toBe(1);
  });
});

describe("Yo'q o'quvchiga xulq bahosi", () => {
  it('kunlik yo`q -> rad; barcha darslar yo`q -> rad; qisman -> ruxsat', async () => {
    await att(a1, excused, 'absent_excused', FRI);
    const r = await score({ studentId: a1.id, date: FRI, value: 80, behaviorTypeId: pos.id });
    expect(r.status).toBe(400);
    expect(r.body.error.details[0].path).toBe('studentId');

    await att(a2, excused, 'absent_excused', WED, 1);
    await att(a2, unexcused, 'absent_unexcused', WED, 2);
    expect(
      (await score({ studentId: a2.id, date: WED, value: 80, behaviorTypeId: pos.id })).status,
    ).toBe(400);

    await AttendanceRecord.updateOne(
      { studentId: a2.id, date: WED, lessonNo: 2 },
      { $set: { category: 'present', statusId: present.id } },
    );
    expect(
      (await score({ studentId: a2.id, date: WED, value: 80, behaviorTypeId: pos.id })).status,
    ).toBe(201);
  });

  it('ommaviy: kun bo`yi yo`q o`quvchi bor -> butun so`rov rad', async () => {
    await att(a1, excused, 'absent_excused', FRI);
    const r = await sbulk({
      classId: c8.id,
      date: FRI,
      items: [
        { studentId: a1.id, value: 80, behaviorTypeId: pos.id },
        { studentId: a2.id, value: 90, behaviorTypeId: pos.id },
      ],
    });
    expect(r.status).toBe(400);
    expect(r.body.error.details[0].path).toBe(`items.${a1.id}`);
    expect(await Score.countDocuments({})).toBe(0);
  });
});

describe('Davomat saqlash: ogohlantirishlar (baho o`chirilmaydi)', () => {
  it('bahosi bor o`quvchi yo`q deb belgilansa warnings qaytadi', async () => {
    await grade({ studentId: a1.id, subjectId: math.id, value: 5, date: FRI });
    await score({ studentId: a1.id, date: FRI, value: 90, behaviorTypeId: pos.id });
    const r = await request(app)
      .post('/api/v1/attendance/bulk')
      .set(bearer(tok))
      .send({
        classId: c8.id,
        date: FRI,
        items: [
          { studentId: a1.id, statusId: excused.id },
          { studentId: a2.id, statusId: excused.id },
        ],
      });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ created: 2, updated: 0, failed: [] });
    const w = r.body.data.warnings;
    expect(w).toHaveLength(2);
    expect(w).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          studentId: a1.id,
          fullName: 'Aliyev Ali',
          kind: 'grade',
          subject: 'Matematika',
          lessonNo: 0,
        }),
        expect.objectContaining({ studentId: a1.id, kind: 'score' }),
      ]),
    );
    expect(await SubjectGrade.countDocuments({ isDeleted: false })).toBe(1);
    expect(await Score.countDocuments({ isDeleted: false })).toBe(1);
  });

  it('late belgilansa warnings bo`sh', async () => {
    await grade({ studentId: a1.id, subjectId: math.id, value: 5, date: FRI });
    const r = await request(app)
      .post('/api/v1/attendance/bulk')
      .set(bearer(tok))
      .send({ classId: c8.id, date: FRI, items: [{ studentId: a1.id, statusId: late.id }] });
    expect(r.status).toBe(200);
    expect(r.body.data.warnings).toEqual([]);
  });
});

describe('Reyting himoyasi', () => {
  it('loadAbsence: faqat yo`q kunlar qaytadi', async () => {
    await att(a1, late, 'late', FRI);
    await att(a2, excused, 'absent_excused', FRI);
    const m = await loadAbsence(school.id, { from: FRI, to: FRI });
    expect(m.get(a1.id, FRI)).toBeUndefined();
    expect(m.get(a2.id, FRI)?.daily).toBe('absent_excused');
  });

  it('yo`q kundagi baho/xulq reytingga kirmaydi (24.11 holati)', async () => {
    const mk = (s: Doc) =>
      SubjectGrade.create({
        schoolId: school.id,
        studentId: s.id,
        classId: c8.id,
        subjectId: math.id,
        teacherId: admin.id,
        academicYearId: year.id,
        value: 5,
        date: FRI,
        lessonNo: 0,
      });
    await mk(a1);
    await mk(a2);
    await Score.create({
      schoolId: school.id,
      studentId: a1.id,
      classId: c8.id,
      teacherId: admin.id,
      academicYearId: year.id,
      value: 100,
      date: FRI,
    });
    await att(a1, excused, 'absent_excused', FRI);
    // filtrsiz (hisobotlar uchun) o'zgarmagan
    expect(await loadGradeAggs(school.id, { from: FRI, to: FRI })).toHaveLength(2);
    const live = await computeLive(school.id, FRI, FRI);
    const rows = live.data.students;
    // a1: 1 baho + 1 xulq, lekin kun yo'q -> hisobga kirmaydi; a2 (keldi) ball oladi
    expect(rows.find((x) => x.studentId === a1.id)).toMatchObject({ daysCount: 0, score: 0 });
    expect(rows.find((x) => x.studentId === a2.id)).toMatchObject({ daysCount: 1 });
    expect(rows.every((x) => !x.eligible || x.studentId !== a1.id)).toBe(true);
  });
});
