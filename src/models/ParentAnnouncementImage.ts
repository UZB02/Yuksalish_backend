import { HydratedDocument, Schema, Types, model } from 'mongoose';

export const ANNOUNCEMENT_IMAGE_STATUSES = ['pending', 'ready'] as const;
export type AnnouncementImageStatus = (typeof ANNOUNCEMENT_IMAGE_STATUSES)[number];

/**
 * Ota-onalarga e'lon rasmi (docs/ELON_RASM_REJA.md). Baytlar DISKDA (PARENT_IMAGES_DIR), MongoDB'da emas:
 * to'liq nusxa (`storageName`, JPEG, uzun tomon <= 2048) va eskiz (`thumbName`, 480 px). Metadata (EXIF/GPS) yo'q.
 *  - pending: yuklangan, hali e'longa bog'lanmagan (`announcementId: null`); 24 soatdan keyin o'chadi.
 *  - ready: e'longa bog'langan. `deleteAfter`: yaratilgandan +1 yil; e'lon qaytarib olinsa now+30 kun.
 * `tgFileId` — Telegram file_id (R2 uchun, ixtiyoriy). Unique indeks YO'Q (hash faqat ma'lumot uchun).
 */
export interface IParentAnnouncementImage {
  schoolId: Types.ObjectId;
  announcementId: Types.ObjectId | null;
  status: AnnouncementImageStatus;
  order: number;
  /** To'liq nusxa + eskiz baytlari yig'indisi (kvota shu bo'yicha) */
  size: number;
  w: number;
  h: number;
  /** To'liq nusxa baytlarining sha256 */
  hash: string;
  storageName: string;
  thumbName: string;
  tgFileId: string | null;
  createdBy: Types.ObjectId;
  createdAt: Date;
  deleteAfter: Date | null;
}
export type ParentAnnouncementImageDoc = HydratedDocument<IParentAnnouncementImage>;

const schema = new Schema<IParentAnnouncementImage>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    announcementId: { type: Schema.Types.ObjectId, ref: 'ParentAnnouncement', default: null },
    status: { type: String, enum: ANNOUNCEMENT_IMAGE_STATUSES, default: 'pending' },
    order: { type: Number, default: 0 },
    size: { type: Number, default: 0 },
    w: { type: Number, default: 0 },
    h: { type: Number, default: 0 },
    hash: { type: String, default: '' },
    storageName: { type: String, required: true },
    thumbName: { type: String, required: true },
    tgFileId: { type: String, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    createdAt: { type: Date, default: () => new Date() },
    deleteAfter: { type: Date, default: null },
  },
  { timestamps: false },
);

schema.index({ announcementId: 1, order: 1 });
// Tozalash: pending (24 soat)
schema.index({ status: 1, createdAt: 1 });
// Maktab oylik kvotasi
schema.index({ schoolId: 1, createdAt: 1 });
// Tozalash: muddati o'tganlar
schema.index({ deleteAfter: 1 });

export const ParentAnnouncementImage = model<IParentAnnouncementImage>(
  'ParentAnnouncementImage',
  schema,
);
