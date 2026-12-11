import crypto from 'crypto';
import { constants, createReadStream } from 'fs';
import fs from 'fs/promises';
import multer from 'multer';
import { Types } from 'mongoose';
import os from 'os';
import path from 'path';
import { pipeline } from 'stream/promises';
import sharp from 'sharp';
import type { RequestHandler, Response } from 'express';
import { env } from '../../config/env';
import { AppError } from '../../core/errors';
import { logger } from '../../core/logger';
import {
  ParentAnnouncementImage,
  type ParentAnnouncementImageDoc,
} from '../../models/ParentAnnouncementImage';
import { clock, todayTashkent } from '../../utils/clock';
import { sniffImageType } from '../photos/photos.process';

/**
 * E'lon rasmlari saqlash (docs/ELON_RASM_REJA.md): baytlar DISKDA (PARENT_IMAGES_DIR), MongoDB'da emas.
 *  - Faqat jpg/png/webp, MAGIC-BYTE bo'yicha (kengaytma va mimetype ga ishonilmaydi); <= 10 MB; multer diskka (tmp).
 *  - sharp: EXIF bo'yicha burish, uzun tomon <= 2048, JPEG q82, metadata YO'Q (EXIF/GPS/ICC o'chadi) + 480 px eskiz.
 *    Qayta kodlash zararli/polyglot faylni ham zararsizlantiradi. Bir vaqtda 1 ta job, navbat > 5 bo'lsa 503.
 *  - Diskdagi nom FAQAT serverda yaratiladi (32 hex): foydalanuvchi kiritgan hech narsa yo'lga tushmaydi.
 *  - Kvotalar (qulf ichida): diskdagi bo'sh joy, papka jami, maktabning joriy Toshkent oyidagi yuklash hajmi.
 *  - Har xato yo'lida vaqtinchalik va yarim yozilgan fayllar o'chadi.
 */
const MB = 1024 * 1024;

export const imagesConfig = {
  dir: resolveDir(),
  maxFileBytes: 10 * MB,
  maxTotalBytes: env.PARENT_IMAGES_MAX_TOTAL_MB * MB,
  /** Diskda shuncha bo'sh joy qolmasa yuklash rad etiladi (0 = tekshirilmaydi) */
  minFreeBytes: env.PARENT_IMAGES_MIN_FREE_MB * MB,
  schoolMonthlyBytes: env.PARENT_IMAGES_SCHOOL_MONTHLY_MB * MB,
  maxInputPixels: 25_000_000,
  fullMaxSide: 2048,
  fullQuality: 82,
  thumbSide: 480,
  thumbQuality: 75,
  /** sharp navbati (ishlayotgandan tashqari): shundan oshsa 503 */
  maxQueue: 5,
  /** Bitta xodimning bog'lanmagan (pending) rasmlari soni */
  maxPendingPerUser: 30,
};
export const TMP_DIR_NAME = '.tmp';

function resolveDir(): string {
  if (env.PARENT_IMAGES_DIR) return path.resolve(env.PARENT_IMAGES_DIR);
  if (env.isTest) return path.join(os.tmpdir(), `yuksalish-parent-images-test-${process.pid}`);
  return path.resolve(process.cwd(), 'data', 'parent-images');
}
/** Testlar uchun: papkani almashtirish */
export function setImagesDir(dir: string) {
  imagesConfig.dir = path.resolve(dir);
}

const bad = (message: string) => AppError.validation(message, [{ path: 'file', message }]);
export const NAME_RE = /^[0-9a-f]{32}$/;
export const newStorageName = () => crypto.randomBytes(16).toString('hex');

/** Diskdagi yo'l: faqat 32-hex nom qabul qilinadi (yo'l ajratuvchi/`..` mumkin emas) */
export function imagePath(name: string): string {
  if (!NAME_RE.test(name)) throw new Error('Noto‘g‘ri fayl nomi');
  const p = path.join(imagesConfig.dir, name);
  if (path.dirname(p) !== imagesConfig.dir) throw new Error('Noto‘g‘ri fayl yo‘li');
  return p;
}
export const tmpDir = () => path.join(imagesConfig.dir, TMP_DIR_NAME);
const tmpName = (prefix: string) => path.join(tmpDir(), `${prefix}-${newStorageName()}`);

