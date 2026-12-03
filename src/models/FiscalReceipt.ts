import { HydratedDocument, Schema, Types, model } from 'mongoose';
import { immutableCollection, somPath } from './finance.shared';

export const FISCAL_STATUSES = ['local'] as const;
export type FiscalStatus = (typeof FISCAL_STATUSES)[number];

export interface IFiscalItem {
  name: string;
  ikpu: string;
  packageCode: string;
  qty: number;
  price: number;
  vatPercent: number;
  vat: number;
}

/**
 * Fiskal chek "ulangandek" (fiscal.mode='local'): soliqqa ulanmagan, lekin chek tuzilmasi tayyor.
 * Faqat payment uchun, to'lov tranzaksiyasi ichida yaratiladi; o'zgarmas.
 * QQS narx ICHIDA: vat = round(total * p / (100 + p)).
 */
export interface IFiscalReceipt {
  schoolId: Types.ObjectId;
  ledgerEntryId: Types.ObjectId;
  receiptNo: string;
  items: IFiscalItem[];
  total: number;
  vat: number;
  tin: string;
  status: FiscalStatus;
  fiscalSign: string | null;
  qrUrl: string | null;
  createdAt: Date;
}
export type FiscalReceiptDoc = HydratedDocument<IFiscalReceipt>;

const itemSchema = new Schema<IFiscalItem>(
  {
    name: { type: String, required: true },
    ikpu: { type: String, default: '' },
    packageCode: { type: String, default: '' },
    qty: { type: Number, required: true, default: 1 },
    price: somPath(),
    vatPercent: { type: Number, required: true, default: 0 },
    vat: somPath(),
  },
  { _id: false },
);

const fiscalSchema = new Schema<IFiscalReceipt>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    ledgerEntryId: { type: Schema.Types.ObjectId, ref: 'LedgerEntry', required: true },
    receiptNo: { type: String, required: true },
    items: { type: [itemSchema], default: [] },
    total: somPath(),
    vat: somPath(),
    tin: { type: String, default: '' },
    status: { type: String, enum: FISCAL_STATUSES, default: 'local' },
    fiscalSign: { type: String, default: null },
    qrUrl: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

fiscalSchema.index({ ledgerEntryId: 1 }, { unique: true });
fiscalSchema.index({ schoolId: 1, createdAt: 1 });
immutableCollection(fiscalSchema, 'Fiskal chek');

export const FiscalReceipt = model<IFiscalReceipt>('FiscalReceipt', fiscalSchema);
