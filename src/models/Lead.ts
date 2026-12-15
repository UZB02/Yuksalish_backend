import { HydratedDocument, Schema, Types, model } from 'mongoose';
import { GENDERS, type Gender } from './Student';

export const LEAD_STAGES = [
  'new',
  'contacted',
  'visit',
  'assessment',
  'offer',
  'won',
  'lost',
] as const;
export type LeadStage = (typeof LEAD_STAGES)[number];
/** Ochiq (faol) bosqichlar: won va lost yopiq hisoblanadi */
export const LEAD_OPEN_STAGES = ['new', 'contacted', 'visit', 'assessment', 'offer'] as const;

/** Voronka tartibi (past -> yuqori). `lost` bu tartibda emas; `won` eng yuqori */
export const LEAD_FUNNEL_STAGES = [
  'new',
  'contacted',
  'visit',
  'assessment',
  'offer',
  'won',
] as const;
export type LeadFunnelStage = (typeof LEAD_FUNNEL_STAGES)[number];

export const LEAD_SOURCES = [
  'call',
  'walk_in',
  'telegram',
  'instagram',
  'website',
  'referral',
  'open_day',
  'other',
] as const;
export type LeadSource = (typeof LEAD_SOURCES)[number];

export const LEAD_CREATED_VIA = ['manual', 'web_form', 'telegram', 'import'] as const;
export type LeadCreatedVia = (typeof LEAD_CREATED_VIA)[number];

export const LEAD_RELATIONS = ['mother', 'father', 'other'] as const;
export type LeadRelation = (typeof LEAD_RELATIONS)[number];

export const LEAD_DOC_STATUSES = ['pending', 'received', 'not_needed'] as const;
export type LeadDocStatus = (typeof LEAD_DOC_STATUSES)[number];

export interface ILeadDocument {
  key: string;
  status: LeadDocStatus;
  by: Types.ObjectId | null;
  at: Date | null;
}

export interface ILead {
  schoolId: Types.ObjectId;
  // Bola
  childFullName: string;
  /** Normalizatsiyalangan ism (takror qidirish uchun), Student.nameKey kabi */
  nameKey: string;
  birthDate: Date | null;
  gender: Gender | null;
  /** 0 = tayyorlov, 1-11 */
  targetGrade: number | null;
  targetAcademicYearId: Types.ObjectId | null;
  direction: string | null;
  // Aloqa
  contactName: string;
  phone: string;
  phone2: string | null;
  relation: LeadRelation;
  currentSchool: string | null;
  // Manba
  source: LeadSource;
  sourceDetail: string | null;
  utm: { source: string | null; medium: string | null; campaign: string | null } | null;
  createdVia: LeadCreatedVia;
  // Voronka
  stage: LeadStage;
  stageChangedAt: Date;
  lostReason: string | null;
  lostNote: string;
  ownerId: Types.ObjectId | null;
  /** Eng yaqin ochiq vazifadan hosila (LeadTask o'zgarganda qayta hisoblanadi) */
  nextActionAt: Date | null;
  nextActionNote: string;
  /** Hosila (L5): birinchi qo'ng'iroq/izoh/uchrashuv/xabar vaqti; null = hali aloqa yo'q (yoki hali to'ldirilmagan eski lid) */
  firstContactAt: Date | null;
  /** Hosila (L5): voronkada eng uzoq yetgan ochiq/yutuq bosqich (lost hech qachon bo'lmaydi); null = eski lid, hisobotda to'ldiriladi */
  maxStage: LeadFunnelStage | null;
  // Bog'lanishlar (L2+)
  examCandidateId: Types.ObjectId | null;
  assessment: { score: number; maxScore: number; passed: boolean | null; at: Date } | null;
  studentId: Types.ObjectId | null;
  parentId: Types.ObjectId | null;
  /** ParentLink (qabul ustasi ota-ona qadami) */
  parentLinkId: Types.ObjectId | null;
  contractId: Types.ObjectId | null;
  convertedAt: Date | null;
  /** O'quvchi qadami davomida lid band qilingan vaqt (parallel konversiyadan himoya); null = band emas */
  convertLock: Date | null;
  documents: ILeadDocument[];
  interview: {
    scores: { key: string; value: number }[];
    total: number;
    comment: string;
    by: Types.ObjectId | null;
    at: Date | null;
  } | null;
  waitlist: { grade: number; academicYearId: Types.ObjectId | null; addedAt: Date } | null;
  // Xizmat
  consentAt: Date | null;
  duplicateOf: Types.ObjectId | null;
  piiPurgedAt: Date | null;
  isDeleted: boolean;
  createdBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}