const NOT_WRITABLE =
  "E'lon rasmlari papkasi yozish uchun ochiq emas. Administrator PARENT_IMAGES_DIR papkasi (docker: parent-images volume) ruxsatlarini tekshirsin";

export async function ensureImagesDir(): Promise<void> {
  try {
    await fs.mkdir(tmpDir(), { recursive: true });
    await fs.access(imagesConfig.dir, constants.W_OK);
  } catch (err) {
    logger.error({ err, dir: imagesConfig.dir }, NOT_WRITABLE);
    throw AppError.unavailable(NOT_WRITABLE);
  }
}

async function unlinkQuiet(p: string) {
  await fs.unlink(p).catch(() => undefined);
}

export async function freeBytes(): Promise<number> {
  const s = await fs.statfs(imagesConfig.dir);
  return Number(s.bavail) * Number(s.bsize);
}

/** Test uchun almashtiriladigan bo'sh joy o'lchagich */
export const diskProbe = { freeBytes };

// ---------- Kvota (bir vaqtda yuklashlarga chidamli) ----------
let lock: Promise<unknown> = Promise.resolve();
function withQuotaLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = lock.then(fn, fn);
  lock = run.catch(() => undefined);
  return run;
}

async function sumSize(match: Record<string, unknown>): Promise<number> {
  const r = await ParentAnnouncementImage.aggregate<{ total: number }>([
    { $match: match },
    { $group: { _id: null, total: { $sum: '$size' } } },
  ]);
  return r[0]?.total ?? 0;
}

/** Joriy Toshkent oyining boshi (UTC Date) */
export function tashkentMonthStart(): Date {
  return new Date(`${todayTashkent().slice(0, 8)}01T00:00:00+05:00`);
}

// ---------- Yuklash (diskka oqim) ----------
export const uploadImage: RequestHandler = (req, res, next) => {
  ensureImagesDir().then(
    () => {
      const up = multer({
        storage: multer.diskStorage({
          destination: (_r, _f, cb) => cb(null, tmpDir()),
          filename: (_r, _f, cb) => cb(null, `up-${newStorageName()}`),
        }),
        limits: { fileSize: imagesConfig.maxFileBytes, files: 1, fields: 2, parts: 4 },
      }).single('file');
      up(req, res, (err: unknown) => {
        const f = (req as { file?: { path: string } }).file;
        // So'rov tugagach (muvaffaqiyat ham, xato ham) vaqtinchalik fayl qolmasin
        if (f) res.once('close', () => void unlinkQuiet(f.path));
        if (!err) return next();
        if (err instanceof multer.MulterError) {
          return next(
            bad(
              err.code === 'LIMIT_FILE_SIZE'
                ? `Rasm hajmi ${Math.round(imagesConfig.maxFileBytes / MB)} MB dan oshmasligi kerak`
                : "Fayl yuklashda xatolik: so'rov noto'g'ri",
            ),
          );
        }
        next(err);
      });
    },
    (e) => next(e),
  );
};

// sharp: bir vaqtda 1 ta job (har biri o'nlab MB RAM olishi mumkin); navbat cheklangan
const MAX_JOBS = 1;
let jobs = 0;
const waiters: (() => void)[] = [];
async function withImageSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (jobs >= MAX_JOBS && waiters.length >= imagesConfig.maxQueue) {
    throw AppError.unavailable("Rasm qayta ishlash band: bir ozdan keyin qayta urinib ko'ring");
  }
  while (jobs >= MAX_JOBS) await new Promise<void>((r) => waiters.push(r));
  jobs++;
  try {
    return await fn();
  } finally {
    jobs--;
    waiters.shift()?.();
  }
}

async function hashFile(p: string): Promise<string> {
  const h = crypto.createHash('sha256');
  for await (const c of createReadStream(p)) h.update(c as Buffer);
  return h.digest('hex');
}

