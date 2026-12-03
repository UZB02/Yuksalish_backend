import { Schema, Types, model } from 'mongoose';

export const COUNTER_KINDS = ['receipt', 'contract', 'amendment', 'refund'] as const;
export type CounterKind = (typeof COUNTER_KINDS)[number];

/**
 * Atomik ketma-ket raqamlar: contract (key = o'quv yili boshlanish yili), amendment (key = contractId),
 * receipt / refund (key = Toshkent yili)
 */
export interface IFinanceCounter {
  schoolId: Types.ObjectId;
  kind: CounterKind;
  key: string;
  seq: number;
}

const counterSchema = new Schema<IFinanceCounter>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    kind: { type: String, enum: COUNTER_KINDS, required: true },
    key: { type: String, required: true },
    seq: { type: Number, required: true, default: 0 },
  },
  { timestamps: false },
);

counterSchema.index({ schoolId: 1, kind: 1, key: 1 }, { unique: true });

export const FinanceCounter = model<IFinanceCounter>('FinanceCounter', counterSchema);
