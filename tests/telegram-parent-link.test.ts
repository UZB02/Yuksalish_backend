import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { Parent } from '../src/models/Parent';
import { ParentLink } from '../src/models/ParentLink';
import { ParentRefreshToken } from '../src/models/ParentRefreshToken';
import { Setting } from '../src/models/Setting';
import { Student } from '../src/models/Student';
import { TelegramBotConfig } from '../src/models/TelegramBotConfig';
import { TelegramOutbox } from '../src/models/TelegramOutbox';
import { User } from '../src/models/User';
import { listVisibleChildren } from '../src/modules/parent/parent.access';
import { encryptToken } from '../src/modules/telegram/telegram.crypto';
import { telegramManager } from '../src/modules/telegram/telegram.manager';
import { app, makeSchool, makeStudent, makeUser, useTestDb } from './helpers';
import {
  enableParents,
  linkParent,
  makeParent,
  parentBearer,
  parentLogin,
  setupSchool,
} from './helpers/parents';
import { ownContact, replyText, say, startParentBot, textMsg } from './helpers/parent-telegram';
import { FakeTelegram, uninstallTelegram, VALID_TOKEN } from './helpers/telegram';

useTestDb();

const PHONE = '+998901234567';
let fake: FakeTelegram;

beforeEach(async () => {
  await telegramManager.reload(); // oldingi testdan qolgan xodim boti to'xtaydi (sozlama bazadan tozalangan)
  fake = await startParentBot();
});
afterAll(uninstallTelegram);

const parentByPhone = (phone = PHONE) => Parent.findOne({ phone }).select('+telegram.chatId');
const linksOf = (parentId: string) => ParentLink.find({ parentId }).sort({ createdAt: 1 });

describe('contact: faqat o‘z kontakti', () => {
  it('o‘z kontakti: ota-ona yaratiladi, tasdiqlanadi, chat ulanadi, farzand active (phone_match)', async () => {
    const { school, student } = await setupSchool('s1');
    await Student_setPhone(student.id, '90 123-45-67');

    const reply = await say(ownContact(111, '998901234567'));
    const text = replyText(reply);
    expect(text).toContain('Karimov Aziz');
    expect(text).toContain('5-A');
    expect(text).toContain(school.name);
    expect(typeof reply === 'object' && reply?.removeKeyboard).toBe(true);

    const p = await parentByPhone();
    expect(p?.phoneVerifiedAt).toBeTruthy();
    expect(p?.passwordHash).toBeUndefined();
    expect(p?.telegram.chatId).toBe(111);
    const [l] = await linksOf(p!.id);
    expect(l).toMatchObject({ status: 'active', source: 'phone_match', relation: 'other' });
    expect(String(l!.schoolId)).toBe(school.id);
    expect((await listVisibleChildren(p!.id)).map((c) => c.fullName)).toEqual(['Karimov Aziz']);
    expect(await AuditLog.countDocuments({ action: 'parent.telegram_link', entityId: p!.id })).toBe(
      1,
    );
  });

  it('begona kontakt, forward, user_id yo‘q, qo‘lda yozilgan raqam: rad, ota-ona yaratilmaydi', async () => {
    const { student } = await setupSchool('s1');
    await Student_setPhone(student.id, PHONE);

    const foreign = ownContact(111, PHONE);
    foreign.contact = { phoneNumber: PHONE, userId: 999 };
    const forwarded = { ...ownContact(111, PHONE), forwarded: true };
    const noUser = ownContact(111, PHONE);
    noUser.contact = { phoneNumber: PHONE, userId: null };
    const noFrom = { ...ownContact(111, PHONE), fromId: null };
    const manual = textMsg(111, PHONE);
    for (const m of [foreign, forwarded, noUser, noFrom, manual]) {
      const reply = await say(m);
      const text = replyText(reply);
      expect(text).not.toContain('Karimov');
      expect(typeof reply === 'object' && reply?.contactButton).toBeTruthy();
    }
    // Rad sababi aytilmaydi
    expect(replyText(await say(foreign))).toContain('pastdagi tugmani bosing');
    expect(await Parent.countDocuments()).toBe(0);
    expect(await ParentLink.countDocuments()).toBe(0);
  });

  it('guruh chati e‘tiborsiz; chet el raqami rad', async () => {
    await setupSchool('s1');
    expect(await say({ ...ownContact(111, PHONE), chatType: 'group' })).toBeNull();
    expect(replyText(await say(ownContact(111, '+7 912 345 67 89')))).toContain('O‘zbekiston');
    expect(await Parent.countDocuments()).toBe(0);
  });
});

