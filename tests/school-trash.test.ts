import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { School } from '../src/models/School';
import { TelegramOutbox } from '../src/models/TelegramOutbox';
import { User } from '../src/models/User';
import { handleIncoming } from '../src/modules/telegram/telegram.bot';
import {
  resetSchoolDeleteState,
  runSchoolTrashPurge,
} from '../src/modules/schools/schools.delete';
import { app, bearer, login, makeSchool, makeUser, PASSWORD, useTestDb } from './helpers';

useTestDb();

const API = '/api/v1/schools';
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);

let root: string;
let rootUser: Awaited<ReturnType<typeof makeUser>>;

const trash = (id: string, body: object, t = root) =>
  request(app).post(`${API}/${id}/delete`).set(bearer(t)).send(body);
const restore = (id: string, body: object, t = root) =>
  request(app).post(`${API}/${id}/restore`).set(bearer(t)).send(body);
const good = (name: string, extra: object = {}) => ({
  confirmName: name,
  password: PASSWORD,
  acknowledge: true,
  ...extra,
});

/** Maktab + o'qituvchi; maktab `inactiveDays` kun oldin nofaol qilingan */
async function seed(slug: string, inactiveDays = 2) {
  const school = await makeSchool(slug);
  const teacher = await makeUser({ username: `t-${slug}`, role: 'teacher', schoolId: school.id });
  await School.updateOne(
    { _id: school._id },
    { isActive: false, inactiveSince: daysAgo(inactiveDays) },
  );
  return { school, teacher };
}

beforeEach(async () => {
  resetSchoolDeleteState();
  rootUser = await makeUser({ username: 'root', role: 'superadmin' });
  root = (await login('root')).token;
});

