import { Schema, Types, model } from 'mongoose';

export const PARENT_NOTIFY_JOB_STATUSES = ['pending', 'done', 'dropped'] as const;
export type ParentNotifyJobStatus = (typeof PARENT_NOTIFY_JOB_STATUSES)[number];

/**
 * Davomat xabari navbati (ota-onalar Telegram boti). Bir yozuv birligi (o'quvchi + sana + dars) = bitta hujjat.
 * Worker `dueAt` da yozuvni QAYTA o'qiydi; xabar ketgan bo'lsa `notifiedCategory` saqlanadi: keyingi tuzatish
 * (present/sababli/o'chirilgan) "Tuzatish" xabariga sabab bo'ladi.
 */
export interface IParentNotifyJob {
  schoolId: Types.ObjectId;
  studentId: Types.ObjectId;
  /** YYYY-MM-DD (Asia/Tashkent) */
  date: string;
  /** Kunlik rejimda 0 */
  lessonNo: number;
  dueAt: Date;
  status: ParentNotifyJobStatus;
  attempts: number;
  /** Ota-onaga allaqachon xabar ketgan holat kategoriyasi (late | absent_unexcused); ketmagan bo'lsa null */
  notifiedCategory: 'late' | 'absent_unexcused' | null;
  /** Ketgan xabarlar soni: takroriy xabarlar (tuzatishdan keyin qayta yo'q) dedupe kalitini almashtiradi */
  rev: number;
  lastError: string | null;
  /** TTL: sana + 45 kun (tuzatish xabari uchun holat shu muddat saqlanadi) */
  cleanupAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IParentNotifyJob>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    studentId: { type: Schema.Types.ObjectId, ref: 'Student', required: true },
    date: { type: String, required: true },
    lessonNo: { type: Number, default: 0 },
    dueAt: { type: Date, required: true },
    status: { type: String, enum: PARENT_NOTIFY_JOB_STATUSES, default: 'pending' },
    attempts: { type: Number, default: 0 },
    notifiedCategory: { type: String, enum: ['late', 'absent_unexcused', null], default: null },
    rev: { type: Number, default: 0 },
    lastError: { type: String, default: null },
    cleanupAt: { type: Date, required: true },
  },
  { timestamps: true },
);

schema.index({ studentId: 1, date: 1, lessonNo: 1 }, { unique: true });
schema.index({ status: 1, dueAt: 1 });
schema.index({ cleanupAt: 1 }, { expireAfterSeconds: 0 });

export const ParentNotifyJob = model<IParentNotifyJob>('ParentNotifyJob', schema);