describe('bog‘lash qoidalari', () => {
  it('raqam ro‘yxatda yo‘q: ota-ona tasdiqlanadi, link yo‘q, /kod tavsiya qilinadi', async () => {
    await setupSchool('s1');
    const text = replyText(await say(ownContact(111, PHONE)));
    expect(text).toContain('/kod XXXX-XXXX');
    const p = await parentByPhone();
    expect(p?.phoneVerifiedAt).toBeTruthy();
    expect(await ParentLink.countDocuments()).toBe(0);
  });

  it('faol bo‘lmagan o‘quvchi, o‘chirilgan o‘quvchi va parents o‘chiq maktab bog‘lanmaydi', async () => {
    const a = await setupSchool('s1');
    const b = await setupSchool('s2', { enabled: false });
    const c = await setupSchool('s3');
    await Student_setPhone(a.student.id, PHONE, { status: 'left' });
    await Student_setPhone(b.student.id, PHONE);
    await Student_setPhone(c.student.id, PHONE, { isDeleted: true });
    await say(ownContact(111, PHONE));
    expect(await ParentLink.countDocuments()).toBe(0);
  });

  it('ko‘p maktab, ko‘p farzand: bitta ota-ona, ko‘p link; javobda maktab nomlari', async () => {
    const a = await setupSchool('s1');
    const b = await setupSchool('s2');
    const second = await makeStudent(a.school.id, a.cls.id, 'Karimova Dilnoza');
    await Student_setPhone(a.student.id, PHONE);
    await Student_setPhone(second.id, '+998 90 123 45 67');
    await Student_setPhone(b.student.id, '8 (90) 123-45-67');
    const text = replyText(await say(ownContact(111, PHONE)));
    expect(text).toContain(a.school.name);
    expect(text).toContain(b.school.name);
    expect(text).toContain('Karimova Dilnoza');
    const p = await parentByPhone();
    expect(await Parent.countDocuments()).toBe(1);
    expect(await ParentLink.countDocuments({ parentId: p!.id, status: 'active' })).toBe(3);
  });

  it('boshqa raqam yoki ko‘p raqamli maydon bog‘lanmaydi', async () => {
    const { student, cls, school } = await setupSchool('s1');
    const s2 = await makeStudent(school.id, cls.id, 'Aliyev Bobur');
    const s3 = await makeStudent(school.id, cls.id, 'Aliyev Sardor');
    await Student_setPhone(student.id, '+998901234568');
    await Student_setPhone(s2.id, '+998901234567 +998931112233'); // bir nechta raqam
    await Student_setPhone(s3.id, '+99890123456'); // qisqa
    await say(ownContact(111, PHONE));
    expect(await ParentLink.countDocuments()).toBe(0);
  });

  it('shubhali raqam (>=5 o‘quvchi yoki >=3 familiya) avtomatik bog‘lanmaydi', async () => {
    const a = await setupSchool('s1');
    for (const n of ['Aliyev A', 'Valiyev B', 'Soliyev C']) {
      const s = await makeStudent(a.school.id, a.cls.id, n);
      await Student_setPhone(s.id, PHONE);
    }
    await say(ownContact(111, PHONE));
    expect(await ParentLink.countDocuments()).toBe(0);
    await Parent.deleteMany({});

    const b = await setupSchool('s2');
    for (let i = 0; i < 5; i++) {
      const s = await makeStudent(b.school.id, b.cls.id, `Karimov Aka${i}`);
      await Student_setPhone(s.id, PHONE);
    }
    await say(ownContact(222, PHONE));
    expect(await ParentLink.countDocuments({ schoolId: b.school.id })).toBe(0);
  });

  it('aka-uka (bir familiya, <5): shubhali emas', async () => {
    const a = await setupSchool('s1');
    for (const n of ['Karimov Ali', 'Karimova Vali', 'Karimov Sami']) {
      const s = await makeStudent(a.school.id, a.cls.id, n);
      await Student_setPhone(s.id, PHONE);
    }
    await say(ownContact(111, PHONE));
    expect(await ParentLink.countDocuments({ status: 'active' })).toBe(3);
  });

  it('blocked link o‘zgarmaydi va javobda ko‘rinmaydi', async () => {
    const { student } = await setupSchool('s1');
    await Student_setPhone(student.id, PHONE);
    const p = await makeParent({ phone: PHONE, password: null });
    await linkParent(p.id, student, { status: 'blocked' });
    const text = replyText(await say(ownContact(111, PHONE)));
    expect(text).not.toContain('Karimov');
    const [l] = await linksOf(p.id);
    expect(l!.status).toBe('blocked');
    expect(await ParentLink.countDocuments()).toBe(1);
  });

  it('autoLinkByPhone=false: link pending, ko‘rinmaydi; true bo‘lgach qayta contact pendingni faollashtiradi', async () => {
    const { school, student } = await setupSchool('s1', { enabled: false });
    await enableParents(school.id, { autoLinkByPhone: false });
    await Student_setPhone(student.id, PHONE);
    const text = replyText(await say(ownContact(111, PHONE)));
    expect(text).toContain('tasdig‘ini kutmoqda');
    expect(text).toContain('Karimov Aziz');
    const p = await parentByPhone();
    const [l] = await linksOf(p!.id);
    expect(l).toMatchObject({ status: 'pending', source: 'phone_match' });
    expect(await listVisibleChildren(p!.id)).toHaveLength(0);

    await Setting.updateOne(
      { scope: 'school', schoolId: school.id, key: 'parents' },
      { $set: { 'value.autoLinkByPhone': true } },
    );
    await say(ownContact(111, PHONE));
    expect((await linksOf(p!.id))[0]!.status).toBe('active');
  });

  it('nofaol ota-ona: ulanmaydi', async () => {
    const { student } = await setupSchool('s1');
    await Student_setPhone(student.id, PHONE);
    await makeParent({ phone: PHONE, password: null, isActive: false });
    const text = replyText(await say(ownContact(111, PHONE)));
    expect(text).toContain('faol emas');
    const p = await parentByPhone();
    expect(p?.telegram.chatId ?? null).toBeNull();
    expect(await ParentLink.countDocuments()).toBe(0);
  });
});

