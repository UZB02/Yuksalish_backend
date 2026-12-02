import crypto from 'crypto';
import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { Parent, type ParentDoc } from '../../models/Parent';
import { ParentLoginToken } from '../../models/ParentLoginToken';
import { clock } from '../../utils/clock';

export const LOGIN_TOKEN_TTL_MS = 10 * 60_000;

const sha256 = (v: string) => crypto.createHash('sha256').update(v).digest('hex');

/** Hamma muvaffaqiyatsizlik (yo'q / ishlatilgan / muddati o'tgan / nofaol / Telegram tasdig'i yo'q) bir xil xato */
export const invalidLoginTokenError = () =>
  AppError.unauthorized('Havola yaroqsiz yoki muddati tugagan. Botda /kirish ni qayta yuboring');

/**
 * Bir martalik kirish tokeni (10 daqiqa, bazada faqat sha256). Parentning oldingi ishlatilmagan tokenlari
 * o'chiriladi. Faqat Telegram bilan tasdiqlangan (`phoneVerifiedAt`) ota-ona uchun beriladi.
 */
export async function issueLoginToken(
  parent: Pick<ParentDoc, '_id' | 'phoneVerifiedAt'>,
): Promise<{ token: string; expiresAt: Date } | null> {
  if (!parent.phoneVerifiedAt) return null;
  // 24 bayt -> 32 belgi base64url
  const token = crypto.randomBytes(24).toString('base64url');
  const expiresAt = new Date(clock.now().getTime() + LOGIN_TOKEN_TTL_MS);
  await ParentLoginToken.deleteMany({ parentId: parent._id });
  await ParentLoginToken.create({ parentId: parent._id, tokenHash: sha256(token), expiresAt });
  return { token, expiresAt };
}

/** Atomik iste'mol: parallel ikki so'rovdan faqat bittasi o'tadi. Yaroqli ota-ona qaytadi, aks holda xato */
export async function redeemLoginToken(raw: string): Promise<ParentDoc> {
  const now = clock.now();
  const row = await ParentLoginToken.findOneAndUpdate(
    { tokenHash: sha256(raw), usedAt: null, expiresAt: { $gt: now } },
    { usedAt: now },
  );
  if (!row) throw invalidLoginTokenError();
  // Telegram tasdig'i va chat ulanishi hozir ham amalda bo'lishi shart (/stop yoki telefon o'zgarishidan keyin yo'q)
  const parent = await Parent.findOne({
    _id: row.parentId,
    isActive: true,
    phoneVerifiedAt: { $ne: null },
    'telegram.chatId': { $ne: null },
  });
  if (!parent) throw invalidLoginTokenError();
  return parent;
}

export const revokeLoginTokens = (parentId: Types.ObjectId | string) =>
  ParentLoginToken.deleteMany({ parentId });
