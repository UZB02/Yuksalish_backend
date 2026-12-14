import crypto from 'crypto';
import { Document, HydratedDocument, Schema, Types, model, type QueryFilter } from 'mongoose';

/**
 * Maktabning to'lov provayderi (hozircha faqat Payme) sozlamasi (F5, docs/F5_PAYME_REJA.md 4 va 8-bo'limlar).
 * - `live` — FAQAT shu jonli so'rovlarni tasdiqlaydi (superadmin tasdiqlagan kalit).
 * - `pending` — maktab admini kiritgan, hali tasdiqlanmagan kalit (M6 / Q3: tasdiqlanmaguncha ishlamaydi).
 * - `status`: none | pending | active | suspended (superadmin "darrov to'xtatish").
 *
 * MAXFIY: `keyEnc`/`testKeyEnc` (provider.crypto bilan shifrlangan) hech qachon API javobi, audit yoki logga
 * chiqmaydi. Himoya qatlamlari: `select:false`; toJSON/toObject transform; lean natijalaridan post-hook bilan
 * o'chirish (ota yo'l `select('live')` holati ham); aggregate oxirida `$unset`. Kalitni o'qishning YAGONA
 * yo'li — `loadProviderConfigWithSecrets` (native driver, faqat webhook/tasdiq servislarida).
 */
export const PAYMENT_PROVIDERS = ['payme'] as const;
export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];
export const PROVIDER_CONFIG_STATUSES = ['none', 'pending', 'active', 'suspended'] as const;
export type ProviderConfigStatus = (typeof PROVIDER_CONFIG_STATUSES)[number];
export const PROVIDER_HISTORY_ACTIONS = [
  'submit',
  'approve',
  'reject',
  'suspend',
  'resume',
  'withdraw',
] as const;

export const SECRET_FIELDS = ['keyEnc', 'testKeyEnc'] as const;

export interface IProviderLive {
  merchantId: string;
  keyEnc: string;
  last4: string;
  testKeyEnc: string | null;
  approvedBy: Types.ObjectId | null;
  approvedAt: Date | null;
}

export interface IProviderPending {
  merchantId: string;
  keyEnc: string;
  last4: string;
  testKeyEnc: string | null;
  legalName: string;
  tin: string;
  submittedBy: Types.ObjectId | null;
  submittedAt: Date | null;
  sandbox: { passedAt: Date | null; checklist: Record<string, unknown> };
}

export interface IProviderHistory {
  action: (typeof PROVIDER_HISTORY_ACTIONS)[number];
  by: Types.ObjectId | null;
  at: Date;
  merchantId: string;
  last4: string;
  note: string;
}

export interface IPaymentProviderConfig {
  schoolId: Types.ObjectId;
  provider: PaymentProvider;
  endpointRef: string;
  status: ProviderConfigStatus;
  live: IProviderLive | null;
  pending: IProviderPending | null;
  history: IProviderHistory[];
  createdAt: Date;
  updatedAt: Date;
}
export type PaymentProviderConfigDoc = HydratedDocument<IPaymentProviderConfig>;

const secret = { type: String, select: false } as const;

const liveSchema = new Schema<IProviderLive>(
  {
    merchantId: { type: String, required: true, trim: true },
    keyEnc: { ...secret, required: true },
    last4: { type: String, default: '' },
    testKeyEnc: { ...secret, default: null },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    approvedAt: { type: Date, default: null },
  },
  { _id: false },
);

const pendingSchema = new Schema<IProviderPending>(
  {
    merchantId: { type: String, required: true, trim: true },
    keyEnc: { ...secret, required: true },
    last4: { type: String, default: '' },
    testKeyEnc: { ...secret, default: null },
    legalName: { type: String, default: '', trim: true },
    tin: { type: String, default: '', trim: true },
    submittedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    submittedAt: { type: Date, default: null },
    sandbox: {
      passedAt: { type: Date, default: null },
      checklist: { type: Schema.Types.Mixed, default: {} },
    },
  },
  { _id: false, minimize: false },
);

