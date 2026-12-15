import { z } from 'zod';
import { GENDERS } from '../../models/Student';
import { LEAD_DOC_STATUSES, LEAD_RELATIONS, LEAD_SOURCES, LEAD_STAGES } from '../../models/Lead';
import { PARENT_RELATIONS } from '../../models/ParentLink';
import { LEAD_CALL_OUTCOMES } from '../../models/LeadActivity';
import { LEAD_TASK_STATUSES, LEAD_TASK_TYPES } from '../../models/LeadTask';
import { boolQuery, paginationQuery } from '../../core/pagination';
import { dateOnlySchema, dateStrSchema, objectIdSchema, optionalText } from '../../core/validators';

export const idParams = z.object({ id: objectIdSchema });
export const taskParams = z.object({ id: objectIdSchema, taskId: objectIdSchema });

/** ISO sana-vaqt (offset bilan) -> Date */
const dateTime = z
  .string()
  .datetime({ offset: true, message: "Sana-vaqt formati noto'g'ri (ISO 8601)" })
  .transform((v) => new Date(v));

const phone = z.string().trim().min(5).max(40);
const childName = z.string().trim().min(2).max(100);
const grade = z.number().int().min(0).max(11);

const utm = z
  .object({
    source: z.string().trim().max(100).nullish(),
    medium: z.string().trim().max(100).nullish(),
    campaign: z.string().trim().max(100).nullish(),
  })
  .nullish();

export const createBody = z.object({
  childFullName: childName,
  birthDate: dateOnlySchema.nullish(),
  gender: z.enum(GENDERS).nullish(),
  targetGrade: grade.nullish(),
  targetAcademicYearId: objectIdSchema.nullish(),
  direction: optionalText(100),
  contactName: z.string().trim().max(100).default(''),
  phone,
  phone2: phone.nullish().or(z.literal('')),
  relation: z.enum(LEAD_RELATIONS).default('other'),
  currentSchool: optionalText(150),
  source: z.enum(LEAD_SOURCES).default('other'),
  sourceDetail: optionalText(200),
  utm,
  ownerId: objectIdSchema.nullish(),
  /** O'xshash ochiq lid bo'lsa ham yaratish (duplicateOf yoziladi) */
  force: z.boolean().default(false),
});

export const updateBody = z.object({
  childFullName: childName.optional(),
  birthDate: dateOnlySchema.nullable().optional(),
  gender: z.enum(GENDERS).nullable().optional(),
  targetGrade: grade.nullable().optional(),
  targetAcademicYearId: objectIdSchema.nullable().optional(),
  direction: optionalText(100),
  contactName: z.string().trim().max(100).optional(),
  phone: phone.optional(),
  phone2: phone.nullable().or(z.literal('')).optional(),
  relation: z.enum(LEAD_RELATIONS).optional(),
  currentSchool: optionalText(150),
  source: z.enum(LEAD_SOURCES).optional(),
  sourceDetail: optionalText(200),
  ownerId: objectIdSchema.nullable().optional(),
});

export const listQuery = z.object({
  ...paginationQuery,
  stage: z.enum(LEAD_STAGES).optional(),
  source: z.enum(LEAD_SOURCES).optional(),
  ownerId: objectIdSchema.optional(),
  targetGrade: z.coerce.number().int().min(0).max(11).optional(),
  targetAcademicYearId: objectIdSchema.optional(),
  q: z.string().trim().max(100).optional(),
  overdue: boolQuery,
  sort: z.enum(['-createdAt', 'nextActionAt']).default('-createdAt'),
});

export const boardQuery = z.object({
  source: z.enum(LEAD_SOURCES).optional(),
  ownerId: objectIdSchema.optional(),
  targetGrade: z.coerce.number().int().min(0).max(11).optional(),
  targetAcademicYearId: objectIdSchema.optional(),
  q: z.string().trim().max(100).optional(),
});

export const duplicatesQuery = z.object({
  phone,
  childName: z.string().trim().max(100).optional(),
});

export const stageBody = z.object({
  stage: z.enum(LEAD_STAGES),
  expectedStage: z.enum(LEAD_STAGES),
  lostReason: z.string().trim().max(60).optional(),
  lostNote: z.string().trim().max(500).optional(),
  remindAt: dateTime.optional(),
});

export const activityBody = z
  .object({
    type: z.enum(['call', 'note', 'meeting']),
    text: z.string().trim().max(2000).default(''),
    outcome: z.enum(LEAD_CALL_OUTCOMES).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.type === 'call' && !v.outcome) {
      ctx.addIssue({ code: 'custom', path: ['outcome'], message: "Qo'ng'iroq natijasi majburiy" });
    }
    if (v.type !== 'call' && v.outcome) {
      ctx.addIssue({
        code: 'custom',
        path: ['outcome'],
        message: "Natija faqat qo'ng'iroq uchun",
      });
    }
    if (v.type !== 'call' && !v.text) {
      ctx.addIssue({ code: 'custom', path: ['text'], message: 'Matn majburiy' });
    }
  });

