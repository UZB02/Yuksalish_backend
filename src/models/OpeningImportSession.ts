import { Schema, Types, model } from 'mongoose';

export type OpeningRowStatus = 'ok' | 'exists' | 'error';

export interface OpeningImportRow {
  row: number;
  status: OpeningRowStatus;
  data: {
    studentCode: string | null;
    studentName: string;
    className: string;
    kind: 'debt' | 'advance' | null;
    /** Musbat butun so'm (aniqlab bo'lmasa null) */
    amount: number | null;
    note: string | null;
    /** Hujayralardagi asl matn (xatolar faylida ko'rsatish uchun) */
    debtText: string;
    advanceText: string;
  };
  studentId: string | null;
  /** Bazadagi o'quvchi F.I.Sh. va sinfi (ko'rsatish uchun) */
  student: { fullName: string; className: string } | null;
  /** Jurnal ishorasi: qarz +, avans - (aniqlab bo'lmasa null) */
  signedAmount: number | null;
  /** status=exists: mavjud faol opening yozuvi */
  existingEntryId: string | null;
  /** |summa| > twoPersonThreshold (yozilsa faqat superadmin tasdiqlaydi) */
  needsSuperadmin: boolean;
  errors: string[];
}

export interface IOpeningImportSession {
  schoolId: Types.ObjectId;
  userId: Types.ObjectId;
  fileName: string;
  fileHash: string;
  previewHash: string;
  rows: OpeningImportRow[];
  consumed: boolean;
  expiresAt: Date;
  createdAt: Date;
}

// Boshlang'ich qoldiq importi (F3.6) preview sessiyasi: ota-onalar importidan ALOHIDA (qatorlar shakli boshqa)
const schema = new Schema<IOpeningImportSession>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    fileName: { type: String, default: '' },
    fileHash: { type: String, required: true },
    previewHash: { type: String, required: true },
    rows: { type: Schema.Types.Mixed, default: [] },
    consumed: { type: Boolean, default: false },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const OpeningImportSession = model<IOpeningImportSession>('OpeningImportSession', schema);
