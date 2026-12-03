import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { BackupDelivery } from '../src/models/BackupDelivery';
import { BackupRecipient } from '../src/models/BackupRecipient';
import { TelegramBotConfig } from '../src/models/TelegramBotConfig';
import { TelegramOutbox } from '../src/models/TelegramOutbox';
import { User } from '../src/models/User';
import { keyFingerprint } from '../src/modules/telegram/telegram.backup-events';
import { handleBackupIncoming } from '../src/modules/telegram/telegram.backup-bot';
import { backupTelegramManager } from '../src/modules/telegram/telegram.backup-manager';
import { decryptToken } from '../src/modules/telegram/telegram.crypto';
import { app, bearer, login, makeSchool, makeUser, useTestDb } from './helpers';
import { newAgeIdentity, newHybridAgeIdentity } from './helpers/age';
import { startBackupWorld, type BackupWorld } from './helpers/backup';
import {
  BACKUP_TOKEN,
  FakeTelegram,
  PARENT_TOKEN,
  uninstallTelegram,
  VALID_TOKEN,
} from './helpers/telegram';

useTestDb();

const API = '/api/v1/telegram/backup';
let fake: FakeTelegram;
let sa: string;
let saId: string;

beforeEach(async () => {
  fake = new FakeTelegram();
  fake.install();
  await backupTelegramManager.reload();
  const u = await makeUser({ username: 'sa', role: 'superadmin' });
  saId = u.id;
  sa = (await login('sa')).token;
});
afterEach(async () => {
  await backupTelegramManager.stop();
});
afterAll(uninstallTelegram);

const get = (p: string, t = sa) => request(app).get(`${API}${p}`).set(bearer(t));
const put = (body: object, t = sa) => request(app).put(`${API}/config`).set(bearer(t)).send(body);
const post = (p: string, t = sa) => request(app).post(`${API}${p}`).set(bearer(t));

describe('zaxira boti: ruxsat', () => {
  it('superadmin bo‘lmagan 403, tokensiz 401', async () => {
    const school = await makeSchool('s1');
    await makeUser({ username: 'adm', role: 'school_admin', schoolId: school.id });
    await makeUser({ username: 'tch', role: 'teacher', schoolId: school.id });
    for (const name of ['adm', 'tch']) {
      const t = (await login(name)).token;
      expect((await get('/config', t)).status).toBe(403);
      expect((await put({ enabled: false }, t)).status).toBe(403);
      expect((await request(app).delete(`${API}/config`).set(bearer(t))).status).toBe(403);
      expect((await post('/link', t)).status).toBe(403);
      expect((await request(app).delete(`${API}/recipients/${saId}`).set(bearer(t))).status).toBe(
        403,
      );
      expect((await get('/deliveries', t)).status).toBe(403);
      expect((await post('/send-now', t)).status).toBe(403);
    }
    expect((await request(app).get(`${API}/config`)).status).toBe(401);
  });
});

