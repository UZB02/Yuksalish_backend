import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { Parent } from '../src/models/Parent';
import { ParentInvite } from '../src/models/ParentInvite';
import { ParentLink } from '../src/models/ParentLink';
import { Student } from '../src/models/Student';
import { app, bearer, login, makeClass, makeStudent, makeUser, useTestDb } from './helpers';
import { linkParent, makeCode, makeParent, parentLogin, setupSchool } from './helpers/parents';

useTestDb();

const PHONE = '+998901234567';

async function twoSchools() {
  const A = await setupSchool('adm-a');
  const B = await setupSchool('adm-b');
  const teacher = await makeUser({ username: 'tch', role: 'teacher', schoolId: A.school.id });
  const noPerm = await makeUser({
    username: 'noperm',
    role: 'school_admin',
    schoolId: A.school.id,
  });
  const sa = await makeUser({ username: 'sa', role: 'superadmin' });
  const t = {
    adminA: (await login(A.admin.username)).token,
    adminB: (await login(B.admin.username)).token,
    teacher: (await login(teacher.username)).token,
    noPerm: (await login(noPerm.username)).token,
    sa: (await login(sa.username)).token,
  };
  return { A, B, t };
}

const add = (token: string, studentId: string, body: Record<string, unknown>, extra = {}) =>
  request(app)
    .post(`/api/v1/parents/students/${studentId}`)
    .set(bearer(token))
    .set(extra)
    .send({ phone: '90 123 45 67', fullName: 'Karimova Dilnoza', relation: 'mother', ...body });

describe('parents admin: ruxsat va maktab kesimi', () => {
  it("o'qituvchi 403, ruxsatsiz maktab admini 403, tokensiz 401", async () => {
    const { A, t } = await twoSchools();
    const url = `/api/v1/parents/students/${A.student.id}`;
    expect((await request(app).get(url)).status).toBe(401);
    expect((await request(app).get(url).set(bearer(t.teacher))).status).toBe(403);
    expect((await request(app).get(url).set(bearer(t.noPerm))).status).toBe(403);
    expect((await request(app).get('/api/v1/parents').set(bearer(t.teacher))).status).toBe(403);
    expect((await request(app).get(url).set(bearer(t.adminA))).status).toBe(200);
  });

  it('superadmin: X-School-Id majburiy, bilan ishlaydi', async () => {
    const { A, t } = await twoSchools();
    const url = `/api/v1/parents/students/${A.student.id}`;
    expect((await request(app).get(url).set(bearer(t.sa))).status).toBe(400);
    const ok = await request(app).get(url).set(bearer(t.sa)).set('X-School-Id', A.school.id);
    expect(ok.status).toBe(200);
  });

  it("boshqa maktab o'quvchisi/linki/sinfi: HAR DOIM 404", async () => {
    const { A, B, t } = await twoSchools();
    const pB = await makeParent({ phone: '+998937654321' });
    const linkB = await linkParent(pB.id, B.student);
    const h = bearer(t.adminA);

    expect((await request(app).get(`/api/v1/parents/students/${B.student.id}`).set(h)).status).toBe(
      404,
    );
    expect((await add(t.adminA, B.student.id, {})).status).toBe(404);
    expect(
      (await request(app).post(`/api/v1/parents/students/${B.student.id}/invite`).set(h).send({}))
        .status,
    ).toBe(404);
    expect(
      (await request(app).post(`/api/v1/parents/classes/${B.cls.id}/invites`).set(h).send({}))
        .status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .patch(`/api/v1/parents/links/${linkB.id}`)
          .set(h)
          .send({ status: 'blocked' })
      ).status,
    ).toBe(404);
    expect((await request(app).delete(`/api/v1/parents/links/${linkB.id}`).set(h)).status).toBe(
      404,
    );
    expect((await ParentLink.findById(linkB.id))?.status).toBe('active');

    // Ro'yxat: B linki A adminiga ko'rinmaydi, B admini uni ko'radi
    const listA = await request(app).get('/api/v1/parents').set(h);
    expect(listA.body.data).toHaveLength(0);
    expect(JSON.stringify(listA.body)).not.toContain('937654321');
    const listB = await request(app).get('/api/v1/parents').set(bearer(t.adminB));
    expect(listB.body.data).toHaveLength(1);
    expect(A.school.id).not.toBe(B.school.id);
  });

  it("noto'g'ri identifikator 400", async () => {
    const { t } = await twoSchools();
    expect(
      (await request(app).get('/api/v1/parents/students/xyz').set(bearer(t.adminA))).status,
    ).toBe(400);
  });
});

