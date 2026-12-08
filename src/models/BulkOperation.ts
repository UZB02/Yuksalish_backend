import { HydratedDocument, Schema, Types, model } from 'mongoose';

export const BULK_KINDS = ['contracts.create', 'contracts.amend', 'opening.import'] as const;
export type BulkKind = (typeof BULK_KINDS)[number];

/**
 * Moliya ommaviy operatsiyasi (F3.5): idempotentlik yozuvi. Tasdiq tranzaksiyasida BIRINCHI bo'lib yoziladi,
 * shuning uchun takror (yoki parallel) tasdiq {schoolId, idempotencyKey} unique'ga tushib, birinchi natijani oladi.
 * `inputHash` — kirish (previewHash'siz) xeshi: bir kalit boshqa kirish bilan kelsa 409.
 */
export interface IBulkOperation {
  schoolId: Types.ObjectId;
  kind: BulkKind;
  idempotencyKey: string;
  inputHash: string;
  /** Hisoblar (counts), yaratilgan id lar, chargeErrors (kind ga qarab) */
  result: Record<string, unknown>;
  createdBy: Types.ObjectId | null;
  createdAt: Date;
}
export type BulkOperationDoc = HydratedDocument<IBulkOperation>;

const bulkOperationSchema = new Schema<IBulkOperation>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    kind: { type: String, enum: BULK_KINDS, required: true },
    idempotencyKey: { type: String, required: true, maxlength: 100 },
    inputHash: { type: String, required: true },
    result: { type: Schema.Types.Mixed, default: {} },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, minimize: false },
);

bulkOperationSchema.index({ schoolId: 1, idempotencyKey: 1 }, { unique: true });

export const BulkOperation = model<IBulkOperation>('BulkOperation', bulkOperationSchema);
