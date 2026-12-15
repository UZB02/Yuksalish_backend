import { HydratedDocument, Schema, Types, model } from 'mongoose';

export const ADMISSION_EVENT_TYPES = ['open_day', 'test_day', 'trial_lesson', 'interview_day'] as const;
export type AdmissionEventType = (typeof ADMISSION_EVENT_TYPES)[number];
export const ADMISSION_EVENT_STATUSES = ['planned', 'done', 'cancelled'] as const;
export type AdmissionEventStatus = (typeof ADMISSION_EVENT_STATUSES)[number];

export interface IAdmissionEventSlot {
  at: Date;
  capacity: number;
  /** Atomik hisob: faqat shartli $inc bilan o'zgaradi */
  registeredCount: number;
}

/** Qabul tadbiri (L3): ochiq eshiklar kuni, test kuni, sinov darsi, suhbat kuni. O'chirilmaydi: faqat bekor qilinadi */
export interface IAdmissionEvent {
  schoolId: Types.ObjectId;
  type: AdmissionEventType;
  title: string;
  startsAt: Date;
  endsAt: Date | null;
  place: string;
  note: string;
  /** null = cheklanmagan */
  capacity: number | null;
  /** Faqat test/sinov/suhbat: vaqt oraliqlari. Ochiq eshikda bo'sh */
  slots: IAdmissionEventSlot[];
  targetGrades: number[];
  examSessionId: Types.ObjectId | null;
  status: AdmissionEventStatus;
  /** Bekor qilinmagan yozilishlar soni (registered + attended + no_show), atomik */
  registeredCount: number;
  createdBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
export type AdmissionEventDoc = HydratedDocument<IAdmissionEvent>;

const slotSchema = new Schema<IAdmissionEventSlot>(
  {
    at: { type: Date, required: true },
    capacity: { type: Number, required: true, min: 1 },
    registeredCount: { type: Number, default: 0, min: 0 },
  },
  { _id: false },
);

const schema = new Schema<IAdmissionEvent>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    type: { type: String, enum: ADMISSION_EVENT_TYPES, required: true },
    title: { type: String, required: true, trim: true },
    startsAt: { type: Date, required: true },
    endsAt: { type: Date, default: null },
    place: { type: String, default: '' },
    note: { type: String, default: '' },
    capacity: { type: Number, default: null, min: 1 },
    slots: { type: [slotSchema], default: [] },
    targetGrades: { type: [Number], default: [] },
    examSessionId: { type: Schema.Types.ObjectId, ref: 'ExamSession', default: null },
    status: { type: String, enum: ADMISSION_EVENT_STATUSES, default: 'planned' },
    registeredCount: { type: Number, default: 0, min: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

schema.index({ schoolId: 1, startsAt: 1 });
schema.index({ schoolId: 1, status: 1, startsAt: 1 });

export const AdmissionEvent = model<IAdmissionEvent>('AdmissionEvent', schema);
