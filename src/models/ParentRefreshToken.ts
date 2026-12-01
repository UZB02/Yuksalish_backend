import { Schema, Types, model } from 'mongoose';

/** Ota-ona sessiyalari: admin `RefreshToken` bilan bir xil tuzilma, ALOHIDA kolleksiya */
export interface IParentRefreshToken {
  parentId: Types.ObjectId;
  tokenHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
  rotatedAt: Date | null;
  ip?: string;
  userAgent?: string;
  createdAt: Date;
}

const schema = new Schema<IParentRefreshToken>(
  {
    parentId: { type: Schema.Types.ObjectId, ref: 'Parent', required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    rotatedAt: { type: Date, default: null },
    ip: String,
    userAgent: String,
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const ParentRefreshToken = model<IParentRefreshToken>('ParentRefreshToken', schema);