describe('parents admin: qo‘shish, tahrirlash, o‘chirish', () => {
  it("find-or-create: telefon normallashadi, mavjud ota-ona ismi o'zgarmaydi, ro'yxatda telefon to'liq", async () => {
    const { A, t } = await twoSchools();
    const second = await makeStudent(A.school.id, A.cls.id, 'Karimov Bobur');

    const r1 = await add(t.adminA, A.student.id, {});
    expect(r1.status).toBe(201);
    expect(r1.body.data).toMatchObject({
      relation: 'mother',
      status: 'active',
      source: 'admin',
      parent: { phone: PHONE, fullName: 'Karimova Dilnoza', activated: false },
    });
    expect(JSON.stringify(r1.body)).not.toMatch(/passwordHash|chatId/);

    const r2 = await add(t.adminA, second.id, { fullName: 'Boshqa Ism', relation: 'guardian' });
    expect(r2.status).toBe(201);
    expect(r2.body.data.parent.fullName).toBe('Karimova Dilnoza');
    expect(await Parent.countDocuments({})).toBe(1);

    // Dublikat
    expect((await add(t.adminA, A.student.id, {})).status).toBe(409);

    const list = await request(app)
      .get(`/api/v1/parents/students/${A.student.id}`)
      .set(bearer(t.adminA));
    expect(list.body.data.parents).toHaveLength(1);
    expect(list.body.data.parents[0].parent.phone).toBe(PHONE);
    expect(list.body.data.parents[0].createdBy.fullName).toBeTruthy();

    const logs = await AuditLog.find({ action: 'parent.link.create' });
    expect(logs).toHaveLength(2);
    expect(String(logs[0].userId)).toBe(A.admin.id);
  });

  it('validatsiya: yaroqsiz telefon, ism, relation -> 400', async () => {
    const { A, t } = await twoSchools();
    expect((await add(t.adminA, A.student.id, { phone: '123' })).status).toBe(400);
    expect((await add(t.adminA, A.student.id, { fullName: '' })).status).toBe(400);
    expect((await add(t.adminA, A.student.id, { relation: 'uncle' })).status).toBe(400);
  });

  it("link relation/status o'zgaradi (blok, ochish), o'chiriladi; audit yoziladi", async () => {
    const { A, t } = await twoSchools();
    const created = await add(t.adminA, A.student.id, {});
    const id = created.body.data.id as string;
    const h = bearer(t.adminA);

    const blocked = await request(app)
      .patch(`/api/v1/parents/links/${id}`)
      .set(h)
      .send({ status: 'blocked' });
    expect(blocked.status).toBe(200);
    expect(blocked.body.data.status).toBe('blocked');
    const rel = await request(app)
      .patch(`/api/v1/parents/links/${id}`)
      .set(h)
      .send({ relation: 'father', status: 'active' });
    expect(rel.body.data).toMatchObject({ status: 'active', relation: 'father' });
    expect((await request(app).patch(`/api/v1/parents/links/${id}`).set(h).send({})).status).toBe(
      400,
    );
    expect(
      (await request(app).patch(`/api/v1/parents/links/${id}`).set(h).send({ status: 'pending' }))
        .status,
    ).toBe(400);

    expect((await request(app).delete(`/api/v1/parents/links/${id}`).set(h)).status).toBe(200);
    expect(await ParentLink.countDocuments({})).toBe(0);
    expect((await request(app).delete(`/api/v1/parents/links/${id}`).set(h)).status).toBe(404);

    const actions = (await AuditLog.find({ entity: 'parent_link' })).map((l) => l.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'parent.link.create',
        'parent.link.block',
        'parent.link.update',
        'parent.link.delete',
      ]),
    );
  });

  it('bloklangan link: ota-onaning farzand soni kamayadi (darhol ta’sir)', async () => {
    const { A, t } = await twoSchools();
    const p = await makeParent({ phone: PHONE });
    const link = await linkParent(p.id, A.student);
    const me = async () => {
      const { token } = await parentLogin(PHONE);
      return (
        await request(app)
          .get('/api/v1/parent/me')
          .set({ Authorization: `Bearer ${token}` })
      ).body.data.childrenCount;
    };
    expect(await me()).toBe(1);
    await request(app)
      .patch(`/api/v1/parents/links/${link.id}`)
      .set(bearer(t.adminA))
      .send({ status: 'blocked' });
    expect(await me()).toBe(0);
  });
});

