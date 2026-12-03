import { HydratedDocument, Schema, Types, model } from 'mongoose';
import { DATE_STR_RE, signedSomPath, somPath } from './finance.shared';

export const CASH_DAY_STATUSES = ['open', 'closed'] as const;
export type CashDayStatus = (typeof CASH_DAY_STATUSES)[number];

/**
 * Kassa kuni: bitta kassirning bitta Toshkent kuni (unique {schoolId, cashierId, date}).
 * Har to'lov/storno/qaytarish tranzaksiyasi shu hujjatni `$inc` qiladi, yopish ham shu hujjatga yozadi:
 * shuning uchun yopish va to'lov WriteConflict orqali seriyalanadi. Haqiqat manbai baribir jurnal.
 */
export interface ICashDay {
  schoolId: Types.ObjectId;
  cashierId: Types.ObjectId;
  /** 'YYYY-MM-DD' (Toshkent) */
  date: string;
  status: CashDayStatus;
  /** Naqd kirim / chiqim yig'indisi (butun so'm, musbat) */
  cashIn: number;
  cashOut: number;
  /** Barcha usullar bo'yicha yozuvlar soni */
  entryCount: number;
  expectedCash: number;
  countedCash: number | null;
  /** countedCash - expectedCash (manfiy = kamomad) */
  diff: number | null;
  note: string | null;
  closedAt: Date | null;
  closedBy: Types.ObjectId | null;
  reopenedAt: Date | null;
  reopenedBy: Types.ObjectId | null;
  reopenReason: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
export type CashDayDoc = HydratedDocument<ICashDay>;

const cashDaySchema = new Schema<ICashDay>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    cashierId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    date: { type: String, required: true, match: DATE_STR_RE },
    status: { type: String, enum: CASH_DAY_STATUSES, default: 'open' },
    cashIn: somPath({ required: false, default: 0 }),
    cashOut: somPath({ required: false, default: 0 }),
    entryCount: { type: Number, default: 0, min: 0 },
    expectedCash: signedSomPath({ required: false, default: 0 }),
    countedCash: { type: Number, default: null, min: 0 },
    diff: { type: Number, default: null },
    note: { type: String, default: null, maxlength: 300 },
    closedAt: { type: Date, default: null },
    closedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    reopenedAt: { type: Date, default: null },
    reopenedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    reopenReason: { type: String, default: null, maxlength: 300 },
    version: { type: Number, default: 0 },
  },
  { timestamps: true },
);

cashDaySchema.index({ schoolId: 1, cashierId: 1, date: 1 }, { unique: true });
cashDaySchema.index({ schoolId: 1, date: 1 });

export const CashDay = model<ICashDay>('CashDay', cashDaySchema);
