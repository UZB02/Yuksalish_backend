import { Schema, Types, model } from 'mongoose';

/**
 * Qayta boshlatilgan (restart) urinishlarning arxivi: ExamAttempt hujjatining to'liq nusxasi (xuddi shu _id) +
 * arxivlash belgilari. Natijalar/live/eksport bu kolleksiyani O'QIMAYDI. `strict: false`: asl hujjat maydonlari
 * o'zgarishsiz saqlanadi. Asl kolleksiyadagi noyob indekslar (token, sessiya+kalit) bu yerda YO'Q.
 */
export interface IExamAttemptArchive {
  schoolId: Types.ObjectId;
  sessionId: Types.ObjectId;
  participantKey: string;
  archivedAt: Date;
  archivedBy: string;
  archivedByName: string;
  reason: string;
  mode: string;
}

const schema = new Schema<IExamAttemptArchive>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    sessionId: { type: Schema.Types.ObjectId, ref: 'ExamSession', required: true },
    participantKey: { type: String, required: true },
    archivedAt: { type: Date, required: true },
    archivedBy: { type: String, required: true },
    archivedByName: { type: String, default: '' },
    reason: { type: String, required: true },
    mode: { type: String, required: true },
  },
  { strict: false, timestamps: false },
);
schema.index({ sessionId: 1, participantKey: 1 });
schema.index({ schoolId: 1, sessionId: 1 });

export const ExamAttemptArchive = model<IExamAttemptArchive>('ExamAttemptArchive', schema);
