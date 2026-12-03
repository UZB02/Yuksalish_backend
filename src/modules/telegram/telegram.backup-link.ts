import crypto from 'crypto';
import { BackupLinkToken } from '../../models/BackupLinkToken';
import { BackupRecipient } from '../../models/BackupRecipient';
import { User } from '../../models/User';
import { clock } from '../../utils/clock';
import { notifyBackupEvent } from './telegram.backup-events';
import { auditService } from '../audit/audit.service';

export const BACKUP_LINK_TTL_MS = 15 * 60_000;

const sha256 = (v: string) => crypto.createHash('sha256').update(v).digest('hex');

/** Bir martalik kod; foydalanuvchining oldingi kodlari o'chiriladi. Faqat xesh saqlanadi */
export async function issueBackupLinkToken(
  userId: string,
): Promise<{ token: string; expiresAt: Date }> {
  const token = crypto.randomBytes(24).toString('base64url');
  const expiresAt = new Date(clock.now().getTime() + BACKUP_LINK_TTL_MS);
  await BackupLinkToken.deleteMany({ userId });
  await BackupLinkToken.create({ userId, tokenHash: sha256(token), expiresAt });
  return { token, expiresAt };
}

export type BackupLinkResult = { ok: true; fullName: string } | { ok: false };

/** /start <kod>: kodni atomik iste'mol qiladi, chatni superadminga ulaydi (bitta chat — bitta superadmin) */
export async function consumeBackupLink(
  rawToken: string,
  chat: { chatId: number; username: string | null },
): Promise<BackupLinkResult> {
  const row = await BackupLinkToken.findOneAndDelete({
    tokenHash: sha256(rawToken),
    expiresAt: { $gt: clock.now() },
  });
  if (!row) return { ok: false };
  const user = await User.findById(row.userId).select('fullName username isActive role');
  if (!user || !user.isActive || user.role !== 'superadmin') return { ok: false };
  await BackupRecipient.deleteMany({ chatId: chat.chatId, userId: { $ne: user._id } });
  await BackupRecipient.findOneAndUpdate(
    { userId: user._id },
    { $set: { chatId: chat.chatId, username: chat.username, linkedAt: clock.now() } },
    { upsert: true },
  );
  await auditService.log({
    userId: user._id.toString(),
    action: 'telegram.backup_recipient.link',
    entity: 'backup_recipient',
    entityId: user._id.toString(),
    after: { username: chat.username, fullName: user.fullName },
  });
  await notifyBackupEvent(
    `${user.fullName} (@${user.username}) zaxira nusxalari oluvchisi sifatida ulandi${chat.username ? ` (Telegram @${chat.username})` : ''}`,
  );
  return { ok: true, fullName: user.fullName };
}
