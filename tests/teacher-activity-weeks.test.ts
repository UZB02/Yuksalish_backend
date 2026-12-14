import mongoose from 'mongoose';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { TeacherActivityDaily } from '../src/models/TeacherActivityDaily';
import { clock } from '../src/utils/clock';
import { app, bearer, login, makeSchool, makeSubject, makeUser, useTestDb } from './helpers';

useTestDb();

type Doc = { id: string; _id: mongoose.Types.ObjectId };
const NOW = '2026-10-14T07:00:00Z'; // chorshanba; backdate 3 -> pendingFrom 2026-10-11
let school: Doc, school2: Doc;
let math: Doc, eng: Doc, phys: Doc, chem: Doc;
let t1: Doc, t2: Doc, tOff: Doc, tOther: Doc;
let tokAdmin: string, tokNoPerm: string, tokT1: string, tokRoot: string, tokAdmin2: string;
const classA = new mongoose.Types.ObjectId();
const classB = new mongoose.Types.ObjectId();

const slot = (subject: Doc, planned: number, graded: number, classId = classA) => ({
  classId,
  subjectId: subject._id,
  planned,
  graded,
  attended: null,
});
const day = (
  teacher: Doc,
  date: string,
  slots: ReturnType<typeof slot>[],
  extra: Record<string, unknown> = {},
  schoolId = school._id,
) =>
  TeacherActivityDaily.collection.insertOne({
    schoolId,
    teacherId: teacher._id,
    date,
    planned: slots.reduce((s, x) => s + x.planned, 0),
    graded: slots.reduce((s, x) => s + x.graded, 0),
    gradedByOthers: 0,
    attended: null,
    attendedByOthers: 0,
    gradesCount: 0,
    lateBuckets: { d0: 0, d1: 0, d2_3: 0, d4p: 0 },
    lateDaysSum: 0,
    unplannedGrades: 0,
    writeActions: 0,
    excluded: null,
    noTimetable: false,
    slots,
    computedAt: new Date(),
    ...extra,
  });

const get = (tok: string, qs = '', asSchool?: string) => {
  const r = request(app).get(`/api/v1/teacher-activity/weeks${qs}`).set(bearer(tok));
  return asSchool ? r.set('X-School-Id', asSchool) : r;
};

beforeEach(async () => {
  clock.set(() => new Date(NOW));
  school = await makeSchool('wa');
  school2 = await makeSchool('wb');
  t1 = await makeUser({ username: 'wone', role: 'teacher', schoolId: school.id });
  t2 = await makeUser({ username: 'wtwo', role: 'teacher', schoolId: school.id });
  tOff = await makeUser({ username: 'woff', role: 'teacher', schoolId: school.id });
  await mongoose.model('User').updateOne({ _id: tOff._id }, { isActive: false });
  tOther = await makeUser({ username: 'wout', role: 'teacher', schoolId: school2.id });
  await makeUser({
    username: 'wadmin',
    role: 'school_admin',
    schoolId: school.id,
    permissions: ['teachers.activity'],
  });
  await makeUser({ username: 'wnoperm', role: 'school_admin', schoolId: school.id });
  await makeUser({
    username: 'wadmin2',
    role: 'school_admin',
    schoolId: school2.id,
    permissions: ['teachers.activity'],
  });
  await makeUser({ username: 'wroot', role: 'superadmin' });
  math = await makeSubject('Matematika');
  eng = await makeSubject('Ingliz tili');
  phys = await makeSubject('Fizika');
  chem = await makeSubject('Kimyo');
  [tokAdmin, tokNoPerm, tokT1, tokRoot, tokAdmin2] = await Promise.all(
    ['wadmin', 'wnoperm', 'wone', 'wroot', 'wadmin2'].map(async (u) => (await login(u)).token),
  );
});

