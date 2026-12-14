import { HydratedDocument, Schema, Types, model } from 'mongoose';
import { PAYMENT_PROVIDERS, type PaymentProvider } from './PaymentProviderConfig';

/**
 * Provayder (Payme) tranzaksiyasi (F5, docs/F5_PAYME_REJA.md 4 va 6-bo'limlar).
 * - unique `{provider, mode, providerTxId}`: bitta Payme tranzaksiyasi — bitta yozuv (takroriy Create/Perform).
 * - `mode:'test'` yozuvlari HECH QACHON jurnalga (LedgerEntry) tegmaydi.
 * - Vaqtlar Payme protokoli bo'yicha millisekundda (0 = hali bo'lmagan).
 * - `raw` — har so'rov `{method, params, at, ip}`; Authorization HECH QACHON yozilmaydi; ko'pi bilan 20 ta
 *   (validator faqat save/create da: `$push` da `$slice: -PROVIDER_TX_RAW_MAX` majburiy).
 * Holatlar (Payme): 1 yaratilgan, 2 bajarilgan, -1 bajarilmasdan bekor, -2 bajarilgandan keyin bekor.
 */
export const PROVIDER_TX_MODES = ['live', 'test'] as const;
export type ProviderTxMode = (typeof PROVIDER_TX_MODES)[number];
export const PROVIDER_TX_STATES = [1, 2, -1, -2] as const;
export type ProviderTxState = (typeof PROVIDER_TX_STATES)[number];
export const PROVIDER_TX_RAW_MAX = 20;

export interface IProviderTxRaw {
  method: string;
  params: Record<string, unknown>;
  at: Date;
  ip: string;
}

export interface IProviderTransaction {
  schoolId: Types.ObjectId;
  provider: PaymentProvider;
  mode: ProviderTxMode;
  providerTxId: string;
  accountNo: string;
  studentId: Types.ObjectId;
  amountTiyin: number;
  amountSom: number;
  state: ProviderTxState;
  reason: number | null;
  providerTime: number;
  createTime: number;
  performTime: number;
  cancelTime: number;
  ledgerEntryId: Types.ObjectId | null;
  reversalEntryId: Types.ObjectId | null;
  raw: IProviderTxRaw[];
  createdAt: Date;
  updatedAt: Date;
}
export type ProviderTransactionDoc = HydratedDocument<IProviderTransaction>;

const intPath = (min: number) => ({
  type: Number,
  required: true,
  validate: {
    validator: (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= min,
    message: "Butun son bo'lishi kerak",
  },
});

const rawSchema = new Schema<IProviderTxRaw>(
  {
    method: { type: String, required: true, maxlength: 64 },
    params: { type: Schema.Types.Mixed, default: {} },
    at: { type: Date, required: true },
    ip: { type: String, default: '', maxlength: 64 },
  },
  { _id: false, minimize: false },
);

const txSchema = new Schema<IProviderTransaction>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    provider: { type: String, enum: PAYMENT_PROVIDERS, required: true },
    mode: { type: String, enum: PROVIDER_TX_MODES, required: true },
    providerTxId: { type: String, required: true, maxlength: 64 },
    accountNo: { type: String, required: true, match: /^[1-9]\d{7}$/ },
    studentId: { type: Schema.Types.ObjectId, ref: 'Student', required: true },
    amountTiyin: intPath(1),
    amountSom: intPath(1),
    state: { type: Number, enum: PROVIDER_TX_STATES, required: true, default: 1 },
    reason: { type: Number, default: null },
    providerTime: intPath(0),
    createTime: intPath(0),
    performTime: { ...intPath(0), default: 0 },
    cancelTime: { ...intPath(0), default: 0 },
    ledgerEntryId: { type: Schema.Types.ObjectId, ref: 'LedgerEntry', default: null },
    reversalEntryId: { type: Schema.Types.ObjectId, ref: 'LedgerEntry', default: null },
    raw: {
      type: [rawSchema],
      default: [],
      validate: {
        validator: (a: unknown[]) => a.length <= PROVIDER_TX_RAW_MAX,
        message: `raw ko'pi bilan ${PROVIDER_TX_RAW_MAX} ta`,
      },
    },
  },
  { timestamps: true },
);

// Tiyin <-> so'm mosligi (100 baravar xato himoyasi): amountTiyin = amountSom * 100
txSchema.pre('validate', function () {
  if (this.amountTiyin !== this.amountSom * 100)
    this.invalidate('amountTiyin', "amountTiyin = amountSom * 100 bo'lishi kerak");
});

txSchema.index(
  { provider: 1, mode: 1, providerTxId: 1 },
  { unique: true, name: 'provider_tx_unique' },
);
// GetStatement
txSchema.index({ schoolId: 1, provider: 1, mode: 1, createTime: 1 });
// muddati o'tgan (12 soat) yaratilganlarni bekor qilish
txSchema.index({ state: 1, createTime: 1 });

export const ProviderTransaction = model<IProviderTransaction>('ProviderTransaction', txSchema);
