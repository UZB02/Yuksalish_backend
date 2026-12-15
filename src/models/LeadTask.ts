import { HydratedDocument, Schema, Types, model } from 'mongoose';

export const LEAD_TASK_TYPES = ['call', 'meeting', 'trial', 'test', 'documents', 'other'] as const;
export type LeadTaskType = (typeof LEAD_TASK_TYPES)[number];
export const LEAD_TASK_STATUSES = ['open', 'done', 'cancelled'] as const;
export type LeadTaskStatus = (typeof LEAD_TASK_STATUSES)[number];

export interface ILeadTask {
  schoolId: Types.ObjectId;
  leadId: Types.ObjectId;
  type: LeadTaskType;
  dueAt: Date;
  assigneeId: Types.ObjectId | null;
  note: string;
  status: LeadTaskStatus;
  doneAt: Date | null;
  doneBy: Types.ObjectId | null;
  result: string;
  createdBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
export type LeadTaskDoc = HydratedDocument<ILeadTask>;

const leadTaskSchema = new Schema<ILeadTask>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    leadId: { type: Schema.Types.ObjectId, ref: 'Lead', required: true },
    type: { type: String, enum: LEAD_TASK_TYPES, default: 'call' },
    dueAt: { type: Date, required: true },
    assigneeId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    note: { type: String, default: '' },
    status: { type: String, enum: LEAD_TASK_STATUSES, default: 'open' },
    doneAt: { type: Date, default: null },
    doneBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    result: { type: String, default: '' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

leadTaskSchema.index({ schoolId: 1, assigneeId: 1, status: 1, dueAt: 1 });
leadTaskSchema.index({ schoolId: 1, leadId: 1, status: 1, dueAt: 1 });

export const LeadTask = model<ILeadTask>('LeadTask', leadTaskSchema);
