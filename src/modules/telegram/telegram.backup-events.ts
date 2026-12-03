import crypto from 'crypto';
import { logger } from '../../core/logger';
import { User } from '../../models/User';
import { clock } from '../../utils/clock';
import { enqueueMany } from './telegram.outbox';

/** Ochiq kalit barmoq izi (sha256 ning birinchi 12 belgisi); kalit maxfiy emas, lekin qisqa ko'rsatish uchun */
export const keyFingerprint = (k: string | null): string =>
  k ? crypto.createHash('sha256').update(k).digest('hex').slice(0, 12) : '—';

const tashkentStamp = (d: Date) =>
  new Date(d.getTime() + 5 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ');

/**
 * Maxfiy o'zgarish (kalit/token almashishi, yangi oluvchi) haqida BARCHA faol superadminlarga DARHOL xabar.
 * Har hodisa uchun yangi id: kuniga-bir dedupe emas. Hech qachon tashlamaydi, token matni kirmaydi.
 */
export async function notifyBackupEvent(what: string, now: Date = clock.now()): Promise<void> {
  try {
    const id = crypto.randomBytes(6).toString('hex');
    const supers = await User.find({
      role: 'superadmin',
      isActive: true,
      'telegram.chatId': { $ne: null },
    })
      .select('_id')
      .lean();
    await enqueueMany(
      supers.map((u) => ({
        userId: String(u._id),
        text: `Zaxira boti: ${what} (${tashkentStamp(now)} Toshkent). Bu siz bo'lmasangiz, zudlik bilan tekshiring.`,
        kind: 'backup_alert',
        dedupeKey: `backup:evt:${id}:${u._id}`,
      })),
    );
  } catch (err) {
    logger.error({ err: String(err) }, 'Zaxira hodisasi xabarnomasi xatosi');
  }
}