describe('GET/PUT/DELETE /telegram/backup/config', () => {
  it('boshlang‘ich holat', async () => {
    const res = await get('/config');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      configured: false,
      enabled: false,
      tokenLast4: null,
      publicKey: null,
      sendTime: '03:30',
      recipients: [],
      latestFile: null,
      lastDelivery: null,
    });
  });

  it('token hech bir javob va auditda yo‘q; bazada shifrlangan', async () => {
    const res = await put({ token: BACKUP_TOKEN });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      configured: true,
      enabled: true,
      tokenLast4: BACKUP_TOKEN.slice(-4),
      botUsername: 'yuksalish_backup_bot',
      status: 'running',
    });
    const secret = BACKUP_TOKEN.split(':')[1]!;
    const bodies = [JSON.stringify(res.body), JSON.stringify((await get('/config')).body)];
    for (const b of bodies) expect(b).not.toContain(secret);
    const logs = JSON.stringify(await AuditLog.find({}).lean());
    expect(logs).not.toContain(secret);
    expect(logs).toContain('telegram.backup_config.update');
    const doc = await TelegramBotConfig.findOne({ key: 'backup' });
    expect(doc!.tokenEnc).not.toContain(secret);
    expect(decryptToken(doc!.tokenEnc!)).toBe(BACKUP_TOKEN);
    expect(fake.started).toContain(BACKUP_TOKEN);
  });

  it('xodim yoki ota-onalar boti bilan bir xil token — 400', async () => {
    fake.validTokens.set(VALID_TOKEN, { username: 'x', name: 'x' });
    await request(app).put('/api/v1/telegram/config').set(bearer(sa)).send({ token: VALID_TOKEN });
    await request(app)
      .put('/api/v1/telegram/parents-config')
      .set(bearer(sa))
      .send({ token: PARENT_TOKEN });
    const a = await put({ token: VALID_TOKEN });
    expect(a.status).toBe(400);
    const b = await put({ token: PARENT_TOKEN });
    expect(b.status).toBe(400);
    expect(await TelegramBotConfig.findOne({ key: 'backup' })).toBeNull();
  });

  it('noto‘g‘ri token 400; tokensiz yoqish 400', async () => {
    expect((await put({ token: 'abc' })).status).toBe(400);
    expect((await put({ enabled: true })).status).toBe(400);
  });

  it('ochiq kalit va vaqt: noto‘g‘ri 400, to‘g‘ri saqlanadi', async () => {
    expect((await put({ publicKey: 'age1notakey' })).status).toBe(400);
    expect((await put({ publicKey: 'AGE-SECRET-KEY-1ABCDEFGHJKLMNPQRSTUVWXYZ' })).status).toBe(400);
    // bech32 nazorat yig'indisi buzilgan, lekin shakli to'g'ri
    const good = (await newAgeIdentity()).recipient;
    const broken = good.slice(0, -1) + (good.endsWith('q') ? 'p' : 'q');
    expect((await put({ publicKey: broken })).status).toBe(400);
    expect((await put({ sendTime: '25:00' })).status).toBe(400);
    expect((await put({})).status).toBe(400);
    const ok = await put({ publicKey: good, sendTime: '04:15' });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ publicKey: good, sendTime: '04:15', configured: false });
  });

  it('post-kvant gibrid kalit (age-keygen standarti, age1pq1...) qabul qilinadi; buzilgani 400', async () => {
    const pq = (await newHybridAgeIdentity()).recipient;
    expect(pq.startsWith('age1pq1')).toBe(true);
    const broken = pq.slice(0, -1) + (pq.endsWith('q') ? 'p' : 'q');
    expect((await put({ publicKey: broken })).status).toBe(400);
    const ok = await put({ publicKey: pq });
    expect(ok.status).toBe(200);
    expect(ok.body.data.publicKey).toBe(pq);
    // ML-KEM kalit yaratish yuklama ostida (to'liq parallel yugurish) sekinlashadi
  }, 30_000);

  it('DELETE: token, sozlama va ulanganlar o‘chadi', async () => {
    await put({ token: BACKUP_TOKEN });
    await BackupRecipient.create({ userId: saId, chatId: 5, linkedAt: new Date() });
    const res = await request(app).delete(`${API}/config`).set(bearer(sa));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ configured: false, recipients: [] });
    expect(await TelegramBotConfig.countDocuments({ key: 'backup' })).toBe(0);
    expect(await BackupRecipient.countDocuments()).toBe(0);
  });
});