describe('takeover: Telegram tasdiqlagan egasi ustun', () => {
  it('parol o‘chadi, sessiyalar bekor, linklar qayta tekshiriladi, audit', async () => {
    const { school, student, cls, admin } = await setupSchool('s1');
    const mk = (n: string, phone: string | null) =>
      makeStudent(school.id, cls.id, n, { parentPhone: phone });
    const sAdmin = await mk('Karimov Admin', null);
    const sInvite = await mk('Karimov Invite', '+998991111111');
    const sMatch = await mk('Karimov Match', PHONE);
    const sStale = await mk('Karimov Stale', '+998932223344'); // phone_match, lekin raqam endi mos emas
    const sBlocked = await mk('Karimov Blocked', PHONE);
    await Student_setPhone(student.id, null);

    const old = await makeParent({ phone: PHONE, password: 'Parent123' });
    await linkParent(old.id, sAdmin, { source: 'admin', createdBy: admin.id });
    await linkParent(old.id, sInvite, { source: 'invite_code' });
    await linkParent(old.id, sMatch, { source: 'phone_match' });
    await linkParent(old.id, sStale, { source: 'phone_match' });
    await linkParent(old.id, sBlocked, { status: 'blocked', source: 'phone_match' });
    const session = await parentLogin(PHONE, 'Parent123');
    expect(session.res.status).toBe(200);
    expect(await ParentRefreshToken.countDocuments({ parentId: old.id, revokedAt: null })).toBe(1);
    const tvBefore = (await Parent.findById(old.id))!.tokenVersion;

    await say(ownContact(111, PHONE));

    const p = await Parent.findById(old.id).select('+passwordHash +telegram.chatId');
    expect(p?.passwordHash).toBeUndefined();
    expect(p?.phoneVerifiedAt).toBeTruthy();
    expect(p?.telegram.chatId).toBe(111);
    expect(p!.tokenVersion).toBeGreaterThan(tvBefore);
    expect(await ParentRefreshToken.countDocuments({ parentId: old.id, revokedAt: null })).toBe(0);
    expect((await parentLogin(PHONE, 'Parent123')).res.status).toBe(401);
    // eski access token ham yaroqsiz (tokenVersion)
    const meRes = await request(app).get('/api/v1/parent/me').set(parentBearer(session.token));
    expect(meRes.status).toBe(401);

    const byStudent = new Map(
      (await ParentLink.find({ parentId: old.id })).map((l) => [String(l.studentId), l.status]),
    );
    expect(byStudent.get(sAdmin.id)).toBe('active');
    expect(byStudent.get(sInvite.id)).toBe('active');
    expect(byStudent.get(sMatch.id)).toBe('active');
    expect(byStudent.get(sStale.id)).toBe('pending');
    expect(byStudent.get(sBlocked.id)).toBe('blocked');
    expect(await AuditLog.countDocuments({ action: 'parent.takeover', entityId: old.id })).toBe(1);
  });

  it('tasdiqlangan ota-onada takeover yo‘q: parol saqlanadi, chat ko‘chadi', async () => {
    const { student } = await setupSchool('s1');
    await Student_setPhone(student.id, PHONE);
    const old = await makeParent({ phone: PHONE, password: 'Parent123' });
    await Parent.updateOne({ _id: old.id }, { phoneVerifiedAt: new Date() });
    await say(ownContact(111, PHONE));
    const p = await Parent.findById(old.id).select('+passwordHash');
    expect(p?.passwordHash).toBeTruthy();
    expect(await AuditLog.countDocuments({ action: 'parent.takeover' })).toBe(0);
    expect((await parentLogin(PHONE, 'Parent123')).res.status).toBe(200);
  });
});

