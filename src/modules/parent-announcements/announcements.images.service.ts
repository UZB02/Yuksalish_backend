import { Types } from 'mongoose';
import type { Ctx } from '../../core/context';
import { AppError } from '../../core/errors';
import { logger } from '../../core/logger';
import { ParentAnnouncement } from '../../models/ParentAnnouncement';
import {
  ParentAnnouncementImage,
  type ParentAnnouncementImageDoc,
} from '../../models/ParentAnnouncementImage';
import { clock } from '../../utils/clock';
import { isId } from '../../utils/helpers';
import { announceScope } from './announcements.audience';
import {
  commitImage,
  deleteImages,
  processUpload,
  removeImageBytes,
  sweepTmp,
} from './announcements.images.storage';

const DAY = 86_400_000;
/** Bog'langan rasm: yaratilgandan +1 yil */
export const READY_TTL_DAYS = 365;
/** E'lon qaytarib olingach: +30 kun */
export const WITHDRAWN_TTL_DAYS = 30;
/** Bog'lanmagan (pending) rasm: 24 soat */
export const PENDING_TTL_MS = DAY;
export const MAX_IMAGES_PER_ANNOUNCEMENT = 10;

const NOT_FOUND = () => AppError.notFound('Rasm topilmadi');

const adminThumbUrl = (id: string) => `/api/v1/parent-announcements/images/${id}/thumb`;

export const announcementImagesService = {
  /** multer tmp fayl -> sharp -> kvota -> pending yozuv */
  async upload(ctx: Ctx, schoolId: string, uploadPath: string | undefined) {
    announceScope(ctx.actor);
    if (!uploadPath)
      throw AppError.validation('Rasm fayli yuborilmadi', [
        { path: 'file', message: 'Rasm fayli yuborilmadi' },
      ]);
    const processed = await processUpload(uploadPath);
    const doc = await commitImage(processed, { schoolId, createdBy: ctx.actor.id });
    const id = doc.id as string;
    return { id, w: doc.w, h: doc.h, size: doc.size, thumbUrl: adminThumbUrl(id) };
  },

  /**
   * Admin ko'rinishi uchun yozuv. Shu maktab; pending bo'lsa faqat yaratuvchi; bog'langan rasmni cheklangan doirali
   * xodim (sinf rahbari) faqat o'z e'lonida ko'radi. Aks holda bir xil 404.
   */
  async getForAdmin(ctx: Ctx, schoolId: string, id: string): Promise<ParentAnnouncementImageDoc> {
    const scope = announceScope(ctx.actor);
    if (!isId(id)) throw NOT_FOUND();
    const img = await ParentAnnouncementImage.findOne({ _id: id, schoolId });
    if (!img) throw NOT_FOUND();
    if (img.status === 'pending') {
      if (String(img.createdBy) !== ctx.actor.id) throw NOT_FOUND();
      return img;
    }
    if (!scope.full) {
      const own = await ParentAnnouncement.exists({
        _id: img.announcementId,
        schoolId,
        authorId: ctx.actor.id,
      });
      if (!own) throw NOT_FOUND();
    }
    return img;
  },

  /** Faqat o'zingning bog'lanmagan rasming (yozuv avval atomik o'chadi: parallel bog'lash bilan to'qnashmaydi) */
  async deletePending(ctx: Ctx, schoolId: string, id: string) {
    announceScope(ctx.actor);
    if (!isId(id)) throw NOT_FOUND();
    const img = await ParentAnnouncementImage.findOneAndDelete({
      _id: id,
      schoolId,
      createdBy: ctx.actor.id,
      status: 'pending',
      announcementId: null,
    });
    if (!img) throw NOT_FOUND();
    await removeImageBytes(img);
  },
};

/**
 * Rasmlarni e'longa ATOMIK bog'laydi: har rasm uchun bitta shartli updateOne
 * (`announcementId:null, status:pending, createdBy, schoolId`). Parallel ikki e'lon bir rasmni olsa, faqat bittasi
 * yutadi; boshqasi o'zi bog'lagan rasmlarni qaytarib (pending) 400 beradi va hech narsa yozilmaydi.
 */
