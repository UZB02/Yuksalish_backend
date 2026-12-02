import { User } from '../../models/User';
import { enqueueMany } from './telegram.outbox';
import { REPORT_SCOPE_ALL } from './telegram.superadmin';

/**
 * Ota-onalar hodisalari haqida maktab rahbariyatiga xabar: maktabning Telegram ulangan `school_admin` lari
 * (`parents.manage` bilan) + shu maktab (yoki hamma maktab) bo'yicha obuna superadminlar.
 * XODIM boti outbox'i orqali yuboriladi (ota-onalar botidan emas).
 */
export async function parentAdminRecipients(schoolId: string): Promise<string[]> {
  const [admins, supers] = await Promise.all([
    User.find({
      schoolId,
      role: 'school_admin',
      isActive: true,
      permissions: 'parents.manage',
      'telegram.chatId': { $ne: null },
    })
      .select('_id')
      .lean(),
    User.find({
      role: 'superadmin',
      isActive: true,
      'telegram.chatId': { $ne: null },
      'telegram.reportScope': { $in: [REPORT_SCOPE_ALL, schoolId] },
    })
      .select('_id')
      .lean(),
  ]);
  return [...new Set([...admins, ...supers].map((u) => String(u._id)))];
}

/** `dedupeBase:<userId>` kaliti bilan har oluvchiga bittadan (takroriy hodisa ikki marta ketmaydi) */
export async function notifySchoolAdmins(
  schoolId: string,
  msg: { text: string; kind: string; dedupeBase: string },
): Promise<number> {
  const ids = await parentAdminRecipients(schoolId);
  return enqueueMany(
    ids.map((userId) => ({
      userId,
      text: msg.text,
      kind: msg.kind,
      parseMode: 'HTML' as const,
      dedupeKey: `${msg.dedupeBase}:${userId}`,
    })),
  );
}
