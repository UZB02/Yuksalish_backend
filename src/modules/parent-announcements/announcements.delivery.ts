import type { Types } from 'mongoose';
import { logger } from '../../core/logger';
import { ParentAnnouncementReceipt } from '../../models/ParentAnnouncementReceipt';

/**
 * Ota-onalar outbox'i e'lon xabarini yuborgach (yoki yuborib bo'lmagach) receipt.tg ni yangilaydi.
 * Faqat `queued` holatdagi receipt o'zgaradi: bekor qilingan (`cancelled`) qaytib `sent` bo'lmaydi.
 * Xatosi yuborishni buzmaydi (best-effort).
 */
export async function recordAnnouncementDelivery(
  refId: Types.ObjectId | null | undefined,
  tg: 'sent' | 'failed',
): Promise<void> {
  if (!refId) return;
  try {
    await ParentAnnouncementReceipt.updateOne({ _id: refId, tg: 'queued' }, { $set: { tg } });
  } catch (err) {
    logger.error({ err }, "E'lon yetkazilish holatini yozib bo'lmadi");
  }
}
