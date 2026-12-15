import { HydratedDocument, Schema, Types, model } from 'mongoose';

/** Qabul rejasi: o'quv yili va sinf (0 = tayyorlov, 1-11) bo'yicha maqsad son. Yozish faqat superadmin */
export interface IAdmissionTarget {
  schoolId: Types.ObjectId;
  academicYearId: Types.ObjectId;
  grade: number;
  targetCount: number;
  createdAt: Date;
  updatedAt: Date;
}
export type AdmissionTargetDoc = HydratedDocument<IAdmissionTarget>;

const admissionTargetSchema = new Schema<IAdmissionTarget>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    academicYearId: { type: Schema.Types.ObjectId, ref: 'AcademicYear', required: true },
    grade: { type: Number, required: true, min: 0, max: 11 },
    targetCount: { type: Number, required: true, min: 0, max: 10000 },
  },
  { timestamps: true },
);

admissionTargetSchema.index({ schoolId: 1, academicYearId: 1, grade: 1 }, { unique: true });

export const AdmissionTarget = model<IAdmissionTarget>('AdmissionTarget', admissionTargetSchema);
