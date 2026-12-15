import { HydratedDocument, Schema, Types, model } from 'mongoose';

export const REGISTRATION_STATUSES = ['registered', 'attended', 'no_show', 'cancelled'] as const;
export type RegistrationStatus = (typeof REGISTRATION_STATUSES)[number];

/** Lidning tadbirga yozilishi (L3). Bir lid bir tadbirga bir marta (qayta yozilganda eski yozuv tiklanadi) */
export interface IAdmissionEventRegistration {
  schoolId: Types.ObjectId;
  eventId: Types.ObjectId;
  leadId: Types.ObjectId;
  slotAt: Date | null;
  status: RegistrationStatus;
  /** Yozilganda yaratilgan lid vazifasi (bekor/keldi/kelmadi bo'lsa yopiladi) */
  taskId: Types.ObjectId | null;
  registeredBy: Types.ObjectId | null;
  attendedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
export type AdmissionEventRegistrationDoc = HydratedDocument<IAdmissionEventRegistration>;

const schema = new Schema<IAdmissionEventRegistration>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    eventId: { type: Schema.Types.ObjectId, ref: 'AdmissionEvent', required: true },
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead', required: true },
    slotAt: { type: Date, default: null },
    status: { type: String, enum: REGISTRATION_STATUSES, default: 'registered' },
    taskId: { type: Schema.Types.ObjectId, ref: 'LeadTask', default: null },
    registeredBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    attendedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

schema.index({ eventId: 1, leadId: 1 }, { unique: true });
schema.index({ schoolId: 1, leadId: 1 });

export const AdmissionEventRegistration = model<IAdmissionEventRegistration>(
  'AdmissionEventRegistration',
  schema,
);
