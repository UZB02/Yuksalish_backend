import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../src/config/env';
import { AuditLog } from '../src/models/AuditLog';
import { Parent } from '../src/models/Parent';
import { ParentLink } from '../src/models/ParentLink';
import { ParentLoginToken } from '../src/models/ParentLoginToken';
import { ParentRefreshToken } from '../src/models/ParentRefreshToken';
import { ParentTelegramOutbox } from '../src/models/ParentTelegramOutbox';
import { TelegramBotConfig } from '../src/models/TelegramBotConfig';
import { TelegramOutbox } from '../src/models/TelegramOutbox';
import { User } from '../src/models/User';
import { encryptToken } from '../src/modules/telegram/telegram.crypto';
import { telegramManager } from '../src/modules/telegram/telegram.manager';
import { parentTelegramNotify } from '../src/modules/telegram/telegram.parent-outbox';
import { resetParentBotLimits } from '../src/modules/telegram/telegram.parent-bot';
import { app, bearer, login, makeUser, PASSWORD, useTestDb } from './helpers';
import { linkParent, makeParent, parentBearer, parentLogin, setupSchool } from './helpers/parents';
import { ownContact, replyText, say, startParentBot, textMsg } from './helpers/parent-telegram';
import { FakeTelegram, uninstallTelegram, VALID_TOKEN } from './helpers/telegram';

useTestDb();

const OLD = '+998901234567';
const NEW = '+998939998877';
let fake: FakeTelegram;
let sa: string;
let parentId: string;

const patch = (id: string, body: object, token = sa) =>
  request(app).patch(`/api/v1/parents/${id}/phone`).set(bearer(token)).send(body);
const body = (over: Record<string, unknown> = {}) => ({
  phone: NEW,
  phoneConfirm: '93 999 88 77',
  currentPassword: PASSWORD,
  ...over,
});

beforeEach(async () => {
  resetParentBotLimits();
  await telegramManager.reload();
  fake = await startParentBot();
  await makeUser({ username: 'sa', role: 'superadmin' });
  sa = (await login('sa')).token;
  parentId = (await makeParent({ phone: OLD, password: 'Parent123' })).id;
});
afterEach(() => {
  (env as unknown as { RATE_LIMIT_ENABLED: boolean }).RATE_LIMIT_ENABLED = false;
});
afterAll(uninstallTelegram);

