import { HydratedDocument, Schema, Types, model } from 'mongoose';

export const WARNING_STATUSES = ['candidate', 'sent', 'dismissed'] as const;
export type WarningStatus = (typeof WARNING_STATUSES)[number];
export const WARNING_REASONS = ['graded', 'attendance', 'late'] as const;
export type WarningReason = (typeof WARNING_REASONS)[number];

/** Muzlatilgan nusxa: keyingi qayta hisoblar ogohlantirishdagi raqamni o'zgartirmaydi */
export interface IWarningMetrics {
  planned: number;
  graded: number;
  gradedPct: number | null;
  attendedPct: number | null;
  avgLateDays: number | null;
}

/**
 * Haftalik ogohlantirish. `weekKey` = o'sha haftaning dushanba sanasi (YYYY-MM-DD).
 * `{schoolId, teacherId, weekKey}` unique: qayta yaratilmaydi. Oqim: candidate -> sent | dismissed.
 */
export interface ITeacherWarning {
  schoolId: Types.ObjectId;
  teacherId: Types.ObjectId;
  weekKey: string;
  level: 1 | 2 | 3;
  reasons: WarningReason[];
  metrics: IWarningMetrics;
  status: WarningStatus;
  decidedBy: Types.ObjectId | null;
  decidedAt: Date | null;
  dismissReason: string | null;
  sentAt: Date | null;
  seenAt: Date | null;
  createdAt: Date;
}
export type TeacherWarningDoc = HydratedDocument<ITeacherWarning>;

const num = { type: Number, default: null };

const schema = new Schema<ITeacherWarning>({
  schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
  teacherId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  weekKey: { type: String, required: true },
  level: { type: Number, enum: [1, 2, 3], required: true },
  reasons: { type: [String], enum: WARNING_REASONS, default: [] },
  metrics: {
    planned: { type: Number, default: 0 },
    graded: { type: Number, default: 0 },
    gradedPct: num,
    attendedPct: num,
    avgLateDays: num,
  },
  status: { type: String, enum: WARNING_STATUSES, default: 'candidate' },
  decidedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  decidedAt: { type: Date, default: null },
  dismissReason: { type: String, maxlength: 200, default: null },
  sentAt: { type: Date, default: null },
  seenAt: { type: Date, default: null },
  createdAt: { type: Date, default: () => new Date() },
});

schema.index({ schoolId: 1, teacherId: 1, weekKey: 1 }, { unique: true });
schema.index({ schoolId: 1, status: 1, weekKey: -1 });
schema.index({ teacherId: 1, status: 1, weekKey: -1 });

export const TeacherWarning = model<ITeacherWarning>('TeacherWarning', schema);
