import crypto from 'crypto';
import { readdir, rm, stat } from 'fs/promises';
import { Types } from 'mongoose';
import os from 'os';
import path from 'path';
import { logger } from '../../core/logger';
import {
  BACKUP_DELIVERY_TTL_DAYS,
  BackupDelivery,
  type IBackupDelivery,
  type IBackupDeliveryRecipient,
} from '../../models/BackupDelivery';
import { BackupRecipient } from '../../models/BackupRecipient';
import { BackupSettings } from '../../models/BackupSettings';
import { User } from '../../models/User';
import { clock, tashkentDate } from '../../utils/clock';
import { TelegramApiError } from './telegram.client';
import { encryptFileToAge, PART_BYTES, planParts } from './telegram.backup-crypto';
import { findLatestBackup, type BackupFile } from './telegram.backup-files';
import { backupTelegramManager, resolveBackupToken } from './telegram.backup-manager';
import { notifySuperadmins } from './telegram.backup-alerts';
import { eligibleRecipients } from './telegram.backup-recipients';

export const LEASE_MS = 60 * 60_000;
export const MANUAL_COOLDOWN_MS = 10 * 60_000;

/** Testlar kutishni almashtiradi (429 / qayta urinish) */
export const backupTiming = {
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
};

export type SkipReason =
  'disabled' | 'no_client' | 'no_key' | 'no_recipients' | 'no_file' | 'busy' | 'duplicate';

export interface DeliverOpts {
  kind: 'scheduled' | 'manual';
  triggeredBy?: string | null;
  /** Faqat testlar uchun (kichik qismlar) */
  partBytes?: number;
  /** Faqat testlar uchun: boshqa papka */
  dir?: string;
}

export type StartResult =
  | { started: true; deliveryId: string; done: Promise<IBackupDelivery> }
  | { started: false; reason: SkipReason };

/** Shu jarayonda hozir ishlatilayotgan vaqtinchalik fayllar (tozalash tegmaydi) */
const activeTemps = new Set<string>();

const hex = () => crypto.randomBytes(8).toString('hex');
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

async function ensureSettings() {
  await BackupSettings.updateOne(
    { key: 'backup' },
    { $setOnInsert: { key: 'backup' } },
    { upsert: true },
  );
}

/** Atomik ijara: bir vaqtda bitta yuborish (jarayonlar orasida ham). Egasining tasodifiy id si qaytadi, band bo'lsa null */
export async function acquireLease(now: Date): Promise<string | null> {
  await ensureSettings();
  const owner = hex();
  const got = await BackupSettings.findOneAndUpdate(
    { key: 'backup', $or: [{ lockUntil: null }, { lockUntil: { $lt: now } }] },
    { $set: { lockUntil: new Date(now.getTime() + LEASE_MS), lockOwner: owner } },
  );
  if (!got) return null;
  await reapStaleDeliveries(now);
  return owner;
}

/** Ijarani faqat egasi uzaytiradi. Egasi almashgan bo'lsa false */
export async function extendLease(owner: string, now: Date): Promise<boolean> {
  const r = await BackupSettings.updateOne(
    { key: 'backup', lockOwner: owner },
    { $set: { lockUntil: new Date(now.getTime() + LEASE_MS) } },
  );
  return r.matchedCount === 1;
}

/** Faqat egasi bo'shatadi: begona (muddati o'tib boshqasi olgan) ijaraga tegmaydi */
export async function releaseLease(owner: string): Promise<void> {
  await BackupSettings.updateOne(
    { key: 'backup', lockOwner: owner },
    { $set: { lockUntil: null, lockOwner: null } },
  );
}

/**
 * Tirikligi (heartbeatAt) LEASE_MS dan beri yangilanmagan 'sending' yozuvlar (jarayon o'ldi): xato deb belgilab, kalitni bo'shatadi.
 * startedAt bo'yicha EMAS: uzoq lekin tirik yuborish tegilmaydi.
 */
