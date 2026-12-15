import { z } from 'zod';
import { AppError } from '../../core/errors';
import type { AuthUser } from '../../types/express';
import { settingsStore } from './settings.store';

export const LEADS_KEY = 'leads';

export const LEAD_OWNER_SCOPES = ['all', 'own'] as const;

export interface LeadDocumentDef {
  key: string;
  title: string;
  required: boolean;
}

export interface LeadInterviewCriterion {
  key: string;
  title: string;
}

export interface LeadsSettings {
  /** Lidlar (qabul CRM) moduli maktab uchun yoqilganmi (standart: o'chiq). Faqat superadmin o'zgartiradi */
  enabled: boolean;
  /** Ochiq sayt formasi (L6) yoqilganmi */
  publicFormEnabled: boolean;
  /** Rad etish sabablari ro'yxati */
  lostReasons: string[];
  /** Rad etilgan lid shaxsiy ma'lumotlarini saqlash muddati, kun */
  retentionDays: number;
  /** Yangi lidga birinchi aloqa muddati, soat */
  firstContactSlaHours: number;
  /** 'own' bo'lsa leads.view egasi faqat o'ziga biriktirilgan lidlarni ko'radi */
  ownerScope: (typeof LEAD_OWNER_SCOPES)[number];
  /** Hujjatlar ro'yxati (L2) */
  documents: LeadDocumentDef[];
  /** Suhbat baholash mezonlari (L2), shkala 1-5 */
  interviewCriteria: LeadInterviewCriterion[];
}

export const LEADS_DEFAULTS: LeadsSettings = {
  enabled: false,
  publicFormEnabled: false,
  lostReasons: [
    'Narx qimmat',
    "Joy yo'q",
    "Test o'tmadi",
    'Boshqa maktabni tanladi',
    'Uzoq',
    'Javob bermaydi',
    'Keyingi yilga',
    'Boshqa',
  ],
  retentionDays: 365,
  firstContactSlaHours: 24,
  ownerScope: 'all',
  documents: [
    { key: 'birth_certificate', title: "Tug'ilganlik guvohnomasi", required: true },
    { key: 'medical_086', title: "086 tibbiy ma'lumotnoma", required: true },
    { key: 'photo_3x4', title: '3x4 rasm', required: false },
    { key: 'previous_report', title: 'Oldingi maktab tabeli', required: false },
    { key: 'parent_passport', title: 'Ota-ona pasport nusxasi', required: false },
  ],
  interviewCriteria: [
    { key: 'speech', title: 'Nutq' },
    { key: 'logic', title: 'Mantiq' },
    { key: 'reading', title: "O'qish" },
    { key: 'writing', title: 'Yozish' },
    { key: 'conduct', title: 'Xulq' },
  ],
};

const keyStr = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[a-z0-9_]+$/, 'Faqat kichik lotin harf, raqam va _');

export const leadsValuesSchema = z.object({
  enabled: z.boolean().optional(),
  publicFormEnabled: z.boolean().optional(),
  lostReasons: z.array(z.string().trim().min(1).max(60)).min(1).max(30).optional(),
  retentionDays: z
    .number()
    .int("Butun son bo'lishi kerak")
    .min(1, "Kamida 1 kun bo'lishi kerak")
    .max(3650, '3650 kundan oshmasligi kerak')
    .optional(),
  firstContactSlaHours: z.number().int().min(1).max(720).optional(),
  ownerScope: z.enum(LEAD_OWNER_SCOPES).optional(),
  documents: z
    .array(
      z.object({
        key: keyStr,
        title: z.string().trim().min(1).max(80),
        required: z.boolean(),
      }),
    )
    .max(30)
    .optional(),
  interviewCriteria: z
    .array(z.object({ key: keyStr, title: z.string().trim().min(1).max(60) }))
    .max(20)
    .optional(),
});

/** Takroriy kalit yoki sabab bo'lmasin */
export function validateLeads(m: LeadsSettings): void {
  const dup = (arr: string[]) => new Set(arr.map((s) => s.toLowerCase())).size !== arr.length;
  if (dup(m.lostReasons)) {
    throw AppError.validation('Sabablar takrorlanmasligi kerak', [
      { path: 'lostReasons', message: 'Takroriy sabab' },
    ]);
  }
  if (dup(m.documents.map((d) => d.key))) {
    throw AppError.validation('Hujjat kalitlari takrorlanmasligi kerak', [
      { path: 'documents', message: 'Takroriy kalit' },
    ]);
  }
  if (dup(m.interviewCriteria.map((d) => d.key))) {
    throw AppError.validation('Mezon kalitlari takrorlanmasligi kerak', [
      { path: 'interviewCriteria', message: 'Takroriy kalit' },
    ]);
  }
}

/**
 * Yozish ruxsati (exams andozasi):
 * - superadmin: hamma narsa, jumladan `enabled`;
 * - school_admin (leads.manage): faqat o'z maktabi override i, `enabled` dan tashqari.
 */
export async function guardLeadsWrite(
  actor: AuthUser,
  body: { scope: 'global' | 'school'; schoolId?: string; values: Record<string, unknown> | null },
) {
  if (actor.role === 'superadmin') return body;
  if (!actor.permissions.includes('leads.manage')) throw AppError.forbidden();
  if (body.scope !== 'school')
    throw AppError.forbidden("Umumiy sozlamani faqat superadmin o'zgartiradi");
  if (body.schoolId && body.schoolId !== actor.schoolId) throw AppError.forbidden();
  if (body.values && 'enabled' in body.values) {
    throw AppError.forbidden("Lidlar modulini yoqish/o'chirishni faqat superadmin bajaradi");
  }
  const schoolId = actor.schoolId as string;
  const stored = await settingsStore.get<Record<string, unknown>>('school', schoolId, LEADS_KEY);
  const keepEnabled = stored && 'enabled' in stored ? { enabled: stored.enabled } : null;
  if (!body.values) return { ...body, schoolId, values: keepEnabled };
  return { ...body, schoolId, values: { ...body.values, ...keepEnabled } };
}
