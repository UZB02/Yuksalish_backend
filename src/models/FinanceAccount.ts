import { HydratedDocument, Schema, Types, model } from 'mongoose';
import { immutableCollection } from './finance.shared';

/**
 * O'quvchining onlayn to'lov hisob raqami (F5). `accountNo` GLOBAL unique (Payme faqat raqamni yuboradi),
 * har o'quvchiga bitta raqam. O'ZGARMAS: yaratiladi, o'zgarmaydi, o'chirilmaydi (faqat maktabni o'chirish
 * native yo'l bilan). Yaratish faqat `finance-account.service.ensureFinanceAccount` orqali.
 */
export interface IFinanceAccount {
  schoolId: Types.ObjectId;
  studentId: Types.ObjectId;
  accountNo: string;
  createdAt: Date;
}
export type FinanceAccountDoc = HydratedDocument<IFinanceAccount>;

const accountSchema = new Schema<IFinanceAccount>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    studentId: { type: Schema.Types.ObjectId, ref: 'Student', required: true },
    accountNo: { type: String, required: true, match: /^[1-9]\d{7}$/ },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

accountSchema.index({ accountNo: 1 }, { unique: true, name: 'finance_account_no_unique' });
accountSchema.index(
  { schoolId: 1, studentId: 1 },
  { unique: true, name: 'finance_account_student_unique' },
);

immutableCollection(accountSchema, 'Hisob raqami');

export const FinanceAccount = model<IFinanceAccount>('FinanceAccount', accountSchema);
