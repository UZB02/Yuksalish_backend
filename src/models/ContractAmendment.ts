import { HydratedDocument, Schema, Types, model } from 'mongoose';
import { immutableCollection, periodPath, somPath } from './finance.shared';

/** Qo'shimcha kelishuv: shartnoma oylik summasi o'zgarishi. O'ZGARMAS, shartnoma ichida 1,2,.. raqamli */
export interface IContractAmendment {
  schoolId: Types.ObjectId;
  contractId: Types.ObjectId;
  number: number;
  /** 'YYYY-MM': shu oydan amal qiladi */
  effectiveFrom: string;
  monthlyAmount: number;
  reason: string;
  createdBy: Types.ObjectId | null;
  createdAt: Date;
}
export type ContractAmendmentDoc = HydratedDocument<IContractAmendment>;

const amendmentSchema = new Schema<IContractAmendment>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    contractId: { type: Schema.Types.ObjectId, ref: 'Contract', required: true },
    number: { type: Number, required: true, min: 1 },
    effectiveFrom: periodPath(),
    monthlyAmount: somPath(),
    reason: { type: String, required: true, trim: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

amendmentSchema.index({ contractId: 1, number: 1 }, { unique: true });
amendmentSchema.index({ schoolId: 1, contractId: 1 });
immutableCollection(amendmentSchema, "Shartnoma qo'shimcha kelishuvi");

export const ContractAmendment = model<IContractAmendment>('ContractAmendment', amendmentSchema);
