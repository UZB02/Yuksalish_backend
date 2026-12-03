import { HydratedDocument, Schema, Types, model } from 'mongoose';
import { immutableCollection, periodPath, somPath } from './finance.shared';

/** Oylik hisoblash (O'ZGARMAS). gross=0 bo'lsa ham marker sifatida yoziladi (ledger yozuvsiz) */
export interface ICharge {
  schoolId: Types.ObjectId;
  contractId: Types.ObjectId;
  studentId: Types.ObjectId;
  period: string;
  base: number;
  /** Oy koeffitsienti kasr sifatida (butun arifmetika): 1/1, 1/2, 17/30 ... */
  factor: { num: number; den: number };
  gross: number;
  /** Shu oydagi jami chegirma foizi (qo'shilgan, <=100) */
  discountPercent: number;
  discount: number;
  net: number;
  ledgerEntryIds: Types.ObjectId[];
  /** Hisoblash paytidagi snapshot: qayta hisob joriy sozlama emas, shu qiymatlar bilan solishtiriladi */
  roundingStep: number;
  roundingMode: 'floor' | 'round' | 'ceil';
  startDate: string | null;
  endDate: string | null;
  contractVersion: number;
  createdBy: Types.ObjectId | null;
  createdAt: Date;
}
export type ChargeDoc = HydratedDocument<ICharge>;

const chargeSchema = new Schema<ICharge>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    contractId: { type: Schema.Types.ObjectId, ref: 'Contract', required: true },
    studentId: { type: Schema.Types.ObjectId, ref: 'Student', required: true },
    period: periodPath(),
    base: somPath(),
    factor: {
      type: new Schema(
        { num: { type: Number, required: true }, den: { type: Number, required: true } },
        { _id: false },
      ),
      required: true,
    },
    gross: somPath(),
    discountPercent: { type: Number, required: true, min: 0, max: 100 },
    discount: somPath(),
    net: somPath(),
    ledgerEntryIds: { type: [Schema.Types.ObjectId], default: [] },
    roundingStep: { type: Number, default: 100 },
    roundingMode: { type: String, enum: ['floor', 'round', 'ceil'], default: 'floor' },
    startDate: { type: String, default: null },
    endDate: { type: String, default: null },
    contractVersion: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

chargeSchema.index({ contractId: 1, period: 1 }, { unique: true });
chargeSchema.index({ schoolId: 1, studentId: 1, period: 1 });
chargeSchema.index({ schoolId: 1, period: 1 });
immutableCollection(chargeSchema, 'Hisoblash (Charge)');

export const Charge = model<ICharge>('Charge', chargeSchema);
