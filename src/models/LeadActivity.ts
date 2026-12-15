import { HydratedDocument, Schema, Types, model } from 'mongoose';
import { Lead, LEAD_STAGES, type LeadStage } from './Lead';

export const LEAD_ACTIVITY_TYPES = [
  'call',
  'note',
  'meeting',
  'stage',
  'owner',
  'assessment',
  'system',
] as const;
export type LeadActivityType = (typeof LEAD_ACTIVITY_TYPES)[number];

export const LEAD_CALL_OUTCOMES = ['answered', 'no_answer', 'call_back'] as const;
export type LeadCallOutcome = (typeof LEAD_CALL_OUTCOMES)[number];

/** Lid faoliyat jurnali: faqat qo'shiladi (tahrir/o'chirish yo'q) */
export interface ILeadActivity {
  schoolId: Types.ObjectId;
  leadId: Types.ObjectId;
  type: LeadActivityType;
  outcome: LeadCallOutcome | null;
  text: string;
  fromStage: LeadStage | null;
  toStage: LeadStage | null;
  by: Types.ObjectId | null;
  at: Date;
}
export type LeadActivityDoc = HydratedDocument<ILeadActivity>;

const leadActivitySchema = new Schema<ILeadActivity>({
  schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
  leadId: { type: Schema.Types.ObjectId, ref: 'Lead', required: true },
  type: { type: String, enum: LEAD_ACTIVITY_TYPES, required: true },
  outcome: { type: String, enum: [...LEAD_CALL_OUTCOMES, null], default: null },
  text: { type: String, default: '' },
  fromStage: { type: String, enum: [...LEAD_STAGES, null], default: null },
  toStage: { type: String, enum: [...LEAD_STAGES, null], default: null },
  by: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  at: { type: Date, required: true, default: () => new Date() },
});

leadActivitySchema.index({ schoolId: 1, leadId: 1, at: 1 });

/**
 * L5: birinchi aloqa (qo'ng'iroq/izoh/uchrashuv) vaqti Lead.firstContactAt ga yoziladi — faqat bo'sh bo'lsa.
 * maxStage null bo'lgan eski lidga tegilmaydi: uni hisobot to'ldirishda tarixdan hisoblanadi (leads.derived.ts).
 */
leadActivitySchema.post('save', async function (doc) {
  if (doc.type !== 'call' && doc.type !== 'note' && doc.type !== 'meeting') return;
  await Lead.updateOne(
    { _id: doc.leadId, schoolId: doc.schoolId, firstContactAt: null, maxStage: { $ne: null } },
    { $set: { firstContactAt: doc.at } },
    { timestamps: false },
  );
});

export const LeadActivity = model<ILeadActivity>('LeadActivity', leadActivitySchema);
