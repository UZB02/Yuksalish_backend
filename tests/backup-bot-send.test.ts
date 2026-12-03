import crypto from 'crypto';
import { existsSync } from 'fs';
import { mkdir, rm, symlink, utimes, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BackupDelivery } from '../src/models/BackupDelivery';
import { BackupRecipient } from '../src/models/BackupRecipient';
import { BackupSettings } from '../src/models/BackupSettings';
import { TelegramOutbox } from '../src/models/TelegramOutbox';
import { User } from '../src/models/User';
import { runBackupAlerts } from '../src/modules/telegram/telegram.backup-alerts';
import {
  encryptFileToAge,
  planParts,
  PART_BYTES,
} from '../src/modules/telegram/telegram.backup-crypto';
import { findLatestBackup } from '../src/modules/telegram/telegram.backup-files';
import { resetBackupJobState, runBackupTick } from '../src/modules/telegram/telegram.backup-job';
import {
  acquireLease,
  backupTiming,
  buildCaption,
  extendLease,
  reapStaleDeliveries,
  releaseLease,
  startBackupDelivery,
} from '../src/modules/telegram/telegram.backup-send';
import { TelegramApiError } from '../src/modules/telegram/telegram.client';
import { clock } from '../src/utils/clock';
import { makeUser, useTestDb } from './helpers';
import { ageDecrypt, newHybridAgeIdentity } from './helpers/age';
import { makeBackupRecipient, startBackupWorld, type BackupWorld } from './helpers/backup';
import { uninstallTelegram } from './helpers/telegram';

useTestDb();

let w: BackupWorld;
const NAME = 'yuksalish_2026-12-03_0300.archive.gz';

const sleepLog: number[] = [];
backupTiming.sleep = async (ms) => {
  sleepLog.push(ms);
};

beforeEach(async () => {
  sleepLog.length = 0;
  resetBackupJobState();
});
afterEach(async () => {
  await w?.cleanup();
});
afterAll(uninstallTelegram);

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

const decrypt = ageDecrypt;

describe('planParts', () => {
  it('chegaralar: <= 45 MiB bitta .age, undan katta qismlarga', () => {
    expect(PART_BYTES).toBe(45 * 1024 * 1024);
    expect(planParts('a', 0)).toEqual([{ name: 'a.age', start: 0, end: 0 }]);
    expect(planParts('a', PART_BYTES)).toEqual([{ name: 'a.age', start: 0, end: PART_BYTES - 1 }]);
    const two = planParts('a', PART_BYTES + 1);
    expect(two).toEqual([
      { name: 'a.age.part01', start: 0, end: PART_BYTES - 1 },
      { name: 'a.age.part02', start: PART_BYTES, end: PART_BYTES },
    ]);
    const exact = planParts('a', PART_BYTES * 3);
    expect(exact).toHaveLength(3);
    expect(exact[2]).toEqual({
      name: 'a.age.part03',
      start: PART_BYTES * 2,
      end: PART_BYTES * 3 - 1,
    });
    // qismlar bo'shliqsiz va ustma-ust tushmaydi
    const ps = planParts('a', 1000, 128);
    expect(ps[0]!.start).toBe(0);
    for (let i = 1; i < ps.length; i++) expect(ps[i]!.start).toBe(ps[i - 1]!.end + 1);
    expect(ps.at(-1)!.end).toBe(999);
  });
});

