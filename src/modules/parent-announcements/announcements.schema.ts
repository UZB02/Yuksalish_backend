import { z } from 'zod';
import { paginationQuery } from '../../core/pagination';
import { objectIdSchema } from '../../core/validators';
import { ANNOUNCEMENT_STATUSES } from '../../models/ParentAnnouncement';

/** Oddiy matn: CR/LF -> LF, boshqaruv belgilari (qator uzilishi va tabdan tashqari) olib tashlanadi */
const plain = (min: number, max: number, label: string) =>
  z
    .string()
    .transform((v) =>
      v
        .replace(/\r\n?/g, '\n')
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
        .trim(),
    )
    .pipe(
      z
        .string()
        .min(min, `${label} bo'sh bo'lmasligi kerak`)
        .max(max, `${label} ${max} belgidan oshmasligi kerak`),
    );

export const audienceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('school') }),
  z.object({
    type: z.literal('classes'),
    classIds: z.array(objectIdSchema).min(1).max(50),
  }),
  z.object({
    type: z.literal('students'),
    studentIds: z.array(objectIdSchema).min(1).max(500),
  }),
]);

export const createBody = z.object({
  title: plain(1, 120, 'Sarlavha'),
  body: plain(1, 2000, 'Matn'),
  importance: z.enum(['normal', 'important']).default('normal'),
  /** ISO vaqt (ofset bilan) yoki null/yo'q = muddatsiz */
  expiresAt: z
    .union([
      z.null(),
      z
        .string()
        .datetime({ offset: true })
        .transform((s) => new Date(s)),
    ])
    .optional(),
  audience: audienceSchema,
  /** Oldindan yuklangan (pending) rasmlar, tartib bilan; <= 10, takrorsiz. preview:true da tekshirilmaydi */
  imageIds: z
    .array(objectIdSchema)
    .max(10, "E'longa ko'pi bilan 10 ta rasm qo'shish mumkin")
    .refine((a) => new Set(a.map((x) => x.toLowerCase())).size === a.length, {
      message: 'Rasmlar takrorlanmasligi kerak',
    })
    .transform((a) => a.map((x) => x.toLowerCase()))
    .optional(),
  /** true: hech narsa saqlanmaydi, faqat {recipients, withTelegram, withoutTelegram} */
  preview: z.boolean().default(false),
});
export type CreateBody = z.infer<typeof createBody>;

export const idParams = z.object({ id: objectIdSchema });

export const listQuery = z.object({
  status: z.enum(ANNOUNCEMENT_STATUSES).optional(),
  ...paginationQuery,
});

export const recipientsQuery = z.object({
  filter: z.enum(['all', 'unread', 'unacknowledged']).default('all'),
  ...paginationQuery,
});

/** Ota-ona ro'yxati */
export const parentListQuery = z.object({
  filter: z.enum(['all', 'unread', 'important']).default('all'),
  ...paginationQuery,
});