export async function reapStaleDeliveries(now: Date): Promise<void> {
  await BackupDelivery.updateMany(
    { status: 'sending', heartbeatAt: { $lt: new Date(now.getTime() - LEASE_MS) } },
    { $set: { status: 'failed', error: 'interrupted', scheduledKey: null, finishedAt: now } },
  );
}

/**
 * Yuborishni boshlaydi: shartlarni tekshiradi, ijarani oladi, delivery yozadi. `done` — tugaganda hal bo'ladi.
 * Rejali (scheduled) yuborish bir fayl uchun faqat bir marta (DB unique).
 */
export async function startBackupDelivery(opts: DeliverOpts): Promise<StartResult> {
  const cfg = await resolveBackupToken();
  if (!cfg.configured || !cfg.enabled) return { started: false, reason: 'disabled' };
  if (!backupTelegramManager.getClient()) return { started: false, reason: 'no_client' };
  const settings = await BackupSettings.findOne({ key: 'backup' });
  if (!settings?.publicKey) return { started: false, reason: 'no_key' };
  if (!(await eligibleRecipients()).length) return { started: false, reason: 'no_recipients' };
  const file = await findLatestBackup(opts.dir);
  if (!file) return { started: false, reason: 'no_file' };
  if (opts.kind === 'scheduled' && (await BackupDelivery.exists({ scheduledKey: file.name }))) {
    return { started: false, reason: 'duplicate' };
  }
  const now = clock.now();
  const owner = await acquireLease(now);
  if (!owner) return { started: false, reason: 'busy' };
  let delivery;
  try {
    delivery = await BackupDelivery.create({
      fileName: file.name,
      kind: opts.kind,
      scheduledKey: opts.kind === 'scheduled' ? file.name : null,
      status: 'sending',
      originalSize: file.size,
      triggeredBy: opts.triggeredBy ?? null,
      startedAt: now,
      heartbeatAt: now,
      expiresAt: new Date(now.getTime() + BACKUP_DELIVERY_TTL_DAYS * 86_400_000),
    });
  } catch (err) {
    await releaseLease(owner);
    if ((err as { code?: number }).code === 11000) return { started: false, reason: 'duplicate' };
    throw err;
  }
  const id = delivery._id;
  const done = runDelivery(id, file, settings.publicKey, opts, owner).catch(async (err) => {
    logger.error({ err: String(err) }, 'Zaxira yuborish kutilmagan xato');
    return (await BackupDelivery.findById(id))!;
  });
  return { started: true, deliveryId: id.toString(), done };
}