describe('PATCH /parents/:parentId/phone', () => {
  it('faqat superadmin: school_admin (parents.manage bilan ham) va teacher 403, tokensiz 401', async () => {
    const { school, admin } = await setupSchool('s1');
    const tch = await makeUser({ username: 'tch', role: 'teacher', schoolId: school.id });
    expect(tch.id).toBeTruthy();
    const adm = (await login(admin.username)).token;
    expect((await patch(parentId, body(), adm)).status).toBe(403);
    const t = (await login('tch')).token;
    expect((await patch(parentId, body(), t)).status).toBe(403);
    expect(
      (await request(app).patch(`/api/v1/parents/${parentId}/phone`).send(body())).status,
    ).toBe(401);
    expect((await Parent.findById(parentId))?.phone).toBe(OLD);
  });

  it('muvaffaqiyat: telefon almashadi, tasdiq/chat/sessiya/token/navbat bekor, linklar qoladi, audit niqoblangan', async () => {
    const { student } = await setupSchool('s1');
    await linkParent(parentId, student);
    // Telegram bilan tasdiqlangan holat
    await Parent.updateOne(
      { _id: parentId },
      {
        phoneVerifiedAt: new Date(),
        'telegram.chatId': 111,
        'telegram.linkedAt': new Date(),
      },
    );
    const session = await parentLogin(OLD, 'Parent123');
    expect(session.res.status).toBe(200);
    await ParentLoginToken.create({
      parentId,
      tokenHash: 'h'.repeat(64),
      expiresAt: new Date(Date.now() + 60_000),
    });
    await ParentTelegramOutbox.create({ parentId, chatId: 111, text: 'x', kind: 't' });
    const tvBefore = (await Parent.findById(parentId))!.tokenVersion;

    const res = await patch(parentId, body());
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ id: parentId, phone: NEW, phoneVerifiedAt: null });

    const p = await Parent.findById(parentId).select('+telegram.chatId');
    expect(p).toMatchObject({ phone: NEW });
    expect(p?.phoneVerifiedAt ?? null).toBeNull();
    expect(p?.telegram.chatId ?? null).toBeNull();
    expect(p!.tokenVersion).toBe(tvBefore + 1);
    expect(await ParentRefreshToken.countDocuments({ parentId, revokedAt: null })).toBe(0);
    expect(await ParentLoginToken.countDocuments({ parentId })).toBe(0);
    expect((await ParentTelegramOutbox.findOne())?.status).toBe('failed');
    // eski access token yaroqsiz
    expect(
      (await request(app).get('/api/v1/parent/me').set(parentBearer(session.token))).status,
    ).toBe(401);
    // farzandlar qoladi
    expect(await ParentLink.countDocuments({ parentId, status: 'active' })).toBe(1);
    // eski chatga xabar
    const toOld = fake.sent.filter((s) => s.chatId === 111);
    expect(toOld).toHaveLength(1);
    expect(toOld[0]!.text).toContain('o‘zgartirildi');
    // chat uzilgani uchun bot xabari ketmaydi
    expect(await parentTelegramNotify.enqueue({ parentId, text: 'z', kind: 't' })).toBe(0);

    const audit = await AuditLog.findOne({ action: 'parent.phone_change' });
    expect(audit?.entityId).toBe(parentId);
    const dump = JSON.stringify(audit);
    expect(dump).not.toContain(OLD);
    expect(dump).not.toContain(NEW);
    expect(dump).toContain('+99890*****67');
    expect(dump).toContain('+99893*****77');

    // Parol saqlanadi: yangi raqam bilan kirish mumkin, eski raqam bilan yo'q
    expect((await parentLogin(NEW, 'Parent123')).res.status).toBe(200);
    expect((await parentLogin(OLD, 'Parent123')).res.status).toBe(401);
  });

  it('yangi raqam egasi Telegramda tasdiqlasa takeover: parol o‘chadi', async () => {
    await patch(parentId, body());
    await say(ownContact(555, NEW));
    const p = await Parent.findById(parentId).select('+passwordHash +telegram.chatId');
    expect(p?.passwordHash).toBeUndefined();
    expect(p?.phoneVerifiedAt).toBeTruthy();
    expect(p?.telegram.chatId).toBe(555);
    expect(await AuditLog.countDocuments({ action: 'parent.takeover' })).toBe(1);
    expect(replyText(await say(textMsg(555, '/farzandlar')))).toContain('farzand');
  });

  it('validatsiya: parol xato / yo‘q, raqamlar mos emas, yaroqsiz yoki bir xil raqam', async () => {
    expect((await patch(parentId, body({ currentPassword: 'Boshqa123' }))).status).toBe(400);
    expect((await patch(parentId, body({ currentPassword: undefined }))).status).toBe(400);
    expect((await patch(parentId, body({ phoneConfirm: '+998939998878' }))).status).toBe(400);
    expect((await patch(parentId, body({ phone: 'abc', phoneConfirm: 'abc' }))).status).toBe(400);
    expect((await patch(parentId, body({ phone: OLD, phoneConfirm: OLD }))).status).toBe(400);
    expect((await Parent.findById(parentId))?.phone).toBe(OLD);
    expect(await AuditLog.countDocuments({ action: 'parent.phone_change' })).toBe(0);
  });

  it('band raqam 409 (birlashtirish yo‘q); mavjud bo‘lmagan ota-ona 404', async () => {
    await makeParent({ phone: NEW, password: null });
    const res = await patch(parentId, body());
    expect(res.status).toBe(409);
    expect((await Parent.findById(parentId))?.phone).toBe(OLD);
    expect((await patch('64b000000000000000000000', body())).status).toBe(404);
    expect((await patch('nodid', body())).status).toBe(400);
  });

  it('parol xato urinishlari superadmin hisobini bloklash hisobiga yoziladi', async () => {
    await patch(parentId, body({ currentPassword: 'Boshqa123' }));
    const u = await User.findOne({ username: 'sa' });
    expect(u?.failedLoginCount).toBeGreaterThan(0);
  });

  it('limit: superadmin bo‘yicha soatiga 10', async () => {
    (env as unknown as { RATE_LIMIT_ENABLED: boolean }).RATE_LIMIT_ENABLED = true;
    for (let i = 0; i < 10; i++) {
      expect((await patch(parentId, body({ phoneConfirm: '+998939998878' }))).status).toBe(400);
    }
    expect((await patch(parentId, body())).status).toBe(429);
  });

  it('maktab adminlariga xodim boti xabari ketadi (faqat ota-onaning maktablari)', async () => {
    await TelegramBotConfig.create({
      key: 'platform',
      tokenEnc: encryptToken(VALID_TOKEN),
      tokenLast4: VALID_TOKEN.slice(-4),
      botUsername: 'yuksalish_test_bot',
      enabled: true,
    });
    await telegramManager.reload();
    const a = await setupSchool('s1');
    const b = await setupSchool('s2');
    await User.updateOne({ _id: a.admin.id }, { 'telegram.chatId': 501 });
    await User.updateOne({ _id: b.admin.id }, { 'telegram.chatId': 502 });
    await linkParent(parentId, a.student);

    expect((await patch(parentId, body())).status).toBe(200);
    const rows = await TelegramOutbox.find({ kind: 'parent_phone_change' });
    expect(rows.map((r) => r.chatId)).toEqual([501]);
    expect(rows[0]!.text).not.toContain(OLD);
    expect(rows[0]!.text).not.toContain(NEW);
  });

  it('admin ro‘yxatida phoneVerifiedAt ko‘rinadi', async () => {
    const { student, admin } = await setupSchool('s1');
    await linkParent(parentId, student);
    const adm = (await login(admin.username)).token;
    const url = `/api/v1/parents/students/${student.id}`;
    const before = await request(app).get(url).set(bearer(adm));
    expect(before.body.data.parents[0].parent.phoneVerifiedAt).toBeNull();
    await Parent.updateOne({ _id: parentId }, { phoneVerifiedAt: new Date() });
    const after = await request(app).get(url).set(bearer(adm));
    expect(after.body.data.parents[0].parent.phoneVerifiedAt).toBeTruthy();
  });
});
