import { z } from 'zod';
import { boolQuery, paginationQuery } from '../../core/pagination';
import { phoneSchema } from '../../core/validators';

export const RESERVED_SLUGS = ['global', 'api', 'admin'];

const slug = z
  .string()
  .trim()
  .toLowerCase()
  .min(2)
  .max(50)
  .refine((v) => !RESERVED_SLUGS.includes(v), {
    message: 'Bu slug zaxiralangan, boshqasini tanlang',
  })
  .regex(
    /^[a-z0-9]+(-[a-z0-9]+)*$/,
    "Slug faqat kichik lotin harflari, raqamlar va '-' dan iborat bo'lishi kerak",
  );

const name = z.string().trim().min(2).max(150);
const address = z.string().trim().max(300);
const logoUrl = z.string().trim().url("URL formati noto'g'ri").max(500);

export const listQuery = z.object({
  ...paginationQuery,
  search: z.string().trim().max(100).optional(),
  isActive: boolQuery,
  trashed: boolQuery,
});

export const createBody = z.object({
  name,
  slug,
  address: address.nullish(),
  phone: phoneSchema.nullish(),
  logoUrl: logoUrl.nullish(),
});

export const updateBody = z.object({
  name: name.optional(),
  address: address.nullable().optional(),
  phone: phoneSchema.nullable().optional(),
  logoUrl: logoUrl.nullable().optional(),
  isActive: z.boolean().optional(),
});

/** Chiqindon muddati chegaralari (kun) */
export const TRASH_DAYS_MIN = 7;
export const TRASH_DAYS_MAX = 90;
export const TRASH_DAYS_DEFAULT = 30;

/** Chiqindonga yuborish: nom + parol + tasdiq + saqlash muddati (kun) */
export const trashBody = z.object({
  confirmName: z.string().trim().min(1, 'Maktab nomini kiriting'),
  password: z.string().min(1, 'Parolni kiriting').max(200),
  acknowledge: z.literal(true, { error: "Tasdiqlash belgisini qo'ying" }),
  retentionDays: z.coerce
    .number()
    .int()
    .min(TRASH_DAYS_MIN, `Muddat kamida ${TRASH_DAYS_MIN} kun`)
    .max(TRASH_DAYS_MAX, `Muddat ko'pi bilan ${TRASH_DAYS_MAX} kun`)
    .default(TRASH_DAYS_DEFAULT),
});

/** Chiqindondan tiklash: superadmin paroli */
export const restoreBody = z.object({
  password: z.string().min(1, 'Parolni kiriting').max(200),
});

/** Chiqindondagi maktabni muddatidan oldin butunlay o'chirish: nom (aynan, ikki chetdagi bo'shliqlar e'tiborsiz, registr muhim) + parol + tasdiq */
export const deleteBody = z.object({
  confirmName: z.string().trim().min(1, 'Maktab nomini kiriting'),
  password: z.string().min(1, 'Parolni kiriting').max(200),
  acknowledge: z.literal(true, { error: "Tasdiqlash belgisini qo'ying" }),
});
