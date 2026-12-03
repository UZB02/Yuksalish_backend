import { Schema, Types, model } from 'mongoose';

/** Zaxira botiga ulangan superadmin (Telegram chat). Xodim botidagi ulanishdan MUSTAQIL */
export interface IBackupRecipient {
  userId: Types.ObjectId;
  chatId: number;
  username: string | null;
  linkedAt: Date;
}

const schema = new Schema<IBackupRecipient>({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  chatId: { type: Number, required: true, unique: true },
  username: { type: String, default: null },
  linkedAt: { type: Date, required: true },
});

export const BackupRecipient = model<IBackupRecipient>('BackupRecipient', schema);
