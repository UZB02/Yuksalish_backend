import { Types } from 'mongoose';
import { logger } from '../../core/logger';
import { Parent } from '../../models/Parent';
import { ParentTelegramOutbox } from '../../models/ParentTelegramOutbox';
import { auditService } from '../audit/audit.service';
import { recordAnnouncementDelivery } from '../parent-announcements/announcements.delivery';
import { deliverWithImages } from '../parent-announcements/announcements.media';
import { TelegramApiError } from './telegram.client';
import { BATCH, CLEANUP_MS, MAX_ATTEMPTS, backoffMs, splitMessage } from './telegram.outbox';
import { parentTelegramManager } from './telegram.parent-manager';

export interface ParentEnqueueItem {
  parentId: string | Types.ObjectId;
  text: string;
  kind: string;
  dedupeKey?: string;
  parseMode?: 'HTML' | 'MarkdownV2';
  /** Odatda ota-onaning ulangan chati; uzilish xabari kabi hollarda aniq beriladi */
  chatId?: number;
  /** Eng erta yuborish vaqti (tungi soat yordamchisi: telegram.parent-quiet.ts) */
  sendAfter?: Date;
  priority?: number;
  /** Inline klaviatura: faqat OXIRGI bo'lakka qo'yiladi (matn bo'linsa) */
  replyMarkup?: ({ text: string; data: string } | { text: string; url: string })[][];
  /** Yuborish natijasi yoziladigan tashqi id (e'lon receipt'i): faqat oxirgi bo'lakka */
  refId?: string | Types.ObjectId;
  /** E'lon rasmlari bor: yuborishda shu e'lonning rasmlari matndan oldin/caption bilan yuboriladi (faqat oxirgi bo'lak) */
  mediaAnnId?: string | Types.ObjectId;
}

function rowsFor(item: ParentEnqueueItem, chatId: number) {
  const parts = splitMessage(item.text);
  return parts.map((text, i) => ({
    parentId: item.parentId,
    chatId,
    text,
    parseMode: item.parseMode ?? null,
    kind: item.kind,
    priority: item.priority ?? 0,
    ...(item.sendAfter ? { sendAfter: item.sendAfter } : {}),
    ...(item.dedupeKey
      ? { dedupeKey: parts.length > 1 ? `${item.dedupeKey}#${i + 1}` : item.dedupeKey }
      : {}),
    ...(i === parts.length - 1 && item.replyMarkup ? { replyMarkup: item.replyMarkup } : {}),
    ...(i === parts.length - 1 && item.refId ? { refId: item.refId } : {}),
    ...(i === parts.length - 1 && item.mediaAnnId ? { mediaAnnId: item.mediaAnnId } : {}),
  }));
}

/**
 * Ota-onalar navbatiga yozadi. Bot ishlamasa yoki ota-ona Telegramga ulanmagan/nofaol bo'lsa jim o'tkazib
 * yuboradi. Hech qachon tashlamaydi.
 */
export async function enqueueParentMessages(items: ParentEnqueueItem[]): Promise<number> {
  try {
    if (!items.length || !parentTelegramManager.isRunning()) return 0;
    const needLookup = items.filter((i) => i.chatId === undefined).map((i) => i.parentId);
    const chatByParent = new Map<string, number>();
    if (needLookup.length) {
      const parents = await Parent.find({
        _id: { $in: needLookup },
        isActive: true,
        'telegram.chatId': { $ne: null },
      }).select('+telegram.chatId');
      for (const p of parents) {
        if (typeof p.telegram.chatId === 'number')
          chatByParent.set(p.id as string, p.telegram.chatId);
      }
    }
    const docs = items.flatMap((i) => {
      const chatId = i.chatId ?? chatByParent.get(String(i.parentId));
      return chatId === undefined ? [] : rowsFor(i, chatId);
    });
    if (!docs.length) return 0;
    try {
      const res = await ParentTelegramOutbox.insertMany(docs, { ordered: false });
      return res.length;
    } catch (err) {
      const e = err as {
        code?: number;
        insertedDocs?: unknown[];
        writeErrors?: { code?: number }[];
      };
      const onlyDup =
        e.code === 11000 || (e.writeErrors?.length && e.writeErrors.every((w) => w.code === 11000));
      if (onlyDup) return e.insertedDocs?.length ?? 0;
      throw err;
    }
  } catch (err) {
    logger.error({ err }, 'Ota-onalar navbatiga yozib bo‘lmadi');
    return 0;
  }
}

export const parentTelegramNotify = {
  enqueue: (item: ParentEnqueueItem) => enqueueParentMessages([item]),
  enqueueMany: enqueueParentMessages,
};

/** Ota-onaning kutilayotgan xabarlarini bekor qiladi */
export async function cancelParentPending(parentId: Types.ObjectId | string, reason: string) {
  await ParentTelegramOutbox.updateMany(
    { parentId, status: 'pending' },
    {
      $set: {
        status: 'failed',
        lastError: reason,
        cleanupAt: new Date(Date.now() + CLEANUP_MS),
      },
    },
  );
}

const CLEAR_CHAT = {
  'telegram.chatId': null,
  'telegram.username': null,
  'telegram.linkedAt': null,
};

