import mongoose from 'mongoose';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { LessonOverride } from '../src/models/LessonOverride';
import { SchoolCalendarDay } from '../src/models/SchoolCalendarDay';
import { TeacherActivityDaily } from '../src/models/TeacherActivityDaily';
import { TeacherActivityRun } from '../src/models/TeacherActivityRun';
import { TeacherLeave } from '../src/models/TeacherLeave';
import { TimetableVersion } from '../src/models/TimetableVersion';
import { recomputeSchool } from '../src/modules/teacher-activity/activity.compute';
import { runTeacherActivity } from '../src/modules/teacher-activity/activity.job';
import { clock } from '../src/utils/clock';
import {
  AttendanceRecord,
  SubjectGrade,
  app,
  assignSubject,
  bearer,
  login,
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
const WED = '2026-10-07';
const THU = '2026-10-08';
const FROM = '2026-10-05';
const TO = '2026-10-11';

let school: Doc, school2: Doc, year: Doc;
let c8: Awaited<ReturnType<typeof makeClass>>;
let math: Doc, eng: Doc;
let t1: Doc, t2: Doc, t3: Doc, outsider: Doc, adminUser: Doc;
let students: Doc[];
let okStatus: Doc;
let tokAdmin: string,
  tokNoPerm: string,
  tokT1: string,
  tokT2: string,
  tokRoot: string,
  tokAdmin2: string;

const entry = (weekday: number, lessonNo: number, subjectId: string, teacherId: string) => ({
  weekday,
  lessonNo,
  subjectId,
  teacherId,
  groupKey: null,
  room: null,
});

const put = (key: string, values: object | null, schoolId = school.id) =>
  request(app)
    .put(`/api/v1/settings/${key}`)
    .set(bearer(tokRoot))
    .send({ scope: 'school', schoolId, values });

const grade = (o: {
  student: number;
  teacher: Doc;
  subject?: Doc;
  date?: string;
  lessonNo?: number;
  createdAt?: string;
}) => ({
  schoolId: school._id,
  studentId: students[o.student]!._id,
  classId: c8._id,
  subjectId: (o.subject ?? math)._id,
  teacherId: o.teacher._id,
  academicYearId: year._id,
  value: 5,
  comment: null,
  date: o.date ?? WED,
  lessonNo: o.lessonNo ?? 1,
  isDeleted: false,
  createdAt: new Date(o.createdAt ?? `${o.date ?? WED}T07:00:00Z`),
  updatedAt: new Date(),
});
const addGrades = (...g: ReturnType<typeof grade>[]) => SubjectGrade.collection.insertMany(g);

const rowsOf = async (teacher: Doc) =>
  TeacherActivityDaily.find({ schoolId: school._id, teacherId: teacher._id })
    .sort({ date: 1 })
    .lean();
const rowOn = async (teacher: Doc, date: string) =>
  TeacherActivityDaily.findOne({ schoolId: school._id, teacherId: teacher._id, date }).lean();
const compute = () => recomputeSchool(school.id, FROM, TO);

beforeEach(async () => {
  clock.set(() => new Date(NOW));
  school = await makeSchool('ta');
  school2 = await makeSchool('tb');
  year = await makeYear(school.id);
  t1 = await makeUser({ username: 'tone', role: 'teacher', schoolId: school.id });
  t2 = await makeUser({ username: 'ttwo', role: 'teacher', schoolId: school.id });
  t3 = await makeUser({ username: 'tthree', role: 'teacher', schoolId: school.id });
  outsider = await makeUser({ username: 'tout', role: 'teacher', schoolId: school2.id });
  adminUser = await makeUser({
    username: 'tadmin',
    role: 'school_admin',
    schoolId: school.id,
    permissions: ['teachers.activity'],
  });
  await makeUser({ username: 'tnoperm', role: 'school_admin', schoolId: school.id });
  await makeUser({
    username: 'tadmin2',
    role: 'school_admin',
    schoolId: school2.id,
    permissions: ['teachers.activity'],
  });
  await makeUser({ username: 'root', role: 'superadmin' });
  math = await makeSubject('Matematika');
  eng = await makeSubject('Ingliz tili');
  c8 = await makeClass(school.id, year.id, '8-A');
  await assignSubject(school.id, c8, math.id, t1.id);
  students = await Promise.all(
    ['Aliyev Ali', 'Valiyev Vali', 'Karimov Karim', 'Bekov Bek', 'Sobirov Sobir'].map((n) =>
      makeStudent(school.id, c8.id, n),
    ),
  );
  await TimetableVersion.create({
    schoolId: school.id,
    academicYearId: year.id,
    classId: c8.id,
    status: 'active',
    validFrom: '2026-09-01',
    activatedAt: new Date(),
    entries: [
      entry(3, 1, math.id, t1.id),
      entry(3, 2, math.id, t1.id),
      entry(3, 3, eng.id, t2.id),
      entry(4, 1, eng.id, t2.id),
    ],
  });
  okStatus = await makeStatus('Keldi');
  [tokAdmin, tokNoPerm, tokT1, tokT2, tokRoot, tokAdmin2] = await Promise.all(
    ['tadmin', 'tnoperm', 'tone', 'ttwo', 'root', 'tadmin2'].map(
      async (u) => (await login(u)).token,
    ),
  );
});

describe('maxraj va kalendar (A1)', () => {
  it('rejadagi darslar dars o`qituvchisiga yoziladi; o`rinbosar darsi o`rinbosarga', async () => {
    await LessonOverride.create({
      schoolId: school.id,
      classId: c8.id,
      date: WED,
      lessonNo: 3,
      type: 'substitute',
      targetTeacherId: t2.id,
      targetSubjectId: eng.id,
      teacherId: t1.id,
    });
    await compute();
    expect((await rowOn(t1, WED))?.planned).toBe(3);
    const r2 = await rowOn(t2, WED);
    expect(r2?.planned ?? 0).toBe(0); // asl o'qituvchi jazolanmaydi
    expect((await rowOn(t2, THU))?.planned).toBe(1);
  });

  it('bekor qilingan dars maxrajda yo`q', async () => {
    await LessonOverride.create({
      schoolId: school.id,
      classId: c8.id,
      date: WED,
      lessonNo: 3,
      type: 'cancel',
      targetTeacherId: t2.id,
      targetSubjectId: eng.id,
    });
    await compute();
    expect(await rowOn(t2, WED)).toBeNull();
    expect((await rowOn(t1, WED))?.planned).toBe(2);
  });

  it('bayram va ta`til kunlari excluded, planned=0; yakshanba ham', async () => {
    await SchoolCalendarDay.create({
      scope: 'global',
      schoolId: null,
      from: THU,
      to: THU,
      kind: 'holiday',
      title: 'Bayram',
    });
    await TeacherLeave.create({ schoolId: school.id, teacherId: t2.id, from: WED, to: WED });
    await addGrades(grade({ student: 0, teacher: t1, date: THU, lessonNo: 0 }));
    await compute();
    const thu = await rowOn(t2, THU);
    expect(thu).toMatchObject({ excluded: 'holiday', planned: 0 });
    const wed = await rowOn(t2, WED);
    expect(wed).toMatchObject({ excluded: 'leave', planned: 0 });
    // t1 ning shu kundagi yozuvi ham holiday belgisini oladi
    expect(await rowOn(t1, THU)).toMatchObject({ excluded: 'holiday' });
    expect((await rowOn(t1, WED))?.excluded).toBeNull();
    // maktab kalendari boshqa maktabga ta'sir qilmaydi
    await SchoolCalendarDay.create({
      scope: 'school',
      schoolId: school2.id,
      from: WED,
      to: WED,
      title: 'Boshqa',
    });
    await compute();
    expect((await rowOn(t1, WED))?.planned).toBe(2);
    expect((await rowOn(t1, WED))?.excluded).toBeNull();
  });

  it('bir kunda 2 dars, baho faqat 1-darsda: 1/2', async () => {
    await addGrades(grade({ student: 0, teacher: t1, lessonNo: 1 }));
    await compute();
    const r = await rowOn(t1, WED);
    expect(r).toMatchObject({ planned: 2 + 0, graded: 1, gradedByOthers: 0, gradesCount: 1 });
    expect(r?.slots).toHaveLength(1);
    expect(r?.slots[0]).toMatchObject({ planned: 2, graded: 1 });
    expect(String(r?.slots[0]?.subjectId)).toBe(math.id);
  });

  it('admin qo`ygan baho: dars baholangan + gradedByOthers; admin qatori yozilmaydi', async () => {
    await addGrades(
      grade({ student: 0, teacher: t1, lessonNo: 1 }),
      grade({ student: 1, teacher: adminUser, lessonNo: 2 }),
    );
    await compute();
    const r = await rowOn(t1, WED);
    expect(r).toMatchObject({ planned: 2, graded: 2, gradedByOthers: 1, gradesCount: 1 });
    expect(await rowOn(adminUser, WED)).toBeNull();
  });

  it('davomat: daily rejimda attended null; lesson rejimida hisoblanadi (markedBy boshqa bo`lsa attendedByOthers)', async () => {
    const att = (lessonNo: number, markedBy: Doc) => ({
      schoolId: school._id,
      studentId: students[0]!._id,
      classId: c8._id,
      academicYearId: year._id,
      date: WED,
      lessonNo,
      subjectId: math._id,
      teacherId: t1._id,
      source: 'timetable',
      statusId: okStatus._id,
      category: 'present',
      markedBy: markedBy._id,
      updatedBy: markedBy._id,
      isDeleted: false,
      createdAt: new Date(`${WED}T05:00:00Z`),
      updatedAt: new Date(),
    });
    await AttendanceRecord.collection.insertMany([att(1, t1), att(2, adminUser)]);
    await compute();
    expect((await rowOn(t1, WED))?.attended).toBeNull(); // standart rejim: daily

    expect((await put('attendance', { mode: 'lesson', lessonsPerDay: 6 })).status).toBe(200);
    await compute();
    const r = await rowOn(t1, WED);
    expect(r).toMatchObject({ planned: 2, attended: 2, attendedByOthers: 1 });
    expect(r?.writeActions).toBe(1); // t1 olgan 1 ta davomat yozuvi (admin o'qituvchi emas)
  });

  it('kechikish buckets (Toshkent kuni bo`yicha), rejasiz baholar, writeActions', async () => {
    await addGrades(
      grade({ student: 0, teacher: t1, lessonNo: 1, createdAt: '2026-10-07T07:00:00Z' }), // 0 kun
      // 20:00Z = Toshkentda 08-oktyabr 01:00 -> 1 kun
      grade({ student: 1, teacher: t1, lessonNo: 1, createdAt: '2026-10-07T20:00:00Z' }),
      grade({ student: 2, teacher: t1, lessonNo: 1, createdAt: '2026-10-10T07:00:00Z' }), // 3 kun
      grade({ student: 3, teacher: t1, lessonNo: 1, createdAt: '2026-10-11T07:00:00Z' }), // 4 kun
      grade({ student: 4, teacher: t1, lessonNo: 0, createdAt: '2026-10-07T07:00:00Z' }), // rejasiz
    );
    await compute();
    const r = await rowOn(t1, WED);
    expect(r?.lateBuckets).toEqual({ d0: 1, d1: 1, d2_3: 1, d4p: 1 });
    expect(r?.lateDaysSum).toBe(0 + 1 + 3 + 4);
    expect(r).toMatchObject({ gradesCount: 5, unplannedGrades: 1 });
    // yozilgan kunlar: 07 (2 ta: 07:00Z va lessonNo 0), 08 (20:00Z), 10, 11
    expect((await rowOn(t1, WED))?.writeActions).toBe(2);
    expect((await rowOn(t1, THU))?.writeActions).toBe(1);
    expect((await rowOn(t1, '2026-10-10'))?.writeActions).toBe(1);
    expect((await rowOn(t1, '2026-10-11'))?.writeActions).toBe(1);
  });

  it('jadvalsiz o`qituvchi: qator yoziladi, noTimetable=true', async () => {
    await addGrades(grade({ student: 0, teacher: t3, lessonNo: 0 }));
    await compute();
    const r = await rowOn(t3, WED);
    expect(r).toMatchObject({ noTimetable: true, planned: 0, gradesCount: 1, unplannedGrades: 1 });
    expect((await rowOn(t1, WED))?.noTimetable).toBe(false);
  });

  it('idempotent: ikki marta hisob bir xil; eskirgan qator o`chadi', async () => {
    await addGrades(grade({ student: 0, teacher: t1, lessonNo: 1 }));
    await compute();
    const strip = (rows: Awaited<ReturnType<typeof rowsOf>>) =>
      rows.map(({ _id, computedAt, ...rest }) => (void _id, void computedAt, rest));
    const a = strip(await rowsOf(t1));
    const total = await TeacherActivityDaily.countDocuments();
    await compute();
    expect(strip(await rowsOf(t1))).toEqual(a);
    expect(await TeacherActivityDaily.countDocuments()).toBe(total);
    // dars keyin bekor qilinsa t2 ning o'sha kuni qatori yo'qoladi
    await LessonOverride.create({
      schoolId: school.id,
      classId: c8.id,
      date: WED,
      lessonNo: 3,
      type: 'cancel',
      targetTeacherId: t2.id,
      targetSubjectId: eng.id,
    });
    expect(await rowOn(t2, WED)).not.toBeNull();
    const r = await compute();
    expect(r.removed).toBe(1);
    expect(await rowOn(t2, WED)).toBeNull();
  });

  it('job: har faol maktab hisoblanadi, bitta maktab xatosi boshqasini to`xtatmaydi, run yoziladi', async () => {
    await addGrades(grade({ student: 0, teacher: t1, lessonNo: 1 }));
    clock.set(() => new Date('2026-10-12T07:00:00Z'));
    const r = await runTeacherActivity({ from: FROM, to: '2026-10-11' });
    expect(r.schools).toBe(2);
    expect(r.errors).toEqual([]);
    const run = await TeacherActivityRun.findOne().lean();
    expect(run?.finishedAt).toBeTruthy();
    expect(run?.schools).toBe(2);
    expect((await rowOn(t1, WED))?.graded).toBe(1);
  });
});

describe('API va ruxsat (A2)', () => {
  const get = (token: string, path: string, schoolId?: string) => {
    const r = request(app).get(`/api/v1/teacher-activity${path}`).set(bearer(token));
    return schoolId ? r.set('X-School-Id', schoolId) : r;
  };
  const q = `from=${FROM}&to=${TO}`;

  beforeEach(async () => {
    await addGrades(
      grade({ student: 0, teacher: t1, lessonNo: 1 }),
      grade({ student: 0, teacher: t1, lessonNo: 0, date: '2026-10-12', createdAt: NOW }),
    );
    await compute();
    await recomputeSchool(school.id, '2026-10-12', '2026-10-12');
  });

  it('o`qituvchilar yig`masi: foizlar, lowData, sinf/fan filtri', async () => {
    const r = await get(tokAdmin, `/teachers?${q}`);
    expect(r.status).toBe(200);
    const t = r.body.data.teachers.find((x: { teacherId: string }) => x.teacherId === t1.id);
    expect(t).toMatchObject({ planned: 2, graded: 1, gradedPct: 50, noTimetable: false });
    expect(t.lowData).toBe(true); // 2 < 4
    const t3row = r.body.data.teachers.find((x: { teacherId: string }) => x.teacherId === t3.id);
    expect(t3row).toMatchObject({ planned: 0, gradedPct: null });
    expect(
      r.body.data.teachers.some((x: { teacherId: string }) => x.teacherId === outsider.id),
    ).toBe(false);
    const f = await get(tokAdmin, `/teachers?${q}&subjectId=${eng.id}`);
    expect(f.body.data.teachers.map((x: { teacherId: string }) => x.teacherId)).toEqual([t2.id]);
  });

  it('o`qituvchi tafsiloti: hafta trendi, sinf x fan, pending kunlar yig`maga kirmaydi', async () => {
    const r = await get(tokAdmin, `/teachers/${t1.id}?from=${FROM}&to=2026-10-14`);
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d.weeks[0]).toMatchObject({ weekStart: FROM, planned: 2, graded: 1, gradedPct: 50 });
    expect(d.classSubjects[0]).toMatchObject({
      className: '8-A',
      subjectName: 'Matematika',
      planned: 2,
    });
    const pending = d.days.find((x: { date: string }) => x.date === '2026-10-12');
    expect(pending.pending).toBe(true);
    expect(d.summary.pendingDays).toBe(1);
    expect(d.summary.gradesCount).toBe(1); // 10-12 dagi baho (pending) yig'maga kirmaydi
    expect(d.lateness.buckets.d0).toBe(1);
  });

  it('izolyatsiya: ruxsatsiz admin 403, o`qituvchi 403, boshqa maktab o`qituvchisi 404', async () => {
    expect((await get(tokNoPerm, `/teachers?${q}`)).status).toBe(403);
    expect((await get(tokT1, `/teachers?${q}`)).status).toBe(403);
    expect((await get(tokT1, `/teachers/${t1.id}?${q}`)).status).toBe(403);
    expect((await get(tokAdmin2, `/teachers/${t1.id}?${q}`)).status).toBe(404);
    expect((await get(tokAdmin, `/teachers/${outsider.id}?${q}`)).status).toBe(404);
    expect((await get(tokAdmin, `/teachers/${adminUser.id}?${q}`)).status).toBe(404); // o'qituvchi emas
    expect((await get(tokRoot, `/teachers?${q}`)).status).toBe(400); // X-School-Id yo'q
    expect((await get(tokRoot, `/teachers?${q}`, school.id)).status).toBe(200);
    // admin2 o'z maktabida t1 ni ko'rmaydi
    const own = await get(tokAdmin2, `/teachers?${q}`);
    expect(own.body.data.teachers.map((x: { teacherId: string }) => x.teacherId)).toEqual([
      outsider.id,
    ]);
  });

  it('davr cheklovi va format', async () => {
    expect((await get(tokAdmin, '/teachers?from=2026-01-01&to=2027-06-01')).status).toBe(400);
    expect((await get(tokAdmin, '/teachers?from=2026-13-01&to=2026-10-01')).status).toBe(400);
    expect((await get(tokAdmin, '/teachers?from=2026-10-10&to=2026-10-01')).status).toBe(400);
    expect((await get(tokAdmin, '/teachers?from=2025-10-07&to=2026-10-07')).status).toBe(200); // 366 kun
  });

  it('/me: o`qituvchi faqat o`zini ko`radi; boshqa rollar kirmaydi', async () => {
    const r = await get(tokT1, `/me?${q}`);
    expect(r.status).toBe(200);
    expect(r.body.data.teacher.id).toBe(t1.id);
    expect(JSON.stringify(r.body.data)).not.toContain(t2.id);
    expect(r.body.data.teachers).toBeUndefined();
    const r2 = await get(tokT2, `/me?${q}`);
    expect(r2.body.data.teacher.id).toBe(t2.id);
    expect((await get(tokAdmin, `/me?${q}`)).status).toBe(403);
  });

  it('network: faqat superadmin, tenantsiz', async () => {
    expect((await get(tokAdmin, `/network?${q}`)).status).toBe(403);
    expect((await get(tokT1, `/network?${q}`)).status).toBe(403);
    const r = await get(tokRoot, `/network?${q}`);
    expect(r.status).toBe(200);
    expect(r.body.data.schools).toHaveLength(2);
    const a = r.body.data.schools.find((s: { schoolId: string }) => s.schoolId === school.id);
    expect(a).toMatchObject({ planned: 4, graded: 1, gradedPct: 25, teachersWithData: 2 });
    const b = r.body.data.schools.find((s: { schoolId: string }) => s.schoolId === school2.id);
    expect(b).toMatchObject({ planned: 0, graded: 0, gradedPct: null });
  });

  it('eksport xlsx: fayl qaytadi va audit yoziladi', async () => {
    const r = await get(tokAdmin, `/teachers/export.xlsx?${q}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toContain('spreadsheetml');
    expect((r.body as Buffer).subarray(0, 2).toString()).toBe('PK');
    const log = await AuditLog.findOne({ action: 'reports.export', entityId: 'teacher_activity' });
    expect(log).toBeTruthy();
    expect((await get(tokNoPerm, `/teachers/export.xlsx?${q}`)).status).toBe(403);
  });
});

describe('kalendar va ta`til CRUD (A0)', () => {
  const api = (
    method: 'post' | 'patch' | 'delete' | 'get',
    token: string,
    path: string,
    schoolId?: string,
  ) => {
    const r = request(app)[method](`/api/v1/teacher-activity${path}`).set(bearer(token));
    return schoolId ? r.set('X-School-Id', schoolId) : r;
  };
  const body = { from: '2026-11-04', to: '2026-11-05', kind: 'holiday', title: 'Bayram' };

  it('global yozuvni faqat superadmin yozadi; maktab yozuvini admin yoki superadmin', async () => {
    expect(
      (await api('post', tokAdmin, '/calendar').send({ ...body, scope: 'global' })).status,
    ).toBe(403);
    const g = await api('post', tokRoot, '/calendar').send({ ...body, scope: 'global' });
    expect(g.status).toBe(201);
    expect(g.body.data).toMatchObject({ scope: 'global', schoolId: null });
    const s = await api('post', tokAdmin, '/calendar').send({ ...body, title: 'Maktab kuni' });
    expect(s.status).toBe(201);
    expect(s.body.data).toMatchObject({ scope: 'school', schoolId: school.id });
    expect((await api('post', tokNoPerm, '/calendar').send(body)).status).toBe(403);
    expect((await api('post', tokT1, '/calendar').send(body)).status).toBe(403);
    // superadmin X-School-Id siz maktab yozuvini qo'sha olmaydi
    expect((await api('post', tokRoot, '/calendar').send(body)).status).toBe(400);
    // ro'yxat: admin global + o'z maktabini ko'radi, boshqa maktabniki ko'rinmaydi
    await api('post', tokAdmin2, '/calendar').send({ ...body, title: 'Boshqa maktab' });
    const list = await api('get', tokAdmin, '/calendar');
    expect(list.body.data.map((x: { title: string }) => x.title).sort()).toEqual([
      'Bayram',
      'Maktab kuni',
    ]);
    // admin global yozuvni o'zgartira/o'chira olmaydi; boshqa maktab yozuviga 404
    expect((await api('delete', tokAdmin, `/calendar/${g.body.data.id}`)).status).toBe(403);
    expect(
      (await api('patch', tokAdmin2, `/calendar/${s.body.data.id}`).send({ title: 'x' })).status,
    ).toBe(404);
    const up = await api('patch', tokAdmin, `/calendar/${s.body.data.id}`).send({
      to: '2026-11-06',
    });
    expect(up.status).toBe(200);
    expect(up.body.data.to).toBe('2026-11-06');
    expect((await api('delete', tokAdmin, `/calendar/${s.body.data.id}`)).status).toBe(200);
    expect((await api('delete', tokRoot, `/calendar/${g.body.data.id}`)).status).toBe(200);
    const actions = (await AuditLog.find({ action: /^teacher_activity\./ }).lean()).map(
      (a) => a.action,
    );
    expect(actions).toEqual(
      expect.arrayContaining([
        'teacher_activity.calendar_created',
        'teacher_activity.calendar_updated',
        'teacher_activity.calendar_deleted',
      ]),
    );
  });

  it('validatsiya: from > to, noto`g`ri sana, sarlavhasiz', async () => {
    expect(
      (await api('post', tokAdmin, '/calendar').send({ ...body, from: '2026-11-09' })).status,
    ).toBe(400);
    expect(
      (await api('post', tokAdmin, '/calendar').send({ ...body, to: '2026-02-30' })).status,
    ).toBe(400);
    expect((await api('post', tokAdmin, '/calendar').send({ ...body, title: '' })).status).toBe(
      400,
    );
  });

  it('ta`tillar: o`qituvchi shu maktabdan bo`lishi shart; reason <= 200; boshqa maktab 404', async () => {
    const lv = { teacherId: t1.id, from: WED, to: WED, reason: 'Kasal' };
    const c = await api('post', tokAdmin, '/leaves').send(lv);
    expect(c.status).toBe(201);
    expect(c.body.data).toMatchObject({ teacherId: t1.id, teacherName: 'Test tone' });
    expect(
      (await api('post', tokAdmin, '/leaves').send({ ...lv, teacherId: outsider.id })).status,
    ).toBe(404);
    expect(
      (await api('post', tokAdmin, '/leaves').send({ ...lv, reason: 'x'.repeat(201) })).status,
    ).toBe(400);
    expect((await api('post', tokNoPerm, '/leaves').send(lv)).status).toBe(403);
    expect((await api('post', tokT1, '/leaves').send(lv)).status).toBe(403);
    expect((await api('get', tokAdmin2, '/leaves')).body.data).toEqual([]);
    expect(
      (await api('patch', tokAdmin2, `/leaves/${c.body.data.id}`).send({ reason: 'x' })).status,
    ).toBe(404);
    expect((await api('get', tokRoot, '/leaves')).status).toBe(400);
    expect((await api('get', tokRoot, '/leaves', school.id)).body.data).toHaveLength(1);
    // ta'til hisobga ta'sir qiladi
    await compute();
    expect(await rowOn(t1, WED)).toMatchObject({ excluded: 'leave', planned: 0 });
    expect((await api('delete', tokAdmin, `/leaves/${c.body.data.id}`)).status).toBe(200);
    expect((await api('get', tokAdmin, '/leaves')).body.data).toEqual([]);
    expect(await AuditLog.countDocuments({ action: /^teacher_activity\.leave_/ })).toBe(2);
  });
});