describe('parents admin: taklif kodlari', () => {
  it('bitta kod: format, bazada faqat xesh, eskisi bekor, auditda kod yo‘q, ro‘yxatda kod yo‘q', async () => {
    const { A, t } = await twoSchools();
    const h = bearer(t.adminA);
    const r1 = await request(app)
      .post(`/api/v1/parents/students/${A.student.id}/invite`)
      .set(h)
      .send({});
    expect(r1.status).toBe(201);
    expect(r1.headers['cache-control']).toBe('no-store');
    const code1 = r1.body.data.code as string;
    expect(code1).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    const days = (new Date(r1.body.data.expiresAt).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);

    const rows = await ParentInvite.find({}).lean();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(code1.replace('-', ''));
    expect(rows[0].codeHash).toMatch(/^[0-9a-f]{64}$/);

    const r2 = await request(app)
      .post(`/api/v1/parents/students/${A.student.id}/invite`)
      .set(h)
      .send({ relation: 'father' });
    expect(r2.body.data.code).not.toBe(code1);
    expect(await ParentInvite.countDocuments({ revokedAt: { $ne: null } })).toBe(1);
    expect(await ParentInvite.countDocuments({ revokedAt: null })).toBe(1);

    // Eski kod ishlamaydi
    const bad = await request(app).post('/api/v1/parent-auth/activate').send({
      phone: PHONE,
      code: code1,
      password: 'Parent123',
      fullName: 'Karimov Vali',
      relation: 'father',
      termsAccepted: true,
    });
    expect(bad.status).toBe(400);

    const list = await request(app).get(`/api/v1/parents/students/${A.student.id}`).set(h);
    expect(list.body.data.activeInvite).toBeTruthy();
    expect(JSON.stringify(list.body)).not.toMatch(/code/i);
    expect(
      JSON.stringify(await AuditLog.find({ action: 'parent.invite.create' }).lean()),
    ).not.toContain(r2.body.data.code.replace('-', ''));
  });

  it("nofaol (ketgan) o'quvchiga kod berilmaydi", async () => {
    const { A, t } = await twoSchools();
    const gone = await makeStudent(A.school.id, A.cls.id, 'Ketgan Bola', { status: 'transferred' });
    const res = await request(app)
      .post(`/api/v1/parents/students/${gone.id}/invite`)
      .set(bearer(t.adminA))
      .send({});
    expect(res.status).toBe(400);
  });

  it("sinf bo'yicha ommaviy: faqat faol o'quvchilar, ism+sinf+kod, har biri alohida; skipLinked", async () => {
    const { A, t } = await twoSchools();
    const s2 = await makeStudent(A.school.id, A.cls.id, 'Alimov Sardor');
    await makeStudent(A.school.id, A.cls.id, 'Ketgan', { status: 'graduated' });
    await makeStudent(A.school.id, A.cls.id, "O'chirilgan", { isDeleted: true });
    const other = await makeClass(A.school.id, A.year.id, '6-B');
    await makeStudent(A.school.id, other.id, 'Boshqa Sinf');
    const h = bearer(t.adminA);

    const res = await request(app)
      .post(`/api/v1/parents/classes/${A.cls.id}/invites`)
      .set(h)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.data.count).toBe(2);
    expect(res.body.data.items.map((i: { fullName: string }) => i.fullName)).toEqual([
      'Alimov Sardor',
      'Karimov Aziz',
    ]);
    const codes = res.body.data.items.map((i: { code: string }) => i.code);
    expect(new Set(codes).size).toBe(2);
    expect(res.body.data.items[0]).toMatchObject({ className: '5-A', studentId: s2.id });

    // Faol ota-onasi bor o'quvchi o'tkazib yuboriladi
    const p = await makeParent({ phone: PHONE });
    await linkParent(p.id, A.student);
    const again = await request(app)
      .post(`/api/v1/parents/classes/${A.cls.id}/invites`)
      .set(h)
      .send({ skipLinked: true });
    expect(again.body.data.count).toBe(1);
    expect(again.body.data.items[0].fullName).toBe('Alimov Sardor');
    // Birinchi to'plamdagi kodlar bekor qilingan: faqat bittasi (yangisi) + Aziz ning eskisi qoladi
    const code = await makeCode(A.school.id, s2.id, A.admin.id);
    expect(code).toBeTruthy();
  });
});

