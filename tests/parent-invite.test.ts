import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { Parent } from '../src/models/Parent';
import { ParentInvite } from '../src/models/ParentInvite';
import { ParentLink } from '../src/models/ParentLink';
import { School } from '../src/models/School';
import { Setting } from '../src/models/Setting';
import { Student } from '../src/models/Student';
import {
  INVITE_ALPHABET,
  generateInviteCode,
  normalizeInviteCode,
} from '../src/modules/parents/invites';
import { app, makeStudent, useTestDb } from './helpers';
import {
  PARENT_PASSWORD,
  linkParent,
  makeCode,
  makeParent,
  parentBearer,
  parentLogin,
  setupSchool,
} from './helpers/parents';

useTestDb();

const activate = (code: string, extra: Record<string, unknown> = {}) =>
  request(app)
    .post('/api/v1/parent-auth/activate')
    .send({
      phone: '+998901234567',
      code,
      password: PARENT_PASSWORD,
      fullName: 'Karimova Dilnoza',
      relation: 'mother',
      termsAccepted: true,
      ...extra,
    });

const claim = (token: string, code: string, relation = 'father') =>
  request(app)
    .post('/api/v1/parent/children/claim')
    .set(parentBearer(token))
    .send({ code, relation });

const GENERIC = 'Taklif kodi yaroqsiz yoki muddati tugagan';

describe('taklif kodi: generator va normallashtirish', () => {
  it("8 belgi, chalkash harflarsiz, tasodifiy; normalize tire/registrni e'tiborsiz qoldiradi", () => {
    expect(INVITE_ALPHABET).toHaveLength(32);
    expect(INVITE_ALPHABET).not.toMatch(/[IO01]/);
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const c = generateInviteCode();
      expect(c).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
      seen.add(c);
    }
    expect(seen.size).toBeGreaterThan(495);
    expect(normalizeInviteCode('abcd-2345')).toBe('ABCD2345');
    expect(normalizeInviteCode(' abcd 2345 ')).toBe('ABCD2345');
    expect(normalizeInviteCode('ABCD-23O5')).toBeNull(); // O alifboda yo'q
    expect(normalizeInviteCode('ABC')).toBeNull();
  });
});

describe('taklif kodi: faollashtirish shartlari', () => {
  it('muddati o‘tgan kod yaroqsiz; muddati ichida ishlaydi', async () => {
    const { school, admin, student } = await setupSchool('inv1');
    const code = await makeCode(school.id, student.id, admin.id);
    await ParentInvite.updateOne(
      { studentId: student.id },
      { expiresAt: new Date(Date.now() - 1000) },
    );
    const res = await activate(code);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe(GENERIC);

    const code2 = await makeCode(school.id, student.id, admin.id);
    expect((await activate(code2)).status).toBe(200);
  });

  it('bir martalik: ikkinchi marta (boshqa telefon bilan ham) yaroqsiz', async () => {
    const { school, admin, student } = await setupSchool('inv2');
    const code = await makeCode(school.id, student.id, admin.id);
    expect((await activate(code)).status).toBe(200);
    expect((await activate(code, { phone: '+998932223344' })).status).toBe(400);
    expect(await Parent.countDocuments({})).toBe(1);
  });

  it('bekor qilingan kod yaroqsiz', async () => {
    const { school, admin, student } = await setupSchool('inv3');
    const code = await makeCode(school.id, student.id, admin.id);
    await ParentInvite.updateOne({ studentId: student.id }, { revokedAt: new Date() });
    expect((await activate(code)).status).toBe(400);
  });

  it("parents.enabled=false (yoki o'chirilgan): kod yaroqsiz; qayta yoqilsa ishlaydi", async () => {
    const { school, admin, student } = await setupSchool('inv4');
    const code = await makeCode(school.id, student.id, admin.id);
    await Setting.updateOne({ schoolId: school.id, key: 'parents' }, { value: { enabled: false } });
    const off = await activate(code);
    expect(off.status).toBe(400);
    expect(off.body.error.message).toBe(GENERIC);
    await Setting.updateOne({ schoolId: school.id, key: 'parents' }, { value: { enabled: true } });
    expect((await activate(code)).status).toBe(200);
  });

  it("maktab nofaol, o'quvchi o'chirilgan / ketgan: kod yaroqsiz", async () => {
    const A = await setupSchool('inv5');
    const code = await makeCode(A.school.id, A.student.id, A.admin.id);
    await School.updateOne({ _id: A.school.id }, { isActive: false });
    expect((await activate(code)).status).toBe(400);
    await School.updateOne({ _id: A.school.id }, { isActive: true });

    await Student.updateOne({ _id: A.student.id }, { status: 'transferred' });
    expect((await activate(code)).status).toBe(400);
    await Student.updateOne({ _id: A.student.id }, { status: 'active', isDeleted: true });
    expect((await activate(code)).status).toBe(400);
    await Student.updateOne({ _id: A.student.id }, { isDeleted: false });
    expect((await activate(code)).status).toBe(200);
  });

  it("kodda relation bor bo'lsa maktab tanlovi ustun; yo'q bo'lsa ota-ona tanlovi", async () => {
    const { school, admin, student } = await setupSchool('inv6');
    const other = await makeStudent(school.id, student.classId.toString(), 'Boshqa Bola');
    const c1 = await makeCode(school.id, student.id, admin.id, 'guardian');
    const r1 = await activate(c1, { relation: 'mother' });
    expect(r1.status).toBe(200);
    expect((await ParentLink.findOne({ studentId: student.id }))?.relation).toBe('guardian');

    const c2 = await makeCode(school.id, other.id, admin.id);
    const r2 = await claim(r1.body.data.accessToken, c2, 'father');
    expect(r2.status).toBe(201);
    expect((await ParentLink.findOne({ studentId: other.id }))?.relation).toBe('father');
  });
});

