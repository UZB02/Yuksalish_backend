import { describe, expect, it } from 'vitest';
import { AcademicYear } from '../src/models/AcademicYear';
import { ClassModel } from '../src/models/Class';
import { RatingResult } from '../src/models/RatingResult';
import { Student } from '../src/models/Student';
import { SubjectGrade, useTestDb } from './helpers';
import { buildWorld, TODAY, TOMORROW, type World } from './helpers/parent-world';
import { getAs } from './helpers/parent-routes';

useTestDb();

const get = (w: World, path: string, who: 'p1' | 'p2' | 'p3' = 'p1') =>
  getAs(w.tokens[who], `/api/v1/parent${path}`);
const kid = (w: World) => `/children/${w.l11.id}`;

describe('parent-read: bosh sahifa va farzandlar', () => {
  it('/children: faqat o`z farzandlari, rasm bor-yo`qligi', async () => {
    const w = await buildWorld();
    const res = await get(w, '/children');
    expect(res.status).toBe(200);
    const kids = res.body.data.children as Record<string, unknown>[];
    expect(kids).toHaveLength(2);
    const aziz = kids.find((k) => k.fullName === 'Karimov Aziz');
    expect(aziz).toEqual({
      linkId: w.l11.id,
      fullName: 'Karimov Aziz',
      className: '5-A',
      schoolName: 'Maktab pwa',
      relation: 'mother',
      hasPhoto: true,
    });
    expect(kids.find((k) => k.fullName === 'Karimov Botir')?.hasPhoto).toBe(false);
  });

  it('/summary: bugun, o`rtacha, oylik davomat, reyting, ertangi bekor', async () => {
    const w = await buildWorld();
    const res = await get(w, `${kid(w)}/summary`);
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.date).toBe(TODAY);
    expect(d.child.fullName).toBe('Karimov Aziz');
    expect(d.grades.today).toEqual([
      { subjectId: w.phys.id, subject: 'Fizika', value: 5, lessonNo: 0 },
    ]);
    expect(d.grades.current).toMatchObject({ average: 4.67, count: 3 });
    expect(d.grades.current.period.label).toBe('2-chorak');
    expect(d.attendance.today).toMatchObject({
      recorded: true,
      status: 'late',
      lessons: 1,
      attended: 1,
      late: 1,
      absent: 0,
    });
    expect(d.attendance.month).toMatchObject({ month: '2026-11', rate: 66.67 });
    expect(d.attendance.week).toEqual({
      from: '2026-11-16',
      to: '2026-11-21',
      days: [
        { date: '2026-11-17', status: 'partial' },
        { date: TODAY, status: 'late' },
      ],
    });
    expect(d.attendance.month.counts).toMatchObject({
      present: 1,
      late: 1,
      absent_unexcused: 1,
      total: 3,
    });
    expect(d.conduct.today).toEqual([
      { date: TODAY, typeName: 'Faol', kind: 'positive', color: '#16A34A', value: 90 },
    ]);
    expect(d.rating).toMatchObject({ rated: true, classRank: 1, classTotal: 2 });
    expect(d.tomorrow.date).toBe(TOMORROW);
    expect(d.tomorrow.changes).toHaveLength(1);
    expect(d.tomorrow.changes[0]).toMatchObject({
      lessonNo: 1,
      subject: 'Matematika',
      change: 'cancel',
      cancelled: true,
    });
  });

  it('/summary: o`chiq bo`lim javobdan butunlay olib tashlanadi', async () => {
    const w = await buildWorld();
    await w.setParents(w.schoolA.id, {
      showGrades: false,
      showAttendance: false,
      showConduct: false,
      showRating: false,
      showTimetable: false,
    });
    const d = (await get(w, `${kid(w)}/summary`)).body.data;
    expect(Object.keys(d).sort()).toEqual(['child', 'date']);
  });
});

