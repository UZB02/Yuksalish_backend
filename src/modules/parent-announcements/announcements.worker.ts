import { env } from '../../config/env';
import { logger } from '../../core/logger';
import { ParentAnnouncement, type ParentAnnouncementDoc } from '../../models/ParentAnnouncement';
import { ParentAnnouncementImage } from '../../models/ParentAnnouncementImage';
import { ParentAnnouncementReceipt } from '../../models/ParentAnnouncementReceipt';
import { ParentTelegramOutbox } from '../../models/ParentTelegramOutbox';
import { School } from '../../models/School';
import { clock } from '../../utils/clock';
import { VisibleCache } from '../parent-notify/parent-notify.recipients';
import { CLEANUP_MS } from '../telegram/telegram.outbox';
import { parentTelegramManager } from '../telegram/telegram.parent-manager';
import { enqueueParentMessages, type ParentEnqueueItem } from '../telegram/telegram.parent-outbox';
import { parentSendAfter, quietAwareSendAfter } from '../telegram/telegram.parent-quiet';
import { resolveRecipients, type AnnouncementRecipient } from './announcements.audience';
import { announcementStats } from './announcements.stats';
import { announcementKeyboard, announcementText } from './announcements.texts';

/** E'lon xabari tartibi: davomat (10) dan keyin, baho (5) bilan teng */
export const ANNOUNCEMENT_PRIORITY = 5;
const CHUNK = 500;
/** Band belgisi shu muddatdan eski bo'lsa ish qotib qolgan hisoblanadi va qayta olinadi */
const STALE_MS = 10 * 60_000;

const isDup = (err: unknown) => {
  const e = err as { code?: number; writeErrors?: { code?: number }[] };
  return (
    e.code === 11000 || (!!e.writeErrors?.length && e.writeErrors.every((w) => w.code === 11000))
  );
};

/**
 * Qaytarib olish: kutilayotgan (pending) outbox qatorlari `failed/withdrawn` bo'ladi (dedupeKey prefiksi bo'yicha,
 * yuborilganlariga tegilmaydi), navbatdagi receipt'lar `cancelled`. Idempotent.
 */
export async function cancelAnnouncementDelivery(announcementId: string): Promise<void> {
  await ParentTelegramOutbox.updateMany(
    { dedupeKey: { $regex: `^ann:${announcementId}:` }, status: 'pending' },
    {
      $set: {
        status: 'failed',
        lastError: 'withdrawn',
        cleanupAt: new Date(clock.now().getTime() + CLEANUP_MS),
      },
    },
  );
  await ParentAnnouncementReceipt.updateMany(
    { announcementId, tg: 'queued' },
    { $set: { tg: 'cancelled' } },
  );
}

async function processChunk(
  ann: ParentAnnouncementDoc,
  chunk: AnnouncementRecipient[],
  ctx: { schoolName: string; sendAfter: Date; botOn: boolean; hasImages: boolean },
): Promise<void> {
  const annId = ann.id as string;
  const docs = chunk.map((r) => ({
    announcementId: ann._id,
    schoolId: ann.schoolId,
    parentId: r.parentId,
    linkIds: r.linkIds,
    tg: ctx.botOn && r.tgWanted ? 'queued' : 'none',
  }));
  try {
    await ParentAnnouncementReceipt.insertMany(docs, { ordered: false });
  } catch (err) {
    if (!isDup(err)) throw err; // qayta ishlash: avval yaratilgan receipt'lar o'tkaziladi
  }
  const queuedParents = new Set(
    chunk.filter((r) => ctx.botOn && r.tgWanted).map((r) => r.parentId),
  );
  if (!queuedParents.size) return;
  const receipts = await ParentAnnouncementReceipt.find({
    announcementId: ann._id,
    parentId: { $in: [...queuedParents] },
    tg: 'queued',
  }).select('parentId');
  const byParent = new Map(chunk.map((r) => [r.parentId, r]));
  const items: ParentEnqueueItem[] = [];
  for (const rc of receipts) {
    const r = byParent.get(String(rc.parentId));
    if (!r) continue;
    items.push({
      parentId: r.parentId,
      text: announcementText({
        locale: r.locale,
        important: ann.importance === 'important',
        schoolName: ctx.schoolName,
        title: ann.title,
        body: ann.body,
        expiresAt: ann.expiresAt,
      }),
      kind: 'announcement',
      dedupeKey: `ann:${annId}:${r.parentId}`,
      parseMode: 'HTML',
      priority: ANNOUNCEMENT_PRIORITY,
      sendAfter: ctx.sendAfter,
      replyMarkup: announcementKeyboard(r.locale, rc.id as string, annId),
      refId: rc._id,
      ...(ctx.hasImages ? { mediaAnnId: ann._id } : {}),
    });
  }
  await enqueueParentMessages(items);
  // Navbatga tushmaganlar (ota-ona shu orada uzilgan/nofaol): Telegramsiz deb belgilanadi
  const queued = new Set(
    (
      await ParentTelegramOutbox.find({ refId: { $in: receipts.map((r) => r._id) } })
        .select('refId')
        .lean()
    ).map((o) => String(o.refId)),
  );
  const missing = receipts.filter((r) => !queued.has(String(r._id))).map((r) => r._id);
  if (missing.length) {
    await ParentAnnouncementReceipt.updateMany(
      { _id: { $in: missing }, tg: 'queued' },
      { $set: { tg: 'none' } },
    );
  }
}