export async function bindImages(
  schoolId: string,
  createdBy: string,
  announcementId: Types.ObjectId,
  imageIds: string[],
  now: Date,
): Promise<void> {
  if (!imageIds.length) return;
  const deleteAfter = new Date(now.getTime() + READY_TTL_DAYS * DAY);
  const res = await ParentAnnouncementImage.bulkWrite(
    imageIds.map((imageId, order) => ({
      updateOne: {
        filter: {
          _id: new Types.ObjectId(imageId),
          schoolId: new Types.ObjectId(schoolId),
          createdBy: new Types.ObjectId(createdBy),
          status: 'pending' as const,
          announcementId: null,
        },
        update: { $set: { announcementId, status: 'ready' as const, order, deleteAfter } },
      },
    })),
    { ordered: false },
  );
  if (res.modifiedCount !== imageIds.length) {
    await unbindImages(announcementId);
    throw AppError.validation(
      "Rasmlardan biri topilmadi, sizniki emas yoki boshqa e'longa biriktirilgan",
      [{ path: 'imageIds', message: 'Rasm yaroqsiz' }],
    );
  }
}

/** bindImages natijasini qaytaradi (e'lon yaratilmay qolganda) */
export async function unbindImages(announcementId: Types.ObjectId): Promise<void> {
  await ParentAnnouncementImage.updateMany(
    { announcementId },
    { $set: { announcementId: null, status: 'pending', order: 0, deleteAfter: null } },
  );
}

/** E'lon qaytarib olindi: rasmlar +30 kundan keyin o'chadi (ota-onaga darhol ko'rinmaydi: e'lon withdrawn) */
export async function scheduleWithdrawnImages(announcementId: Types.ObjectId | string) {
  await ParentAnnouncementImage.updateMany(
    { announcementId, status: 'ready' },
    { $set: { deleteAfter: new Date(clock.now().getTime() + WITHDRAWN_TTL_DAYS * DAY) } },
  );
}

export interface ImageRef {
  id: string;
  w: number;
  h: number;
  order: number;
}

/** E'lonlar uchun tayyor rasmlar (tartib bilan) */
export async function readyImagesByAnnouncement(
  announcementIds: string[],
): Promise<Map<string, ImageRef[]>> {
  const out = new Map<string, ImageRef[]>();
  if (!announcementIds.length) return out;
  const rows = await ParentAnnouncementImage.find({
    announcementId: { $in: announcementIds },
    status: 'ready',
  })
    .sort({ order: 1, _id: 1 })
    .select('announcementId w h order')
    .lean();
  for (const r of rows) {
    const key = String(r.announcementId);
    const list = out.get(key) ?? [];
    list.push({ id: String(r._id), w: r.w, h: r.h, order: r.order });
    out.set(key, list);
  }
  return out;
}

/**
 * Tozalash: 24 soatdan eski pending va `deleteAfter` o'tgan rasmlar (fayl + hujjat), eski tmp fayllar.
 * Fayl o'chirish xatosi jim loglanadi. Idempotent; bir marta ko'pi bilan 5000 ta.
 */
export async function runParentImageCleanup(): Promise<{ pending: number; expired: number }> {
  const now = clock.now();
  let pending = 0;
  let expired = 0;
  try {
    for (let i = 0; i < 25; i++) {
      const docs = await ParentAnnouncementImage.find({
        status: 'pending',
        createdAt: { $lt: new Date(now.getTime() - PENDING_TTL_MS) },
      })
        .limit(200)
        .select('storageName thumbName');
      if (!docs.length) break;
      pending += await deleteImages(docs);
    }
    for (let i = 0; i < 25; i++) {
      const docs = await ParentAnnouncementImage.find({ deleteAfter: { $ne: null, $lt: now } })
        .limit(200)
        .select('storageName thumbName');
      if (!docs.length) break;
      expired += await deleteImages(docs);
    }
    await sweepTmp(PENDING_TTL_MS);
  } catch (err) {
    logger.error({ err }, "E'lon rasmlarini tozalash xatosi");
  }
  return { pending, expired };
}
