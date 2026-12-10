import { HydratedDocument, Schema, Types, model } from 'mongoose';

export const ANNOUNCEMENT_AUDIENCE_TYPES = ['school', 'classes', 'students'] as const;
export type AnnouncementAudienceType = (typeof ANNOUNCEMENT_AUDIENCE_TYPES)[number];
export const ANNOUNCEMENT_IMPORTANCE = ['normal', 'important'] as const;
export type AnnouncementImportance = (typeof ANNOUNCEMENT_IMPORTANCE)[number];
export const ANNOUNCEMENT_STATUSES = ['sending', 'sent', 'withdrawn'] as const;
export type AnnouncementStatus = (typeof ANNOUNCEMENT_STATUSES)[number];
export const ANNOUNCEMENT_AUTHOR_ROLES = ['school_admin', 'teacher', 'superadmin'] as const;
export type AnnouncementAuthorRole = (typeof ANNOUNCEMENT_AUTHOR_ROLES)[number];

export interface IAnnouncementStats {
  recipients: number;
  tgQueued: number;
  tgSent: number;
  tgFailed: number;
  noTelegram: number;
  read: number;
  acknowledged: number;
}

/**
 * Ota-onalarga maktab e'loni. Tahrirlanmaydi (faqat qaytarib olinadi). `status: 'sending'` — fon ishi
 * (`announcements.worker.ts`) hali ota-onalarga yetkazmagan; ish idempotent (unique receipt + outbox dedupeKey).
 */
export interface IParentAnnouncement {
  schoolId: Types.ObjectId;
  authorId: Types.ObjectId;
  authorRole: AnnouncementAuthorRole;
  audience: {
    type: AnnouncementAudienceType;
    classIds: Types.ObjectId[];
    studentIds: Types.ObjectId[];
  };
  title: string;
  body: string;
  importance: AnnouncementImportance;
  expiresAt: Date | null;
  status: AnnouncementStatus;
  withdrawnAt: Date | null;
  withdrawnBy: Types.ObjectId | null;
  /** Fon ishi bu vaqtdan beri band (qotib qolgan ishni qayta olish uchun); null = bo'sh */
  processingAt: Date | null;
  /** Fon ishi tugagandagi snapshot; GET har doim jonli agregatsiya qiladi */
  stats: IAnnouncementStats;
  createdAt: Date;
  updatedAt: Date;
}
export type ParentAnnouncementDoc = HydratedDocument<IParentAnnouncement>;

const schema = new Schema<IParentAnnouncement>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    authorId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    authorRole: { type: String, enum: ANNOUNCEMENT_AUTHOR_ROLES, required: true },
    audience: {
      type: { type: String, enum: ANNOUNCEMENT_AUDIENCE_TYPES, required: true },
      classIds: { type: [Schema.Types.ObjectId], default: [] },
      studentIds: { type: [Schema.Types.ObjectId], default: [] },
    },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    body: { type: String, required: true, trim: true, maxlength: 2000 },
    importance: { type: String, enum: ANNOUNCEMENT_IMPORTANCE, default: 'normal' },
    expiresAt: { type: Date, default: null },
    status: { type: String, enum: ANNOUNCEMENT_STATUSES, default: 'sending' },
    withdrawnAt: { type: Date, default: null },
    withdrawnBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    processingAt: { type: Date, default: null },
    stats: {
      recipients: { type: Number, default: 0 },
      tgQueued: { type: Number, default: 0 },
      tgSent: { type: Number, default: 0 },
      tgFailed: { type: Number, default: 0 },
      noTelegram: { type: Number, default: 0 },
      read: { type: Number, default: 0 },
      acknowledged: { type: Number, default: 0 },
    },
  },
  { timestamps: true },
);

schema.index({ schoolId: 1, createdAt: -1 });
schema.index({ schoolId: 1, authorId: 1, createdAt: -1 });
schema.index({ status: 1, processingAt: 1 });

export const ParentAnnouncement = model<IParentAnnouncement>('ParentAnnouncement', schema);
