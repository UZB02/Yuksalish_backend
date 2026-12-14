import { HydratedDocument, Schema, Types, model } from 'mongoose';

export const ACTIVITY_EXCLUDED = ['holiday', 'leave'] as const;
export type ActivityExcluded = (typeof ACTIVITY_EXCLUDED)[number];

export interface ILateBuckets {
  d0: number;
  d1: number;
  d2_3: number;
  d4p: number;
}

export interface IActivitySlot {
  classId: Types.ObjectId;
  subjectId: Types.ObjectId;
  planned: number;
  graded: number;
  /** daily rejimli maktabda null */
  attended: number | null;
}

/**
 * O'qituvchi x kun faollik hisobi (tungi job yozadi, panel faqat o'qiydi). `{schoolId, teacherId, date}` unique.
 * Hisob qoidalari: src/modules/teacher-activity/activity.compute.ts
 */
export interface ITeacherActivityDaily {
  schoolId: Types.ObjectId;
  teacherId: Types.ObjectId;
  date: string;
  planned: number;
  graded: number;
  gradedByOthers: number;
  /** daily rejimda null */
  attended: number | null;
  attendedByOthers: number;
  gradesCount: number;
  lateBuckets: ILateBuckets;
  lateDaysSum: number;
  unplannedGrades: number;
  writeActions: number;
  excluded: ActivityExcluded | null;
  noTimetable: boolean;
  slots: IActivitySlot[];
  computedAt: Date;
}
export type TeacherActivityDailyDoc = HydratedDocument<ITeacherActivityDaily>;

const slotSchema = new Schema<IActivitySlot>(
  {
    classId: { type: Schema.Types.ObjectId, ref: 'Class', required: true },
    subjectId: { type: Schema.Types.ObjectId, ref: 'Subject', required: true },
    planned: { type: Number, default: 0 },
    graded: { type: Number, default: 0 },
    attended: { type: Number, default: null },
  },
  { _id: false },
);

const schema = new Schema<ITeacherActivityDaily>({
  schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
  teacherId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  date: { type: String, required: true },
  planned: { type: Number, default: 0 },
  graded: { type: Number, default: 0 },
  gradedByOthers: { type: Number, default: 0 },
  attended: { type: Number, default: null },
  attendedByOthers: { type: Number, default: 0 },
  gradesCount: { type: Number, default: 0 },
  lateBuckets: {
    d0: { type: Number, default: 0 },
    d1: { type: Number, default: 0 },
    d2_3: { type: Number, default: 0 },
    d4p: { type: Number, default: 0 },
  },
  lateDaysSum: { type: Number, default: 0 },
  unplannedGrades: { type: Number, default: 0 },
  writeActions: { type: Number, default: 0 },
  excluded: { type: String, enum: ACTIVITY_EXCLUDED, default: null },
  noTimetable: { type: Boolean, default: false },
  slots: { type: [slotSchema], default: [] },
  computedAt: { type: Date, required: true },
});

schema.index({ schoolId: 1, teacherId: 1, date: 1 }, { unique: true });
schema.index({ schoolId: 1, date: 1 });

export const TeacherActivityDaily = model<ITeacherActivityDaily>('TeacherActivityDaily', schema);
