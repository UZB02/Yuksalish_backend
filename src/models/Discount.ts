import { HydratedDocument, Schema, Types, model } from 'mongoose';
import { PERIOD_RE } from './finance.shared';

export const DISCOUNT_KINDS = ['sibling', 'staff_child', 'achievement', 'social', 'other'] as const;
export type DiscountKind = (typeof DISCOUNT_KINDS)[number];
export const DISCOUNT_STATUSES = ['active', 'revoked'] as const;
export type DiscountStatus = (typeof DISCOUNT_STATUSES)[number];

/** Chegirma: faqat foiz, ANIQ oylar ro'yxati. Faqat superadmin yaratadi va bekor qiladi */
export interface IDiscount {
  schoolId: Types.ObjectId;
  contractId: Types.ObjectId;
  studentId: Types.ObjectId;
  /** 0 < percent <= 100, ko'pi bilan 2 kasr raqam */
  percent: number;
  /** 'YYYY-MM', 1..12 ta, takrorsiz */
  periods: string[];
  kind: DiscountKind;
  reason: string;
  status: DiscountStatus;
  approvedBy: Types.ObjectId | null;
  revokedBy: Types.ObjectId | null;
  revokedAt: Date | null;
  revokeReason: string | null;
  createdBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
export type DiscountDoc = HydratedDocument<IDiscount>;

const discountSchema = new Schema<IDiscount>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    contractId: { type: Schema.Types.ObjectId, ref: 'Contract', required: true },
    studentId: { type: Schema.Types.ObjectId, ref: 'Student', required: true },
    percent: {
      type: Number,
      required: true,
      validate: {
        validator: (v: unknown) =>
          typeof v === 'number' &&
          Number.isFinite(v) &&
          v > 0 &&
          v <= 100 &&
          Math.abs(v * 100 - Math.round(v * 100)) < 1e-6,
        message: "Foiz 0 dan katta, 100 dan oshmaydigan va ko'pi bilan 2 kasrli bo'lishi kerak",
      },
    },
    periods: {
      type: [String],
      required: true,
      validate: {
        validator: (v: unknown) =>
          Array.isArray(v) &&
          v.length >= 1 &&
          v.length <= 12 &&
          new Set(v).size === v.length &&
          v.every((p) => typeof p === 'string' && PERIOD_RE.test(p)),
        message: "Oylar 1..12 ta, takrorsiz, YYYY-MM bo'lishi kerak",
      },
    },
    kind: { type: String, enum: DISCOUNT_KINDS, required: true },
    reason: { type: String, required: true, trim: true, minlength: 3 },
    status: { type: String, enum: DISCOUNT_STATUSES, default: 'active' },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    revokedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    revokedAt: { type: Date, default: null },
    revokeReason: { type: String, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

discountSchema.index({ schoolId: 1, contractId: 1, status: 1 });
discountSchema.index({ schoolId: 1, studentId: 1 });

export const Discount = model<IDiscount>('Discount', discountSchema);
