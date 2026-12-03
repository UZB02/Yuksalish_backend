import { Schema, Types, model } from 'mongoose';

/** Zaxira botiga ulash uchun bir martalik kod (faqat sha256 xeshi saqlanadi) */
export interface IBackupLinkToken {
  userId: Types.ObjectId;
  tokenHash: string;
  expiresAt: Date;
  createdAt: Date;
}

const schema = new Schema<IBackupLinkToken>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const BackupLinkToken = model<IBackupLinkToken>('BackupLinkToken', schema);
