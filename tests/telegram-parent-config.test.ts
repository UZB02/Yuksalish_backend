import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { TelegramBotConfig } from '../src/models/TelegramBotConfig';
import { decryptToken } from '../src/modules/telegram/telegram.crypto';
import { telegramManager } from '../src/modules/telegram/telegram.manager';
import { parentTelegramManager } from '../src/modules/telegram/telegram.parent-manager';
import { app, bearer, login, makeSchool, makeUser, useTestDb } from './helpers';
import {
  FakeTelegram,
  OTHER_TOKEN,
  PARENT_TOKEN,
  uninstallTelegram,
  VALID_TOKEN,
} from './helpers/telegram';

useTestDb();

const API = '/api/v1/telegram';
let fake: FakeTelegram;
let sa: string;

beforeEach(async () => {
  fake = new FakeTelegram();
  fake.install();
  await telegramManager.reload();
  await parentTelegramManager.reload();
  await makeUser({ username: 'sa', role: 'superadmin' });
  sa = (await login('sa')).token;
});
afterAll(uninstallTelegram);

const put = (body: object, token = sa) =>
  request(app).put(`${API}/parents-config`).set(bearer(token)).send(body);
const putStaff = (body: object) => request(app).put(`${API}/config`).set(bearer(sa)).send(body);

describe('GET/PUT/DELETE /telegram/parents-config', () => {
  it('boshlang‘ich holat: sozlanmagan, env zaxirasi yo‘q', async () => {
    const res = await request(app).get(`${API}/parents-config`).set(bearer(sa));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      configured: false,
      source: null,
      enabled: false,
      tokenLast4: null,
      status: 'stopped',
    });
  });

  it('faqat superadmin: school_admin va teacher 403, tokensiz 401', async () => {
    const school = await makeSchool('s1');
    await makeUser({ username: 'adm', role: 'school_admin', schoolId: school.id });
    await makeUser({ username: 'tch', role: 'teacher', schoolId: school.id });
    for (const u of ['adm', 'tch']) {
      const t = (await login(u)).token;
      expect((await request(app).get(`${API}/parents-config`).set(bearer(t))).status).toBe(403);
      expect((await put({ enabled: false }, t)).status).toBe(403);
      expect((await request(app).delete(`${API}/parents-config`).set(bearer(t))).status).toBe(403);
    }
    expect((await request(app).get(`${API}/parents-config`)).status).toBe(401);
  });

  it('token shifrlanadi, bot ishga tushadi, token hech qayerda qaytmaydi (faqat oxirgi 4 belgi)', async () => {
    const res = await put({ token: `  ${PARENT_TOKEN}  ` });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      configured: true,
      source: 'db',
      enabled: true,
      tokenLast4: PARENT_TOKEN.slice(-4),
      botUsername: 'yuksalish_parents_bot',
      status: 'running',
    });
    expect(fake.started).toEqual([PARENT_TOKEN]);
    expect(parentTelegramManager.isRunning()).toBe(true);
    // Xodim boti tegilmadi
    expect(telegramManager.isRunning()).toBe(false);

    const get = await request(app).get(`${API}/parents-config`).set(bearer(sa));
    const dump = JSON.stringify([res.body, get.body]);
    expect(dump).not.toContain(PARENT_TOKEN);
    expect(dump).not.toContain(PARENT_TOKEN.split(':')[1]);

    const doc = await TelegramBotConfig.findOne({ key: 'parents' });
    expect(doc?.tokenEnc).toBeTruthy();
    expect(doc?.tokenEnc).not.toContain(PARENT_TOKEN);
    expect(decryptToken(doc!.tokenEnc!)).toBe(PARENT_TOKEN);
    // Platforma hujjati yaratilmagan
    expect(await TelegramBotConfig.countDocuments({ key: 'platform' })).toBe(0);

    const audit = await AuditLog.findOne({ action: 'telegram.parents_config.update' });
    expect(JSON.stringify(audit)).not.toContain(PARENT_TOKEN);
  });

  it('xodim botiga kiritilgan token 400, teskarisi ham 400; ikkala bot mustaqil ishlaydi', async () => {
    expect((await putStaff({ token: VALID_TOKEN })).status).toBe(200);
    const clash = await put({ token: VALID_TOKEN });
    expect(clash.status).toBe(400);
    expect(JSON.stringify(clash.body)).not.toContain(VALID_TOKEN);
    expect(await TelegramBotConfig.countDocuments({ key: 'parents' })).toBe(0);

    expect((await put({ token: PARENT_TOKEN })).status).toBe(200);
    expect(telegramManager.isRunning()).toBe(true);
    expect(parentTelegramManager.isRunning()).toBe(true);

    // Teskari yo'nalish: xodim boti ota-onalar tokeniga o'zgartirilmaydi
    fake.validTokens.set(PARENT_TOKEN, { username: 'p', name: 'p' });
    const back = await putStaff({ token: PARENT_TOKEN });
    expect(back.status).toBe(400);
  });

  it('noto‘g‘ri token 400; tokensiz enabled=true 400; enabled=false botni to‘xtatadi', async () => {
    expect((await put({ token: OTHER_TOKEN })).status).toBe(400); // fake: noma'lum token
    expect((await put({ enabled: true })).status).toBe(400);
    await put({ token: PARENT_TOKEN });
    const off = await put({ enabled: false });
    expect(off.body.data).toMatchObject({ enabled: false, status: 'stopped' });
    expect(parentTelegramManager.isRunning()).toBe(false);
  });

  it('DELETE: sozlama o‘chadi va bot to‘xtaydi', async () => {
    await put({ token: PARENT_TOKEN });
    const del = await request(app).delete(`${API}/parents-config`).set(bearer(sa));
    expect(del.status).toBe(200);
    expect(del.body.data).toMatchObject({ configured: false, status: 'stopped' });
    expect(await TelegramBotConfig.countDocuments({ key: 'parents' })).toBe(0);
  });
});
