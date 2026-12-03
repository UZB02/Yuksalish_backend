import { mkdir, mkdtemp, rm, utimes, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { env } from '../../src/config/env';
import { BackupRecipient } from '../../src/models/BackupRecipient';
import { BackupSettings } from '../../src/models/BackupSettings';
import { TelegramBotConfig } from '../../src/models/TelegramBotConfig';
import { User } from '../../src/models/User';
import { backupTelegramManager } from '../../src/modules/telegram/telegram.backup-manager';
import { encryptToken } from '../../src/modules/telegram/telegram.crypto';
import { telegramManager } from '../../src/modules/telegram/telegram.manager';
import { newAgeIdentity } from './age';
import { makeUser } from './index';
import { BACKUP_TOKEN, FakeTelegram, VALID_TOKEN } from './telegram';

export interface BackupWorld {
  fake: FakeTelegram;
  dir: string;
  identity: string;
  recipient: string;
  /** Yangi fayl yozadi; mtime ixtiyoriy */
  addFile(name: string, bytes: Buffer, mtime?: Date): Promise<string>;
  cleanup(): Promise<void>;
}

/** Soxta Telegram + ishlayotgan xodim boti (ogohlantirishlar uchun) va zaxira boti; vaqtinchalik zaxira papka */
export async function startBackupWorld(
  opts: { withKey?: boolean; enabled?: boolean } = {},
): Promise<BackupWorld> {
  const fake = new FakeTelegram();
  fake.install();
  await TelegramBotConfig.create({
    key: 'platform',
    tokenEnc: encryptToken(VALID_TOKEN),
    tokenLast4: VALID_TOKEN.slice(-4),
    botUsername: 'yuksalish_test_bot',
    enabled: true,
  });
  await telegramManager.reload();
  await TelegramBotConfig.create({
    key: 'backup',
    tokenEnc: encryptToken(BACKUP_TOKEN),
    tokenLast4: BACKUP_TOKEN.slice(-4),
    botUsername: 'yuksalish_backup_bot',
    enabled: opts.enabled ?? true,
  });
  await backupTelegramManager.reload();
  const { identity, recipient } = await newAgeIdentity();
  await BackupSettings.create({
    key: 'backup',
    publicKey: opts.withKey === false ? null : recipient,
  });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bk-test-'));
  await mkdir(dir, { recursive: true });
  env.BACKUP_DIR_RO = dir;
  return {
    fake,
    dir,
    identity,
    recipient,
    async addFile(name, bytes, mtime) {
      const p = path.join(dir, name);
      await writeFile(p, bytes);
      if (mtime) await utimes(p, mtime, mtime);
      return p;
    },
    async cleanup() {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Superadmin + zaxira botiga ulangan (BackupRecipient). staffChat berilsa xodim botiga ham ulanadi */
export async function makeBackupRecipient(username: string, chatId: number, staffChat?: number) {
  const u = await makeUser({ username, role: 'superadmin' });
  await BackupRecipient.create({ userId: u._id, chatId, username: null, linkedAt: new Date() });
  if (staffChat !== undefined)
    await User.updateOne({ _id: u._id }, { 'telegram.chatId': staffChat });
  return u;
}
