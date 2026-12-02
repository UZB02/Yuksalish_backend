import { Schema, Types, model } from 'mongoose';
import type { ParentRelation } from './ParentLink';

export type ParentImportStatus = 'create' | 'link' | 'exists' | 'error';

export interface ParentImportRow {
  row: number;
  status: ParentImportStatus;
  data: {
    studentCode: string | null;
    studentName: string;
    className: string;
    parentName: string;
    /** Normallashtirilgan `+998...`, aniqlab bo'lmasa kiritilgan matn */
    phone: string;
    /** Aniqlangan kim, aniqlab bo'lmasa kiritilgan matn */
    relation: ParentRelation | string;
  };
  studentId: string | null;
  /** Bazadagi o'quvchi F.I.Sh. va sinfi (ko'rsatish uchun) */
  student: { fullName: string; className: string } | null;
  errors: string[];
  warnings: string[];
}

export interface IParentImportSession {
  schoolId: Types.ObjectId;
  userId: Types.ObjectId;
  fileName: string;
  rows: ParentImportRow[];
  consumed: boolean;
  expiresAt: Date;
  createdAt: Date;
}

// O'quvchilar importi (ImportSession) dan ALOHIDA model: qatorlar shakli boshqa, bir-birining sessiyasini tasdiqlay olmaydi
const schema = new Schema<IParentImportSession>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    fileName: { type: String, default: '' },
    rows: { type: Schema.Types.Mixed, default: [] },
    consumed: { type: Boolean, default: false },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

// 30 daqiqadan so'ng avtomatik o'chiriladi (TTL)
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const ParentImportSession = model<IParentImportSession>('ParentImportSession', schema);