const historySchema = new Schema<IProviderHistory>(
  {
    action: { type: String, enum: PROVIDER_HISTORY_ACTIONS, required: true },
    by: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    at: { type: Date, required: true },
    merchantId: { type: String, default: '' },
    last4: { type: String, default: '' },
    note: { type: String, default: '', maxlength: 500 },
  },
  { _id: false },
);

/** Har qanday chuqurlikdagi keyEnc/testKeyEnc ni olib tashlaydi (toJSON/toObject uchun) */
export function stripProviderSecrets<T>(v: T): T {
  if (Array.isArray(v)) return v.map(stripProviderSecrets) as T;
  if (v && typeof v === 'object' && !(v instanceof Date) && !(v instanceof Types.ObjectId)) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if ((SECRET_FIELDS as readonly string[]).includes(k)) continue;
      out[k] = stripProviderSecrets(val);
    }
    return out as T;
  }
  return v;
}

const transform = (_doc: unknown, ret: Record<string, unknown>) => stripProviderSecrets(ret);

const configSchema = new Schema<IPaymentProviderConfig>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    provider: { type: String, enum: PAYMENT_PROVIDERS, required: true },
    endpointRef: { type: String, required: true, match: /^[A-Za-z0-9_-]{24}$/ },
    status: { type: String, enum: PROVIDER_CONFIG_STATUSES, default: 'none' },
    live: { type: liveSchema, default: null },
    pending: { type: pendingSchema, default: null },
    history: { type: [historySchema], default: [] },
  },
  { timestamps: true, toJSON: { transform }, toObject: { transform } },
);

// aggregate() select:false ni hisobga olmaydi: har qanday pipeline oxirida maxfiy maydonlar olib tashlanadi
const SECRET_PATHS = ['live', 'pending'].flatMap((p) => SECRET_FIELDS.map((f) => `${p}.${f}`));
configSchema.pre('aggregate', function () {
  this.pipeline().push({ $unset: SECRET_PATHS });
});

// lean natijalari transformdan o'tmaydi: ota yo'l tanlansa (select('live')) ham kalitlar o'chiriladi
function stripLeanInPlace(d: unknown): void {
  if (!d || typeof d !== 'object' || d instanceof Document) return;
  const o = d as Record<string, unknown>;
  for (const p of ['live', 'pending']) {
    const sub = o[p] as Record<string, unknown> | null | undefined;
    if (sub && typeof sub === 'object') for (const f of SECRET_FIELDS) delete sub[f];
  }
}
configSchema.post(
  ['find', 'findOne', 'findOneAndUpdate', 'findOneAndDelete', 'findOneAndReplace'],
  function (res: unknown) {
    if (Array.isArray(res)) res.forEach(stripLeanInPlace);
    else stripLeanInPlace(res);
  },
);

configSchema.index({ schoolId: 1, provider: 1 }, { unique: true, name: 'provider_school_unique' });
configSchema.index({ endpointRef: 1 }, { unique: true, name: 'provider_endpoint_ref_unique' });

/** Webhook URL qismi: 24 belgili tasodifiy (base64url, 144 bit); maktab id sini oshkor qilmaydi (Q10) */
export const newEndpointRef = (): string => crypto.randomBytes(18).toString('base64url');

export const PaymentProviderConfig = model<IPaymentProviderConfig>(
  'PaymentProviderConfig',
  configSchema,
);

/**
 * Shifrlangan kalitlar BILAN o'qish (native driver: mongoose hook/transformlaridan o'tmaydi).
 * FAQAT webhook autentifikatsiyasi va superadmin tasdiq servislari uchun; natijani hech qachon javob/audit/logga
 * bermang.
 */
export function loadProviderConfigWithSecrets(
  filter: QueryFilter<IPaymentProviderConfig>,
): Promise<IPaymentProviderConfig | null> {
  return PaymentProviderConfig.collection.findOne(
    filter as never,
  ) as Promise<IPaymentProviderConfig | null>;
}