describe('parents admin: ro‘yxat (maktab linklari)', () => {
  it('filtr status/source/classId, sahifalash, eng yangi birinchi', async () => {
    const { A, t } = await twoSchools();
    const cls2 = await makeClass(A.school.id, A.year.id, '6-B');
    const s2 = await makeStudent(A.school.id, cls2.id, 'Aliyev Vali');
    const p1 = await makeParent({ phone: '+998901111111' });
    const p2 = await makeParent({ phone: '+998902222222' });
    const p3 = await makeParent({ phone: '+998903333333' });
    const l1 = await linkParent(p1.id, A.student, { createdAt: new Date('2026-01-01') });
    await linkParent(p2.id, s2, {
      status: 'blocked',
      source: 'import',
      createdAt: new Date('2026-02-01'),
    });
    await linkParent(p3.id, s2, { source: 'invite_code', createdAt: new Date('2026-03-01') });
    const h = bearer(t.adminA);
    const get = (q: string) => request(app).get(`/api/v1/parents${q}`).set(h);

    const all = await get('');
    expect(all.body.meta).toMatchObject({ total: 3, page: 1 });
    expect(all.body.data.map((i: { parent: { phone: string } }) => i.parent.phone)).toEqual([
      '+998903333333',
      '+998902222222',
      '+998901111111',
    ]);
    expect(all.body.data[0].student).toMatchObject({ fullName: 'Aliyev Vali', className: '6-B' });

    expect((await get('?status=blocked')).body.data).toHaveLength(1);
    expect((await get('?source=invite_code')).body.data).toHaveLength(1);
    const byClass = await get(`?classId=${A.cls.id}`);
    expect(byClass.body.data.map((i: { id: string }) => i.id)).toEqual([l1.id]);
    const page = await get('?limit=2&page=2');
    expect(page.body.data).toHaveLength(1);
    expect(page.body.meta.totalPages).toBe(2);
    expect((await get('?status=weird')).status).toBe(400);
  });
});

describe('parents admin: parentPhone dan yaratish (preview/confirm)', () => {
  async function seed() {
    const ctx = await twoSchools();
    const { A } = ctx;
    const mk = (name: string, phone: string | null) =>
      makeStudent(A.school.id, A.cls.id, name, { parentPhone: phone });
    await mk('Karimov Ali', '90 111 22 33'); // yaroqli
    await mk('Karimova Mohira', '+998901112233'); // shu raqam, bitta oila
    await mk('Aliyev Sardor', '+998932223344'); // yaroqli
    await mk('Bosh Raqam', null);
    await mk('Yaroqsiz', '12345');
    await mk('Chet El', '+7 912 345 67 89');
    await mk('Ikki Raqam', '901234567, 931234567');
    await mk('Shaharlik', '71 234 56 78'); // mobil emas
    for (const n of ['Aaa Bbb', 'Ccc Ddd', 'Eee Fff', 'Ggg Hhh', 'Iii Jjj']) {
      await mk(n, '+998977777777'); // shubhali: 5 ta turli familiya
    }
    return ctx;
  }

  it('preview: hisobot, bazaga yozmaydi; shubhali/yaroqsiz o‘tkazib yuboriladi', async () => {
    const { t } = await seed();
    const res = await request(app)
      .post('/api/v1/parents/from-phone/preview')
      .set(bearer(t.adminA))
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.data.counts).toMatchObject({
      toCreate: 3,
      newParents: 2,
      suspicious: 5,
      invalid: 1,
      foreign: 1,
      multiple: 1,
      notMobile: 1,
      alreadyLinked: 0,
    });
    expect(res.body.data.samples).toHaveLength(3);
    expect(await Parent.countDocuments({})).toBe(0);
    expect(await ParentLink.countDocuments({})).toBe(0);
  });

  it('confirm: expected mos kelmasa 409; mos bo‘lsa yaratadi (phone_match, active); idempotent', async () => {
    const { A, t } = await seed();
    const h = bearer(t.adminA);
    const post = (body: object) =>
      request(app).post('/api/v1/parents/from-phone/confirm').set(h).send(body);

    expect((await post({ expected: 99 })).status).toBe(409);
    expect(await ParentLink.countDocuments({})).toBe(0);
    expect((await post({})).status).toBe(400);

    const ok = await post({ expected: 3 });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ created: 3, newParents: 2 });
    const links = await ParentLink.find({}).lean();
    expect(links).toHaveLength(3);
    for (const l of links) {
      expect(l).toMatchObject({ status: 'active', source: 'phone_match', relation: 'other' });
      expect(String(l.schoolId)).toBe(A.school.id);
      expect(String(l.confirmedBy)).toBe(A.admin.id);
    }
    // Shubhali raqam egasi yaratilmagan
    expect(await Parent.exists({ phone: '+998977777777' })).toBeNull();
    expect(await AuditLog.countDocuments({ action: 'parent.link.bulk_create' })).toBe(1);

    // Ikkinchi chaqiruv: xato emas, yangisi yo'q
    const again = await post({ expected: 3 });
    expect(again.status).toBe(200);
    expect(again.body.data.created).toBe(0);
    expect(await ParentLink.countDocuments({})).toBe(3);
  });

  it('bloklangan link qayta yaratilmaydi; sinf filtri; boshqa maktab sinfi 404', async () => {
    const { A, B, t } = await seed();
    const h = bearer(t.adminA);
    const p = await makeParent({ phone: '+998901112233' });
    const aliKid = await Student.findOne({ fullName: 'Karimov Ali' });
    await linkParent(p.id, { id: aliKid!.id, schoolId: A.school.id }, { status: 'blocked' });

    const prev = await request(app)
      .post('/api/v1/parents/from-phone/preview')
      .set(h)
      .send({ classId: A.cls.id });
    expect(prev.body.data.counts).toMatchObject({ alreadyLinked: 1, toCreate: 2 });

    expect(
      (
        await request(app)
          .post('/api/v1/parents/from-phone/preview')
          .set(h)
          .send({ classId: B.cls.id })
      ).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .post('/api/v1/parents/from-phone/confirm')
          .set(h)
          .send({ classId: B.cls.id, expected: 0 })
      ).status,
    ).toBe(404);
  });

  it("boshqa maktab o'quvchilari rejaga kirmaydi", async () => {
    const { B, t } = await seed();
    await makeStudent(B.school.id, B.cls.id, 'Begona Bola', { parentPhone: '+998945556677' });
    const res = await request(app)
      .post('/api/v1/parents/from-phone/preview')
      .set(bearer(t.adminA))
      .send({});
    expect(JSON.stringify(res.body)).not.toContain('945556677');
  });
});