export interface ProcessedImage {
  fullPath: string;
  thumbPath: string;
  fullSize: number;
  thumbSize: number;
  w: number;
  h: number;
  hash: string;
}

/**
 * Yuklangan vaqtinchalik faylni tekshiradi va qayta kodlaydi (to'liq + eskiz, tmp ichida).
 * Chaqiruvchi natijani `commitImage` ga beradi yoki xatoda tmp fayllar o'zi o'chadi.
 */
export async function processUpload(uploadPath: string): Promise<ProcessedImage> {
  const st = await fs.stat(uploadPath);
  if (!st.size) throw bad('Fayl bo‘sh');
  if (st.size > imagesConfig.maxFileBytes) {
    throw bad(`Rasm hajmi ${Math.round(imagesConfig.maxFileBytes / MB)} MB dan oshmasligi kerak`);
  }
  const fh = await fs.open(uploadPath, 'r');
  const head = Buffer.alloc(16);
  try {
    await fh.read(head, 0, 16, 0);
  } finally {
    await fh.close();
  }
  if (!sniffImageType(head)) throw bad('Faqat JPG, PNG yoki WebP rasm yuklash mumkin');
  const fullPath = tmpName('full');
  const thumbPath = tmpName('thumb');
  try {
    const info = await withImageSlot(async () => {
      const src = sharp(uploadPath, {
        limitInputPixels: imagesConfig.maxInputPixels,
        failOn: 'error',
        sequentialRead: true,
      });
      const meta = await src.metadata();
      if (!meta.width || !meta.height) throw new Error('no dimensions');
      // rotate(): EXIF yo'nalishi bo'yicha buradi; keyin metadata yozilmaydi (sharp standarti: hammasi o'chadi)
      const full = await src
        .rotate()
        .resize(imagesConfig.fullMaxSide, imagesConfig.fullMaxSide, {
          fit: 'inside',
          withoutEnlargement: true,
        })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: imagesConfig.fullQuality })
        .toFile(fullPath);
      const thumb = await sharp(fullPath)
        .resize(imagesConfig.thumbSide, imagesConfig.thumbSide, {
          fit: 'inside',
          withoutEnlargement: true,
        })
        .jpeg({ quality: imagesConfig.thumbQuality })
        .toFile(thumbPath);
      return { full, thumb };
    });
    return {
      fullPath,
      thumbPath,
      fullSize: info.full.size,
      thumbSize: info.thumb.size,
      w: info.full.width,
      h: info.full.height,
      hash: await hashFile(fullPath),
    };
  } catch (e) {
    await unlinkQuiet(fullPath);
    await unlinkQuiet(thumbPath);
    if (e instanceof AppError) throw e;
    throw bad("Rasm buzilgan yoki o'qib bo'lmaydi");
  }
}

/**
 * Qayta kodlangan rasmni saqlaydi. Kvota tekshiruvi va yozuv ('pending') yaratish qulf ichida: parallel yuklashlar
 * bir-birining joyini "ko'rmasdan" ikkalasi o'tib ketmaydi. Keyin atomik rename. Xatoda hammasi tozalanadi.
 */