describe('parent-read: baholar', () => {
  it('fanlar bo`yicha o`rtacha va soni; davr: year / chorak / oy', async () => {
    const w = await buildWorld();
    const d = (await get(w, `${kid(w)}/grades`)).body.data;
    expect(d.average).toBe(4.67);
    expect(d.count).toBe(3);
    expect(d.subjects).toEqual([
      expect.objectContaining({ subjectId: w.phys.id, name: 'Fizika', average: 5, count: 1 }),
      expect.objectContaining({ subjectId: w.math.id, name: 'Matematika', average: 4.5, count: 2 }),
    ]);
    expect(d.options.map((o: { key: string }) => o.key)).toEqual(['year', 'p1', 'p2']);
    expect((await get(w, `${kid(w)}/grades?period=p1`)).body.data.count).toBe(0);
    expect((await get(w, `${kid(w)}/grades?period=p2`)).body.data.count).toBe(3);
    expect((await get(w, `${kid(w)}/grades?period=month:2026-11`)).body.data.count).toBe(3);
    expect((await get(w, `${kid(w)}/grades?period=month:2026-10`)).body.data.count).toBe(0);
    expect((await get(w, `${kid(w)}/grades?period=p9`)).status).toBe(404);
    expect((await get(w, `${kid(w)}/grades?period=bad`)).status).toBe(400);
  });

  it('taqsimot, so`nggi 4 baho, oldingi davr o`rtachasi (faqat o`z bahosi)', async () => {
    const w = await buildWorld();
    const d = (await get(w, `${kid(w)}/grades`)).body.data;
    // a3 ning 2/2/3 baholari kirmaydi
    expect(d.distribution).toEqual({ '2': 0, '3': 0, '4': 1, '5': 2 });
    expect(d.subjects.map((s: { recent: number[] }) => s.recent)).toEqual([[5], [5, 4]]);
    expect(d.previous).toBeNull();

    const tpl = await SubjectGrade.findOne({ studentId: w.a1.id, subjectId: w.math.id }).lean();
    const extra = (date: string, value: number) =>
      SubjectGrade.create({
        schoolId: tpl!.schoolId,
        studentId: tpl!.studentId,
        classId: tpl!.classId,
        subjectId: tpl!.subjectId,
        teacherId: tpl!.teacherId,
        academicYearId: tpl!.academicYearId,
        value,
        date,
        lessonNo: 0,
      });
    await extra('2026-10-10', 3);
    await extra('2026-11-02', 2);
    await extra('2026-11-03', 3);
    await extra('2026-11-19', 4);
    const p2 = (await get(w, `${kid(w)}/grades?period=p2`)).body.data;
    // sana tartibida so'nggi 4 ta: 11-03=3, 11-16=5, 11-17=4, 11-19=4
    expect(p2.subjects[1].recent).toEqual([3, 5, 4, 4]);
    expect(p2.previous).toEqual({ type: 'quarter', key: 'p1', label: '1-chorak', average: 3 });
    expect((await get(w, `${kid(w)}/grades?period=p1`)).body.data.previous).toBeNull();
    const m = (await get(w, `${kid(w)}/grades?period=month:2026-11`)).body.data;
    expect(m.previous).toMatchObject({ type: 'month', key: 'month:2026-10', average: 3 });
  });

  it('fan ro`yxati: baholar, taqsimot, o`qituvchi ismi; izoh faqat showComments bilan', async () => {
    const w = await buildWorld();
    const d = (await get(w, `${kid(w)}/grades/${w.math.id}`)).body.data;
    expect(d.subject).toEqual({ id: w.math.id, name: 'Matematika' });
    expect(d.grades).toEqual([
      { date: '2026-11-16', value: 5, lessonNo: 0 },
      { date: '2026-11-17', value: 4, lessonNo: 0 },
    ]);
    expect(d.distribution).toEqual({ '2': 0, '3': 0, '4': 1, '5': 1 });
    expect(d.teacherNames).toEqual(['Test pw_teacher']);
    await w.setParents(w.schoolA.id, { showComments: true });
    const withC = (await get(w, `${kid(w)}/grades/${w.math.id}`)).body.data;
    expect(withC.grades[0].comment).toBe('COMMENT-SECRET');
  });

  it('begona fan id / yaroqsiz id -> 404', async () => {
    const w = await buildWorld();
    expect((await get(w, `${kid(w)}/grades/${'0'.repeat(24)}`)).status).toBe(404);
    expect((await get(w, `${kid(w)}/grades/zzz`)).status).toBe(404);
  });
});

