import type { IncomingMessage } from './telegram.client';
import { consumeBackupLink } from './telegram.backup-link';

const START_RE = /^\/start(?:@\w+)?(?:\s+(\S+))?\s*$/;
const ONLY_BACKUP =
  'Bu bot faqat zaxira nusxalari uchun. Ulash uchun sozlamalardagi havoladan foydalaning.';

/** Faqat shaxsiy chatda `/start <kod>`; qolgan xabarlarga javob berilmaydi */
export async function handleBackupIncoming(m: IncomingMessage): Promise<string | null> {
  if (m.chatType !== 'private') return null;
  const match = START_RE.exec(m.text.trim());
  if (!match) return null;
  const code = match[1];
  if (!code) return ONLY_BACKUP;
  const res = await consumeBackupLink(code, { chatId: m.chatId, username: m.username });
  if (!res.ok) return "Havola yaroqsiz yoki muddati o'tgan. Sozlamalardan yangisini oling.";
  return 'Ulandi. Zaxira nusxalari shu chatga shifrlangan fayl sifatida yuboriladi.';
}