export async function commitImage(
  p: ProcessedImage,
  meta: { schoolId: string; createdBy: string },
): Promise<ParentAnnouncementImageDoc> {
  const storageName = newStorageName();
  const thumbName = newStorageName();
  const size = p.fullSize + p.thumbSize;
  let doc: ParentAnnouncementImageDoc | null = null;
  try {
    doc = await withQuotaLock(async () => {
      if (imagesConfig.minFreeBytes > 0) {
        const free = await diskProbe.freeBytes();
        if (free < imagesConfig.minFreeBytes + size) {
          throw AppError.unavailable(
            "Serverda bo'sh joy yetarli emas: rasm yuklab bo'lmaydi. Administratorga xabar bering",
          );
        }
      }
      if ((await sumSize({})) + size > imagesConfig.maxTotalBytes) {
        throw AppError.conflict("E'lon rasmlari xotirasi to'lgan. Administratorga xabar bering", [
          { path: 'file', message: 'storage_full' },
        ]);
      }
      const monthly = await sumSize({
        schoolId: new Types.ObjectId(meta.schoolId),
        createdAt: { $gte: tashkentMonthStart() },
      });
      if (monthly + size > imagesConfig.schoolMonthlyBytes) {
        throw AppError.rateLimited(
          `Maktab uchun oylik rasm yuklash hajmi (${Math.round(imagesConfig.schoolMonthlyBytes / MB)} MB) tugadi`,
        );
      }
      const pending = await ParentAnnouncementImage.countDocuments({
        createdBy: meta.createdBy,
        status: 'pending',
      });
      if (pending >= imagesConfig.maxPendingPerUser) {
        throw AppError.rateLimited(
          `Bog'lanmagan rasmlar ${imagesConfig.maxPendingPerUser} tadan oshmasligi kerak: ortiqchalarini o'chiring`,
        );
      }
      return ParentAnnouncementImage.create({
        schoolId: meta.schoolId,
        announcementId: null,
        status: 'pending',
        order: 0,
        size,
        w: p.w,
        h: p.h,
        hash: p.hash,
        storageName,
        thumbName,
        createdBy: meta.createdBy,
        createdAt: clock.now(),
      });
    });
    await fs.rename(p.fullPath, imagePath(storageName));
    await fs.rename(p.thumbPath, imagePath(thumbName));
    return doc;
  } catch (e) {
    await unlinkQuiet(p.fullPath);
    await unlinkQuiet(p.thumbPath);
    await unlinkQuiet(imagePath(storageName));
    await unlinkQuiet(imagePath(thumbName));
    if (doc) await ParentAnnouncementImage.deleteOne({ _id: doc._id }).catch(() => undefined);
    throw e;
  }
}

/** Baytlarni o'chiradi (xato jim loglanadi) */
export async function removeImageBytes(d: { storageName: string; thumbName: string }) {
  for (const n of [d.storageName, d.thumbName]) {
    if (!NAME_RE.test(n)) continue;
    await fs.unlink(imagePath(n)).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT')
        logger.warn({ err, name: n }, "E'lon rasmi faylini o'chirib bo'lmadi");
    });
  }
}

/** Yozuv va baytlarni butunlay o'chiradi */
export async function deleteImages(
  docs: Pick<ParentAnnouncementImageDoc, '_id' | 'storageName' | 'thumbName'>[],
): Promise<number> {
  if (!docs.length) return 0;
  for (const d of docs) await removeImageBytes(d);
  const r = await ParentAnnouncementImage.deleteMany({ _id: { $in: docs.map((d) => d._id) } });
  return r.deletedCount ?? 0;
}

/** Yozuv va baytlarni diskdan oqim bilan beradi (xotira keshi yo'q) */
export async function sendImageBytes(
  res: Response,
  doc: Pick<ParentAnnouncementImageDoc, 'storageName' | 'thumbName' | 'hash'>,
  variant: 'full' | 'thumb',
  cacheControl: string,
): Promise<void> {
  const p = imagePath(variant === 'thumb' ? doc.thumbName : doc.storageName);
  const st = await fs.stat(p).catch(() => null);
  if (!st?.isFile()) throw AppError.notFound('Rasm topilmadi');
  res.status(200);
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Content-Length', String(st.size));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('ETag', `"${doc.hash.slice(0, 32)}-${variant}"`);
  try {
    await pipeline(createReadStream(p), res);
  } catch {
    res.destroy();
  }
}

/** Eski vaqtinchalik fayllar (jarayon yarmida to'xtagan yuklashlar) */
export async function sweepTmp(olderThanMs: number): Promise<number> {
  let n = 0;
  const names = await fs.readdir(tmpDir()).catch(() => [] as string[]);
  const cutoff = clock.now().getTime() - olderThanMs;
  for (const name of names) {
    const p = path.join(tmpDir(), name);
    const st = await fs.stat(p).catch(() => null);
    if (st?.isFile() && st.mtimeMs < cutoff) {
      await unlinkQuiet(p);
      n++;
    }
  }
  return n;
}
