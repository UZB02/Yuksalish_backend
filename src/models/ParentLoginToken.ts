import { Schema, Types, model } from 'mongoose';

/** `/kirish` havolasi: bir martalik, qisqa muddatli. Bazada faqat sha256 xeshi */
export interface IParentLoginToken {
  parentId: Types.ObjectId;
  tokenHash: string;
  expiresAt: Date;
  usedAt: Date | null;
  createdAt: Date;
}

const schema = new Schema<IParentLoginToken>(
  {
    parentId: { type: Schema.Types.ObjectId, ref: 'Parent', required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const ParentLoginToken = model<IParentLoginToken>('ParentLoginToken', schema);
