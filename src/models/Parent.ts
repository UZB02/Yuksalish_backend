import { HydratedDocument, Schema, model } from 'mongoose';

export const PARENT_LOCALES = ['uz-Latn', 'uz-Cyrl', 'ru'] as const;
export type ParentLocale = (typeof PARENT_LOCALES)[number];

/** Telegram xabar turlari (ota-ona o'zi yoqadi/o'chiradi). Yangi tur qo'shilsa standart `true` */
export interface IParentNotifyPrefs {
  attendance: boolean;
  /** Darhol baho xabari (maktab `gradeNotify`: instant/low_instant) */
  grades?: boolean;
  /** Kunlik yakun */
  digest?: boolean;
  /** Imtihon natijasi */
  exams?: boolean;
  /** To'lov eslatmalari (muddatdan oldin / muddat o'tgan). To'lov qabul qilindi/storno/qaytarish xabarlariga ta'sir QILMAYDI */
  finance?: boolean;
  /** Maktab e'lonlari (oddiy e'lon Telegramga ketadimi; MUHIM e'lon baribir ketadi) */
  announcements?: boolean;
}

export interface IParentTelegram {
  chatId: number | null;
  username: string | null;
  linkedAt: Date | null;
}

/**
 * Ota-ona hisobi. Maktabga bog'lanmagan (global): telefon yagona kalit.
 * Admin dunyosidagi `User` dan ATAYIN ajratilgan (docs/OTA_ONA_REJA.md, 4.1).
 */
export interface IParent {
  /** Normallashtirilgan `+998XXXXXXXXX` (normalizeUzPhone) */
  phone: string;
  fullName: string;
  /** Admin yaratgan, hali faollashtirilmagan ota-onada yo'q */
  passwordHash?: string;
  isActive: boolean;
  /** Parol o'zgarishi / bloklashda oshadi: eski access tokenlar yaroqsiz bo'ladi */
  tokenVersion: number;
  failedLoginCount: number;
  lockUntil: Date | null;
  lastLoginAt: Date | null;
  activatedAt: Date | null;
  termsAcceptedAt: Date | null;
  locale: ParentLocale;
  telegram: IParentTelegram;
  /** Eski hujjatlarda yo'q = hammasi yoqilgan */
  notifyPrefs?: IParentNotifyPrefs;
  /** Telegram contact orqali raqam egaligi tasdiqlangan payt (ixtiyoriy; eski hujjatlarda yo'q = tasdiqlanmagan) */
  phoneVerifiedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
export type ParentDoc = HydratedDocument<IParent>;

const parentSchema = new Schema<IParent>(
  {
    phone: { type: String, required: true, unique: true, trim: true },
    fullName: { type: String, required: true, trim: true },
    passwordHash: { type: String, select: false },
    isActive: { type: Boolean, default: true },
    tokenVersion: { type: Number, default: 0 },
    failedLoginCount: { type: Number, default: 0 },
    lockUntil: { type: Date, default: null },
    lastLoginAt: { type: Date, default: null },
    activatedAt: { type: Date, default: null },
    termsAcceptedAt: { type: Date, default: null },
    locale: { type: String, enum: PARENT_LOCALES, default: 'uz-Latn' },
    phoneVerifiedAt: { type: Date, default: null },
    notifyPrefs: {
      attendance: { type: Boolean, default: true },
      grades: { type: Boolean, default: true },
      digest: { type: Boolean, default: true },
      exams: { type: Boolean, default: true },
      finance: { type: Boolean, default: true },
      announcements: { type: Boolean, default: true },
    },
    telegram: {
      // chatId tasodifan API ga chiqib ketmasligi uchun select:false
      chatId: { type: Number, default: null, select: false },
      username: { type: String, default: null },
      linkedAt: { type: Date, default: null },
    },
  },
  { timestamps: true },
);

parentSchema.index(
  { 'telegram.chatId': 1 },
  { unique: true, partialFilterExpression: { 'telegram.chatId': { $type: 'number' } } },
);

export const Parent = model<IParent>('Parent', parentSchema);