describe('encryptFileToAge: post-kvant gibrid kalit', () => {
  it('age1pq1 kalitiga shifrlangan fayl yopiq kalit bilan asl baytga ochiladi', async () => {
    const { identity, recipient } = await newHybridAgeIdentity();
    const dir = path.join(os.tmpdir(), `bk-pq-${crypto.randomBytes(4).toString('hex')}`);
    await mkdir(dir, { recursive: true });
    try {
      const plain = crypto.randomBytes(300_000);
      await writeFile(path.join(dir, 'a.gz'), plain);
      const r = await encryptFileToAge(path.join(dir, 'a.gz'), path.join(dir, 'a.age'), recipient);
      const { readFile } = await import('fs/promises');
      const enc = await readFile(path.join(dir, 'a.age'));
      expect(r.sha256).toBe(crypto.createHash('sha256').update(enc).digest('hex'));
      expect((await ageDecrypt(identity, enc)).equals(plain)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('findLatestBackup', () => {
  it('nom bo‘yicha eng yangisi; .tmp, symlink, papka va begona nomlar e‘tiborsiz', async () => {
    w = await startBackupWorld();
    await w.addFile('yuksalish_2026-12-01_0300.archive.gz', Buffer.from('a'));
    await w.addFile(
      'yuksalish_2026-12-02_0300.archive.gz',
      Buffer.from('bb'),
      new Date(2020, 0, 1),
    );
    await w.addFile('yuksalish_2026-12-04_0300.archive.gz.tmp', Buffer.from('tmp'));
    await w.addFile('other.archive.gz', Buffer.from('zzz'));
    await mkdir(path.join(w.dir, 'yuksalish_2026-12-09_0300.archive.gz'));
    try {
      await symlink(
        path.join(w.dir, 'other.archive.gz'),
        path.join(w.dir, 'yuksalish_2026-12-08_0300.archive.gz'),
      );
    } catch {
      // Windows'da symlink huquqi bo'lmasligi mumkin
    }
    const f = await findLatestBackup(w.dir);
    expect(f?.name).toBe('yuksalish_2026-12-02_0300.archive.gz');
    expect(f?.size).toBe(2);
    expect(await findLatestBackup(path.join(w.dir, 'yo-q'))).toBeNull();
  });
});

describe('yuborish', () => {
  it('shifrlangan fayl yopiq kalit bilan asl baytga ochiladi (bitta qism); vaqtinchalik fayl o‘chadi', async () => {
    w = await startBackupWorld();
    await makeBackupRecipient('sa1', 111);
    const original = crypto.randomBytes(300_000);
    await w.addFile(NAME, original);
    const res = await startBackupDelivery({ kind: 'scheduled' });
    expect(res.started).toBe(true);
    if (!res.started) return;
    const d = await res.done;
    expect(d.status).toBe('sent');
    expect(d.parts).toBe(1);
    expect(w.fake.docs).toHaveLength(1);
    const doc = w.fake.docs[0]!;
    expect(doc.filename).toBe(`${NAME}.age`);
    expect(doc.chatId).toBe(111);
    expect(d.sha256).toBe(sha(doc.data));
    expect(doc.caption).toContain(d.sha256!);
    expect(doc.caption).toContain(NAME);
    expect(doc.data.equals(original)).toBe(false);
    expect((await decrypt(w.identity, doc.data)).equals(original)).toBe(true);
    expect(existsSync(doc.path)).toBe(false);
    expect(d.originalSize).toBe(original.length);
    expect(d.encryptedSize).toBe(doc.data.length);
    expect(d.recipients).toHaveLength(1);
    expect(d.recipients[0]).toMatchObject({ ok: true });
  });

  it('qismlarga bo‘lingan: part01..NN birlashtirilsa ochiladi, sha256 mos', async () => {
    w = await startBackupWorld();
    await makeBackupRecipient('sa1', 111);
    await makeBackupRecipient('sa2', 222);
    const original = crypto.randomBytes(5000);
    await w.addFile(NAME, original);
    const res = await startBackupDelivery({ kind: 'manual', partBytes: 2048 });
    if (!res.started) throw new Error('boshlanmadi');
    const d = await res.done;
    expect([d.status, d.error]).toEqual(['sent', null]);
    expect(d.parts).toBeGreaterThan(2);
    for (const chat of [111, 222]) {
      const mine = w.fake.docs.filter((x) => x.chatId === chat);
      expect(mine).toHaveLength(d.parts);
      expect(mine.map((x) => x.filename)).toEqual(
        Array.from(
          { length: d.parts },
          (_, i) => `${NAME}.age.part${String(i + 1).padStart(2, '0')}`,
        ),
      );
      expect(mine.slice(0, -1).every((x) => x.data.length === 2048)).toBe(true);
      expect(mine[1]!.caption).toContain(`Qism 2/${d.parts}`);
      const joined = Buffer.concat(mine.map((x) => x.data));
      expect(sha(joined)).toBe(d.sha256);
      expect(joined.length).toBe(d.encryptedSize);
      expect((await decrypt(w.identity, joined)).equals(original)).toBe(true);
    }
  });

  it('takror yo‘q: ikki parallel chaqiruv va keyingi chaqiruv — bitta delivery, bir marta yuboriladi', async () => {
    w = await startBackupWorld();
    await makeBackupRecipient('sa1', 111);
    await w.addFile(NAME, crypto.randomBytes(2000));
    const [a, b] = await Promise.all([
      startBackupDelivery({ kind: 'scheduled' }),
      startBackupDelivery({ kind: 'scheduled' }),
    ]);
    const started = [a, b].filter((r) => r.started);
    expect(started).toHaveLength(1);
    await Promise.all(started.map((r) => (r.started ? r.done : null)));
    expect(await BackupDelivery.countDocuments({ kind: 'scheduled' })).toBe(1);
    expect(w.fake.docs).toHaveLength(1);
    const c = await startBackupDelivery({ kind: 'scheduled' });
    expect(c).toEqual({ started: false, reason: 'duplicate' });
    expect(w.fake.docs).toHaveLength(1);
  });

  it('ulanmagan, faol bo‘lmagan va superadmin bo‘lmay qolganlarga yuborilmaydi', async () => {
    w = await startBackupWorld();
    await w.addFile(NAME, crypto.randomBytes(500));
    // hech kim ulanmagan
    expect(await startBackupDelivery({ kind: 'manual' })).toEqual({
      started: false,
      reason: 'no_recipients',
    });
    const ok = await makeBackupRecipient('ok', 1);
    const off = await makeBackupRecipient('off', 2);
    const demoted = await makeBackupRecipient('dem', 3);
    await User.updateOne({ _id: off._id }, { isActive: false });
    await User.updateOne({ _id: demoted._id }, { role: 'teacher' });
    await makeUser({ username: 'unlinked', role: 'superadmin' }); // BackupRecipient yo'q
    const res = await startBackupDelivery({ kind: 'manual' });
    if (!res.started) throw new Error('boshlanmadi');
    const d = await res.done;
    expect(w.fake.docs.map((x) => x.chatId)).toEqual([1]);
    expect(d.recipients.map((r) => r.userId.toString())).toEqual([ok.id]);
    expect(d.status).toBe('sent');
  });

  it('kalit yoki bot yo‘q bo‘lsa boshlanmaydi', async () => {
    w = await startBackupWorld({ withKey: false });
    await makeBackupRecipient('sa1', 1);
    await w.addFile(NAME, Buffer.from('x'));
    expect(await startBackupDelivery({ kind: 'manual' })).toEqual({
      started: false,
      reason: 'no_key',
    });
    await BackupSettings.updateOne({}, { publicKey: w.recipient });
    expect(await startBackupDelivery({ kind: 'manual', dir: path.join(w.dir, 'yo-q') })).toEqual({
      started: false,
      reason: 'no_file',
    });
  });

  it('429: retry_after kutib qayta uriladi; 403: recipient uziladi va qisman natija; hech kimga yetmasa failed + ogohlantirish', async () => {
    w = await startBackupWorld();
    await makeBackupRecipient('sa1', 111, 9001); // xodim botiga ham ulangan: ogohlantirish oladi
    await w.addFile(NAME, crypto.randomBytes(500));
    w.fake.docErrors = [new TelegramApiError('Too Many Requests', { code: 429, retryAfter: 7 })];
    const res = await startBackupDelivery({ kind: 'manual' });
    if (!res.started) throw new Error('boshlanmadi');
    const d = await res.done;
    expect(d.status).toBe('sent');
    expect(sleepLog).toEqual([7000]);
    expect(w.fake.docs).toHaveLength(1);

    // 403: bot bloklangan
    w.fake.docs.length = 0;
    await BackupSettings.updateOne({}, { lockUntil: null });
    w.fake.docErrors = [
      new TelegramApiError('Forbidden: bot was blocked by the user', { code: 403 }),
    ];
    const r2 = await startBackupDelivery({ kind: 'manual' });
    if (!r2.started) throw new Error('boshlanmadi');
    const d2 = await r2.done;
    expect(d2.status).toBe('failed');
    expect(d2.recipients[0]).toMatchObject({ ok: false, error: 'bot_blocked' });
    expect(await BackupRecipient.countDocuments()).toBe(0);
    const alerts = await TelegramOutbox.find({ kind: 'backup_alert' });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.chatId).toBe(9001);
    expect(alerts[0]!.dedupeKey).toMatch(/^backup:fail:\d{4}-\d{2}-\d{2}:/);
  });

  it('qisman: bir recipient yetdi, biri yo‘q', async () => {
    w = await startBackupWorld();
    await makeBackupRecipient('a', 1);
    await makeBackupRecipient('b', 2);
    await w.addFile(NAME, crypto.randomBytes(300));
    w.fake.docErrors = [null, new TelegramApiError('Bad Request: chat not found', { code: 400 })];
    const res = await startBackupDelivery({ kind: 'manual' });
    if (!res.started) throw new Error('boshlanmadi');
    const d = await res.done;
    expect(d.status).toBe('partial');
    expect(d.recipients.filter((r) => r.ok)).toHaveLength(1);
  });
});

describe('job (runBackupTick)', () => {
  // 2026-12-03 22:40 UTC = 2026-12-04 03:40 Toshkent
  const AFTER = new Date('2026-12-03T22:40:00Z');
  const BEFORE = new Date('2026-12-03T22:00:00Z'); // 03:00 Toshkent

  it('sendTime dan oldin yubormaydi, keyin bir marta yuboradi', async () => {
    w = await startBackupWorld();
    await makeBackupRecipient('sa1', 111);
    await w.addFile(NAME, crypto.randomBytes(400), AFTER);
    await runBackupTick(BEFORE);
    expect(w.fake.docs).toHaveLength(0);
    await runBackupTick(AFTER);
    expect(w.fake.docs).toHaveLength(1);
    await runBackupTick(new Date(AFTER.getTime() + 60_000));
    await runBackupTick(new Date(AFTER.getTime() + 120_000));
    expect(w.fake.docs).toHaveLength(1);
    expect(await BackupDelivery.countDocuments({ kind: 'scheduled', status: 'sent' })).toBe(1);
  });

  it('o‘chirilgan bot yubormaydi', async () => {
    w = await startBackupWorld({ enabled: false });
    await makeBackupRecipient('sa1', 111);
    await w.addFile(NAME, crypto.randomBytes(400), AFTER);
    await runBackupTick(AFTER);
    expect(w.fake.docs).toHaveLength(0);
    expect(await BackupDelivery.countDocuments()).toBe(0);
  });

  it('xato bilan tugasa 15 daqiqadan keyin qayta uriladi, ko‘pi bilan 3 marta', async () => {
    w = await startBackupWorld();
    await makeBackupRecipient('sa1', 111);
    await w.addFile(NAME, crypto.randomBytes(400), AFTER);
    const bad = () => new TelegramApiError('Bad Request', { code: 400 });
    w.fake.docErrors = [bad(), bad(), bad(), bad()];
    let t = AFTER.getTime();
    const tick = (ms: number) => {
      clock.set(() => new Date(ms));
      return runBackupTick(new Date(ms));
    };
    await tick(t);
    expect(await BackupDelivery.countDocuments({ status: 'failed' })).toBe(1);
    // 15 daqiqa o'tmagan: qayta urinmaydi
    await tick(t + 5 * 60_000);
    expect(await BackupDelivery.countDocuments()).toBe(1);
    for (let i = 0; i < 4; i++) {
      t += 16 * 60_000;
      await tick(t);
    }
    expect(await BackupDelivery.countDocuments({ kind: 'scheduled' })).toBe(3);
    expect(w.fake.docs).toHaveLength(0);
  });
});

describe('ogohlantirishlar', () => {
  const NOW = new Date('2026-12-04T10:00:00Z');

  it('eskirgan nusxa, ulangan superadmin yo‘q, kalit yo‘q — xodim botiga, kuniga bir marta', async () => {
    w = await startBackupWorld({ withKey: false });
    const boss = await makeUser({ username: 'boss', role: 'superadmin' });
    await User.updateOne({ _id: boss._id }, { 'telegram.chatId': 5005 });
    await makeUser({ username: 'nochat', role: 'superadmin' });
    await w.addFile(NAME, Buffer.from('x'), new Date(NOW.getTime() - 27 * 3_600_000));
    const fired = await runBackupAlerts(NOW);
    expect(fired.sort()).toEqual(['nokey', 'norecipient', 'stale']);
    const rows = await TelegramOutbox.find({ kind: 'backup_alert' });
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.chatId === 5005)).toBe(true);
    expect(rows.map((r) => r.dedupeKey!.split(':')[1]).sort()).toEqual([
      'nokey',
      'norecipient',
      'stale',
    ]);
    // takror: dedupe
    await runBackupAlerts(new Date(NOW.getTime() + 3_600_000));
    expect(await TelegramOutbox.countDocuments({ kind: 'backup_alert' })).toBe(3);
    // ertasi kuni yana
    await runBackupAlerts(new Date(NOW.getTime() + 24 * 3_600_000));
    expect(await TelegramOutbox.countDocuments({ kind: 'backup_alert' })).toBeGreaterThan(3);
  });

  it('nusxa yo‘q bo‘lsa ham stale; yangi nusxa va hammasi joyida bo‘lsa jim', async () => {
    w = await startBackupWorld();
    const boss = await makeBackupRecipient('boss', 1, 5005);
    expect(boss.id).toBeTruthy();
    expect(await runBackupAlerts(NOW)).toEqual(['stale']);
    await w.addFile(NAME, Buffer.from('x'), new Date(NOW.getTime() - 3_600_000));
    await TelegramOutbox.deleteMany({});
    expect(
      await runBackupAlerts(new Date(NOW.getTime() + 2 * 86_400_000 - 7_200_000 - 22 * 3_600_000)),
    ).toEqual([]);
    expect(await TelegramOutbox.countDocuments()).toBe(0);
  });

  it('bot o‘chirilgan bo‘lsa ogohlantirmaydi', async () => {
    w = await startBackupWorld({ withKey: false, enabled: false });
    expect(await runBackupAlerts(NOW)).toEqual([]);
  });
});

describe('izoh (caption)', () => {
  it('ochish buyrug‘i -o bilan (yo‘naltirishsiz), qismlar uchun birlashtirish ishorasi; 1024 dan oshmaydi', () => {
    const f = { name: NAME, size: 123_456_789 };
    const e = { size: 123_460_000, sha256: 'a'.repeat(64) };
    const one = buildCaption(f, e, 1, 0);
    expect(one).toContain(`age -d -i key.txt -o ${NAME} ${NAME}.age`);
    expect(one).not.toContain('>');
    expect(one).not.toContain('Qism');
    expect(one).toContain('Zaxirani ochish');
    const first = buildCaption(f, e, 3, 0);
    expect(first).toContain(`cat ${NAME}.age.part* > ${NAME}.age`);
    expect(first).toContain(`copy /b ${NAME}.age.part01 + ${NAME}.age.part02`);
    expect(first).toContain('Qism 1/3');
    expect(first.length).toBeLessThanOrEqual(1024);
    expect(first).toContain('barcha qismlarni');
    // Real nom bilan oxirgi qator (age CLI) 1024 da kesilmaydi
    expect(first).toContain(`age -d -i key.txt -o ${NAME} ${NAME}.age`);
    const mid = buildCaption(f, e, 3, 1);
    expect(mid).toContain('Qism 2/3');
    expect(mid).not.toContain('copy /b');
  });
});

describe('ijara va tirik yuborish', () => {
  it('ijara egasi: begona owner bo‘shata ham, uzaytira ham olmaydi', async () => {
    w = await startBackupWorld();
    const now = new Date();
    const owner = await acquireLease(now);
    expect(owner).toBeTruthy();
    expect(await acquireLease(now)).toBeNull();
    await releaseLease('begona');
    expect(await acquireLease(now)).toBeNull();
    expect(await extendLease('begona', now)).toBe(false);
    expect(await extendLease(owner!, now)).toBe(true);
    await releaseLease(owner!);
    expect(await acquireLease(now)).toBeTruthy();
  });

  it('uzoq (lekin tirik) yuborish paytida reap/tick takror yuborishni boshlamaydi', async () => {
    w = await startBackupWorld();
    await makeBackupRecipient('sa1', 111);
    await w.addFile(NAME, crypto.randomBytes(5000));
    let t = new Date('2026-12-03T22:40:00Z').getTime();
    clock.set(() => new Date(t));
    w.fake.beforeDoc = async () => {
      // Har qism orasida 40 daqiqa: jami startedAt dan 1 soatdan oshadi, lekin har qism heartbeat beradi
      t += 40 * 60_000;
      await reapStaleDeliveries(new Date(t));
      await runBackupTick(new Date(t));
    };
    const res = await startBackupDelivery({ kind: 'scheduled', partBytes: 2048 });
    if (!res.started) throw new Error('boshlanmadi');
    const d = await res.done;
    expect(d.status).toBe('sent');
    expect(d.parts).toBeGreaterThan(2);
    expect(await BackupDelivery.countDocuments()).toBe(1);
    expect(w.fake.docs).toHaveLength(d.parts);
    // yakunda ham takror yo'q
    await runBackupTick(new Date(t + 60_000));
    expect(await BackupDelivery.countDocuments()).toBe(1);
  });

  it('haqiqatan o‘lik deb reap qilingan yuborish tugasa kalit qayta tiklanadi (takror yuborilmaydi)', async () => {
    w = await startBackupWorld();
    await makeBackupRecipient('sa1', 111);
    await w.addFile(NAME, crypto.randomBytes(300));
    const t0 = new Date('2026-12-03T22:40:00Z').getTime();
    clock.set(() => new Date(t0));
    w.fake.beforeDoc = async () => {
      // heartbeat dan 2 soat o'tdi deb reap (faqat reap, boshqa yuborish boshlanmaydi)
      await reapStaleDeliveries(new Date(t0 + 2 * 3_600_000));
      expect((await BackupDelivery.findOne({}))!.status).toBe('failed');
    };
    const res = await startBackupDelivery({ kind: 'scheduled' });
    if (!res.started) throw new Error('boshlanmadi');
    const d = await res.done;
    expect(d.status).toBe('sent');
    expect(d.scheduledKey).toBe(NAME);
    expect(await startBackupDelivery({ kind: 'scheduled' })).toEqual({
      started: false,
      reason: 'duplicate',
    });
  });

  it('ijara boshqaga o‘tsa yuborish to‘xtaydi (lease_lost) va begona ijarani bo‘shatmaydi', async () => {
    w = await startBackupWorld();
    await makeBackupRecipient('sa1', 111);
    await makeBackupRecipient('sa2', 222);
    await w.addFile(NAME, crypto.randomBytes(300));
    w.fake.beforeDoc = async (n) => {
      if (n === 1) await BackupSettings.updateOne({}, { lockOwner: 'boshqa' });
    };
    const res = await startBackupDelivery({ kind: 'scheduled' });
    if (!res.started) throw new Error('boshlanmadi');
    const d = await res.done;
    // birinchi recipientga ketdi, ikkinchisida beat() ijara yo'qolganini topdi
    expect(d.status === 'failed' || d.status === 'partial').toBe(true);
    expect(w.fake.docs.map((x) => x.chatId)).toEqual([111]);
    expect((await BackupSettings.findOne({}))!.lockOwner).toBe('boshqa');
  });
});

describe('yuborishdan oldin qayta tekshiruv va vaqtinchalik fayllar', () => {
  it('yuborish davomida nofaol bo‘lgan superadminga yuborilmaydi', async () => {
    w = await startBackupWorld();
    await makeBackupRecipient('a', 1);
    const b = await makeBackupRecipient('b', 2);
    await w.addFile(NAME, crypto.randomBytes(300));
    w.fake.beforeDoc = async (n) => {
      if (n === 1) await User.updateOne({ _id: b._id }, { isActive: false });
    };
    const res = await startBackupDelivery({ kind: 'manual' });
    if (!res.started) throw new Error('boshlanmadi');
    const d = await res.done;
    expect(w.fake.docs.map((x) => x.chatId)).toEqual([1]);
    expect(d.recipients).toHaveLength(1);
  });

  it('birinchi tick o‘lik yuborishdan qolgan eski yuksalish-backup-*.age ni o‘chiradi, yangisiga tegmaydi', async () => {
    w = await startBackupWorld();
    const old = path.join(
      os.tmpdir(),
      `yuksalish-backup-${crypto.randomBytes(8).toString('hex')}.age`,
    );
    const fresh = path.join(
      os.tmpdir(),
      `yuksalish-backup-${crypto.randomBytes(8).toString('hex')}.age`,
    );
    await writeFile(old, 'x');
    await writeFile(fresh, 'x');
    const past = new Date(Date.now() - 3_600_000);
    await utimes(old, past, past);
    resetBackupJobState();
    await runBackupTick(new Date());
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    await rm(fresh, { force: true });
  });
});
