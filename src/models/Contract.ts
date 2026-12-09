import { HydratedDocument, Schema, Types, model } from 'mongoose';
import { DATE_STR_RE, PERIOD_RE, somPath } from './finance.shared';

export const CONTRACT_STATUSES = ['draft', 'active', 'terminated', 'cancelled'] as const;
export type ContractStatus = (typeof CONTRACT_STATUSES)[number];

/** Shartnoma: o'quvchi + o'quv yili; tarif narxining NUSXASI (tarif keyin o'zgarsa buzilmaydi) */
export interface IContract {
  schoolId: Types.ObjectId;
  studentId: Types.ObjectId;
  academicYearId: Types.ObjectId;
  /** '2026-0001' (maktab + o'quv yili boshlanish yili bo'yicha ketma-ket) */
  number: string;
  feePlanId: Types.ObjectId | null;
  monthlyAmount: number;
  /** 'YYYY-MM-DD' */
  startDate: string;
  endDate: string | null;
  /** Hosila: startDate/endDate oyi ('YYYY-MM') */
  startPeriod: string;
  endPeriod: string | null;
  status: ContractStatus;
  payerLinkId: Types.ObjectId | null;
  signedAt: Date | null;
  terminatedAt: Date | null;
  terminationReason: string | null;
  /** Hisob-kitobga ta'sir qiluvchi o'zgarishlar versiyasi (chegirma, kelishuv, tugatish, qayta hisob): poyga himoyasi */
  version: number;
  lastChargedAt: Date | null;
  /** Qayta hisob kutilayotgani belgisi (faqat KO'RSATISH uchun; eski hujjatlarda yo'q = null) */
  recalcPendingAt?: Date | null;
  /** To'lovchi hujjatlari (PINFL/pasport), AES-GCM bilan shifrlangan (finance/pii.crypto). Har maydon select:false */
  payerDoc?: { pinflEnc?: string | null; passportEnc?: string | null };
  createdBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
export type ContractDoc = HydratedDocument<IContract>;

const contractSchema = new Schema<IContract>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    studentId: { type: Schema.Types.ObjectId, ref: 'Student', required: true },
    academicYearId: { type: Schema.Types.ObjectId, ref: 'AcademicYear', required: true },
    number: { type: String, required: true },
    feePlanId: { type: Schema.Types.ObjectId, ref: 'FeePlan', default: null },
    monthlyAmount: somPath(),
    startDate: { type: String, required: true, match: DATE_STR_RE },
    endDate: { type: String, default: null, match: DATE_STR_RE },
    startPeriod: { type: String, required: true, match: PERIOD_RE },
    endPeriod: { type: String, default: null, match: PERIOD_RE },
    status: { type: String, enum: CONTRACT_STATUSES, default: 'draft' },
    payerLinkId: { type: Schema.Types.ObjectId, ref: 'ParentLink', default: null },
    signedAt: { type: Date, default: null },
    terminatedAt: { type: Date, default: null },
    terminationReason: { type: String, default: null },
    version: { type: Number, default: 0 },
    lastChargedAt: { type: Date, default: null },
    recalcPendingAt: { type: Date, default: null },
    payerDoc: {
      pinflEnc: { type: String, default: null, select: false },
      passportEnc: { type: String, default: null, select: false },
    },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

// Bir o'quvchida bir o'quv yilida bitta FAOL shartnoma
contractSchema.index(
  { studentId: 1, academicYearId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'active' },
    name: 'contract_active_unique',
  },
);
contractSchema.index({ schoolId: 1, number: 1 }, { unique: true });
contractSchema.index({ schoolId: 1, studentId: 1 });
contractSchema.index({ schoolId: 1, status: 1, startPeriod: 1 });

export const Contract = model<IContract>('Contract', contractSchema);
