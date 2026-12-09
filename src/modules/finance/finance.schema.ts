import { z } from 'zod';
import { boolQuery, paginationQuery } from '../../core/pagination';
import { dateStrSchema, objectIdSchema } from '../../core/validators';
import { DISCOUNT_KINDS, DISCOUNT_STATUSES } from '../../models/Discount';
import { CONTRACT_STATUSES } from '../../models/Contract';
import { PERIOD_RE } from '../../models/finance.shared';
import { MAX_SOM, somSchema } from '../../utils/money';

export const idParams = z.object({ id: objectIdSchema });

const positiveSom = somSchema.min(1);
export const periodSchema = z.string().regex(PERIOD_RE, "Davr formati YYYY-MM bo'lishi kerak");
const text = (min: number, max: number) => z.string().trim().min(min).max(max);
const dueDay = z.number().int().min(1).max(28);

export const feePlanCreateBody = z.object({
  academicYearId: objectIdSchema,
  name: text(1, 100),
  classIds: z.array(objectIdSchema).max(200).default([]),
  gradeLevels: z.array(z.number().int().min(1).max(12)).max(12).default([]),
  monthlyAmount: positiveSom,
  dueDay: dueDay.nullish(),
});

export const feePlanUpdateBody = z
  .object({
    name: text(1, 100).optional(),
    classIds: z.array(objectIdSchema).max(200).optional(),
    gradeLevels: z.array(z.number().int().min(1).max(12)).max(12).optional(),
    monthlyAmount: positiveSom.optional(),
    dueDay: dueDay.nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'Kamida bitta maydon kerak',
  });

export const financeClassesQuery = z.object({
  academicYearId: objectIdSchema.optional(),
});

export const feePlanListQuery = z.object({
  academicYearId: objectIdSchema.optional(),
  isActive: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  ...paginationQuery,
});

export const contractCreateBody = z.object({
  studentId: objectIdSchema,
  academicYearId: objectIdSchema,
  feePlanId: objectIdSchema.nullish(),
  monthlyAmount: positiveSom.optional(),
  startDate: dateStrSchema,
  endDate: dateStrSchema.nullish(),
  payerLinkId: objectIdSchema.nullish(),
});

export const contractListQuery = z.object({
  studentId: objectIdSchema.optional(),
  academicYearId: objectIdSchema.optional(),
  status: z.enum(CONTRACT_STATUSES).optional(),
  q: z.string().trim().min(1).max(60).optional(),
  classId: objectIdSchema.optional(),
  recalcPending: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  ...paginationQuery,
});

export const terminateBody = z.object({
  endDate: dateStrSchema.optional(),
  reason: text(3, 300),
});

export const cancelBody = z.object({ reason: text(3, 300) });

/** To'lovchi hujjati: format va maktab sozlamasi (contractFields) servisda tekshiriladi; null = o'chirish */
export const payerDocBody = z
  .object({
    pinfl: z.string().trim().max(32).nullable().optional(),
    passport: z
      .string()
      .trim()
      .max(32)
      .transform((v) => v.toUpperCase())
      .nullable()
      .optional(),
  })
  .strict();

export const amendmentBody = z.object({
  effectiveFrom: periodSchema,
  monthlyAmount: positiveSom,
  reason: text(3, 300),
});

const idemKey = z
  .string()
  .min(8)
  .max(100)
  .regex(/^[A-Za-z0-9_.-]+$/, "Kalitda faqat harf, raqam va _ . - bo'lishi mumkin");

export const recalcConfirmBody = z.object({
  idempotencyKey: idemKey,
  expectedTotal: z.number().int().min(-MAX_SOM).max(MAX_SOM),
});

// ---- F3.5: ommaviy amallar ----
const previewHash = z.string().regex(/^[0-9a-f]{64}$/, "previewHash noto'g'ri");
const bulkClassIds = z.array(objectIdSchema).min(1).max(200);

export const bulkCreateBody = z.object({
  academicYearId: objectIdSchema,
  feePlanId: objectIdSchema,
  classIds: bulkClassIds,
  startDate: dateStrSchema.optional(),
});
export const bulkCreateConfirmBody = bulkCreateBody.extend({
  previewHash,
  idempotencyKey: idemKey,
});

export const bulkAmendBody = z.object({
  feePlanId: objectIdSchema,
  effectiveFrom: periodSchema,
  monthlyAmount: positiveSom,
  reason: text(3, 300),
  classIds: bulkClassIds.optional(),
  includeCustom: z.boolean().default(false),
  updatePlan: z.boolean().default(true),
});
export const bulkAmendConfirmBody = bulkAmendBody.extend({
  previewHash,
  idempotencyKey: idemKey,
});