describe('chat ko‘chishi', () => {
  it('boshqa Telegram hisobi shu raqamni tasdiqlasa chat ko‘chadi, eski chatga xabar boradi', async () => {
    const { student } = await setupSchool('s1');
    await Student_setPhone(student.id, PHONE);
    await say(ownContact(111, PHONE));
    await say(ownContact(222, PHONE));
    const p = await parentByPhone();
    expect(p?.telegram.chatId).toBe(222);
    expect(await Parent.countDocuments()).toBe(1);
    const toOld = fake.sent.filter((s) => s.chatId === 111);
    expect(toOld).toHaveLength(1);
    expect(toOld[0]!.text).toContain('boshqa Telegram hisobida');
    // eski chat endi ulangan emas
    expect(replyText(await say(textMsg(111, '/farzandlar')))).toContain('Avval raqamingizni');
    expect(replyText(await say(textMsg(222, '/farzandlar')))).toContain('Karimov Aziz');
  });

  it('bir chat — bir ota-ona: chat boshqa raqam kontaktini ulashsa avvalgisi uziladi', async () => {
    await setupSchool('s1');
    await say(ownContact(111, PHONE));
    await say(ownContact(111, '+998931112233'));
    const a = await parentByPhone(PHONE);
    const b = await parentByPhone('+998931112233');
    expect(a?.telegram.chatId ?? null).toBeNull();
    expect(b?.telegram.chatId).toBe(111);
  });
});