describe('ulash: bot va recipient', () => {
  it('kod beriladi, /start <kod> superadminni ulaydi, kod bir martalik', async () => {
    expect((await post('/link')).status).toBe(409); // bot sozlanmagan
    await put({ token: BACKUP_TOKEN });
    const res = await post('/link');
    expect(res.status).toBe(200);
    const { code, url } = res.body.data;
    expect(url).toBe(`https://t.me/yuksalish_backup_bot?start=${code}`);

    const r = await handleBackupIncoming({
      chatId: 777,
      chatType: 'private',
      text: `/start ${code}`,
      username: 'boss',
    });
    expect(r).toMatch(/Ulandi/);
    const cfg = (await get('/config')).body.data;
    expect(cfg.recipients).toHaveLength(1);
    expect(cfg.recipients[0]).toMatchObject({ userId: saId, username: 'sa' });
    expect(JSON.stringify(cfg)).not.toContain('777'); // chat id chiqmaydi

    const again = await handleBackupIncoming({
      chatId: 778,
      chatType: 'private',
      text: `/start ${code}`,
      username: null,
    });
    expect(again).toMatch(/yaroqsiz/);
    expect(await BackupRecipient.countDocuments()).toBe(1);
  });

  it('boshqa xabarlar va guruh chatlari e‘tiborsiz; superadmin bo‘lmay qolgan foydalanuvchi ulanmaydi', async () => {
    await put({ token: BACKUP_TOKEN });
    expect(
      await handleBackupIncoming({ chatId: 1, chatType: 'private', text: 'salom', username: null }),
    ).toBeNull();
    expect(
      await handleBackupIncoming({
        chatId: 1,
        chatType: 'private',
        text: '/hisobot',
        username: null,
      }),
    ).toBeNull();
    expect(
      await handleBackupIncoming({
        chatId: 1,
        chatType: 'group',
        text: '/start x',
        username: null,
      }),
    ).toBeNull();
    expect(
      await handleBackupIncoming({
        chatId: 1,
        chatType: 'private',
        text: '/start',
        username: null,
      }),
    ).toMatch(/faqat zaxira/);

    const { code } = (await post('/link')).body.data;
    await User.updateOne(
      { _id: saId },
      { role: 'school_admin', schoolId: (await makeSchool('s2')).id },
    );
    const r = await handleBackupIncoming({
      chatId: 9,
      chatType: 'private',
      text: `/start ${code}`,
      username: null,
    });
    expect(r).toMatch(/yaroqsiz/);
    expect(await BackupRecipient.countDocuments()).toBe(0);
  });

  it('o‘zini yoki boshqasini uzish; yo‘q bo‘lsa 404', async () => {
    const other = await makeUser({ username: 'sa2', role: 'superadmin' });
    await BackupRecipient.create({ userId: saId, chatId: 1, linkedAt: new Date() });
    await BackupRecipient.create({ userId: other._id, chatId: 2, linkedAt: new Date() });
    expect(
      (await request(app).delete(`${API}/recipients/${other.id}`).set(bearer(sa))).status,
    ).toBe(200);
    expect((await request(app).delete(`${API}/recipients/${saId}`).set(bearer(sa))).status).toBe(
      200,
    );
    expect((await request(app).delete(`${API}/recipients/${saId}`).set(bearer(sa))).status).toBe(
      404,
    );
    expect((await request(app).delete(`${API}/recipients/xyz`).set(bearer(sa))).status).toBe(400);
    expect(await AuditLog.countDocuments({ action: 'telegram.backup_recipient.unlink' })).toBe(2);
  });
});