describe('GET /teacher-activity/weeks', () => {
  it('haftalar soni, chegaralari va standart oraliq', async () => {
    const res = await get(tokAdmin).expect(200);
    const w = res.body.data.weeks;
    expect(w).toHaveLength(8);
    // to = kecha (2026-10-13, seshanba) -> oxirgi hafta 10-12
    expect(w[7]).toEqual({ weekStart: '2026-10-12', weekEnd: '2026-10-18', hasPending: true });
    expect(w[0].weekStart).toBe('2026-08-24');
    expect(res.body.data.threshold).toBe(70);
    const r2 = await get(tokAdmin, '?weeks=4&to=2026-10-04').expect(200);
    expect(r2.body.data.weeks.map((x: { weekStart: string }) => x.weekStart)).toEqual([
      '2026-09-07',
      '2026-09-14',
      '2026-09-21',
      '2026-09-28',
    ]);
  });

  it('weeks chegaradan tashqari -> 400', async () => {
    await get(tokAdmin, '?weeks=3').expect(400);
    await get(tokAdmin, '?weeks=27').expect(400);
    await get(tokAdmin, '?weeks=abc').expect(400);
  });

  it('planned=0 -> gradedPct null; foiz va total', async () => {
    await day(t1, '2026-09-29', [slot(math, 4, 3)]);
    await day(t1, '2026-10-01', [slot(math, 4, 4)]);
    await day(t2, '2026-09-30', [slot(math, 0, 0)]);
    const res = await get(tokAdmin, '?weeks=4&to=2026-10-04').expect(200);
    const row = (id: string) => res.body.data.teachers.find((t: { id: string }) => t.id === id);
    const a = row(t1.id);
    expect(a.weeks).toHaveLength(4);
    const wk = a.weeks.find((x: { weekStart: string }) => x.weekStart === '2026-09-28');
    expect(wk).toEqual({
      weekStart: '2026-09-28',
      planned: 8,
      graded: 7,
      gradedPct: 87.5,
      excludedDays: 0,
    });
    expect(a.total).toEqual({ planned: 8, graded: 7, gradedPct: 87.5 });
    const b = row(t2.id);
    expect(b.total).toEqual({ planned: 0, graded: 0, gradedPct: null });
    expect(b.weeks.every((x: { gradedPct: number | null }) => x.gradedPct === null)).toBe(true);
  });

  it('pending kun hisobga kirmaydi, hafta hasPending', async () => {
    await day(t1, '2026-10-06', [slot(math, 2, 2)]);
    await day(t1, '2026-10-12', [slot(math, 5, 0)]); // pending (>= 2026-10-11)
    const res = await get(tokAdmin, '?weeks=4&to=2026-10-13').expect(200);
    const w = res.body.data.weeks;
    expect(w.map((x: { hasPending: boolean }) => x.hasPending)).toEqual([false, false, true, true]);
    const a = res.body.data.teachers.find((t: { id: string }) => t.id === t1.id);
    expect(a.weeks[2].planned).toBe(2);
    expect(a.weeks[3]).toMatchObject({ weekStart: '2026-10-12', planned: 0, gradedPct: null });
    expect(a.total.planned).toBe(2);
  });

  it('excludedDays hisoblanadi', async () => {
    await day(t1, '2026-09-29', [], { excluded: 'holiday' });
    await day(t1, '2026-09-30', [], { excluded: 'leave' });
    await day(t1, '2026-10-01', [slot(math, 1, 1)]);
    const res = await get(tokAdmin, '?weeks=4&to=2026-10-04').expect(200);
    const a = res.body.data.teachers.find((t: { id: string }) => t.id === t1.id);
    expect(a.weeks[3].excludedDays).toBe(2);
  });

  it('fan va sinf filtri; mos kelmagan o`qituvchi chiqmaydi', async () => {
    await day(t1, '2026-09-29', [slot(math, 2, 2, classA), slot(eng, 2, 1, classB)]);
    await day(t2, '2026-09-29', [slot(phys, 3, 3, classA)]);
    const bySubject = await get(tokAdmin, `?weeks=4&to=2026-10-04&subjectId=${eng.id}`).expect(200);
    expect(bySubject.body.data.teachers.map((t: { id: string }) => t.id)).toEqual([t1.id]);
    expect(bySubject.body.data.teachers[0].total).toEqual({
      planned: 2,
      graded: 1,
      gradedPct: 50,
    });
    const byClass = await get(tokAdmin, `?weeks=4&to=2026-10-04&classId=${classA}`).expect(200);
    expect(byClass.body.data.teachers.map((t: { id: string }) => t.id).sort()).toEqual(
      [t1.id, t2.id].sort(),
    );
    const t1row = byClass.body.data.teachers.find((t: { id: string }) => t.id === t1.id);
    expect(t1row.total.planned).toBe(2);
  });

  it('nofaol o`qituvchi standart yashirin; includeInactive=true ko`rsatadi (ma`lumoti bo`lsa)', async () => {
    await day(t1, '2026-09-29', [slot(math, 1, 1)]);
    await day(tOff, '2026-09-29', [slot(math, 1, 1)]);
    const def = await get(tokAdmin, '?weeks=4&to=2026-10-04').expect(200);
    const ids = def.body.data.teachers.map((t: { id: string }) => t.id);
    expect(ids).toContain(t1.id);
    expect(ids).not.toContain(tOff.id);
    const inc = await get(tokAdmin, '?weeks=4&to=2026-10-04&includeInactive=true').expect(200);
    const off = inc.body.data.teachers.find((t: { id: string }) => t.id === tOff.id);
    expect(off.isActive).toBe(false);
  });

  it('subjects: eng ko`p darsli birinchi, ko`pi bilan 3', async () => {
    await day(t1, '2026-09-29', [
      slot(eng, 1, 0),
      slot(math, 5, 0),
      slot(phys, 3, 0),
      slot(chem, 2, 0),
    ]);
    const res = await get(tokAdmin, '?weeks=4&to=2026-10-04').expect(200);
    const a = res.body.data.teachers.find((t: { id: string }) => t.id === t1.id);
    expect(a.subjects).toEqual(['Matematika', 'Fizika', 'Kimyo']);
    const b = res.body.data.teachers.find((t: { id: string }) => t.id === t2.id);
    expect(b.subjects).toEqual([]);
  });

  it('ruxsat va maktab izolyatsiyasi', async () => {
    await day(tOther, '2026-09-29', [slot(math, 1, 1)], {}, school2._id);
    await day(t1, '2026-09-29', [slot(math, 1, 1)]);
    const res = await get(tokAdmin, '?weeks=4&to=2026-10-04').expect(200);
    const ids = res.body.data.teachers.map((t: { id: string }) => t.id);
    expect(ids).not.toContain(tOther.id);
    expect(ids).toContain(t1.id);
    const res2 = await get(tokAdmin2, '?weeks=4&to=2026-10-04').expect(200);
    expect(res2.body.data.teachers.map((t: { id: string }) => t.id)).toEqual([tOther.id]);
    await get(tokNoPerm).expect(403);
    await get(tokT1).expect(403);
    await get(tokRoot, '', school.id).expect(200);
  });

  it('/teachers: subjects qo`shildi; includeInactive standart true (eski xatti-harakat)', async () => {
    await day(t1, '2026-09-29', [slot(math, 2, 1), slot(eng, 1, 1)]);
    await day(tOff, '2026-09-29', [slot(math, 1, 1)]);
    const res = await request(app)
      .get('/api/v1/teacher-activity/teachers?from=2026-09-28&to=2026-10-04')
      .set(bearer(tokAdmin))
      .expect(200);
    const rows = res.body.data.teachers as { teacherId: string; subjects: string[] }[];
    expect(rows.find((t) => t.teacherId === t1.id)?.subjects).toEqual([
      'Matematika',
      'Ingliz tili',
    ]);
    expect(rows.map((t) => t.teacherId)).toContain(tOff.id);
    const no = await request(app)
      .get('/api/v1/teacher-activity/teachers?from=2026-09-28&to=2026-10-04&includeInactive=false')
      .set(bearer(tokAdmin))
      .expect(200);
    expect(no.body.data.teachers.map((t: { teacherId: string }) => t.teacherId)).not.toContain(
      tOff.id,
    );
  });
});