/**
 * Ota-onaning Telegram chatini uzadi va kutilayotgan xabarlarni bekor qiladi.
 * `phoneVerifiedAt` O'ZGARMAYDI (raqam egaligi tasdiqlangan; chatni qayta ulash mumkin).
 * Ulangan bo'lmasa null, aks holda eski chatId.
 */
export async function unlinkParentChat(
  parentId: Types.ObjectId | string,
  audit?: { actorId: string | null; reason: string; ip?: string },
): Promise<number | null> {
  const parent = await Parent.findOneAndUpdate(
    { _id: parentId, 'telegram.chatId': { $ne: null } },
    { $set: CLEAR_CHAT },
  ).select('+telegram.chatId');
  const chatId = parent?.telegram?.chatId ?? null;
  if (!parent || chatId === null) return null;
  await cancelParentPending(parent._id, 'unlinked');
  if (audit) {
    await auditService.log({
      ...(audit.actorId ? { userId: audit.actorId } : {}),
      action: 'parent.telegram_unlink',
      entity: 'parent',
      entityId: parent.id as string,
      after: { reason: audit.reason },
      ip: audit.ip,
    });
  }
  return chatId;
}

export interface ProcessResult {
  sent: number;
  failed: number;
  retried: number;
  rateLimited: boolean;
}

let busy = false;

/** Bir partiya yuboradi (xodim worker'i bilan bir xil qoidalar: 429 / 403 / 4xx / backoff) */
export async function processParentOutboxOnce(now: Date = new Date()): Promise<ProcessResult> {
  const result: ProcessResult = { sent: 0, failed: 0, retried: 0, rateLimited: false };
  const client = parentTelegramManager.getClient();
  if (!client || busy) return result;
  busy = true;
  try {
    const batch = await ParentTelegramOutbox.find({ status: 'pending', sendAfter: { $lte: now } })
      .sort({ priority: -1, sendAfter: 1, _id: 1 })
      .limit(BATCH);
    for (const m of batch) {
      const stillLinked = await Parent.exists({
        _id: m.parentId,
        isActive: true,
        'telegram.chatId': m.chatId,
      });
      if (!stillLinked) {
        await markFailed(m._id, 'unlinked', now);
        result.failed++;
        continue;
      }
      try {
        if (m.mediaAnnId) {
          if ((await deliverWithImages(client, m)) === 'withdrawn') {
            await markFailed(m._id, 'withdrawn', now);
            result.failed++;
            continue;
          }
        } else {
          await client.sendMessage(m.chatId, m.text, {
            parseMode: m.parseMode,
            ...(m.replyMarkup?.length ? { replyMarkup: m.replyMarkup } : {}),
          });
        }
        await ParentTelegramOutbox.updateOne(
          { _id: m._id },
          {
            $set: {
              status: 'sent',
              sentAt: now,
              lastError: null,
              cleanupAt: new Date(now.getTime() + CLEANUP_MS),
            },
            $inc: { attempts: 1 },
          },
        );
        await recordAnnouncementDelivery(m.refId, 'sent');
        result.sent++;
      } catch (err) {
        const e = err instanceof TelegramApiError ? err : null;
        if (e?.code === 429) {
          const wait = Math.max(1, e.retryAfter ?? 1) * 1000;
          await ParentTelegramOutbox.updateOne(
            { _id: m._id },
            { $set: { sendAfter: new Date(now.getTime() + wait), lastError: 'rate_limited' } },
          );
          result.rateLimited = true;
          result.retried++;
          break;
        }
        if (e?.code === 403) {
          // Ota-ona botni bloklagan: chat uziladi (Parent saqlanadi)
          await markFailed(m._id, 'bot_blocked', now, 1);
          await unlinkParentChat(m.parentId, { actorId: null, reason: 'bot_blocked' });
          result.failed++;
          continue;
        }
        const attempts = m.attempts + 1;
        const permanent = e?.code !== undefined && e.code >= 400 && e.code < 500;
        const msg = e ? e.message.slice(0, 200) : 'unknown_error';
        if (permanent || attempts >= MAX_ATTEMPTS) {
          await markFailed(m._id, msg, now, 1);
          result.failed++;
        } else {
          await ParentTelegramOutbox.updateOne(
            { _id: m._id },
            {
              $set: { sendAfter: new Date(now.getTime() + backoffMs(attempts)), lastError: msg },
              $inc: { attempts: 1 },
            },
          );
          result.retried++;
        }
      }
    }
  } catch (err) {
    logger.error({ err }, 'Ota-onalar outbox xatosi');
  } finally {
    busy = false;
  }
  return result;
}

async function markFailed(id: Types.ObjectId, error: string, now: Date, inc = 0) {
  const row = await ParentTelegramOutbox.findOneAndUpdate(
    { _id: id },
    {
      $set: { status: 'failed', lastError: error, cleanupAt: new Date(now.getTime() + CLEANUP_MS) },
      ...(inc ? { $inc: { attempts: inc } } : {}),
    },
  ).select('refId');
  await recordAnnouncementDelivery(row?.refId, 'failed');
}

let timer: NodeJS.Timeout | null = null;

export function startParentOutboxWorker(intervalMs = 2000): void {
  if (timer) return;
  timer = setInterval(() => {
    void processParentOutboxOnce();
  }, intervalMs);
  timer.unref();
}

export function stopParentOutboxWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