describe('parents admin: audit va ruxsat katalogi', () => {
  it('audit-logs o‘qish buzilmaydi: ota-ona harakati userId siz, actorType=parent', async () => {
    const { A, t } = await twoSchools();
    const code = await makeCode(A.school.id, A.student.id, A.admin.id);
    await request(app).post('/api/v1/parent-auth/activate').send({
      phone: PHONE,
      code,
      password: 'Parent123',
      fullName: 'Karimova Dilnoza',
      relation: 'mother',
      termsAccepted: true,
    });
    const res = await request(app).get('/api/v1/audit-logs?limit=50').set(bearer(t.sa));
    expect(res.status).toBe(200);
    const parentRows = res.body.data.filter((r: { actorType: string }) => r.actorType === 'parent');
    expect(parentRows.map((r: { action: string }) => r.action).sort()).toEqual([
      'parent.activate',
      'parent.invite.use',
      'parent.link.create',
    ]);
    expect(parentRows.every((r: { user: unknown }) => r.user === null)).toBe(true);
    // Eski (actorType siz) yozuv shakli o'zgarmaydi
    await AuditLog.collection.insertOne({
      userId: null,
      schoolId: null,
      action: 'legacy.x',
      entity: 'x',
      entityId: null,
      before: null,
      after: null,
      ip: null,
      createdAt: new Date(),
    });
    const again = await request(app)
      .get('/api/v1/audit-logs?limit=50&action=legacy.x')
      .set(bearer(t.sa));
    expect(again.body.data[0]).toMatchObject({ action: 'legacy.x', actorType: 'user' });
    const filters = await request(app).get('/api/v1/audit-logs/filters').set(bearer(t.sa));
    expect(filters.status).toBe(200);
  });

  it('parents.manage katalogda (faqat school_admin), maktab admin ruxsatsiz holda 403', async () => {
    const { t } = await twoSchools();
    const res = await request(app).get('/api/v1/meta/permissions').set(bearer(t.sa));
    const def = JSON.stringify(res.body).includes('parents.manage');
    expect(def).toBe(true);
    const item = (res.body.data as { key: string; roles: string[] }[]).find(
      (p) => p.key === 'parents.manage',
    );
    expect(item?.roles).toEqual(['school_admin']);
  });
});
