import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { settingsService } from '../src/modules/settings/settings.service';
import { app, bearer, login, makeSchool, makeUser, useTestDb } from './helpers';

useTestDb();

const DEFAULTS = {
  enabled: false,
  autoLinkByPhone: true,
  showGrades: true,
  showAttendance: true,
  showConduct: true,
  showExams: true,
  showRating: true,
  showTimetable: true,
  showHomeroom: true,
  showComments: false,
  showConductTeacher: false,
  showHomeroomPhone: true,
  showPhoto: true,
  showFinance: false,
  afterLeave: 'close',
  showPastYears: false,
  gradeNotify: 'digest',
  digestTime: '19:00',
  digestIncludeConduct: true,
  digestIncludeAttendance: true,
  examNotify: true,
  absenceNotify: { mode: 'delayed', delayMinutes: 15, endOfDayTime: '15:00' },
};

async function actors() {
  const school = await makeSchool('ps');
  await makeUser({ username: 'sa', role: 'superadmin' });
  await makeUser({
    username: 'adm',
    role: 'school_admin',
    schoolId: school.id,
    permissions: ['parents.manage', 'attendance.settings', 'exams.manage'],
  });
  await makeUser({ username: 'tch', role: 'teacher', schoolId: school.id });
  return {
    school,
    sa: (await login('sa')).token,
    adm: (await login('adm')).token,
    tch: (await login('tch')).token,
  };
}

describe("settings 'parents'", () => {
  it('standart qiymatlar (reja P1): enabled=false, autoLinkByPhone=true, ...', async () => {
    const { school, adm } = await actors();
    const res = await request(app).get('/api/v1/settings/parents').set(bearer(adm));
    expect(res.status).toBe(200);
    expect(res.body.data.effective).toEqual(DEFAULTS);
    expect(await settingsService.getEffectiveParents(school.id)).toEqual(DEFAULTS);
  });

  it('faqat superadmin yozadi: maktab admini (attendance.settings/parents.manage bilan ham) va o‘qituvchi 403', async () => {
    const { school, adm, tch } = await actors();
    const body = { scope: 'school', schoolId: school.id, values: { enabled: true } };
    for (const t of [adm, tch]) {
      const res = await request(app).put('/api/v1/settings/parents').set(bearer(t)).send(body);
      expect(res.status).toBe(403);
    }
    expect(await settingsService.getEffectiveParents(school.id)).toEqual(DEFAULTS);
  });

  it('superadmin maktab uchun yoqadi; absenceNotify qisman bo‘lsa standart bilan to‘ldiriladi', async () => {
    const { school, sa } = await actors();
    const put = (values: unknown, scope: object = { scope: 'school', schoolId: school.id }) =>
      request(app)
        .put('/api/v1/settings/parents')
        .set(bearer(sa))
        .send({ ...scope, values });

    const r1 = await put({
      enabled: true,
      absenceNotify: { mode: 'end_of_day' },
      showComments: true,
    });
    expect(r1.status).toBe(200);
    const eff = await settingsService.getEffectiveParents(school.id);
    expect(eff).toMatchObject({
      enabled: true,
      showComments: true,
      absenceNotify: { mode: 'end_of_day', delayMinutes: 15, endOfDayTime: '15:00' },
      afterLeave: 'close',
    });
    // Saqlangan qiymatda ham to'ldirilgan (normalize)
    expect(r1.body.data.override.absenceNotify).toEqual({
      mode: 'end_of_day',
      delayMinutes: 15,
      endOfDayTime: '15:00',
    });

    // Global yozuv ham faqat superadmin; override bor maktabga ta'sir qilmaydi
    const g = await put({ afterLeave: 'keep' }, { scope: 'global' });
    expect(g.status).toBe(200);
    expect((await settingsService.getEffectiveParents(school.id)).afterLeave).toBe('keep');
  });

  it("noto'g'ri qiymatlar 400", async () => {
    const { school, sa } = await actors();
    const put = (values: unknown) =>
      request(app)
        .put('/api/v1/settings/parents')
        .set(bearer(sa))
        .send({ scope: 'school', schoolId: school.id, values });
    expect((await put({ absenceNotify: { mode: 'sometimes' } })).status).toBe(400);
    expect((await put({ absenceNotify: { mode: 'delayed', delayMinutes: -1 } })).status).toBe(400);
    expect(
      (await put({ absenceNotify: { mode: 'end_of_day', endOfDayTime: '25:00' } })).status,
    ).toBe(400);
    expect(
      (await put({ absenceNotify: { mode: 'end_of_day', endOfDayTime: '1d:dd' } })).status,
    ).toBe(400);
    expect((await put({ afterLeave: 'forever' })).status).toBe(400);
    expect((await put({ enabled: 'yes' })).status).toBe(400);
  });

  it("to'g'ri HH:mm vaqt saqlanadi (endOfDayTime)", async () => {
    const { school, sa } = await actors();
    const res = await request(app)
      .put('/api/v1/settings/parents')
      .set(bearer(sa))
      .send({
        scope: 'school',
        schoolId: school.id,
        values: { absenceNotify: { mode: 'end_of_day', endOfDayTime: '16:30' } },
      });
    expect(res.status).toBe(200);
    expect((await settingsService.getEffectiveParents(school.id)).absenceNotify.endOfDayTime).toBe(
      '16:30',
    );
  });
});
