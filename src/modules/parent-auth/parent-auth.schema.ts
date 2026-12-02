import { z } from 'zod';
import { fullNameSchema, passwordSchema } from '../../core/validators';
import { PARENT_RELATIONS } from '../../models/ParentLink';
import { normalizeUzPhone } from '../../utils/phone';

/** Telefon `+998XXXXXXXXX` ko'rinishiga keltiriladi; aniqlab bo'lmasa 400 */
export const parentPhoneSchema = z
  .string()
  .trim()
  .max(40)
  .transform((v, ctx) => {
    const phone = normalizeUzPhone(v);
    if (!phone) {
      ctx.addIssue({ code: 'custom', message: "Telefon raqami formati noto'g'ri" });
      return z.NEVER;
    }
    return phone;
  });

export const relationSchema = z.enum(PARENT_RELATIONS);

const codeSchema = z.string().trim().min(1).max(32);

export const activateBody = z.object({
  phone: parentPhoneSchema,
  code: codeSchema,
  password: passwordSchema,
  fullName: fullNameSchema,
  relation: relationSchema,
  termsAccepted: z.literal(true, { error: 'Foydalanish shartlariga rozilik majburiy' }),
});

export const loginBody = z.object({
  phone: parentPhoneSchema,
  password: z.string().min(1).max(128),
});

export const changePasswordBody = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: passwordSchema,
});

export const claimBody = z.object({
  code: codeSchema,
  relation: relationSchema,
});

export const tokenLoginBody = z.object({ token: z.string().trim().min(10).max(128) });