describe('taklif kodi: tizimga kirgan ota-ona farzand qo‘shadi (claim)', () => {
  it("ikkinchi farzand qo'shiladi; farzandlar soni ortadi; audit", async () => {
    const { school, admin, student } = await setupSchool('cl1');
    const second = await makeStudent(school.id, student.classId.toString(), 'Karimova Zilola');
    const p = await makeParent({ phone: '+998901234567' });
    await linkParent(p.id, student);
    const { token } = await parentLogin('+998901234567');

    const code = await makeCode(school.id, second.id, admin.id);
    const res = await claim(token, code.toLowerCase().replace('-', ''));
    expect(res.status).toBe(201);
    expect(res.body.data.childrenCount).toBe(2);
    expect(JSON.stringify(res.body)).not.toMatch(/Zilola|fullName|schoolId/);
    expect(await ParentLink.countDocuments({ parentId: p._id, source: 'invite_code' })).toBe(1);
    expect(
      await AuditLog.countDocuments({ action: 'parent.invite.use', actorType: 'parent' }),
    ).toBe(1);

    // Kod ishlatildi
    expect((await claim(token, code)).status).toBe(400);
  });

  it("allaqachon qo'shilgan farzand: 409, kod iste'mol qilinmaydi", async () => {
    const { school, admin, student } = await setupSchool('cl2');
    const p = await makeParent({ phone: '+998901234567' });
    await linkParent(p.id, student);
    const { token } = await parentLogin('+998901234567');
    const code = await makeCode(school.id, student.id, admin.id);
    expect((await claim(token, code)).status).toBe(409);
    expect((await ParentInvite.findOne({ studentId: student.id }))?.usedAt).toBeNull();
  });

  it('bloklangan link qayta taklif bilan ochilmaydi (yaroqsiz kod kabi), kod saqlanadi', async () => {
    const { school, admin, student } = await setupSchool('cl3');
    const p = await makeParent({ phone: '+998901234567' });
    const link = await linkParent(p.id, student, { status: 'blocked' });
    const { token } = await parentLogin('+998901234567');
    const code = await makeCode(school.id, student.id, admin.id);
    const res = await claim(token, code);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe(GENERIC);
    expect((await ParentLink.findById(link.id))?.status).toBe('blocked');
    expect((await ParentInvite.findOne({ studentId: student.id }))?.usedAt).toBeNull();
  });

  it('pending link kod bilan faollashadi', async () => {
    const { school, admin, student } = await setupSchool('cl4');
    const p = await makeParent({ phone: '+998901234567' });
    const link = await linkParent(p.id, student, { status: 'pending' });
    const { token } = await parentLogin('+998901234567');
    const code = await makeCode(school.id, student.id, admin.id);
    expect((await claim(token, code)).status).toBe(201);
    const after = await ParentLink.findById(link.id);
    expect(after?.status).toBe('active');
    expect(String(after?.confirmedBy)).toBe(admin.id);
  });

  it('o‘chiq maktab kodi yaroqsiz; tokensiz 401; validatsiya 400', async () => {
    const A = await setupSchool('cl5');
    const B = await setupSchool('cl5b', { enabled: false });
    await makeParent({ phone: '+998901234567' });
    const { token } = await parentLogin('+998901234567');
    const code = await makeCode(B.school.id, B.student.id, B.admin.id);
    expect((await claim(token, code)).body.error.message).toBe(GENERIC);
    expect(
      (await request(app).post('/api/v1/parent/children/claim').send({ code, relation: 'father' }))
        .status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .post('/api/v1/parent/children/claim')
          .set(parentBearer(token))
          .send({ code })
      ).status,
    ).toBe(400);
    expect(A.school.id).toBeTruthy();
  });

  it("/parent/me: yopiq maktab farzandi sonida ham yo'q; Cache-Control private", async () => {
    const A = await setupSchool('me1');
    const B = await setupSchool('me1b', { enabled: false });
    const p = await makeParent({ phone: '+998901234567' });
    await linkParent(p.id, A.student);
    await linkParent(p.id, B.student);
    const { token } = await parentLogin('+998901234567');
    const me = await request(app).get('/api/v1/parent/me').set(parentBearer(token));
    expect(me.status).toBe(200);
    expect(me.body.data.childrenCount).toBe(1);
    expect(me.headers['cache-control']).toBe('private, no-store');
    expect(JSON.stringify(me.body)).not.toMatch(/passwordHash|chatId|schoolId/);
  });
});