describe('parent-read: davomat va xulq', () => {
  it('oy: kunlik holat (qisman/kechikish), sanoq, foiz', async () => {
    const w = await buildWorld();
    const d = (await get(w, `${kid(w)}/attendance?month=2026-11`)).body.data;
    expect(d.days).toEqual([
      { date: '2026-11-17', status: 'partial', category: 'absent_unexcused', lessons: 2 },
      { date: TODAY, status: 'late', category: 'late', lessons: 1 },
    ]);
    expect(d.counts).toEqual({
      present: 1,
      late: 1,
      absent_excused: 0,
      absent_unexcused: 1,
      total: 3,
    });
    expect(d.rate).toBe(66.67);
    // oy berilmasa joriy oy
    expect((await get(w, `${kid(w)}/attendance`)).body.data.counts.total).toBe(3);
  });

  it('kun: darslar bo`yicha (fan, holat nomi/rangi, kechikish); note chiqmaydi', async () => {
    const w = await buildWorld();
    const d = (await get(w, `${kid(w)}/attendance/2026-11-17`)).body.data;
    expect(d.status).toBe('partial');
    expect(d.lessons).toEqual([
      expect.objectContaining({
        lessonNo: 1,
        subject: 'Matematika',
        statusName: 'Keldi',
        category: 'present',
        minutesLate: null,
      }),
      expect.objectContaining({ lessonNo: 2, statusName: "Yo'q", category: 'absent_unexcused' }),
    ]);
    const t = (await get(w, `${kid(w)}/attendance/${TODAY}`)).body.data;
    expect(t.lessons[0]).toMatchObject({
      statusName: 'Kechikdi',
      minutesLate: 10,
      color: '#16A34A',
    });
    expect(JSON.stringify(t)).not.toContain('ADMIN-NOTE-SECRET');
    // yozuvsiz kun
    expect((await get(w, `${kid(w)}/attendance/2026-11-10`)).body.data).toEqual({
      date: '2026-11-10',
      status: null,
      lessons: [],
    });
  });

  it('oy/sana noto`g`ri yoki o`quv yilidan tashqarida', async () => {
    const w = await buildWorld();
    expect((await get(w, `${kid(w)}/attendance?month=2026-13`)).status).toBe(400);
    expect((await get(w, `${kid(w)}/attendance/2026-13-40`)).status).toBe(400);
    expect((await get(w, `${kid(w)}/attendance?month=2025-05`)).status).toBe(404);
    expect((await get(w, `${kid(w)}/attendance/2025-05-05`)).status).toBe(404);
  });

  it('xulq: oylik ball; izoh va o`qituvchi faqat sozlama bilan', async () => {
    const w = await buildWorld();
    const d = (await get(w, `${kid(w)}/conduct?month=2026-11`)).body.data;
    expect(d.monthScore).toBe(85);
    expect(d.records).toEqual([
      { date: '2026-11-16', typeName: 'Faol', kind: 'positive', color: '#16A34A', value: 80 },
      { date: TODAY, typeName: 'Faol', kind: 'positive', color: '#16A34A', value: 90 },
    ]);
    await w.setParents(w.schoolA.id, { showComments: true, showConductTeacher: true });
    const on = (await get(w, `${kid(w)}/conduct?month=2026-11`)).body.data.records[0];
    expect(on.comment).toBe('COMMENT-SECRET');
    expect(on.teacherName).toBe('Test pw_teacher');
  });
});

