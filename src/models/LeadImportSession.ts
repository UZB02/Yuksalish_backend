import { Schema, Types, model } from 'mongoose';

export type LeadImportStatus = 'new' | 'duplicate' | 'fileDuplicate' | 'error';

export interface LeadImportRow {
  row: number;
  status: LeadImportStatus;
  errors: string[];
  /** Mavjud takror lid (status 'duplicate') */
  duplicateOfId: string | null;
  /** Fayldagi asl qiymatlar (xatolar fayli uchun) */
  raw: Record<string, string>;
  /** Tekshirilgan qiymatlar (xato bo'lsa qisman) */
  mapped: {
    childFullName: string;
    nameKey: string;
    phone: string | null;
    contactName: string;
    relation: string;
    birthDate: string | null;
    targetGrade: number | null;
    targetAcademicYearId: string | null;
    source: string;
    stage: string;
    lostReason: string | null;
    ownerId: string | null;
    /** Murojaat sanasi (YYYY-MM-DD, Toshkent); null = import kuni */
    createdOn: string | null;
    note: string;
  };
}

export interface ILeadImportSession {
  schoolId: Types.ObjectId;
  userId: Types.ObjectId;
  fileName: string;
  rows: LeadImportRow[];
  consumed: boolean;
  expiresAt: Date;
  createdAt: Date;
}

// Boshqa importlar sessiyalaridan ALOHIDA model: qator shakli boshqa, bir-birining sessiyasini tasdiqlay olmaydi
const schema = new Schema<ILeadImportSession>(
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

// Muddati tugagach avtomatik o'chiriladi (TTL)
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const LeadImportSession = model<ILeadImportSession>('LeadImportSession', schema);
