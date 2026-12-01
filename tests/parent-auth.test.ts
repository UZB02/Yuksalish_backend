import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { Parent } from '../src/models/Parent';
import { ParentInvite } from '../src/models/ParentInvite';
import { ParentLink } from '../src/models/ParentLink';
import { ParentRefreshToken } from '../src/models/ParentRefreshToken';
import { app, makeStudent, useTestDb } from './helpers';
import {
  PARENT_PASSWORD,
  linkParent,
  makeCode,
  makeParent,
  parentBearer,
  parentCookie,
  parentLogin,
  setupSchool,
} from './helpers/parents';

useTestDb();

const PHONE = '+998901234567';

const activate = (body: Record<string, unknown>) =>
  request(app)
    .post('/api/v1/parent-auth/activate')
    .send({
      phone: '90 123 45 67',
      password: PARENT_PASSWORD,
      fullName: 'Karimova Dilnoza',
      relation: 'mother',
      termsAccepted: true,
      ...body,
    });

describe('parent-auth: faollashtirish', () => {
  it('kod bilan faollashadi: hisob, link, cookie, audit; hash/chatId chiqmaydi', async () => {
    const { school, admin, student } = await setupSchool('pa1');
    const code = await makeCode(school.id, student.id, admin.id);

    const res = await activate({ code });
    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBeTruthy();
    expect(res.body.data.parent).toMatchObject({ phone: PHONE, fullName: 'Karimova Dilnoza' });
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|chatId/);

    const cookie = (res.headers['set-cookie'] as unknown as string[]).find((c) =>
      c.startsWith('parentRefresh='),
    ) as string;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Path=\/api\/v1\/parent-auth/);
    expect(cookie).toMatch(/SameSite=Lax/i);

    const parent = await Parent.findOne({ phone: PHONE }).select('+passwordHash');
    expect(parent?.passwordHash).toBeTruthy();
    expect(parent?.passwordHash).not.toContain(PARENT_PASSWORD);
    expect(parent?.termsAcceptedAt).toBeTruthy();
    expect(parent?.activatedAt).toBeTruthy();

    const link = await ParentLink.findOne({ parentId: parent!._id });
    expect(link).toMatchObject({ status: 'active', source: 'invite_code', relation: 'mother' });
    expect(String(link!.studentId)).toBe(student.id);
    expect(String(link!.schoolId)).toBe(school.id);
    expect(String(link!.confirmedBy)).toBe(admin.id);

    const invite = await ParentInvite.findOne({ studentId: student.id });
    expect(invite?.usedAt).toBeTruthy();
    expect(String(invite?.usedBy)).toBe(parent!.id);

    // Audit: ota-ona harakati userId siz, actorType=parent
    const logs = await AuditLog.find({ actorType: 'parent' });
    const actions = logs.map((l) => l.action).sort();
    expect(actions).toEqual(['parent.activate', 'parent.invite.use', 'parent.link.create']);
    for (const l of logs) {
      expect(l.userId).toBeNull();
      expect(String(l.actorId)).toBe(parent!.id);
    }

    const me = await request(app)
      .get('/api/v1/parent/me')
      .set(parentBearer(res.body.data.accessToken));
    expect(me.status).toBe(200);
    expect(me.body.data).toMatchObject({ phone: PHONE, childrenCount: 1 });
  });

  it("kod 'abcd2345' (kichik harf, tiresiz) ham ishlaydi", async () => {
    const { school, admin, student } = await setupSchool('pa2');
    const code = await makeCode(school.id, student.id, admin.id);
    const res = await activate({ code: code.replace('-', '').toLowerCase() });
    expect(res.status).toBe(200);
  });

  it('yaroqsiz kod, o‘chiq sozlama, ishlatilgan kod: HAMMASI bir xil xato', async () => {
    const A = await setupSchool('pa3');
    const B = await setupSchool('pa3b', { enabled: false });
    const goodCode = await makeCode(A.school.id, A.student.id, A.admin.id);
    const disabledCode = await makeCode(B.school.id, B.student.id, B.admin.id);

    const wrong = await activate({ code: 'ZZZZ-9999' });
    const garbage = await activate({ code: 'x' });
    const disabled = await activate({ code: disabledCode });
    expect(wrong.status).toBe(400);
    expect(garbage.status).toBe(400);
    expect(disabled.status).toBe(400);
    expect(disabled.body).toEqual(wrong.body);
    expect(garbage.body).toEqual(wrong.body);

    expect((await activate({ code: goodCode })).status).toBe(200);
    const reused = await activate({ code: goodCode, phone: '+998931112233' });
    expect(reused.body).toEqual(wrong.body);
    expect(await Parent.countDocuments({})).toBe(1);
  });

  it("rozilik berilmasa yoki parol sust bo'lsa 400; kod iste'mol qilinmaydi", async () => {
    const { school, admin, student } = await setupSchool('pa4');
    const code = await makeCode(school.id, student.id, admin.id);
    expect((await activate({ code, termsAccepted: false })).status).toBe(400);
    expect((await activate({ code, termsAccepted: undefined })).status).toBe(400);
    expect((await activate({ code, password: '123' })).status).toBe(400);
    expect((await activate({ code, phone: '12345' })).status).toBe(400);
    expect(await ParentInvite.countDocuments({ usedAt: { $ne: null } })).toBe(0);
    expect((await activate({ code })).status).toBe(200);
  });

  it("telefon allaqachon ro'yxatda: 409, kod saqlanib qoladi", async () => {
    const { school, admin, student } = await setupSchool('pa5');
    await makeParent({ phone: PHONE });
    const code = await makeCode(school.id, student.id, admin.id);
    const res = await activate({ code });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/Farzand qo'shish/);
    expect((await ParentInvite.findOne({ studentId: student.id }))?.usedAt).toBeNull();
  });

  it('parallel ikki faollashtirish: kod faqat bittasiga', async () => {
    const { school, admin, student } = await setupSchool('pa6');
    const code = await makeCode(school.id, student.id, admin.id);
    const [a, b] = await Promise.all([
      activate({ code, phone: '+998901111111' }),
      activate({ code, phone: '+998932222222' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    expect(await Parent.countDocuments({})).toBe(1);
    expect(await ParentLink.countDocuments({})).toBe(1);
  });

  it('parolsiz (admin yaratgan) hisob: faqat shu o‘quvchining kodi bilan faollashadi, ism saqlanadi', async () => {
    const { school, admin, student } = await setupSchool('pa7');
    const other = await makeStudent(school.id, student.classId.toString(), 'Boshqa Bola');
    const p = await makeParent({ phone: PHONE, fullName: 'Admin yozgan ism', password: null });
    await linkParent(p.id, student);

    // parolsiz hisob bilan login mumkin emas
    expect((await parentLogin(PHONE)).res.status).toBe(401);

    // boshqa o'quvchining kodi bilan: 409
    const otherCode = await makeCode(school.id, other.id, admin.id);
    expect((await activate({ code: otherCode })).status).toBe(409);

    const code = await makeCode(school.id, student.id, admin.id);
    const res = await activate({ code, fullName: 'Ota-ona yozgan ism' });
    expect(res.status).toBe(200);
    expect(res.body.data.parent.fullName).toBe('Admin yozgan ism');
    expect((await parentLogin(PHONE)).res.status).toBe(200);
    expect(await ParentLink.countDocuments({ parentId: p._id })).toBe(1);
  });
});

describe('parent-auth: login va bloklash', () => {
  it('muvaffaqiyatli login: token, cookie, lastLoginAt, audit', async () => {
    await makeParent({ phone: PHONE });
    const { res, cookies } = await parentLogin('90 123 45 67');
    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBeTruthy();
    expect(parentCookie(cookies)).toMatch(/^parentRefresh=/);
    expect((await Parent.findOne({ phone: PHONE }))?.lastLoginAt).toBeTruthy();
    expect(await AuditLog.countDocuments({ action: 'parent.login', actorType: 'parent' })).toBe(1);
  });

  it("noto'g'ri parol va noma'lum telefon bir xil 401", async () => {
    await makeParent({ phone: PHONE });
    const wrong = await parentLogin(PHONE, 'Xato12345');
    const unknown = await parentLogin('+998939999999', 'Xato12345');
    expect(wrong.res.status).toBe(401);
    expect(unknown.res.status).toBe(401);
    expect(unknown.res.body).toEqual(wrong.res.body);
  });

  it("5 xato -> bloklanadi (429), to'g'ri parol ham o'tmaydi; audit parent.locked", async () => {
    await makeParent({ phone: PHONE });
    for (let i = 0; i < 5; i++) {
      expect((await parentLogin(PHONE, 'Xato12345')).res.status).toBe(401);
    }
    const locked = await parentLogin(PHONE, PARENT_PASSWORD);
    expect(locked.res.status).toBe(429);
    expect(await AuditLog.countDocuments({ action: 'parent.locked' })).toBe(1);

    // Blok muddati o'tgach kirish mumkin
    await Parent.updateOne({ phone: PHONE }, { lockUntil: new Date(Date.now() - 1000) });
    expect((await parentLogin(PHONE, PARENT_PASSWORD)).res.status).toBe(200);
  });

  it('nofaol ota-ona: login 403, mavjud token 401', async () => {
    await makeParent({ phone: PHONE });
    const { token } = await parentLogin(PHONE);
    await Parent.updateOne({ phone: PHONE }, { isActive: false });
    expect((await parentLogin(PHONE)).res.status).toBe(403);
    const me = await request(app).get('/api/v1/parent/me').set(parentBearer(token));
    expect(me.status).toBe(401);
  });
});

describe('parent-auth: refresh, logout', () => {
  it('rotatsiya: yangi cookie, eski cookie qayta ishlatilsa hamma sessiya bekor', async () => {
    await makeParent({ phone: PHONE });
    const { cookies } = await parentLogin(PHONE);
    const c1 = parentCookie(cookies);

    const r1 = await request(app).post('/api/v1/parent-auth/refresh').set('Cookie', c1);
    expect(r1.status).toBe(200);
    expect(r1.body.data.accessToken).toBeTruthy();
    const c2 = parentCookie(r1.headers['set-cookie'] as unknown as string[]);
    expect(c2).not.toBe(c1);

    // Grace (10 s) ichida eski token: sessiya saqlanadi
    const soon = await request(app).post('/api/v1/parent-auth/refresh').set('Cookie', c1);
    expect(soon.status).toBe(401);
    expect((await request(app).post('/api/v1/parent-auth/refresh').set('Cookie', c2)).status).toBe(
      200,
    );

    // Grace dan keyin qayta ishlatish: hujum belgisi, hamma sessiya bekor
    await ParentRefreshToken.updateMany(
      { rotatedAt: { $ne: null } },
      { rotatedAt: new Date(Date.now() - 60_000) },
    );
    const reuse = await request(app).post('/api/v1/parent-auth/refresh').set('Cookie', c1);
    expect(reuse.status).toBe(401);
    expect(await AuditLog.countDocuments({ action: 'parent.refresh_reuse' })).toBe(1);
    expect(await ParentRefreshToken.countDocuments({ revokedAt: null })).toBe(0);
  });

  it('cookie yo‘q / yaroqsiz -> 401; admin cookie nomi qabul qilinmaydi', async () => {
    expect((await request(app).post('/api/v1/parent-auth/refresh')).status).toBe(401);
    const bad = await request(app)
      .post('/api/v1/parent-auth/refresh')
      .set('Cookie', 'parentRefresh=nope');
    expect(bad.status).toBe(401);
    const adminName = await request(app)
      .post('/api/v1/parent-auth/refresh')
      .set('Cookie', 'refreshToken=nope');
    expect(adminName.status).toBe(401);
  });

  it('logout sessiyani bekor qiladi', async () => {
    await makeParent({ phone: PHONE });
    const { cookies } = await parentLogin(PHONE);
    const c = parentCookie(cookies);
    expect((await request(app).post('/api/v1/parent-auth/logout').set('Cookie', c)).status).toBe(
      200,
    );
    expect((await request(app).post('/api/v1/parent-auth/refresh').set('Cookie', c)).status).toBe(
      401,
    );
  });
});

describe('parent-auth: parol o‘zgarishi', () => {
  it('eski access tokenlar va boshqa sessiyalar yaroqsiz, joriy qurilma davom etadi', async () => {
    await makeParent({ phone: PHONE });
    const a = await parentLogin(PHONE);
    const b = await parentLogin(PHONE);

    const NEW = 'Yangi12345';
    const res = await request(app)
      .patch('/api/v1/parent-auth/password')
      .set(parentBearer(a.token))
      .set('Cookie', parentCookie(a.cookies))
      .send({ currentPassword: PARENT_PASSWORD, newPassword: NEW });
    expect(res.status).toBe(200);
    const fresh = res.body.data.accessToken as string;

    // Eski access tokenlar (ham a, ham b) 401
    for (const t of [a.token, b.token]) {
      expect((await request(app).get('/api/v1/parent/me').set(parentBearer(t))).status).toBe(401);
    }
    expect((await request(app).get('/api/v1/parent/me').set(parentBearer(fresh))).status).toBe(200);

    // b sessiyasi bekor, a davom etadi
    expect(
      (
        await request(app)
          .post('/api/v1/parent-auth/refresh')
          .set('Cookie', parentCookie(b.cookies))
      ).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .post('/api/v1/parent-auth/refresh')
          .set('Cookie', parentCookie(a.cookies))
      ).status,
    ).toBe(200);

    expect((await parentLogin(PHONE, PARENT_PASSWORD)).res.status).toBe(401);
    expect((await parentLogin(PHONE, NEW)).res.status).toBe(200);
    expect(await AuditLog.countDocuments({ action: 'parent.password_change' })).toBe(1);
  });

  it("noto'g'ri joriy parol 400 (401 emas); sust yangi parol 400; tokensiz 401", async () => {
    await makeParent({ phone: PHONE });
    const { token } = await parentLogin(PHONE);
    const send = (body: object, t: string | null = token) => {
      const r = request(app).patch('/api/v1/parent-auth/password');
      return (t ? r.set(parentBearer(t)) : r).send(body);
    };
    expect((await send({ currentPassword: 'Xato12345', newPassword: 'Yangi12345' })).status).toBe(
      400,
    );
    expect((await send({ currentPassword: PARENT_PASSWORD, newPassword: '123' })).status).toBe(400);
    expect(
      (await send({ currentPassword: PARENT_PASSWORD, newPassword: PARENT_PASSWORD })).status,
    ).toBe(400);
    expect(
      (await send({ currentPassword: PARENT_PASSWORD, newPassword: 'Yangi12345' }, null)).status,
    ).toBe(401);
  });
});