export type LeadDoc = HydratedDocument<ILead>;

const oid = (ref: string, required = false) => ({
  type: Schema.Types.ObjectId,
  ref,
  default: null,
  ...(required ? { required: true } : {}),
});

const leadSchema = new Schema<ILead>(
  {
    schoolId: { type: Schema.Types.ObjectId, ref: 'School', required: true },
    childFullName: { type: String, required: true, trim: true },
    nameKey: { type: String, required: true },
    birthDate: { type: Date, default: null },
    gender: { type: String, enum: GENDERS, default: null },
    targetGrade: { type: Number, min: 0, max: 11, default: null },
    targetAcademicYearId: oid('AcademicYear'),
    direction: { type: String, trim: true, default: null },
    contactName: { type: String, trim: true, default: '' },
    // L7: tozalangan lidda telefon bo'sh bo'ladi (piiPurgedAt), shuning uchun majburiylik shartli
    phone: {
      type: String,
      trim: true,
      required: function (this: { piiPurgedAt?: Date | null }) {
        return !this.piiPurgedAt;
      },
    },
    phone2: { type: String, trim: true, default: null },
    relation: { type: String, enum: LEAD_RELATIONS, default: 'other' },
    currentSchool: { type: String, trim: true, default: null },
    source: { type: String, enum: LEAD_SOURCES, default: 'other' },
    sourceDetail: { type: String, trim: true, default: null },
    utm: {
      type: new Schema(
        {
          source: { type: String, default: null },
          medium: { type: String, default: null },
          campaign: { type: String, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    createdVia: { type: String, enum: LEAD_CREATED_VIA, default: 'manual' },
    stage: { type: String, enum: LEAD_STAGES, default: 'new' },
    stageChangedAt: { type: Date, default: () => new Date() },
    lostReason: { type: String, trim: true, default: null },
    lostNote: { type: String, trim: true, default: '' },
    ownerId: oid('User'),
    nextActionAt: { type: Date, default: null },
    nextActionNote: { type: String, default: '' },
    firstContactAt: { type: Date, default: null },
    maxStage: { type: String, enum: [...LEAD_FUNNEL_STAGES, null], default: null },
    examCandidateId: oid('ExamCandidate'),
    assessment: {
      type: new Schema(
        {
          score: { type: Number, required: true },
          maxScore: { type: Number, required: true },
          passed: { type: Boolean, default: null },
          at: { type: Date, required: true },
        },
        { _id: false },
      ),
      default: null,
    },
    studentId: oid('Student'),
    parentId: oid('Parent'),
    parentLinkId: oid('ParentLink'),
    contractId: oid('Contract'),
    convertedAt: { type: Date, default: null },
    convertLock: { type: Date, default: null },
    documents: {
      type: [
        new Schema<ILeadDocument>(
          {
            key: { type: String, required: true },
            status: { type: String, enum: LEAD_DOC_STATUSES, default: 'pending' },
            by: oid('User'),
            at: { type: Date, default: null },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    interview: {
      type: new Schema(
        {
          scores: {
            type: [
              new Schema(
                { key: { type: String, required: true }, value: { type: Number, required: true } },
                { _id: false },
              ),
            ],
            default: [],
          },
          total: { type: Number, default: 0 },
          comment: { type: String, default: '' },
          by: oid('User'),
          at: { type: Date, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    waitlist: {
      type: new Schema(
        {
          grade: { type: Number, required: true },
          academicYearId: oid('AcademicYear'),
          addedAt: { type: Date, required: true },
        },
        { _id: false },
      ),
      default: null,
    },
    consentAt: { type: Date, default: null },
    duplicateOf: oid('Lead'),
    piiPurgedAt: { type: Date, default: null },
    isDeleted: { type: Boolean, default: false },
    createdBy: oid('User'),
  },
  { timestamps: true },
);

leadSchema.index({ schoolId: 1, stage: 1, nextActionAt: 1 });
leadSchema.index({ schoolId: 1, ownerId: 1, nextActionAt: 1 });
leadSchema.index({ schoolId: 1, phone: 1 });
leadSchema.index({ schoolId: 1, createdAt: 1 });
leadSchema.index({ schoolId: 1, maxStage: 1 });
leadSchema.index({ schoolId: 1, piiPurgedAt: 1, updatedAt: 1 });

export const Lead = model<ILead>('Lead', leadSchema);