export const activitiesQuery = z.object({ ...paginationQuery });

export const taskCreateBody = z.object({
  type: z.enum(LEAD_TASK_TYPES).default('call'),
  dueAt: dateTime,
  assigneeId: objectIdSchema.nullish(),
  note: z.string().trim().max(500).default(''),
});

export const taskUpdateBody = z.object({
  type: z.enum(LEAD_TASK_TYPES).optional(),
  dueAt: dateTime.optional(),
  assigneeId: objectIdSchema.optional(),
  note: z.string().trim().max(500).optional(),
});

export const taskListQuery = z.object({ status: z.enum(LEAD_TASK_STATUSES).optional() });

export const completeBody = z.object({
  result: z.string().trim().min(1, 'Natija majburiy').max(1000),
  outcome: z.enum(LEAD_CALL_OUTCOMES).optional(),
  next: z
    .object({
      type: z.enum(LEAD_TASK_TYPES).default('call'),
      dueAt: dateTime,
      note: z.string().trim().max(500).default(''),
      assigneeId: objectIdSchema.nullish(),
    })
    .optional(),
});

export const myTasksQuery = z.object({
  bucket: z.enum(['overdue', 'today', 'tomorrow', 'week']).optional(),
});

export type CreateBody = z.infer<typeof createBody>;
export type UpdateBody = z.infer<typeof updateBody>;
export type ListQuery = z.infer<typeof listQuery>;
export type BoardQuery = z.infer<typeof boardQuery>;
export type StageBody = z.infer<typeof stageBody>;
export type ActivityBody = z.infer<typeof activityBody>;
export type TaskCreateBody = z.infer<typeof taskCreateBody>;
export type TaskUpdateBody = z.infer<typeof taskUpdateBody>;
export type CompleteBody = z.infer<typeof completeBody>;

// ---------- L2: qabul qilish ustasi, hujjatlar, suhbat, kutish ro'yxati ----------
export const documentParams = z.object({
  id: objectIdSchema,
  key: z.string().trim().min(1).max(40),
});
export const documentBody = z.object({ status: z.enum(LEAD_DOC_STATUSES) });

export const interviewBody = z.object({
  scores: z
    .array(z.object({ key: z.string().trim().min(1).max(40), value: z.number().int().min(1).max(5) }))
    .min(1, 'Kamida bitta mezon baholanishi kerak')
    .max(30),
  comment: z.string().trim().max(1000).default(''),
});

export const waitlistBody = z.object({ grade, academicYearId: objectIdSchema });

export const examCandidateBody = z.object({ candidateId: objectIdSchema.optional() });

export const convertStudentBody = z
  .object({
    classId: objectIdSchema.optional(),
    fullName: z.string().trim().min(2).max(100).optional(),
    birthDate: dateOnlySchema.nullish(),
    gender: z.enum(GENDERS).nullish(),
    studentCode: z.string().trim().min(1).max(50).nullish(),
    /** Takror topilganda: yangi o'quvchi yaratmasdan shu maktab o'quvchisiga bog'lash */
    linkExistingStudentId: objectIdSchema.optional(),
    allowOverCapacity: z.boolean().default(false),
  })
  .superRefine((v, ctx) => {
    if (v.linkExistingStudentId) return;
    if (!v.classId) {
      ctx.addIssue({ code: 'custom', path: ['classId'], message: 'Sinf majburiy' });
    }
    if (!v.fullName) {
      ctx.addIssue({ code: 'custom', path: ['fullName'], message: 'F.I.Sh. majburiy' });
    }
  });

export const convertParentBody = z.object({
  relation: z.enum(PARENT_RELATIONS),
  isPayer: z.boolean().default(false),
  fullName: z.string().trim().min(2).max(100).optional(),
});

export const convertContractBody = z.object({
  feePlanId: objectIdSchema.nullish(),
  monthlyAmount: z.number().int().positive().max(1_000_000_000).optional(),
  startDate: dateStrSchema,
  endDate: dateStrSchema.nullish(),
  payerLinkId: objectIdSchema.nullish(),
});

export type ConvertStudentBody = z.infer<typeof convertStudentBody>;
export type ConvertParentBody = z.infer<typeof convertParentBody>;
export type ConvertContractBody = z.infer<typeof convertContractBody>;

// ---------- L4: xabar shablonlari ----------
export const messagePreviewQuery = z.object({ template: z.string().trim().min(1).max(40) });
export const messageSentBody = z.object({
  template: z.string().trim().min(1).max(40),
  channel: z.enum(['copy', 'telegram']),
});

// ---------- L7: shaxsiy ma'lumotni tozalash va Excel import ----------
export const purgeBody = z.object({ confirmName: z.string().trim().min(1).max(100) });
export const importSessionParams = z.object({ sessionId: objectIdSchema });
export const importCommitBody = z.object({ skipDuplicates: z.boolean().default(true) });
