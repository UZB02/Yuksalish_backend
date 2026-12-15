import { HydratedDocument, Schema, Types, model } from 'mongoose';
import { MAX_SOM } from '../utils/money';
import { LEAD_SOURCES, type LeadSource } from './Lead';

/**
 * Manba bo'yicha oylik marketing xarajati (butun so'm). Ledger EMAS: moliya hisobotlariga qo'shilmaydi.
 * Yozish `leads.reports` ruxsati bilan.
 */
export interface ILeadSourceCost {
  schoolId: Types.ObjectId;
  source: LeadSource;
  /** 'YYYY-MM' */
  period: string;
  amount: number;
  note: string;
  updatedBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
export type LeadSourceCostDoc = HydratedDocument<ILeadSourceCost>;

const leadSourceCostSchema = new Schema<ILeadSourceCost>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    source: { type: String, enum: LEAD_SOURCES, required: true },
    period: { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    amount: {
      type: Number,
      required: true,
      min: 0,
      max: MAX_SOM,
      validate: { validator: Number.isSafeInteger, message: "Summa butun so'm bo'lishi kerak" },
    },
    note: { type: String, default: '', trim: true, maxlength: 200 },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

leadSourceCostSchema.index({ schoolId: 1, source: 1, period: 1 }, { unique: true });
leadSourceCostSchema.index({ schoolId: 1, period: 1 });

export const LeadSourceCost = model<ILeadSourceCost>('LeadSourceCost', leadSourceCostSchema);
