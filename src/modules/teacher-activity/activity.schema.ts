import { z } from 'zod';
import { dateStrSchema, objectIdSchema } from '../../core/validators';
import { CALENDAR_KINDS, CALENDAR_SCOPES } from '../../models/SchoolCalendarDay';
import { WARNING_STATUSES } from '../../models/TeacherWarning';
import { addDaysStr, todayTashkent } from '../../utils/clock';
import { isoWeekday } from '../../utils/dates';

export const MAX_RANGE_DAYS = 366;

export const rangeDays = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;

/** from/to ixtiyoriy: berilmasa oxirgi 28 kun (kechagi kungacha). Maksimum 366 kun */
const resolveRange = (q: { from?: string; to?: string }, ctx: z.RefinementCtx) => {
  const to = q.to ?? (q.from ? addDaysStr(q.from, 27) : addDaysStr(todayTashkent(), -1));
  const from = q.from ?? addDaysStr(to, -27);
  if (from > to) {
    ctx.addIssue({ code: 'custom', path: ['from'], message: "from <= to bo'lishi kerak" });
    return z.NEVER;
  }
  if (rangeDays(from, to) > MAX_RANGE_DAYS) {
    ctx.addIssue({
      code: 'custom',
      path: ['to'],
      message: `Davr ${MAX_RANGE_DAYS} kundan oshmasin`,
    });
    return z.NEVER;
  }
  return { from, to };
};

const boolQuery = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true')
  .optional();

export const teachersQuery = z
  .object({
    from: dateStrSchema.optional(),
    to: dateStrSchema.optional(),
    subjectId: objectIdSchema.optional(),
    classId: objectIdSchema.optional(),
    /** standart true (eski xatti-harakat: ma'lumoti bor nofaollar ham chiqadi) */
    includeInactive: boolQuery,
  })
  .transform((q, ctx) => ({ ...q, ...resolveRange(q, ctx) }));
export const MIN_WEEKS = 4;
export const MAX_WEEKS = 26;
export const weeksQuery = z.object({
  weeks: z.coerce.number().int().min(MIN_WEEKS).max(MAX_WEEKS).default(8),
  to: dateStrSchema.optional(),
  subjectId: objectIdSchema.optional(),
  classId: objectIdSchema.optional(),
  /** standart false: nofaol o'qituvchilar chiqmaydi */
  includeInactive: boolQuery,
});
export const rangeQuery = z
  .object({ from: dateStrSchema.optional(), to: dateStrSchema.optional() })
  .transform((q, ctx) => resolveRange(q, ctx));
export const teacherIdParams = z.object({ id: objectIdSchema });

const rangeBody = {
  from: dateStrSchema,
  to: dateStrSchema,
};
const orderedRange = (v: { from?: string; to?: string }, ctx: z.RefinementCtx) => {
  if (v.from && v.to && v.from > v.to)
    ctx.addIssue({ code: 'custom', path: ['from'], message: "from <= to bo'lishi kerak" });
  else if (v.from && v.to && rangeDays(v.from, v.to) > MAX_RANGE_DAYS)
    ctx.addIssue({
      code: 'custom',
      path: ['to'],
      message: `Oraliq ${MAX_RANGE_DAYS} kundan oshmasin`,
    });
};

export const calendarCreateBody = z
  .object({
    scope: z.enum(CALENDAR_SCOPES).default('school'),
    ...rangeBody,
    kind: z.enum(CALENDAR_KINDS).default('holiday'),
    title: z.string().trim().min(1).max(120),
  })
  .superRefine(orderedRange);
export const calendarUpdateBody = z
  .object({
    from: dateStrSchema.optional(),
    to: dateStrSchema.optional(),
    kind: z.enum(CALENDAR_KINDS).optional(),
    title: z.string().trim().min(1).max(120).optional(),
  })
  .superRefine(orderedRange);
export const calendarQuery = z.object({
  from: dateStrSchema.optional(),
  to: dateStrSchema.optional(),
});

export const leaveCreateBody = z
  .object({
    teacherId: objectIdSchema,
    ...rangeBody,
    reason: z.string().trim().max(200).optional(),
  })
  .superRefine(orderedRange);
export const leaveUpdateBody = z
  .object({
    from: dateStrSchema.optional(),
    to: dateStrSchema.optional(),
    reason: z.string().trim().max(200).nullable().optional(),
  })
  .superRefine(orderedRange);
export const leaveQuery = z.object({
  teacherId: objectIdSchema.optional(),
  from: dateStrSchema.optional(),
  to: dateStrSchema.optional(),
});
export const idParams = z.object({ id: objectIdSchema });

// ---- Ogohlantirishlar ----
const mondaySchema = dateStrSchema.refine(
  (d) => isoWeekday(d) === 1,
  'weekKey dushanba sanasi bo‘lishi kerak',
);
export const warningsQuery = z.object({
  status: z.enum(WARNING_STATUSES).optional(),
  weekKey: mondaySchema.optional(),
  teacherId: objectIdSchema.optional(),
});
export const dismissBody = z.object({
  reason: z.string().trim().min(1, 'Sabab kiritilishi kerak').max(200),
});
export const evaluateBody = z.object({ weekKey: mondaySchema.optional() });
