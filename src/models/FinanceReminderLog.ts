import { Schema, Types, model } from 'mongoose';

export const REMINDER_KINDS = ['before', 'over', 'paid', 'rev', 'refund'] as const;
export type ReminderKind = (typeof REMINDER_KINDS)[number];

/**
 * Moliya xabarlari DOIMIY dedupe jurnali (F4b). Outbox 30 kunda tozalanadi va bot o'chiq bo'lsa enqueue jim 0
 * qaytaradi, shuning uchun "bu xabar bu davr/yozuv uchun yuborilgan" faqat shu yerda saqlanadi.
 * `key`: `fr:before:<contractId>:<YYYY-MM>`, `fr:over:<contractId>:<YYYY-MM>`, `fr:paid:<entryId>`,
 * `fr:rev:<entryId>`, `fr:refund:<entryId>`. Log faqat navbatga yozilgandan keyin (yoki qabul qiluvchi yo'q
 * bo'lganda) yoziladi; bot ishlamasa YOZILMAYDI.
 */
export interface IFinanceReminderLog {
  schoolId: Types.ObjectId;
  contractId: Types.ObjectId | null;
  studentId: Types.ObjectId;
  kind: ReminderKind;
  period: string | null;
  entryId: Types.ObjectId | null;
  key: string;
  createdAt: Date;
}

const schema = new Schema<IFinanceReminderLog>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    contractId: { type: Schema.Types.ObjectId, ref: 'Contract', default: null },
    studentId: { type: Schema.Types.ObjectId, ref: 'Student', required: true },
    kind: { type: String, enum: REMINDER_KINDS, required: true },
    period: { type: String, default: null },
    entryId: { type: Schema.Types.ObjectId, ref: 'LedgerEntry', default: null },
    key: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

schema.index({ key: 1 }, { unique: true });
schema.index({ schoolId: 1, studentId: 1, createdAt: -1 });

export const FinanceReminderLog = model<IFinanceReminderLog>('FinanceReminderLog', schema);
