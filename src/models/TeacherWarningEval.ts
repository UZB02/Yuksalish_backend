import { Schema, Types, model } from 'mongoose';

/** Maktab x hafta baholanganligi belgisi (soatlik job qayta baholamasligi uchun). `{schoolId, weekKey}` unique */
export interface ITeacherWarningEval {
  schoolId: Types.ObjectId;
  weekKey: string;
  evaluatedAt: Date;
  created: number;
}

const schema = new Schema<ITeacherWarningEval>({
  schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
  weekKey: { type: String, required: true },
  evaluatedAt: { type: Date, required: true },
  created: { type: Number, default: 0 },
});

schema.index({ schoolId: 1, weekKey: 1 }, { unique: true });

export const TeacherWarningEval = model<ITeacherWarningEval>('TeacherWarningEval', schema);
