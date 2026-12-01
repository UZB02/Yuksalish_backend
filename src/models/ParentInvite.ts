import { HydratedDocument, Schema, Types, model } from 'mongoose';
import { PARENT_RELATIONS, type ParentRelation } from './ParentLink';

/** Taklif kodi (maktab chop etib beradi). Bazada faqat sha256 xeshi saqlanadi */
export interface IParentInvite {
  schoolId: Types.ObjectId;
  studentId: Types.ObjectId;
  codeHash: string;
  relation: ParentRelation | null;
  expiresAt: Date;
  usedAt: Date | null;
  usedBy: Types.ObjectId | null;
  revokedAt: Date | null;
  createdBy: Types.ObjectId | null;
  createdAt: Date;
}
export type ParentInviteDoc = HydratedDocument<IParentInvite>;

const parentInviteSchema = new Schema<IParentInvite>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    studentId: { type: Schema.Types.ObjectId, ref: 'Student', required: true },
    codeHash: { type: String, required: true, unique: true },
    relation: { type: String, enum: PARENT_RELATIONS, default: null },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
    usedBy: { type: Schema.Types.ObjectId, ref: 'Parent', default: null },
    revokedAt: { type: Date, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

parentInviteSchema.index({ schoolId: 1, studentId: 1 });
// Muddati o'tgan kodlarni Mongo o'zi o'chiradi (30 kun muddat)
parentInviteSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const ParentInvite = model<IParentInvite>('ParentInvite', parentInviteSchema);