describe('adminlarga xabar (xodim boti orqali)', () => {
  async function startStaffBot() {
    await TelegramBotConfig.create({
      key: 'platform',
      tokenEnc: encryptToken(VALID_TOKEN),
      tokenLast4: VALID_TOKEN.slice(-4),
      botUsername: 'yuksalish_test_bot',
      enabled: true,
    });
    await telegramManager.reload();
  }
  const link = (id: string, chatId: number, extra: Record<string, unknown> = {}) =>
    User.updateOne({ _id: id }, { 'telegram.chatId': chatId, ...extra });

  it('maktab admini (parents.manage) va obuna superadmin oladi; ruxsatsiz admin, boshqa maktab, o‘qituvchi yo‘q; dedupe', async () => {
    await startStaffBot();
    const { school, student, admin } = await setupSchool('s1');
    const other = await makeSchool('s9');
    const noPerm = await makeUser({ username: 'np', role: 'school_admin', schoolId: school.id });
    const foreignAdmin = await makeUser({
      username: 'fa',
      role: 'school_admin',
      schoolId: other.id,
      permissions: ['parents.manage'],
    });
    const teacher = await makeUser({
      username: 'tch',
      role: 'teacher',
      schoolId: school.id,
      permissions: ['parents.manage'],
    });
    const subSa = await makeUser({ username: 'sa1', role: 'superadmin' });
    const otherSa = await makeUser({ username: 'sa2', role: 'superadmin' });
    await link(admin.id, 501);
    await link(noPerm.id, 502);
    await link(foreignAdmin.id, 503);
    await link(teacher.id, 504);
    await link(subSa.id, 505, { 'telegram.reportScope': school.id });
    await link(otherSa.id, 506, { 'telegram.reportScope': other.id });
    await Student_setPhone(student.id, PHONE);

    await say(ownContact(111, PHONE));
    const rows = await TelegramOutbox.find({ kind: 'parent_new' });
    expect(rows.map((r) => r.chatId).sort()).toEqual([501, 505]);
    expect(rows[0]!.dedupeKey).toMatch(/^pnew:[0-9a-f]{24}:[0-9a-f]{24}$/);
    expect(rows[0]!.text).toContain('Karimov Aziz');
    expect(rows[0]!.text).not.toContain(PHONE); // raqam niqoblangan

    // Qayta contact: yangi link yo'q -> yangi xabar yo'q
    await say(ownContact(111, PHONE));
    expect(await TelegramOutbox.countDocuments({ kind: 'parent_new' })).toBe(2);
  });

  it('takeover haqida ham xabar ketadi', async () => {
    await startStaffBot();
    const { student, admin } = await setupSchool('s1');
    await link(admin.id, 501);
    const old = await makeParent({ phone: PHONE, password: 'Parent123' });
    await linkParent(old.id, student, { source: 'admin' });
    await say(ownContact(111, PHONE));
    const rows = await TelegramOutbox.find({ kind: 'parent_takeover' });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.chatId).toBe(501);
    expect(rows[0]!.dedupeKey).toMatch(/^ptake:/);
  });

  it('xodim boti ishlamasa ulanish baribir bajariladi', async () => {
    const { student, admin } = await setupSchool('s1');
    await link(admin.id, 501);
    await Student_setPhone(student.id, PHONE);
    await say(ownContact(111, PHONE));
    expect(await ParentLink.countDocuments({ status: 'active' })).toBe(1);
    expect(await TelegramOutbox.countDocuments()).toBe(0);
  });
});

// ---- yordamchi ----
async function Student_setPhone(
  id: string,
  phone: string | null,
  extra: Record<string, unknown> = {},
) {
  await Student.updateOne({ _id: id }, { $set: { parentPhone: phone, ...extra } });
}
