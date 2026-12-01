import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_PERMS,
  app,
  bearer,
  login,
  makeClass,
  makeSchool,
  makeStudent,
  makeUser,
  makeYear,
  useTestDb,
} from './helpers';

useTestDb();

async function setup() {
  const school = await makeSchool('pp');
  const other = await makeSchool('pp2');
  const year = await makeYear(school.id);
  const otherYear = await makeYear(other.id);
  const cls = await makeClass(school.id, year.id, '5-A');
  const otherCls = await makeClass(other.id, otherYear.id, '5-A');
  await makeUser({
    username: 'pp_admin',
    role: 'school_admin',
    schoolId: school.id,
    permissions: ADMIN_PERMS,
  });
  await makeStudent(school.id, cls.id, 'Bor Telefon', { parentPhone: '+998901234567' });
  await makeStudent(school.id, cls.id, 'Yoq Null', { parentPhone: null });
  await makeStudent(school.id, cls.id, 'Yoq Bosh', { parentPhone: '' });
  await makeStudent(school.id, cls.id, 'Yoq Maydon');
  await makeStudent(other.id, otherCls.id, 'Boshqa Maktab', { parentPhone: null });
  const { token } = await login('pp_admin');
  return { token };
}

const names = (res: request.Response) =>
  res.body.data.map((s: { fullName: string }) => s.fullName).sort();

describe('GET /students: parentPhone filtri', () => {
  it('missing: telefon yo`qlar (null, bo`sh, maydonsiz), faqat o`z maktabi', async () => {
    const { token } = await setup();
    const res = await request(app).get('/api/v1/students?parentPhone=missing').set(bearer(token));
    expect(res.status).toBe(200);
    expect(names(res)).toEqual(['Yoq Bosh', 'Yoq Maydon', 'Yoq Null']);
    expect(res.body.meta.total).toBe(3);
  });

  it('present: telefon borlar', async () => {
    const { token } = await setup();
    const res = await request(app).get('/api/v1/students?parentPhone=present').set(bearer(token));
    expect(names(res)).toEqual(['Bor Telefon']);
  });

  it('qidiruv bilan birga; filtrsiz eski javob o`zgarmaydi; noto`g`ri qiymat 400', async () => {
    const { token } = await setup();
    const both = await request(app)
      .get('/api/v1/students?parentPhone=missing&search=Maydon')
      .set(bearer(token));
    expect(names(both)).toEqual(['Yoq Maydon']);
    const all = await request(app).get('/api/v1/students').set(bearer(token));
    expect(all.body.meta.total).toBe(4);
    const bad = await request(app).get('/api/v1/students?parentPhone=x').set(bearer(token));
    expect(bad.status).toBe(400);
  });
});
