import { z } from 'zod';
import { paginationQuery } from '../../core/pagination';
import { fullNameSchema, objectIdSchema } from '../../core/validators';
import { PARENT_LINK_SOURCES, PARENT_LINK_STATUSES } from '../../models/ParentLink';
import { parentPhoneSchema, relationSchema } from '../parent-auth/parent-auth.schema';

export const studentParams = z.object({ studentId: objectIdSchema });
export const linkParams = z.object({ linkId: objectIdSchema });
export const classParams = z.object({ classId: objectIdSchema });

export const listQuery = z.object({
  status: z.enum(PARENT_LINK_STATUSES).optional(),
  source: z.enum(PARENT_LINK_SOURCES).optional(),
  classId: objectIdSchema.optional(),
  ...paginationQuery,
});

export const addBody = z.object({
  phone: parentPhoneSchema,
  fullName: fullNameSchema,
  relation: relationSchema,
});

export const updateLinkBody = z
  .object({
    relation: relationSchema.optional(),
    // pending dan active ga (tasdiqlash) yoki blocked <-> active
    status: z.enum(['active', 'blocked']).optional(),
  })
  .refine((v) => v.relation !== undefined || v.status !== undefined, {
    message: 'Kamida bitta maydon (relation yoki status) kerak',
  });

export const inviteBody = z.object({ relation: relationSchema.optional() });

export const bulkInviteBody = z.object({
  relation: relationSchema.optional(),
  /** true bo'lsa faol ota-onasi bor o'quvchilar o'tkazib yuboriladi */
  skipLinked: z.boolean().default(false),
});

export const fromPhonePreviewBody = z.object({ classId: objectIdSchema.optional() });

export const fromPhoneConfirmBody = z.object({
  classId: objectIdSchema.optional(),
  /** Preview ko'rsatgan yaratiladigan linklar soni; ma'lumot o'zgargan bo'lsa 409 */
  expected: z.number().int().min(0).max(100_000),
});

export const parentParams = z.object({ parentId: objectIdSchema });

/** Telefonni o'zgartirish: yangi raqam IKKI marta, joriy superadmin paroli bilan */
export const phoneChangeBody = z
  .object({
    phone: parentPhoneSchema,
    phoneConfirm: parentPhoneSchema,
    currentPassword: z.string().min(1, 'Joriy parolni kiriting').max(128),
  })
  .refine((v) => v.phone === v.phoneConfirm, {
    message: 'Raqamlar bir xil emas',
    path: ['phoneConfirm'],
  });

export const statsStudentsQuery = z.object({
  classId: objectIdSchema.optional(),
  filter: z.enum(['no_parent', 'not_activated', 'no_telegram', 'no_phone']).optional(),
  ...paginationQuery,
});

export const importConfirmBody = z.object({ importId: z.string().min(1).max(64) });
export const importParams = z.object({ importId: z.string().min(1).max(64) });