async function runDelivery(
  id: Types.ObjectId,
  file: BackupFile,
  publicKey: string,
  opts: DeliverOpts,
  owner: string,
): Promise<IBackupDelivery> {
  /** Ijara + delivery tirikligini yangilaydi; ijara boshqaga o'tgan bo'lsa to'xtaymiz */
  const beat = async () => {
    const now = clock.now();
    if (!(await extendLease(owner, now))) throw new Error('lease_lost');
    await BackupDelivery.updateOne({ _id: id }, { $set: { heartbeatAt: now } });
  };
  const tmp = path.join(os.tmpdir(), `yuksalish-backup-${hex()}.age`);
  activeTemps.add(tmp);
  try {
    const enc = await encryptFileToAge(file.path, tmp, publicKey);
    const base = file.name;
    const parts = planParts(base, enc.size, opts.partBytes ?? PART_BYTES);
    await BackupDelivery.updateOne(
      { _id: id },
      { $set: { encryptedSize: enc.size, sha256: enc.sha256, parts: parts.length } },
    );
    await beat();
    const recipients = await eligibleRecipients();
    const results: IBackupDeliveryRecipient[] = [];
    for (const r of recipients) {
      // Yuborishdan oldin qayta tekshiruv: shu orada o'chirilgan/nofaol/rolidan ayrilgan bo'lsa o'tkazib yuboramiz
      const still =
        (await BackupRecipient.exists({ userId: r.userId, chatId: r.chatId })) &&
        (await User.exists({ _id: r.userId, role: 'superadmin', isActive: true }));
      if (!still) continue;
      let error: string | null = null;
      try {
        for (let i = 0; i < parts.length; i++) {
          const p = parts[i]!;
          await beat();
          await sendWithRetry(
            r.chatId,
            { filename: p.name, path: tmp, start: p.start, end: p.end },
            buildCaption(file, enc, parts.length, i),
          );
        }
      } catch (err) {
        if (err instanceof Error && err.message === 'lease_lost') throw err;
        error = err instanceof TelegramApiError ? describeError(err) : 'send_failed';
        if (err instanceof TelegramApiError && err.code === 403) {
          // Foydalanuvchi botni bloklagan: ulanishni uzamiz
          await BackupRecipient.deleteOne({ userId: r.userId });
        }
      }
      results.push({ userId: r.userId, ok: error === null, error });
    }
    const okCount = results.filter((r) => r.ok).length;
    const status =
      okCount === results.length && okCount > 0 ? 'sent' : okCount > 0 ? 'partial' : 'failed';
    return await finish(id, status, results, status === 'sent' ? null : 'recipients_failed');
  } catch (err) {
    logger.error({ err: String(err) }, 'Zaxira shifrlash/yuborish xatosi');
    const lost = err instanceof Error && err.message === 'lease_lost';
    return await finish(id, 'failed', [], lost ? 'lease_lost' : 'encrypt_failed');
  } finally {
    activeTemps.delete(tmp);
    await rm(tmp, { force: true }).catch(() => undefined);
    await releaseLease(owner).catch(() => undefined);
  }
}

/** Jarayon o'lib qolgan yuborishdan qolgan vaqtinchalik shifrlangan fayllar (10 daqiqadan eskilari) */
export async function cleanupStaleTempFiles(now: Date = new Date()): Promise<number> {
  let n = 0;
  try {
    const dir = os.tmpdir();
    for (const name of await readdir(dir)) {
      if (!/^yuksalish-backup-[0-9a-f]{16}.age$/.test(name)) continue;
      const full = path.join(dir, name);
      if (activeTemps.has(full)) continue;
      try {
        const st = await stat(full);
        if (st.isFile() && now.getTime() - st.mtime.getTime() > 10 * 60_000) {
          await rm(full, { force: true });
          n++;
        }
      } catch {
        // boshqasi o'chirib ulgurgan
      }
    }
  } catch (err) {
    logger.warn({ err: String(err) }, 'Zaxira vaqtinchalik fayllarini tozalab bo‘lmadi');
  }
  return n;
}

/** Telegram izohi (<= 1024 belgi): asl nom, hajm, sha256, qism, ochish va birlashtirish buyruqlari (fayl buzilmaydigan, -o bilan) */
export function buildCaption(
  file: { name: string; size: number },
  enc: { size: number; sha256: string },
  total: number,
  index: number,
): string {
  const n = file.name;
  const lines = [
    `Zaxira: ${n}`,
    `Asl hajmi: ${mb(file.size)}; shifrlangan: ${mb(enc.size)}`,
    `SHA-256 (birlashtirilgan .age): ${enc.sha256}`,
  ];
  if (total > 1) lines.push(`Qism ${index + 1}/${total}`);
  if (index === 0) {
    // Asosiy yo'l dasturlashsiz: admin panel brauzerda birlashtiradi va ochadi (fayllar serverga ketmaydi)
    lines.push(
      total > 1
        ? 'Ochish: barcha qismlarni yuklab oling → admin panel, Sozlamalar → Telegram bot → Zaxira boti → "Zaxirani ochish".'
        : 'Ochish: admin panel, Sozlamalar → Telegram bot → Zaxira boti → "Zaxirani ochish".',
    );
    if (total > 1) {
      lines.push(
        'Birlashtirish: barcha qismlarni tartib bilan.',
        `Linux: cat ${n}.age.part* > ${n}.age`,
        `Windows (cmd): copy /b ${n}.age.part01 + ${n}.age.part02 + ... ${n}.age`,
      );
    }
    lines.push(`age CLI: age -d -i key.txt -o ${n} ${n}.age`);
  }
  return lines.join('\n').slice(0, 1024);
}

