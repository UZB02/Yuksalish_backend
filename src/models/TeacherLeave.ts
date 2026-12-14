import { HydratedDocument, Schema, Types, model } from 'mongoose';

/** O'qituvchining ta'tili/kasalligi (YYYY-MM-DD, ikkala chegara kiradi): shu kunlar faollik hisobidan chiqariladi */
export interface ITeacherLeave {
  schoolId: Types.ObjectId;
  teacherId: Types.ObjectId;
  from: string;
  to: string;
  reason: string | null;
  createdBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
export type TeacherLeaveDoc = HydratedDocument<ITeacherLeave>;

const schema = new Schema<ITeacherLeave>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    teacherId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    from: { type: String, required: true },
    to: { type: String, required: true },
    reason: { type: String, trim: true, maxlength: 200, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

schema.index({ schoolId: 1, teacherId: 1, from: 1 });

export const TeacherLeave = model<ITeacherLeave>('TeacherLeave', schema);
