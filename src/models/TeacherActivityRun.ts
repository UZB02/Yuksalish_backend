import { Schema, model } from 'mongoose';

export interface IActivityRunError {
  school: string;
  message: string;
}

/** Tungi hisob (yoki backfill) ishga tushishi: panelda "oxirgi hisob" va xatolar uchun */
export interface ITeacherActivityRun {
  kind: 'nightly' | 'backfill';
  from: string;
  to: string;
  startedAt: Date;
  finishedAt: Date | null;
  /** muvaffaqiyatli hisoblangan maktablar soni */
  schools: number;
  errors: IActivityRunError[];
}

const schema = new Schema<ITeacherActivityRun>(
  {
    kind: { type: String, enum: ['nightly', 'backfill'], default: 'nightly' },
    from: { type: String, required: true },
    to: { type: String, required: true },
    startedAt: { type: Date, required: true },
    finishedAt: { type: Date, default: null },
    schools: { type: Number, default: 0 },
    errors: {
      type: [new Schema({ school: String, message: String }, { _id: false })],
      default: [],
    },
  },
  { suppressReservedKeysWarning: true },
);

schema.index({ startedAt: -1 });

export const TeacherActivityRun = model<ITeacherActivityRun>('TeacherActivityRun', schema);
