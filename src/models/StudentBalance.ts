import { HydratedDocument, Schema, Types, model } from 'mongoose';

/** Qoldiq KESHI (haqiqat manbai emas): jurnal yig'indisi. Musbat = qarz, manfiy = avans. Har kecha tekshiriladi */
export interface IStudentBalance {
  schoolId: Types.ObjectId;
  studentId: Types.ObjectId;
  balance: number;
  lastEntryId: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
export type StudentBalanceDoc = HydratedDocument<IStudentBalance>;

const balanceSchema = new Schema<IStudentBalance>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    studentId: { type: Schema.Types.ObjectId, ref: 'Student', required: true },
    balance: {
      type: Number,
      required: true,
      default: 0,
      validate: {
        validator: (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v),
        message: "Qoldiq butun son bo'lishi kerak",
      },
    },
    lastEntryId: { type: Schema.Types.ObjectId, ref: 'LedgerEntry', default: null },
  },
  { timestamps: true },
);

balanceSchema.index({ schoolId: 1, studentId: 1 }, { unique: true });
balanceSchema.index({ schoolId: 1, balance: -1 }); // qarzdorlar ro'yxati

export const StudentBalance = model<IStudentBalance>('StudentBalance', balanceSchema);
