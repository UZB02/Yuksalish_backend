import { z } from 'zod';
import { ADMISSION_EVENT_STATUSES, ADMISSION_EVENT_TYPES } from '../../models/AdmissionEvent';
import { dateStrSchema, objectIdSchema } from '../../core/validators';
import { createBody } from './leads.schema';

const dateTime = z
  .string()
  .datetime({ offset: true, message: "Sana-vaqt formati noto'g'ri (ISO 8601)" })
  .transform((v) => new Date(v));

export const eventParams = z.object({ id: objectIdSchema });
export const registrationParams = z.object({ id: objectIdSchema, regId: objectIdSchema });

const slot = z.object({ at: dateTime, capacity: z.number().int().min(1).max(10_000) });
const grades = z.array(z.number().int().min(0).max(11)).max(12);

const uniqueSlots = (slots: { at: Date }[] | undefined) =>
  !slots || new Set(slots.map((s) => s.at.getTime())).size === slots.length;

export const eventCreateBody = z
  .object({
    type: z.enum(ADMISSION_EVENT_TYPES),
    title: z.string().trim().min(2).max(150),
    startsAt: dateTime,
    endsAt: dateTime.nullish(),
    place: z.string().trim().max(200).default(''),
    note: z.string().trim().max(1000).default(''),
    capacity: z.number().int().min(1).max(100_000).nullish(),
    slots: z.array(slot).max(100).default([]),
    targetGrades: grades.default([]),
  })
  .superRefine((v, ctx) => {
    if (v.endsAt && v.endsAt.getTime() <= v.startsAt.getTime()) {
      ctx.addIssue({ code: 'custom', path: ['endsAt'], message: "Tugash vaqti boshlanishdan keyin bo'lishi kerak" });
    }
    if (v.type === 'open_day' && v.slots.length) {
      ctx.addIssue({ code: 'custom', path: ['slots'], message: "Ochiq eshiklar kunida vaqt oraliqlari (slot) bo'lmaydi" });
    }
    if (!uniqueSlots(v.slots)) {
      ctx.addIssue({ code: 'custom', path: ['slots'], message: 'Slot vaqtlari takrorlanmasligi kerak' });
    }
  });

/** Turi o'zgarmaydi. Slotlar to'liq ro'yxat sifatida beriladi (yozilganlar bor slotni olib tashlab bo'lmaydi) */
export const eventPatchBody = z
  .object({
    title: z.string().trim().min(2).max(150).optional(),
    startsAt: dateTime.optional(),
    endsAt: dateTime.nullable().optional(),
    place: z.string().trim().max(200).optional(),
    note: z.string().trim().max(1000).optional(),
    capacity: z.number().int().min(1).max(100_000).nullable().optional(),
    slots: z.array(slot).max(100).optional(),
    targetGrades: grades.optional(),
  })
  .superRefine((v, ctx) => {
    if (!uniqueSlots(v.slots)) {
      ctx.addIssue({ code: 'custom', path: ['slots'], message: 'Slot vaqtlari takrorlanmasligi kerak' });
    }
    if (v.startsAt && v.endsAt && v.endsAt.getTime() <= v.startsAt.getTime()) {
      ctx.addIssue({ code: 'custom', path: ['endsAt'], message: "Tugash vaqti boshlanishdan keyin bo'lishi kerak" });
    }
  });

export const eventListQuery = z.object({
  status: z.enum(ADMISSION_EVENT_STATUSES).optional(),
  type: z.enum(ADMISSION_EVENT_TYPES).optional(),
  from: dateStrSchema.optional(),
  to: dateStrSchema.optional(),
});

export const registrationsListQuery = z.object({
  status: z.enum(['registered', 'attended', 'no_show', 'cancelled']).optional(),
});

export const registerBody = z.object({
  leadIds: z.array(objectIdSchema).min(1, 'Kamida bitta lid tanlang').max(100),
  slotAt: dateTime.nullish(),
});

/** Kelib qolgan yangi oila: manba doim `open_day` */
export const walkInBody = createBody
  .omit({ source: true, utm: true })
  .extend({ slotAt: dateTime.nullish() });

export const registrationPatchBody = z
  .object({
    status: z.enum(['attended', 'no_show', 'cancelled']).optional(),
    slotAt: dateTime.optional(),
  })
  .refine((v) => v.status !== undefined || v.slotAt !== undefined, {
    message: 'status yoki slotAt berilishi kerak',
  })
  .refine((v) => !(v.status && v.slotAt), { message: "Holat va slotni bir vaqtda o'zgartirib bo'lmaydi" });

export const examSessionBody = z.object({ examSessionId: objectIdSchema.nullable() });
export const pushToExamBody = z.object({ attendedOnly: z.boolean().default(false) });

export type EventCreateBody = z.infer<typeof eventCreateBody>;
export type EventPatchBody = z.infer<typeof eventPatchBody>;
export type EventListQuery = z.infer<typeof eventListQuery>;
export type RegisterBody = z.infer<typeof registerBody>;
export type WalkInBody = z.infer<typeof walkInBody>;
export type RegistrationPatchBody = z.infer<typeof registrationPatchBody>;
