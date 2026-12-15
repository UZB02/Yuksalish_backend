import { z } from 'zod';
import { LEAD_SOURCES } from '../../models/Lead';
import { dateStrSchema, objectIdSchema } from '../../core/validators';
import { somSchema } from '../../utils/money';

const period = z.object({ from: dateStrSchema.optional(), to: dateStrSchema.optional() });

export const reportQuery = period.extend({
  academicYearId: objectIdSchema.optional(),
  ownerId: objectIdSchema.optional(),
  source: z.enum(LEAD_SOURCES).optional(),
});
export type ReportQuery = z.infer<typeof reportQuery>;

export const networkQuery = period.extend({ academicYearId: objectIdSchema.optional() });
export type NetworkQuery = z.infer<typeof networkQuery>;

export const targetsQuery = z.object({ academicYearId: objectIdSchema.optional() });

export const targetsBody = z.object({
  academicYearId: objectIdSchema,
  items: z
    .array(
      z.object({
        grade: z.number().int().min(0).max(11),
        targetCount: z.number().int().min(0).max(10000),
      }),
    )
    .min(1)
    .max(12)
    .refine((a) => new Set(a.map((i) => i.grade)).size === a.length, {
      message: 'Sinflar takrorlanmasligi kerak',
    }),
});
export type TargetsBody = z.infer<typeof targetsBody>;

export const costQuery = period;

export const costBody = z.object({
  source: z.enum(LEAD_SOURCES),
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Davr formati noto'g'ri (YYYY-MM)"),
  amount: somSchema,
  note: z.string().trim().max(200).default(''),
});
export type CostBody = z.infer<typeof costBody>;
