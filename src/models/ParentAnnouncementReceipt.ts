import { Schema, Types, model } from 'mongoose';

export const RECEIPT_TG = ['queued', 'sent', 'failed', 'none', 'cancelled'] as const;
export type ReceiptTg = (typeof RECEIPT_TG)[number];

/**
 * E'lonning bitta ota-onaga yetkazilishi (bir ota-ona = BITTA receipt, hatto bir maktabda 2 farzandi bo'lsa ham:
 * `linkIds` ikkalasini saqlaydi). Ota-ona API ko'rinishi: parentId == men VA linkIds ∩ ko'rinadigan farzandlar != bo'sh.
 */
export interface IParentAnnouncementReceipt {
  announcementId: Types.ObjectId;
  schoolId: Types.ObjectId;
  parentId: Types.ObjectId;
  linkIds: Types.ObjectId[];
  readAt: Date | null;
  ackAt: Date | null;
  tg: ReceiptTg;
  createdAt: Date;
}

const schema = new Schema<IParentAnnouncementReceipt>(
  {
    announcementId: { type: Schema.Types.ObjectId, ref: 'ParentAnnouncement', required: true },
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    parentId: { type: Schema.Types.ObjectId, ref: 'Parent', required: true },
    linkIds: { type: [Schema.Types.ObjectId], default: [] },
    readAt: { type: Date, default: null },
    ackAt: { type: Date, default: null },
    tg: { type: String, enum: RECEIPT_TG, default: 'none' },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

schema.index({ announcementId: 1, parentId: 1 }, { unique: true });
schema.index({ parentId: 1, readAt: 1 });
schema.index({ announcementId: 1 });

export const ParentAnnouncementReceipt = model<IParentAnnouncementReceipt>(
  'ParentAnnouncementReceipt',
  schema,
);