describe('parent-read: dars jadvali, sinf rahbari, rasm', () => {
  it('kun va hafta; almashtirish/bekor belgisi; xona chiqmaydi', async () => {
    const w = await buildWorld();
    const day = (await get(w, `${kid(w)}/timetable`)).body.data;
    expect(day.date).toBe(TODAY);
    expect(day.lessons.map((l: { subject: string }) => l.subject)).toEqual([
      'Matematika',
      'Fizika',
    ]);
    expect(day.lessons[0]).toMatchObject({
      teacherName: 'Test pw_teacher',
      change: null,
      cancelled: false,
    });
    const tom = (await get(w, `${kid(w)}/timetable?date=${TOMORROW}`)).body.data;
    expect(tom.lessons[0]).toMatchObject({ change: 'cancel', cancelled: true });
    const week = (await get(w, `${kid(w)}/timetable?week=${TODAY}`)).body.data;
    expect(week.from).toBe('2026-11-16');
    expect(week.days).toHaveLength(7);
    expect(week.days[2].lessons).toHaveLength(2);
    expect(week.days[3].lessons[0].cancelled).toBe(true);
    expect(JSON.stringify(week)).not.toMatch(/ROOM-SECRET|ICHKI-SABAB|room|reason/);
  });

  it('sinf rahbari: ism, fan, rasm; telefon faqat showHomeroomPhone bilan', async () => {
    const w = await buildWorld();
    const d = (await get(w, `${kid(w)}/homeroom`)).body.data.homeroom;
    expect(d).toEqual({
      fullName: 'Test pw_teacher',
      subjects: ['Matematika'],
      hasPhoto: true,
      contactPhone: '+998901112233',
    });
    await w.setParents(w.schoolA.id, { showHomeroomPhone: false, showPhoto: false });
    const off = (await get(w, `${kid(w)}/homeroom`)).body.data.homeroom;
    expect(off).toEqual({ fullName: 'Test pw_teacher', subjects: ['Matematika'], hasPhoto: false });
  });

  it('rasm baytlari: farzand va sinf rahbari, ETag/304, rasmsiz farzand 404', async () => {
    const w = await buildWorld();
    const res = await get(w, `${kid(w)}/photo`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/webp');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(Buffer.from(res.body).toString()).toBe('PHOTO-BYTES');
    const again = await getAs(w.tokens.p1, `/api/v1/parent${kid(w)}/photo`).set(
      'If-None-Match',
      '"hash-a1"',
    );
    expect(again.status).toBe(304);
    const hr = await get(w, `${kid(w)}/homeroom/photo`);
    expect(Buffer.from(hr.body).toString()).toBe('TEACHER-BYTES');
    expect((await get(w, `/children/${w.l12.id}/photo`)).status).toBe(404);
  });
});

describe('parent-read: imtihonlar (resultsMode)', () => {
  it('score: ball, foiz, to`g`ri/noto`g`ri, vaqt; faqat shu o`quvchining urinishlari', async () => {
    const w = await buildWorld();
    const list = (await get(w, `${kid(w)}/exams`)).body.data.items;
    expect(list).toHaveLength(3);
    const sc = list.find((i: { title: string }) => i.title === 'Quiz-score');
    expect(sc).toMatchObject({
      resultStatus: 'available',
      earned: 3,
      max: 4,
      percent: 75,
      passed: true,
      essayPending: 0,
    });
    const det = (await get(w, `${kid(w)}/exams/${w.exams.score.a1Attempt.id}`)).body.data;
    expect(det).toMatchObject({
      questions: 4,
      correct: 3,
      wrong: 1,
      spentSeconds: 1200,
      percent: 75,
    });
    // javoblar va sinf o'rtachasi yo'q
    expect(Object.keys(det)).not.toEqual(
      expect.arrayContaining(['review', 'answers', 'average', 'classAverage']),
    );
  });

  it('never / after_publish (e`lon qilinmagan): ball yo`q; e`lon qilingach ko`rinadi', async () => {
    const w = await buildWorld();
    const list = (await get(w, `${kid(w)}/exams`)).body.data.items;
    for (const t of ['Quiz-never', 'Quiz-after']) {
      const it = list.find((i: { title: string }) => i.title === t);
      expect(it.resultStatus).toBe('unpublished');
      expect(it).not.toHaveProperty('earned');
      expect(it).not.toHaveProperty('percent');
    }
    const det = (await get(w, `${kid(w)}/exams/${w.exams.never.a1Attempt.id}`)).body.data;
    expect(det.resultStatus).toBe('unpublished');
    expect(det).not.toHaveProperty('earned');

    await w.exams.after.session.updateOne({ resultsPublished: true });
    const after = (await get(w, `${kid(w)}/exams/${w.exams.after.a1Attempt.id}`)).body.data;
    expect(after).toMatchObject({ resultStatus: 'available', earned: 3, max: 4 });
    // 'never' e'lon bayrog'iga qaramaydi
    await w.exams.never.session.updateOne({ resultsPublished: true });
    expect(
      (await get(w, `${kid(w)}/exams/${w.exams.never.a1Attempt.id}`)).body.data.resultStatus,
    ).toBe('unpublished');
  });

  it('boshqa o`quvchi urinishi (aka-uka emas, sinfdosh) -> 404; yopilmagan imtihon ko`rinmaydi', async () => {
    const w = await buildWorld();
    expect((await get(w, `${kid(w)}/exams/${w.exams.score.a3Attempt.id}`)).status).toBe(404);
    expect((await get(w, `${kid(w)}/exams/zzz`)).status).toBe(404);
    // p2 (a3) o'z urinishini ko'radi, a1 nikini yo'q
    expect(
      (await get(w, `/children/${w.l2.id}/exams/${w.exams.score.a3Attempt.id}`, 'p2')).status,
    ).toBe(200);
    expect(
      (await get(w, `/children/${w.l2.id}/exams/${w.exams.score.a1Attempt.id}`, 'p2')).status,
    ).toBe(404);
    await w.exams.score.session.updateOne({ status: 'open' });
    const list = (await get(w, `${kid(w)}/exams`)).body.data.items;
    expect(list.map((i: { title: string }) => i.title)).not.toContain('Quiz-score');
  });

  it('urinish boshqa o`quvchi kalitiga ko`chirilsa (participantKey mos emas) -> 404', async () => {
    const w = await buildWorld();
    // a3 urinishini a1 ishtirokchi kaliti bilan chalkashtirish: a1 urinishining kalitini o'zgartirish
    await w.exams.score.a1Attempt.updateOne({ participantKey: 'boshqa-kalit' });
    expect((await get(w, `${kid(w)}/exams/${w.exams.score.a1Attempt.id}`)).status).toBe(404);
  });
});

describe('parent-read: reyting', () => {
  it('o`rin, jami, ball; boshqa o`quvchi ismi yo`q; oxirgi davrlar faqat o`zining o`rni', async () => {
    const w = await buildWorld();
    await RatingResult.create({
      schoolId: w.schoolA.id,
      periodType: 'week',
      periodKey: 'week:2026-11-09',
      from: '2026-11-09',
      to: '2026-11-15',
      periodTo: '2026-11-15',
      label: '9-15 noyabr',
      announcedAt: new Date('2026-11-16T10:00:00Z'),
      settings: {},
      studentsCount: 2,
      students: [
        { studentId: w.a3.id, fullName: 'Saidov Sardor', classId: w.clsA.id, score: 90, rank: 1 },
        { studentId: w.a1.id, fullName: 'Karimov Aziz', classId: w.clsA.id, score: 70, rank: 2 },
      ],
    });
    const res = await get(w, `${kid(w)}/rating`);
    const d = res.body.data;
    expect(d).toMatchObject({
      rated: true,
      schoolRank: 1,
      classRank: 1,
      schoolTotal: 2,
      classTotal: 2,
    });
    expect(d.history).toEqual([
      expect.objectContaining({ label: '9-15 noyabr', rank: 2, score: 70, total: 2 }),
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(/Saidov|Sardor/);
    // a2 reytingga kirmagan
    const b = (await get(w, `/children/${w.l12.id}/rating`)).body.data;
    expect(b).toMatchObject({ rated: false, schoolRank: null, classRank: null, history: [] });
  });
});

describe('parent-read: davrlar, o`tgan yillar, ketgan sana', () => {
  async function pastYear(w: World) {
    const past = await AcademicYear.create({
      schoolId: w.schoolA.id,
      name: '2025-2026',
      isActive: false,
      startDate: new Date('2025-09-01'),
      endDate: new Date('2026-06-01'),
    });
    const oldCls = await ClassModel.create({
      schoolId: w.schoolA.id,
      academicYearId: past.id,
      name: '4-A',
      grade: 4,
    });
    await Student.updateOne(
      { _id: w.a1.id },
      {
        $push: {
          classHistory: {
            classId: oldCls.id,
            from: new Date('2025-09-01'),
            to: new Date('2026-06-01'),
          },
        },
      },
    );
    await SubjectGrade.create({
      schoolId: w.schoolA.id,
      studentId: w.a1.id,
      classId: oldCls.id,
      subjectId: w.math.id,
      teacherId: w.teacher.id,
      academicYearId: past.id,
      value: 3,
      date: '2025-10-10',
    });
    return past;
  }

  it('o`tgan yil faqat showPastYears bilan; begona yil id -> 404', async () => {
    const w = await buildWorld();
    const past = await pastYear(w);
    expect((await get(w, `${kid(w)}/grades?yearId=${past.id}`)).status).toBe(404);
    expect((await get(w, `${kid(w)}/attendance?month=2025-10`)).status).toBe(404);
    await w.setParents(w.schoolA.id, { showPastYears: true });
    const d = (await get(w, `${kid(w)}/grades?yearId=${past.id}`)).body.data;
    expect(d.count).toBe(1);
    expect(d.years.map((y: { name: string }) => y.name).sort()).toEqual(['2025-2026', '2026-2027']);
    expect((await get(w, `${kid(w)}/attendance?month=2025-10`)).status).toBe(200);
    // aka-uka (a2) o'qimagan yil -> 404 (yil ro'yxati o'quvchi sinf tarixidan)
    expect((await get(w, `/children/${w.l12.id}/grades?yearId=${past.id}`)).status).toBe(404);
    // boshqa maktab yili
    const otherYear = await AcademicYear.findOne({ schoolId: w.schoolB.id });
    expect((await get(w, `${kid(w)}/grades?yearId=${otherYear!.id}`)).status).toBe(404);
  });

  it('afterLeave=keep: ma`lumot ketgan sanagacha kesiladi', async () => {
    const w = await buildWorld();
    await w.setParents(w.schoolA.id, { afterLeave: 'keep' });
    await Student.collection.updateOne(
      { _id: w.a1._id },
      { $set: { status: 'transferred', updatedAt: new Date('2026-11-17T10:00:00Z') } },
    );
    const g = (await get(w, `${kid(w)}/grades`)).body.data;
    expect(g.count).toBe(2); // 11-18 dagi baho ketgandan keyin
    expect((await get(w, `${kid(w)}/attendance/${TODAY}`)).status).toBe(404);
    expect((await get(w, `${kid(w)}/attendance/2026-11-17`)).status).toBe(200);
    const s = (await get(w, `${kid(w)}/summary`)).body.data;
    expect(s.date).toBe('2026-11-17');
    expect(s.tomorrow).toBeUndefined();
    expect(s.attendance.today.status).toBe('partial');
  });
});
