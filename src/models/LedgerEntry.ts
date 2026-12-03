import { HydratedDocument, Schema, Types, model } from 'mongoose';
import { DATE_STR_RE, immutableCollection, periodPath, signedSomPath } from './finance.shared';

export const LEDGER_TYPES = [
  'charge',
  'discount',
  'payment',
  'refund',
  'adjustment',
  'opening_balance',
  'reversal',
] as const;
export type LedgerType = (typeof LEDGER_TYPES)[number];
export const LEDGER_METHODS = [
  'cash',
  'card_terminal',
  'bank',
  'click',
  'payme',
  'transfer',
] as const;
export type LedgerMethod = (typeof LEDGER_METHODS)[number];

/**
 * Moliya jurnali: YAGONA HAQIQAT MANBAI, faqat qo'shiladi (immutableCollection).
 * amount ishorali butun so'm: musbat = qarz oshadi (charge), manfiy = kamayadi (payment, discount).
 * `updatedAt` YO'Q. Yagona istisno: storno paytida asl yozuvga `reversedById` bir marta qo'yiladi
 * (ledger.service ichida, native `collection.updateOne`, filtr `{_id, reversedById:null}`).
 */
export interface ILedgerEntry {
  schoolId: Types.ObjectId;
  studentId: Types.ObjectId;
  contractId: Types.ObjectId | null;
  type: LedgerType;
  amount: number;
  period: string | null;
  method: LedgerMethod | null;
  receiptNo: string | null;
  idempotencyKey: string;
  /** Mijoz bergan so'rov kaliti (qayta hisob confirm): bir so'rovning barcha yozuvlarini topish uchun */
  requestKey: string | null;
  reversesId: Types.ObjectId | null;
  reversedById: Types.ObjectId | null;
  providerTxId: string | null;
  note: string | null;
  createdBy: Types.ObjectId | null;
  actorType: 'user' | 'system';
  actorRole: 'superadmin' | 'school_admin' | null;
  ip: string | null;
  /** Biznes kuni (Toshkent, 'YYYY-MM-DD'): kassa kuni va kunlik hisobotlar shu bo'yicha. Eski yozuvlarda yo'q (null) */
  businessDate: string | null;
  createdAt: Date;
}
export type LedgerEntryDoc = HydratedDocument<ILedgerEntry>;

const ledgerSchema = new Schema<ILedgerEntry>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    studentId: { type: Schema.Types.ObjectId, ref: 'Student', required: true },
    contractId: { type: Schema.Types.ObjectId, ref: 'Contract', default: null },
    type: { type: String, enum: LEDGER_TYPES, required: true },
    amount: signedSomPath({
      validate: {
        validator: (v: unknown) =>
          typeof v === 'number' && Number.isSafeInteger(v) && v !== 0 && Math.abs(v) <= 1e12,
        message: "Jurnal summasi noldan farqli butun son bo'lishi kerak",
      },
    }),
    period: periodPath(false),
    method: { type: String, enum: LEDGER_METHODS, default: null },
    receiptNo: { type: String, default: null },
    idempotencyKey: { type: String, required: true, maxlength: 250 },
    requestKey: { type: String, default: null, maxlength: 100 },
    reversesId: { type: Schema.Types.ObjectId, ref: 'LedgerEntry', default: null },
    reversedById: { type: Schema.Types.ObjectId, ref: 'LedgerEntry', default: null },
    providerTxId: { type: String, default: null },
    note: { type: String, default: null, maxlength: 500 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    actorType: { type: String, enum: ['user', 'system'], default: 'user' },
    actorRole: { type: String, enum: ['superadmin', 'school_admin', null], default: null },
    ip: { type: String, default: null },
    businessDate: { type: String, default: null, match: DATE_STR_RE },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

ledgerSchema.index({ schoolId: 1, studentId: 1, createdAt: 1 });
ledgerSchema.index({ schoolId: 1, createdAt: 1 });
ledgerSchema.index({ schoolId: 1, method: 1, createdAt: 1 });
// Idempotentlik kaliti maktab ichida noyob (begona maktab kaliti bilan to'qnashmaydi/oshkor bo'lmaydi)
ledgerSchema.index({ schoolId: 1, idempotencyKey: 1 }, { unique: true });
// Bitta yozuvni ikki marta storno qilib bo'lmaydi
ledgerSchema.index(
  { reversesId: 1 },
  { unique: true, partialFilterExpression: { reversesId: { $type: 'objectId' } } },
);
// Kassa kuni / kunlik hisobot: biznes kuni + kassir bo'yicha
ledgerSchema.index({ schoolId: 1, businessDate: 1, createdBy: 1 });
ledgerSchema.index({ contractId: 1, period: 1 });
ledgerSchema.index(
  { schoolId: 1, requestKey: 1 },
  { partialFilterExpression: { requestKey: { $type: 'string' } } },
);
immutableCollection(ledgerSchema, 'Moliya jurnali');

export const LedgerEntry = model<ILedgerEntry>('LedgerEntry', ledgerSchema);