describe('deliveries va send-now', () => {
  let w: BackupWorld;
  beforeEach(async () => {
    await backupTelegramManager.stop();
    await TelegramBotConfig.deleteMany({});
    w = await startBackupWorld();
  });
  afterEach(async () => {
    await w.cleanup();
  });

  it('send-now: 202, fayl yuboriladi; 10 daqiqada ikkinchisi 429; yuborilmasa chegara sarflanmaydi', async () => {
    // ulangan superadmin yo'q -> 409, chegara sarflanmaydi
    const none = await post('/send-now');
    expect(none.status).toBe(409);
    await BackupRecipient.create({ userId: saId, chatId: 4242, linkedAt: new Date() });
    // fayl yo'q -> 409
    expect((await post('/send-now')).status).toBe(409);
    await w.addFile('yuksalish_2026-12-03_0300.archive.gz', Buffer.from('dump'));
    const res = await post('/send-now');
    expect(res.status).toBe(202);
    expect(res.body.data.status).toBe('sending');
    // fonda tugaguncha kutamiz
    for (let i = 0; i < 100; i++) {
      const d = await BackupDelivery.findById(res.body.data.deliveryId);
      if (d && d.status !== 'sending') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const list = await get('/deliveries');
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({
      kind: 'manual',
      status: 'sent',
      parts: 1,
      error: null,
    });
    expect(w.fake.docs).toHaveLength(1);
    expect(w.fake.docs[0]!.chatId).toBe(4242);
    expect((await post('/send-now')).status).toBe(429);
    expect(await AuditLog.countDocuments({ action: 'telegram.backup.send_now' })).toBe(1);
  });

  it('config: oxirgi nusxa yoshi va oxirgi yuborish ko‘rinadi', async () => {
    await w.addFile(
      'yuksalish_2026-12-03_0300.archive.gz',
      Buffer.from('x'.repeat(10)),
      new Date(Date.now() - 30 * 3_600_000),
    );
    const cfg = (await get('/config')).body.data;
    expect(cfg.latestFile).toMatchObject({
      name: 'yuksalish_2026-12-03_0300.archive.gz',
      size: 10,
      stale: true,
    });
    expect(cfg.latestFile.ageHours).toBeGreaterThan(29);
    expect(cfg.publicKey).toBe(w.recipient);
  });
});

describe('maxfiy o‘zgarishlar: audit va darhol xabarnoma', () => {
  let w: BackupWorld;
  beforeEach(async () => {
    await backupTelegramManager.stop();
    await TelegramBotConfig.deleteMany({});
    w = await startBackupWorld({ withKey: false });
    // ikkita faol superadmin xodim botiga ulangan (sa — beforeEach da yaratilgan)
    await User.updateOne({ _id: saId }, { 'telegram.chatId': 9001 });
    const other = await makeUser({ username: 'sa2', role: 'superadmin' });
    await User.updateOne({ _id: other._id }, { 'telegram.chatId': 9002 });
    await makeUser({ username: 'off', role: 'superadmin', isActive: false });
  });
  afterEach(async () => {
    await w.cleanup();
  });

  const rows = () => TelegramOutbox.find({ kind: 'backup_alert' }).sort({ _id: 1 });

  it('ochiq kalit almashtirilishi: auditda eski/yangi kalit va izi, barcha faol superadminlarga DARHOL, har safar yangi dedupe', async () => {
    const k1 = (await newAgeIdentity()).recipient;
    const k2 = (await newAgeIdentity()).recipient;
    expect((await put({ publicKey: k1 })).status).toBe(200);
    expect((await put({ publicKey: k2 })).status).toBe(200);
    expect((await put({ publicKey: k2 })).status).toBe(200); // o'zgarmadi: xabar yo'q
    const logs = await AuditLog.find({ action: 'telegram.backup_config.update' })
      .sort({ _id: 1 })
      .lean();
    const second = logs[1]!.after as Record<string, unknown>;
    expect(second).toMatchObject({
      publicKeyBefore: k1,
      publicKeyAfter: k2,
      publicKeyFingerprintBefore: keyFingerprint(k1),
      publicKeyFingerprintAfter: keyFingerprint(k2),
      publicKeyChanged: true,
    });
    const r = await rows();
    expect(r).toHaveLength(4); // 2 hodisa x 2 faol superadmin
    expect(r.map((x) => x.chatId).sort()).toEqual([9001, 9001, 9002, 9002]);
    expect(new Set(r.map((x) => x.dedupeKey)).size).toBe(4);
    expect(r[2]!.text).toContain(keyFingerprint(k1));
    expect(r[2]!.text).toContain(keyFingerprint(k2));
    expect(r[2]!.text).toContain('Test sa');
  });

  it('token almashtirilishi: xabar va auditda token matni yo‘q', async () => {
    await put({ token: BACKUP_TOKEN });
    const r = await rows();
    expect(r).toHaveLength(2);
    expect(r[0]!.text).toContain('token');
    const secret = BACKUP_TOKEN.split(':')[1]!;
    expect(JSON.stringify(r)).not.toContain(secret);
    expect(JSON.stringify(await AuditLog.find({}).lean())).not.toContain(secret);
  });

  it('yangi oluvchi ulanishi: audit va barcha faol superadminlarga xabar', async () => {
    await put({ token: BACKUP_TOKEN });
    await TelegramOutbox.deleteMany({});
    const { code } = (await post('/link')).body.data;
    await handleBackupIncoming({
      chatId: 321,
      chatType: 'private',
      text: `/start ${code}`,
      username: 'boss',
    });
    const r = await rows();
    expect(r).toHaveLength(2);
    expect(r[0]!.text).toContain('ulandi');
    expect(r[0]!.text).toContain('@sa');
    const a = await AuditLog.findOne({ action: 'telegram.backup_recipient.link' }).lean();
    expect(a).toBeTruthy();
  });
});

describe('boshqa botlar tokenni zaxira tokeniga tenglashtira olmaydi', () => {
  it('xodim va ota-onalar sozlamasi zaxira tokeni bilan 400', async () => {
    await put({ token: BACKUP_TOKEN });
    const staff = await request(app)
      .put('/api/v1/telegram/config')
      .set(bearer(sa))
      .send({ token: BACKUP_TOKEN });
    expect(staff.status).toBe(400);
    const parents = await request(app)
      .put('/api/v1/telegram/parents-config')
      .set(bearer(sa))
      .send({ token: BACKUP_TOKEN });
    expect(parents.status).toBe(400);
    expect(await TelegramBotConfig.countDocuments({ key: { $in: ['platform', 'parents'] } })).toBe(
      0,
    );
  });
});
