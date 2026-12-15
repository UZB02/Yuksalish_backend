import { HydratedDocument, Schema, Types, model } from 'mongoose';

export const PARENT_RELATIONS = ['father', 'mother', 'guardian', 'other'] as const;
export type ParentRelation = (typeof PARENT_RELATIONS)[number];
export const PARENT_LINK_STATUSES = ['pending', 'active', 'blocked'] as const;
export type ParentLinkStatus = (typeof PARENT_LINK_STATUSES)[number];
export const PARENT_LINK_SOURCES = ['admin', 'import', 'phone_match', 'invite_code', 'lead'] as const;
export type ParentLinkSource = (typeof PARENT_LINK_SOURCES)[number];

/** Ota-ona <-> o'quvchi: bog'lanishning yagona manbai (`Student.parentPhone` emas) */
export interface IParentLink {
  parentId: Types.ObjectId;
  studentId: Types.ObjectId;
  /** O'quvchidan nusxa: maktab kesimi uchun */
  schoolId: Types.ObjectId;
  relation: ParentRelation;
  status: ParentLinkStatus;
  source: ParentLinkSource;
  createdBy: Types.ObjectId | null;
  confirmedBy: Types.ObjectId | null;
  confirmedAt: Date | null;
  /** Shu farzand bo'yicha Telegram xabarlari (ota-ona o'zi boshqaradi). Eski hujjatlarda yo'q = yoqilgan */
  notify?: {
    attendance: boolean;
    grades?: boolean;
    digest?: boolean;
    exams?: boolean;
    finance?: boolean;
    announcements?: boolean;
  };
  /** Moliya uchun poydevor (docs/OTA_ONA_REJA.md, 11) */
  isPayer: boolean;
  createdAt: Date;
  updatedAt: Date;
}
export type ParentLinkDoc = HydratedDocument<IParentLink>;

const parentLinkSchema = new Schema<IParentLink>(
  {
    parentId: { type: Schema.Types.ObjectId, ref: 'Parent', required: true },
    studentId: { type: Schema.Types.ObjectId, ref: 'Student', required: true },
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    relation: { type: String, enum: PARENT_RELATIONS, default: 'other' },
    status: { type: String, enum: PARENT_LINK_STATUSES, default: 'active' },
    source: { type: String, enum: PARENT_LINK_SOURCES, required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    confirmedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    confirmedAt: { type: Date, default: null },
    notify: {
      attendance: { type: Boolean, default: true },
      grades: { type: Boolean, default: true },
      digest: { type: Boolean, default: true },
      exams: { type: Boolean, default: true },
      finance: { type: Boolean, default: true },
      announcements: { type: Boolean, default: true },
    },
    isPayer: { type: Boolean, default: false },
  },
  { timestamps: true },
);

parentLinkSchema.index({ parentId: 1, studentId: 1 }, { unique: true });
parentLinkSchema.index({ schoolId: 1, studentId: 1 });
parentLinkSchema.index({ schoolId: 1, status: 1 });

export const ParentLink = model<IParentLink>('ParentLink', parentLinkSchema);