describe('maktabni chiqindonga yuborish', () => {
  it('maktab darhol o‘chmaydi: chiqindonga tushadi, ma‘lumot joyida, audit yoziladi', async () => {
    const { school, teacher } = await seed('a');
    const before = Date.now();
    const res = await trash(school.id, good(school.name, { retentionDays: 14 }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const s = await School.findById(school.id);
    expect(s).not.toBeNull();
    expect(s?.trashedAt).not.toBeNull();
    expect(s?.deletingAt).toBeNull();
    expect(String(s?.trashedBy)).toBe(rootUser.id);
    const ms = s!.purgeAfter!.getTime() - before;
    expect(ms).toBeGreaterThanOrEqual(14 * DAY - 5_000);
    expect(ms).toBeLessThanOrEqual(14 * DAY + 5_000);
    expect(await User.exists({ _id: teacher._id })).not.toBeNull();
    expect(await AuditLog.countDocuments({ action: 'school.trash', entityId: school.id })).toBe(1);
  });

  it('muddat standart 30 kun, 7–90 dan tashqari: 400', async () => {
    const { school } = await seed('a');
    expect((await trash(school.id, good(school.name, { retentionDays: 6 }))).status).toBe(400);
    expect((await trash(school.id, good(school.name, { retentionDays: 91 }))).status).toBe(400);
    expect((await School.findById(school.id))?.trashedAt).toBeNull();
    const before = Date.now();
    expect((await trash(school.id, good(school.name))).status).toBe(200);
    const s = await School.findById(school.id);
    expect(Math.round((s!.purgeAfter!.getTime() - before) / DAY)).toBe(30);
  });

  it('shartlar: faol 409, 24 soatdan kam nofaol 409, noto‘g‘ri nom/parol 400', async () => {
    const active = await makeSchool('act');
    expect((await trash(active.id, good(active.name))).status).toBe(409);

    const { school: fresh } = await seed('fresh', 0.5); // 12 soat
    const r = await trash(fresh.id, good(fresh.name));
    expect(r.status).toBe(409);
    expect(r.body.error.message).toMatch(/24 soat/);

    const { school } = await seed('a');
    expect((await trash(school.id, good('Boshqa'))).status).toBe(400);
    const wrong = await trash(school.id, good(school.name, { password: 'Notogri123' }));
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe('INVALID_PASSWORD');
    expect((await School.findById(school.id))?.trashedAt).toBeNull();
  });

  it('PATCH orqali nofaol qilish inactiveSince ni qo‘yadi: darhol chiqindonga yuborib bo‘lmaydi', async () => {
    const school = await makeSchool('a');
    const p = await request(app)
      .patch(`${API}/${school.id}`)
      .set(bearer(root))
      .send({ isActive: false });
    expect(p.status).toBe(200);
    expect(p.body.data.inactiveSince).not.toBeNull();
    expect((await trash(school.id, good(school.name))).status).toBe(409);
    // Qayta faollashtirish inactiveSince ni tozalaydi
    const p2 = await request(app).patch(`${API}/${school.id}`).set(bearer(root)).send({ isActive: true });
    expect(p2.body.data.inactiveSince).toBeNull();
  });

  it('allaqachon chiqindonda: 409; ro‘yxatda standart ko‘rinmaydi, trashed=true da ko‘rinadi', async () => {
    const { school } = await seed('a');
    await seed('b');
    expect((await trash(school.id, good(school.name))).status).toBe(200);
    expect((await trash(school.id, good(school.name))).status).toBe(409);

    const list = await request(app).get(API).set(bearer(root));
    expect(list.body.data.map((x: { slug: string }) => x.slug)).toEqual(['b']);
    const tr = await request(app).get(`${API}?trashed=true`).set(bearer(root));
    expect(tr.body.data.map((x: { slug: string }) => x.slug)).toEqual(['a']);
    expect(tr.body.data[0].purgeAfter).not.toBeNull();
  });

  it('navbatdagi Telegram xabarlari bekor qilinadi', async () => {
    const { school, teacher } = await seed('a');
    await TelegramOutbox.collection.insertOne({
      userId: teacher._id,
      chatId: 5,
      text: 'x',
      status: 'pending',
    });
    expect((await trash(school.id, good(school.name))).status).toBe(200);
    expect(await TelegramOutbox.countDocuments({ userId: teacher._id })).toBe(0);
  });
});

describe('chiqindondagi maktab hech qayerda ishlamaydi', () => {
  it('foydalanuvchi kira olmaydi, eski token rad etiladi, public 404, qayta faollashtirib bo‘lmaydi', async () => {
    const school = await makeSchool('a');
    await makeUser({ username: 't-a', role: 'teacher', schoolId: school.id });
    const token = (await login('t-a')).token;
    expect(token).toBeTruthy();
    await School.updateOne({ _id: school._id }, { isActive: false, inactiveSince: daysAgo(2) });
    expect((await trash(school.id, good(school.name))).status).toBe(200);

    expect((await login('t-a')).res.status).toBe(403); // "Maktab nofaol"
    expect((await request(app).get('/api/v1/auth/me').set(bearer(token))).status).toBe(401);
    expect((await request(app).get('/api/v1/public/a/config')).status).toBe(404);

    const p = await request(app)
      .patch(`${API}/${school.id}`)
      .set(bearer(root))
      .send({ isActive: true });
    expect(p.status).toBe(409);
    expect((await School.findById(school.id))?.isActive).toBe(false);
  });

  it('Telegram: o‘qituvchi buyruqlari javob bermaydi', async () => {
    const { school, teacher } = await seed('a');
    await User.updateOne({ _id: teacher._id }, { 'telegram.chatId': 777 });
    expect((await trash(school.id, good(school.name))).status).toBe(200);
    const reply = await handleIncoming({
      chatId: 777,
      chatType: 'private',
      text: '/bugun',
      username: 'u',
    });
    expect(reply).toMatch(/nofaol/);
  });
});

describe('chiqindondan tiklash', () => {
  it('parol bilan tiklanadi, maktab nofaol qoladi, 24 soat qayta boshlanadi', async () => {
    const { school, teacher } = await seed('a');
    expect((await trash(school.id, good(school.name))).status).toBe(200);

    const bad = await restore(school.id, { password: 'Notogri123' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_PASSWORD');
    expect((await restore(school.id, {})).status).toBe(400);

    const ok = await restore(school.id, { password: PASSWORD });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const s = await School.findById(school.id);
    expect(s?.trashedAt).toBeNull();
    expect(s?.purgeAfter).toBeNull();
    expect(s?.isActive).toBe(false);
    expect(await User.exists({ _id: teacher._id })).not.toBeNull();
    expect(await AuditLog.countDocuments({ action: 'school.restore' })).toBe(1);

    // Darhol qayta chiqindonga yuborib bo'lmaydi
    expect((await trash(school.id, good(school.name))).status).toBe(409);
    // Faollashtirsa bo'ladi
    const p = await request(app)
      .patch(`${API}/${school.id}`)
      .set(bearer(root))
      .send({ isActive: true });
    expect(p.status).toBe(200);
  });

  it('chiqindonda bo‘lmagan yoki o‘chirish boshlangan maktab: 409', async () => {
    const { school } = await seed('a');
    expect((await restore(school.id, { password: PASSWORD })).status).toBe(409);
    expect((await trash(school.id, good(school.name))).status).toBe(200);
    await School.updateOne({ _id: school._id }, { deletingAt: new Date() });
    expect((await restore(school.id, { password: PASSWORD })).status).toBe(409);
  });

  it('superadmin bo‘lmagan: 403', async () => {
    const school = await makeSchool('a');
    await makeUser({ username: 'adm', role: 'school_admin', schoolId: school.id });
    const adm = (await login('adm')).token;
    expect((await restore(school.id, { password: PASSWORD }, adm)).status).toBe(403);
    expect((await trash(school.id, good(school.name), adm)).status).toBe(403);
  });
});

describe('muddat tugagach fon purge', () => {
  it('muddat tugamaguncha hech narsa o‘chmaydi, tugagach butunlay o‘chadi (audit: system)', async () => {
    const { school, teacher } = await seed('a');
    const other = await seed('b'); // nofaol, lekin chiqindonda emas — tegilmaydi
    expect((await trash(school.id, good(school.name, { retentionDays: 7 }))).status).toBe(200);

    expect(await runSchoolTrashPurge(new Date(Date.now() + 6 * DAY))).toBe(0);
    expect(await School.findById(school.id)).not.toBeNull();

    expect(await runSchoolTrashPurge(new Date(Date.now() + 8 * DAY))).toBe(1);
    expect(await School.findById(school.id)).toBeNull();
    expect(await User.exists({ _id: teacher._id })).toBeNull();
    expect(await School.findById(other.school.id)).not.toBeNull();
    expect(await User.exists({ _id: other.teacher._id })).not.toBeNull();

    const done = await AuditLog.findOne({ action: 'school.delete', entityId: school.id }).lean();
    expect(String(done?.userId)).toBe(rootUser.id);
    expect((done?.after as { by?: string }).by).toBe('system');
  });

  it('tiklangan maktabni fon purge o‘chirmaydi', async () => {
    const { school } = await seed('a');
    expect((await trash(school.id, good(school.name, { retentionDays: 7 }))).status).toBe(200);
    expect((await restore(school.id, { password: PASSWORD })).status).toBe(200);
    expect(await runSchoolTrashPurge(new Date(Date.now() + 100 * DAY))).toBe(0);
    expect(await School.findById(school.id)).not.toBeNull();
  });

  it('muddatidan oldin qo‘lda purge (nom + parol) ishlaydi', async () => {
    const { school } = await seed('a');
    expect((await trash(school.id, good(school.name))).status).toBe(200);
    const r = await request(app)
      .post(`${API}/${school.id}/purge`)
      .set(bearer(root))
      .send(good(school.name));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.deleted).toBe(true);
    expect(await School.findById(school.id)).toBeNull();
  });
});
