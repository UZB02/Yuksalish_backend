import fs from 'fs/promises';
import type { Types } from 'mongoose';
import { logger } from '../../core/logger';
import { ParentAnnouncement } from '../../models/ParentAnnouncement';
import {
  ParentAnnouncementImage,
  type IParentAnnouncementImage,
} from '../../models/ParentAnnouncementImage';
import {
  ParentTelegramOutbox,
  type IParentTelegramOutbox,
} from '../../models/ParentTelegramOutbox';
import {
  TelegramApiError,
  type PhotoSource,
  type TelegramClient,
} from '../telegram/telegram.client';
import { imagePath } from './announcements.images.storage';

/** Telegram caption chegarasi (HTML teglarsiz hisob); biz teglar bilan hisoblaymiz = xavfsiz tomon */
export const CAPTION_LIMIT = 1024;

type ImageRow = Pick<IParentAnnouncementImage, 'storageName' | 'tgFileId'> & {
  _id: Types.ObjectId;
};
interface Item {
  img: ImageRow;
  src: PhotoSource;
}

/** Telegram rad etgan file_id (boshqa bot/eskirgan) */
export function isWrongFileId(err: unknown): boolean {
  return (
    err instanceof TelegramApiError &&
    err.code === 400 &&
    /wrong (remote )?file identifier|file reference|wrong file_id/i.test(err.message)
  );
}

async function diskSource(img: ImageRow): Promise<PhotoSource | null> {
  try {
    const p = imagePath(img.storageName);
    await fs.access(p);
    return { path: p };
  } catch {
    return null;
  }
}

async function resolveItems(images: ImageRow[], annId: string): Promise<Item[]> {
  const items: Item[] = [];
  for (const img of images) {
    if (img.tgFileId) {
      items.push({ img, src: { fileId: img.tgFileId } });
      continue;
    }
    const src = await diskSource(img);
    if (src) items.push({ img, src });
    else logger.warn({ announcementId: annId, imageId: img._id }, "E'lon rasm fayli topilmadi");
  }
  return items;
}

/** file_id ni saqlaydi: bo'sh bo'lsa to'ldiradi; `replaced` bo'lsa eskisi (rad etilgani) yangisiga almashadi */
async function persistFileIds(items: Item[], ids: string[], replaced: boolean): Promise<void> {
  try {
    await Promise.all(
      items.map((it, i) => {
        const id = ids[i];
        if (!id) return undefined;
        const old = it.img.tgFileId;
        const filter =
          old && replaced
            ? { _id: it.img._id, tgFileId: old }
            : { _id: it.img._id, tgFileId: null };
        if (old && !replaced) return undefined;
        return ParentAnnouncementImage.updateOne(filter, { $set: { tgFileId: id } });
      }),
    );
  } catch (err) {
    logger.error({ err }, "E'lon rasm file_id sini saqlab bo'lmadi");
  }
}

type Sender = Required<Pick<TelegramClient, 'sendPhoto' | 'sendMediaGroup'>>;

async function sendOnePhoto(
  client: Sender,
  chatId: number,
  item: Item,
  opts: Parameters<Sender['sendPhoto']>[2],
): Promise<void> {
  try {
    const r = await client.sendPhoto(chatId, item.src, opts);
    await persistFileIds([item], [r.fileId], false);
  } catch (err) {
    if (!isWrongFileId(err) || !('fileId' in item.src)) throw err;
    const disk = await diskSource(item.img);
    if (!disk) throw err;
    const r = await client.sendPhoto(chatId, disk, opts);
    await persistFileIds([item], [r.fileId], true);
  }
}

async function sendAlbum(client: Sender, chatId: number, items: Item[]): Promise<void> {
  try {
    const ids = await client.sendMediaGroup(
      chatId,
      items.map((i) => i.src),
    );
    await persistFileIds(items, ids, false);
  } catch (err) {
    if (!isWrongFileId(err)) throw err;
    const disks: PhotoSource[] = [];
    for (const it of items) {
      const d = await diskSource(it.img);
      if (!d) throw err;
      disks.push(d);
    }
    const ids = await client.sendMediaGroup(chatId, disks);
    await persistFileIds(items, ids, true);
  }
}

/**
 * Rasmli e'lon qatorini yuboradi (bitta outbox qatori = rasm bosqichi + matn bosqichi).
 *  - withdrawn: hech narsa yuborilmaydi ('withdrawn')
 *  - fayl yo'q/o'chirilgan: rasmsiz matn (log warn), xabar yo'qolmaydi
 *  - 1 rasm va matn <= 1024: bitta sendPhoto (caption + tugmalar)
 *  - aks holda: albom (1 ta bo'lsa sendPhoto, tugmasiz) -> `mediaSentAt` -> tugmali matn
 * Xato tashlasa chaqiruvchi (outbox) mavjud retry mantiqini qo'llaydi; `mediaSentAt` albom takrorini oldini oladi.
 */
export async function deliverWithImages(
  client: TelegramClient,
  m: IParentTelegramOutbox & { _id: Types.ObjectId },
): Promise<'sent' | 'withdrawn'> {
  const annId = String(m.mediaAnnId);
  const ann = await ParentAnnouncement.findById(annId).select('status').lean();
  if (!ann || ann.status === 'withdrawn') return 'withdrawn';

  const sendText = () =>
    client.sendMessage(m.chatId, m.text, {
      parseMode: m.parseMode,
      ...(m.replyMarkup?.length ? { replyMarkup: m.replyMarkup } : {}),
    });

  let items: Item[] = [];
  if (!m.mediaSentAt) {
    if (!client.sendPhoto || !client.sendMediaGroup) {
      logger.warn(
        { announcementId: annId },
        'Telegram klienti rasm yuborishni bilmaydi: faqat matn',
      );
    } else {
      const images = await ParentAnnouncementImage.find({
        announcementId: m.mediaAnnId,
        status: 'ready',
      })
        .sort({ order: 1 })
        .select('storageName tgFileId')
        .lean();
      items = await resolveItems(images, annId);
    }
  }
  const sender = client as Sender;
  if (items.length === 1 && m.text.length <= CAPTION_LIMIT) {
    await sendOnePhoto(sender, m.chatId, items[0], {
      caption: m.text,
      parseMode: m.parseMode,
      ...(m.replyMarkup?.length ? { replyMarkup: m.replyMarkup } : {}),
    });
    return 'sent';
  }
  if (items.length) {
    if (items.length === 1) await sendOnePhoto(sender, m.chatId, items[0], {});
    else await sendAlbum(sender, m.chatId, items);
    const at = new Date();
    m.mediaSentAt = at;
    await ParentTelegramOutbox.updateOne({ _id: m._id }, { $set: { mediaSentAt: at } });
  }
  await sendText();
  return 'sent';
}