export const discountCreateBody = z.object({
  contractId: objectIdSchema,
  percent: z
    .number()
    .gt(0)
    .max(100)
    .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, {
      message: "Foizda ko'pi bilan 2 ta kasr raqam bo'lishi mumkin",
    }),
  periods: z
    .array(periodSchema)
    .min(1)
    .max(12)
    .refine((a) => new Set(a).size === a.length, { message: 'Oylar takrorlanmasligi kerak' }),
  kind: z.enum(DISCOUNT_KINDS),
  reason: text(3, 300),
});

export const discountRevokeBody = z.object({ reason: text(3, 300) });

export const discountListQuery = z.object({
  contractId: objectIdSchema.optional(),
  studentId: objectIdSchema.optional(),
  status: z.enum(DISCOUNT_STATUSES).optional(),
  ...paginationQuery,
});

export const runBody = z.object({ period: periodSchema.optional() });

export const ledgerQuery = z.object({ ...paginationQuery });

export const studentSearchQuery = z.object({
  q: z.string().trim().min(1).max(100),
  limit: z.coerce.number().int().min(1).max(10).default(10),
});

export const studentMonthsQuery = z.object({ academicYearId: objectIdSchema.optional() });

// ---- Kassa (F2) ----
const payMethod = z.enum(['cash', 'card_terminal', 'bank']);
const cashAmount = z.number().int().min(1).max(100_000_000);

export const paymentBody = z.object({
  studentId: objectIdSchema,
  amount: cashAmount,
  method: payMethod,
  idempotencyKey: z.string().uuid(),
  note: z.string().trim().max(300).nullish(),
  confirmDuplicate: z.boolean().optional(),
});

export const refundBody = z.object({
  studentId: objectIdSchema,
  amount: cashAmount,
  method: payMethod,
  reason: text(3, 300),
  idempotencyKey: z.string().uuid(),
});

export const reverseBody = z.object({ reason: text(3, 300) });

export const cashDayCloseBody = z.object({
  date: dateStrSchema.optional(),
  countedCash: somSchema,
  note: z.string().trim().max(300).nullish(),
});

export const cashDayReopenBody = z.object({ reason: text(3, 300) });

export const cashDayListQuery = z.object({
  date: dateStrSchema.optional(),
  cashierId: objectIdSchema.optional(),
  ...paginationQuery,
});

/** F3.4: 'xlsx' bo'lsa fayl qaytadi (faqat finance.reports); standart json */
const reportFormat = z.enum(['json', 'xlsx']).default('json');

export const dailyReportQuery = z.object({
  date: dateStrSchema.optional(),
  cashierId: objectIdSchema.optional(),
  format: reportFormat,
});

// ---- F3.3: qarzdorlar va umumiy ko'rinish ----
export const debtorsQuery = z.object({
  classId: objectIdSchema.optional(),
  status: z.enum(['all', 'overdue']).default('all'),
  q: z.string().trim().min(1).max(100).optional(),
  includeInactive: boolQuery,
  ...paginationQuery,
});

/** Tarmoq (superadmin): oraliq/davr bog'liqliklari servisda (defolt o'quv yiliga bog'liq) tekshiriladi */
export const networkQuery = z.object({
  period: periodSchema.optional(),
  from: periodSchema.optional(),
  to: periodSchema.optional(),
});
export const overviewQuery = z.object({ academicYearId: objectIdSchema.optional() });

// ---- F3.4: hisobotlar ----
export const monthlyReportQuery = z
  .object({ from: periodSchema.optional(), to: periodSchema.optional(), format: reportFormat })
  .refine((v) => !v.from || !v.to || v.from <= v.to, {
    message: "from to dan keyin bo'lmasin",
    path: ['from'],
  });
export const classesReportQuery = z.object({
  academicYearId: objectIdSchema.optional(),
  format: reportFormat,
});
export const discountsReportQuery = z.object({
  academicYearId: objectIdSchema.optional(),
  kind: z.enum(DISCOUNT_KINDS).optional(),
  status: z.enum(DISCOUNT_STATUSES).optional(),
  format: reportFormat,
});
export const debtorsExportQuery = z.object({
  classId: objectIdSchema.optional(),
  status: z.enum(['all', 'overdue']).default('all'),
  q: z.string().trim().min(1).max(100).optional(),
  includeInactive: boolQuery,
});

// ---- F3.6: boshlang'ich qoldiq ----
export const openingCreateBody = z.object({
  kind: z.enum(['debt', 'advance']),
  amount: positiveSom,
  note: z
    .string()
    .trim()
    .max(300)
    .optional()
    .transform((v) => (v ? v : null)),
  idempotencyKey: idemKey,
});
export const openingReverseBody = z.object({ reason: text(3, 300) });
export const openingImportConfirmBody = z.object({
  importId: objectIdSchema,
  previewHash,
  idempotencyKey: idemKey,
});
export const openingImportParams = z.object({ importId: objectIdSchema });