/** Bitta e'lonni ota-onalarga yetkazadi (idempotent: qayta chaqirish takror receipt/xabar yaratmaydi) */
async function processOne(ann: ParentAnnouncementDoc): Promise<void> {
  const schoolId = String(ann.schoolId);
  const annId = ann.id as string;
  const school = await School.findById(schoolId).select('name').lean();
  const schoolName = school?.name ?? '';
  const now = clock.now();
  const sendAfter =
    ann.importance === 'important'
      ? quietAwareSendAfter(now, [])
      : await parentSendAfter(schoolId, now);
  const cache = new VisibleCache();
  const recipients = await resolveRecipients(schoolId, ann.audience, ann.importance, cache);
  const botOn = parentTelegramManager.isRunning();
  const hasImages =
    botOn && !!(await ParentAnnouncementImage.exists({ announcementId: ann._id, status: 'ready' }));
  for (let i = 0; i < recipients.length; i += CHUNK) {
    const cur = await ParentAnnouncement.findById(annId).select('status').lean();
    if (!cur || cur.status === 'withdrawn') {
      await cancelAnnouncementDelivery(annId);
      return;
    }
    await processChunk(ann, recipients.slice(i, i + CHUNK), {
      schoolName,
      sendAfter,
      botOn,
      hasImages,
    });
  }
  const stats = (await announcementStats(schoolId, [annId])).get(annId);
  // Yakuniy holat: shu orada qaytarib olingan bo'lsa 'withdrawn' qoladi (shartli yangilash)
  const res = await ParentAnnouncement.updateOne(
    { _id: annId, status: 'sending' },
    { $set: { status: 'sent', processingAt: null, ...(stats ? { stats } : {}) } },
  );
  if (!res.modifiedCount) await cancelAnnouncementDelivery(annId);
}

let busy = false;

/**
 * 'sending' holatdagi e'lonlarni (har partiyada ko'pi bilan 5 ta) yetkazadi. Atomik band qilish
 * (`processingAt`) takroriy ishlashdan saqlaydi; qotib qolgan ish 10 daqiqadan keyin qayta olinadi.
 * Qaytadi: tugallangan e'lonlar soni.
 */
export async function processAnnouncementsOnce(): Promise<number> {
  if (busy) return 0;
  busy = true;
  let done = 0;
  try {
    for (let n = 0; n < 5; n++) {
      const now = clock.now();
      const ann = await ParentAnnouncement.findOneAndUpdate(
        {
          status: 'sending',
          $or: [
            { processingAt: null },
            { processingAt: { $lt: new Date(now.getTime() - STALE_MS) } },
          ],
        },
        { $set: { processingAt: now } },
        { sort: { createdAt: 1 }, returnDocument: 'after' },
      );
      if (!ann) break;
      try {
        await processOne(ann);
        done++;
      } catch (err) {
        logger.error({ err, announcementId: ann.id }, "E'lonni yetkazish xatosi");
      }
    }
  } finally {
    busy = false;
  }
  return done;
}

/** POST dan keyin darhol urinish (JOBS_ENABLED bo'lmasa fon ishini kutadi / testlar qo'lda chaqiradi) */
export function kickAnnouncements(): void {
  if (!env.JOBS_ENABLED) return;
  setImmediate(() => {
    processAnnouncementsOnce().catch((err) => logger.error({ err }, "E'lon worker xatosi"));
  });
}

let timer: NodeJS.Timeout | null = null;

/** Bitta jarayon taxmini; `JOBS_ENABLED` bilan jobs/index.ts dan ishga tushadi */
export function startAnnouncementWorker(intervalMs = 10_000): void {
  if (timer) return;
  timer = setInterval(() => {
    processAnnouncementsOnce().catch((err) => logger.error({ err }, "E'lon worker xatosi"));
  }, intervalMs);
  timer.unref();
}

export function stopAnnouncementWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
