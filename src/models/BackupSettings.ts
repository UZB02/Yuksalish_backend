import { Schema, model } from 'mongoose';

/** Zaxira botining yagona sozlama hujjati (key='backup'). Token TelegramBotConfig(key='backup') da */
export interface IBackupSettings {
  key: 'backup';
  /** "HH:MM" Asia/Tashkent */
  sendTime: string;
  /** age ochiq kalit (age1...). Yopiq kalit serverda YO'Q */
  publicKey: string | null;
  /** Yuborish ijarasi (lease): shu vaqtgacha boshqa yuborish boshlanmaydi */
  lockUntil: Date | null;
  /** Ijara egasi (tasodifiy id): faqat egasi uzaytiradi/bo'shatadi */
  lockOwner: string | null;
  /** Oxirgi "hozir yuborish" so'rovi vaqti (10 daqiqalik chegara) */
  lastManualAt: Date | null;
  updatedBy: Schema.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IBackupSettings>(
  {
    key: { type: String, enum: ['backup'], default: 'backup', unique: true },
    sendTime: { type: String, default: '03:30' },
    publicKey: { type: String, default: null },
    lockUntil: { type: Date, default: null },
    lockOwner: { type: String, default: null },
    lastManualAt: { type: Date, default: null },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

export const BackupSettings = model<IBackupSettings>('BackupSettings', schema);
