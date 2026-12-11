import { Schema, Types, model } from 'mongoose';
import { OUTBOX_STATUSES, type OutboxStatus } from './TelegramOutbox';

/**
 * Ota-onalar boti navbati. Xodim boti navbatidan (`TelegramOutbox`, userId majburiy) ALOHIDA:
 * sxema va worker o'zgarmaydi. Qabul qiluvchi — `Parent`.
 */
export interface IParentTelegramOutbox {
  parentId: Types.ObjectId;
  chatId: number;
  text: string;
  parseMode: 'HTML' | 'MarkdownV2' | null;
  kind: string;
  status: OutboxStatus;
  attempts: number;
  sendAfter: Date;
  /** Katta son = oldin yuboriladi (davomat > kunlik yakun) */
  priority: number;
  lastError: string | null;
  dedupeKey?: string;
  /** Ixtiyoriy inline klaviatura (qatorlar: {text, data|url}); yuborishda client.sendMessage ga uzatiladi */
  replyMarkup?: ({ text: string; data: string } | { text: string; url: string })[][] | null;
  /** Ixtiyoriy tashqi havola (e'lon: ParentAnnouncementReceipt id; yuborish natijasi shunga yoziladi) */
  refId?: Types.ObjectId | null;
  /** Ixtiyoriy: shu e'lonning rasmlari (R2). Yo'q = oddiy matn xabari */
  mediaAnnId?: Types.ObjectId | null;
  /** Rasm bosqichi (albom/rasm) yuborilgan vaqt: qayta urinishda albom takrorlanmaydi */
  mediaSentAt?: Date | null;
  sentAt: Date | null;
  /** sent/failed bo'lganda o'rnatiladi; TTL indeks shu bo'yicha tozalaydi */
  cleanupAt?: Date;
  createdAt: Date;
}

const schema = new Schema<IParentTelegramOutbox>(
  {
    parentId: { type: Schema.Types.ObjectId, ref: 'Parent', required: true },
    chatId: { type: Number, required: true },
    text: { type: String, required: true },
    parseMode: { type: String, enum: ['HTML', 'MarkdownV2', null], default: null },
    kind: { type: String, required: true },
    status: { type: String, enum: OUTBOX_STATUSES, default: 'pending' },
    attempts: { type: Number, default: 0 },
    sendAfter: { type: Date, default: () => new Date() },
    priority: { type: Number, default: 0 },
    lastError: { type: String, default: null },
    dedupeKey: { type: String },
    replyMarkup: { type: Schema.Types.Mixed, default: undefined },
    refId: { type: Schema.Types.ObjectId, default: undefined },
    mediaAnnId: { type: Schema.Types.ObjectId, default: undefined },
    mediaSentAt: { type: Date, default: undefined },
    sentAt: { type: Date, default: null },
    cleanupAt: { type: Date },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

schema.index({ status: 1, sendAfter: 1, priority: -1 });
schema.index({ parentId: 1, status: 1 });
schema.index({ refId: 1 }, { sparse: true });
schema.index({ dedupeKey: 1 }, { unique: true, sparse: true });
schema.index({ cleanupAt: 1 }, { expireAfterSeconds: 0 });

export const ParentTelegramOutbox = model<IParentTelegramOutbox>('ParentTelegramOutbox', schema);
