import { Schema, Types, model } from 'mongoose';

export const BACKUP_DELIVERY_TTL_DAYS = 180;

export type BackupDeliveryStatus = 'sending' | 'sent' | 'partial' | 'failed';

export interface IBackupDeliveryRecipient {
  userId: Types.ObjectId;
  ok: boolean;
  error: string | null;
}

export interface IBackupDelivery {
  fileName: string;
  kind: 'scheduled' | 'manual';
  /** Faqat kind='scheduled' va faol/muvaffaqiyatli yuborish uchun fileName; takror yuborishni DB darajasida to'sadi */
  scheduledKey: string | null;
  status: BackupDeliveryStatus;
  originalSize: number;
  encryptedSize: number | null;
  /** Shifrlangan (birlashtirilgan .age) faylning sha256 */
  sha256: string | null;
  parts: number;
  recipients: IBackupDeliveryRecipient[];
  error: string | null;
  triggeredBy: Types.ObjectId | null;
  startedAt: Date;
  /** Yuborish tirikligi: ijara bilan birga yangilanadi; 'reap' shu bo'yicha */
  heartbeatAt: Date;
  finishedAt: Date | null;
  expiresAt: Date;
}

const schema = new Schema<IBackupDelivery>({
  fileName: { type: String, required: true },
  kind: { type: String, enum: ['scheduled', 'manual'], required: true },
  scheduledKey: { type: String, default: null },
  status: { type: String, enum: ['sending', 'sent', 'partial', 'failed'], required: true },
  originalSize: { type: Number, required: true },
  encryptedSize: { type: Number, default: null },
  sha256: { type: String, default: null },
  parts: { type: Number, default: 0 },
  recipients: [
    {
      _id: false,
      userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
      ok: { type: Boolean, required: true },
      error: { type: String, default: null },
    },
  ],
  error: { type: String, default: null },
  triggeredBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  startedAt: { type: Date, required: true },
  heartbeatAt: { type: Date, required: true },
  finishedAt: { type: Date, default: null },
  expiresAt: { type: Date, required: true },
});

// Bir fayl rejali tarzda ikki marta yuborilmaydi (xato bilan tugaganda kalit bo'shatiladi)
schema.index(
  { scheduledKey: 1 },
  { unique: true, partialFilterExpression: { scheduledKey: { $type: 'string' } } },
);
schema.index({ startedAt: -1 });
schema.index({ fileName: 1, kind: 1, status: 1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const BackupDelivery = model<IBackupDelivery>('BackupDelivery', schema);
