import { Parent } from '../../models/Parent';
import { ParentAnnouncementReceipt } from '../../models/ParentAnnouncementReceipt';
import { clock } from '../../utils/clock';
import { isId } from '../../utils/helpers';
import type { CallbackResult, IncomingCallback } from '../telegram/telegram.client';
import { ACK_PREFIX, ackedKeyboard } from './announcements.texts';
import { ackReceipt, findVisible } from './parent-announcements.service';

/**
 * Ota-onalar boti: `ann_ack:<receiptId>` ("✓ Tanishdim"). Faqat receipt egasi (Parent.telegram.chatId == chat)
 * ack qila oladi; begona/eskirgan (qaytarib olingan, ko'rinmaydigan) callback faqat answerCallbackQuery oladi.
 */
export async function handleAnnouncementCallback(
  c: IncomingCallback,
): Promise<CallbackResult | null> {
  if (c.chatType !== 'private') return null;
  if (c.data === 'ann_done') return { answer: '✓' };
  if (!c.data.startsWith(ACK_PREFIX)) return null;
  const receiptId = c.data.slice(ACK_PREFIX.length);
  const stale = { answer: '—' };
  if (!isId(receiptId)) return stale;
  const receipt = await ParentAnnouncementReceipt.findById(receiptId).lean();
  if (!receipt) return stale;
  // Chat egasi serverda aniqlanadi: receipt egasining chatId si == callback chat
  const parent = await Parent.findOne({
    _id: receipt.parentId,
    isActive: true,
    'telegram.chatId': c.chatId,
  }).select('locale');
  if (!parent) return stale;
  const v = await findVisible(String(receipt.parentId), String(receipt.announcementId));
  if (!v) return stale;
  const done = await ackReceipt(v.receipt);
  return {
    answer: '✓',
    editKeyboard: ackedKeyboard(
      parent.locale,
      done.ackAt ?? clock.now(),
      String(receipt.announcementId),
    ),
  };
}
