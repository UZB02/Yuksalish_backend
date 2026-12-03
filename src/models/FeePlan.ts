import { HydratedDocument, Schema, Types, model } from 'mongoose';
import { somPath } from './finance.shared';

/** Tarif: sinflar/darajalar uchun oylik narx. Oylar FeePlan da EMAS (sozlama finance.billableMonths) */
export interface IFeePlan {
  schoolId: Types.ObjectId;
  academicYearId: Types.ObjectId;
  name: string;
  classIds: Types.ObjectId[];
  gradeLevels: number[];
  monthlyAmount: number;
  dueDay: number | null;
  isActive: boolean;
  createdBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
export type FeePlanDoc = HydratedDocument<IFeePlan>;

const feePlanSchema = new Schema<IFeePlan>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    academicYearId: { type: Schema.Types.ObjectId, ref: 'AcademicYear', required: true },
    name: { type: String, required: true, trim: true },
    classIds: { type: [Schema.Types.ObjectId], default: [] },
    gradeLevels: { type: [Number], default: [] },
    monthlyAmount: somPath(),
    dueDay: {
      type: Number,
      default: null,
      validate: {
        validator: (v: unknown) =>
          v === null || (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 28),
        message: "To'lov kuni 1..28 bo'lishi kerak",
      },
    },
    isActive: { type: Boolean, default: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

feePlanSchema.index({ schoolId: 1, academicYearId: 1, isActive: 1 });

export const FeePlan = model<IFeePlan>('FeePlan', feePlanSchema);
