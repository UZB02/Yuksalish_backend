import { logger } from '../../core/logger';
import { BackupDelivery } from '../../models/BackupDelivery';
import { BackupSettings } from '../../models/BackupSettings';
import { clock } from '../../utils/clock';
import { runBackupAlerts } from './telegram.backup-alerts';
import { findLatestBackup } from './telegram.backup-files';
import { resolveBackupToken } from './telegram.backup-manager';
import {
  cleanupStaleTempFiles,
  reapStaleDeliveries,
  startBackupDelivery,
} from './telegram.backup-send';

export const MAX_SCHEDULED_ATTEMPTS = 3;
export const RETRY_AFTER_MS = 15 * 60_000;
export const ALERT_EVERY_MS = 30 * 60_000;
const TASHKENT_OFFSET_MS = 5 * 3_600_000;

let lastAlertAt = 0;
let tempCleaned = false;
/** Faqat testlar uchun */
export function resetBackupJobState() {
  lastAlertAt = 0;
  tempCleaned = false;
}

const hhmm = (d: Date) => new Date(d.getTime() + TASHKENT_OFFSET_MS).toISOString().slice(11, 16);

/**
 * Har daqiqa: sendTime (Asia/Tashkent) o'tgan va eng yangi fayl hali rejali yuborilmagan bo'lsa yuboradi
 * (jarayon o'sha daqiqada o'chiq bo'lsa ham keyin yetib oladi). Xato bilan tugagan fayl 15 daqiqadan so'ng
 * ko'pi bilan 3 martagacha qayta uriladi. Ogohlantirishlar har 30 daqiqada tekshiriladi (dedupe kuniga bir marta).
 */
export async function runBackupTick(now: Date = clock.now()): Promise<void> {
  // Jarayon ishga tushgach birinchi tick: o'lib qolgan yuborishdan qolgan vaqtinchalik fayllarni o'chiramiz
  if (!tempCleaned) {
    tempCleaned = true;
    await cleanupStaleTempFiles();
  }
  const cfg = await resolveBackupToken();
  if (!cfg.configured || !cfg.enabled) return;
  const settings = await BackupSettings.findOne({ key: 'backup' });
  await reapStaleDeliveries(now);
  const sendTime = settings?.sendTime ?? '03:30';
  if (hhmm(now) >= sendTime) {
    const latest = await findLatestBackup();
    if (latest && !(await BackupDelivery.exists({ scheduledKey: latest.name }))) {
      const failed = await BackupDelivery.find({
        fileName: latest.name,
        kind: 'scheduled',
        status: 'failed',
      })
        .sort({ startedAt: -1 })
        .limit(MAX_SCHEDULED_ATTEMPTS);
      const lastTry = failed[0]?.finishedAt ?? failed[0]?.startedAt ?? null;
      const wait = lastTry ? now.getTime() - lastTry.getTime() < RETRY_AFTER_MS : false;
      if (failed.length < MAX_SCHEDULED_ATTEMPTS && !wait) {
        const res = await startBackupDelivery({ kind: 'scheduled' });
        if (res.started) await res.done;
      }
    }
  }
  if (now.getTime() - lastAlertAt >= ALERT_EVERY_MS) {
    lastAlertAt = now.getTime();
    await runBackupAlerts(now);
  }
}

export function runBackupTickSafe(): Promise<void> {
  return runBackupTick().catch((err) =>
    logger.error({ err: String(err) }, 'Zaxira boti vazifasi xatosi'),
  );
}
