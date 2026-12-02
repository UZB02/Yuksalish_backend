import { Schema, Types, model } from 'mongoose';

export const PARENT_GRADE_JOB_STATUSES = ['pending', 'done', 'dropped'] as const;
export type ParentGradeJobStatus = (typeof PARENT_GRADE_JOB_STATUSES)[number];

/**
 * Darhol baho xabari navbati (ota-onalar boti; maktab `gradeNotify` = instant | low_instant). Bitta baho = bitta hujjat.
 * Worker `dueAt` da bahoni QAYTA o'qiydi (o'chirilgan/o'zgargan bo'lsa joriy qiymat yoki jim). Xabar ketgach
 * (`done`) baho keyin o'zgarsa ham qayta xabar yo'q: kunlik yakunda to'g'ri ko'rinadi.
 */
export interface IParentGradeJob {
  schoolId: Types.ObjectId;
  gradeId: Types.ObjectId;
  studentId: Types.ObjectId;
  dueAt: Date;
  status: ParentGradeJobStatus;
  attempts: number;
  lastError: string | null;
  /** TTL: yaratilgandan 14 kun */
  cleanupAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IParentGradeJob>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    gradeId: { type: Schema.Types.ObjectId, ref: 'SubjectGrade', required: true },
    studentId: { type: Schema.Types.ObjectId, ref: 'Student', required: true },
    dueAt: { type: Date, required: true },
    status: { type: String, enum: PARENT_GRADE_JOB_STATUSES, default: 'pending' },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: null },
    cleanupAt: { type: Date, required: true },
  },
  { timestamps: true },
);

schema.index({ gradeId: 1 }, { unique: true });
schema.index({ status: 1, dueAt: 1 });
schema.index({ cleanupAt: 1 }, { expireAfterSeconds: 0 });

export const ParentGradeJob = model<IParentGradeJob>('ParentGradeJob', schema);