function describeError(err: TelegramApiError): string {
  if (err.code === 403) return 'bot_blocked';
  if (err.network) return 'network';
  return `telegram_${err.code ?? 'error'}`;
}

/** 429: retry_after ni kutib qayta (3 martagacha); tarmoq/5xx: 2 marta qayta; boshqa 4xx darhol */
async function sendWithRetry(
  chatId: number,
  doc: { filename: string; path: string; start: number; end: number },
  caption: string,
): Promise<void> {
  const client = backupTelegramManager.getClient();
  if (!client?.sendDocument) throw new TelegramApiError('no_client', { network: true });
  let attempt = 0;
  for (;;) {
    try {
      await client.sendDocument(chatId, doc, caption);
      return;
    } catch (err) {
      attempt++;
      const e = err instanceof TelegramApiError ? err : null;
      if (e?.code === 429 && attempt <= 3) {
        await backupTiming.sleep(Math.min(Math.max(1, e.retryAfter ?? 1), 300) * 1000);
        continue;
      }
      const transient = e && (e.network || (e.code !== undefined && e.code >= 500));
      if (transient && attempt <= 2) {
        await backupTiming.sleep(2000 * attempt);
        continue;
      }
      throw err;
    }
  }
}

async function finish(
  id: Types.ObjectId,
  status: 'sent' | 'partial' | 'failed',
  recipients: IBackupDeliveryRecipient[],
  error: string | null,
): Promise<IBackupDelivery> {
  const now = clock.now();
  // 'sending', yoki yuborish davomida reap qilingan ('interrupted') yozuvni yakunlaymiz
  const open: Record<string, unknown> = {
    _id: id,
    $or: [{ status: 'sending' }, { status: 'failed', error: 'interrupted' }],
  };
  const base = { status, recipients, error, finishedAt: now, heartbeatAt: now };
  const update = async (set: Record<string, unknown>) =>
    (await BackupDelivery.findOneAndUpdate(
      open as never,
      { $set: set },
      {
        returnDocument: 'after',
      },
    )) as IBackupDelivery | null;
  let doc: IBackupDelivery | null;
  if (status === 'failed') {
    // Hech kimga yetmasa kalit bo'shatiladi: keyingi daqiqalarda cheklangan qayta urinish mumkin
    doc = await update({ ...base, scheduledKey: null });
  } else {
    // Yetdi: reap kalitni bo'shatgan bo'lsa ham qayta tiklaymiz (takror yuborilmasin)
    const cur = await BackupDelivery.findById(id).select('kind fileName');
    const key = cur?.kind === 'scheduled' ? cur.fileName : null;
    try {
      doc = await update({ ...base, scheduledKey: key });
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      // Boshqa yuborish kalitni olib ulgurgan: kalitsiz yakunlaymiz
      doc = await update(base);
    }
  }
  if (!doc) return (await BackupDelivery.findById(id))!;
  if (status !== 'sent') {
    const text =
      status === 'failed'
        ? `Zaxira nusxasi yuborilmadi (${doc.fileName}). Zaxira botini va ulangan superadminlarni tekshiring.`
        : `Zaxira nusxasi ba'zi superadminlarga yetmadi (${doc.fileName}). Sozlamalardagi tarixni ko'ring.`;
    // Xabarnoma xatosi yuborish natijasini buzmasin
    try {
      await notifySuperadmins('fail', tashkentDate(now), text);
    } catch (err) {
      logger.error({ err: String(err) }, 'Zaxira xatosi haqida xabar yuborib bo‘lmadi');
    }
  }
  return doc;
}

/** Eng yangi fayl yoshi (soat) uchun yordamchi (mtime bo'yicha: soat mintaqasidan mustaqil) */
export const ageHours = (mtime: Date, now: Date = clock.now()) =>
  (now.getTime() - mtime.getTime()) / 3_600_000;
