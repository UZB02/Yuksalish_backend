import { BackupSettings } from '../../models/BackupSettings';
import { User } from '../../models/User';
import { clock, tashkentDate } from '../../utils/clock';
import { findLatestBackup } from './telegram.backup-files';
import { resolveBackupToken } from './telegram.backup-manager';
import { eligibleRecipients } from './telegram.backup-recipients';
import { enqueueMany } from './telegram.outbox';

export const STALE_HOURS = 26;

export type BackupAlertKind = 'fail' | 'stale' | 'norecipient' | 'nokey';

/** Faol, Telegram (xodim boti) ulangan superadminlarga: kuniga bir marta (`backup:<tur>:<sana>:<userId>`) */
export async function notifySuperadmins(
  kind: BackupAlertKind,
  date: string,
  text: string,
): Promise<number> {
  const supers = await User.find({
    role: 'superadmin',
    isActive: true,
    'telegram.chatId': { $ne: null },
  })
    .select('_id')
    .lean();
  return enqueueMany(
    supers.map((u) => ({
      userId: String(u._id),
      text,
      kind: 'backup_alert',
      dedupeKey: `backup:${kind}:${date}:${u._id}`,
    })),
  );
}

/** Yoshi/ulanish/kalit ogohlantirishlari (zaxira boti yoqilgan bo'lsagina). Qaytadi: yuborilgan turlar */
export async function runBackupAlerts(now: Date = clock.now()): Promise<BackupAlertKind[]> {
  const cfg = await resolveBackupToken();
  if (!cfg.configured || !cfg.enabled) return [];
  const date = tashkentDate(now);
  const fired: BackupAlertKind[] = [];
  const settings = await BackupSettings.findOne({ key: 'backup' });
  if (!settings?.publicKey) {
    await notifySuperadmins(
      'nokey',
      date,
      'Zaxira boti yoqilgan, lekin shifrlash uchun ochiq kalit kiritilmagan. Sozlamalarda age ochiq kalitni kiriting.',
    );
    fired.push('nokey');
  }
  // Ulangan va faol superadmin
  if (!(await eligibleRecipients()).length) {
    await notifySuperadmins(
      'norecipient',
      date,
      'Zaxira boti yoqilgan, lekin ulangan superadmin yo\'q. Sozlamalardan "Botga ulash" ni bosing.',
    );
    fired.push('norecipient');
  }
  const latest = await findLatestBackup();
  if (!latest || (now.getTime() - latest.mtime.getTime()) / 3_600_000 > STALE_HOURS) {
    await notifySuperadmins(
      'stale',
      date,
      latest
        ? `Eng yangi zaxira nusxasi ${STALE_HOURS} soatdan eski (${latest.name}). Serverdagi backup.sh ni tekshiring.`
        : 'Zaxira papkasida nusxa topilmadi. Serverdagi backup.sh ni tekshiring.',
    );
    fired.push('stale');
  }
  return fired;
}
