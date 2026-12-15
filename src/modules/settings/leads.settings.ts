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

export interface LeadMessageTemplate {
  key: string;
  title: string;
  /** O'zgaruvchilar: {bola} {ota_ona} {sana} {vaqt} {manzil} {maktab} */
  text: string;
}

export const LEAD_TEMPLATE_VARS = ['bola', 'ota_ona', 'sana', 'vaqt', 'manzil', 'maktab'] as const;

export interface LeadsSettings {
  /** Lidlar (qabul CRM) moduli maktab uchun yoqilganmi (standart: o'chiq). Faqat superadmin o'zgartiradi */
  enabled: boolean;
  /** Ochiq sayt formasi (L6) yoqilganmi */
  publicFormEnabled: boolean;
  /** Rad etish sabablari ro'yxati */
  lostReasons: string[];
  /** Rad etilgan lid shaxsiy ma'lumotlarini saqlash muddati, kun */
  retentionDays: number;
  /** L7: shaxsiy ma'lumotni avtomatik tozalash yoqilganmi (standart: o'chiq). Faqat superadmin o'zgartiradi */
  purgeEnabled: boolean;
  /** L7: qabul qilingan (won) lid shaxsiy ma'lumotini saqlash muddati (konversiyadan), kun */
  wonRetentionDays: number;
  /** L7: shuncha kun harakatsiz ochiq lid avtomatik "Eskirgan" deb rad etiladi, kun */
  staleDays: number;
  /** Yangi lidga birinchi aloqa muddati, soat */
  firstContactSlaHours: number;
  /** 'own' bo'lsa leads.view egasi faqat o'ziga biriktirilgan lidlarni ko'radi */
  ownerScope: (typeof LEAD_OWNER_SCOPES)[number];
  /** Hujjatlar ro'yxati (L2) */
  documents: LeadDocumentDef[];
  /** Suhbat baholash mezonlari (L2), shkala 1-5 */
  interviewCriteria: LeadInterviewCriterion[];
  /** L4: xodimlar Telegram eslatmalari (maktab uchun Telegram `notify.leads` ham yoqilgan bo'lishi kerak) */
  /** Ertalabki xulosa vaqti, "HH:MM" (Asia/Tashkent) */
  digestTime: string;
  /** Tinch soatlar: shu oraliqda eslatma `quietTo` ga qoldiriladi */
  quietFrom: string;
  quietTo: string;
  /** Uchrashuv/sinov/test vazifasidan 30 daqiqa oldin eslatma */
  notifyTaskSoon: boolean;
  /** Birinchi aloqa muddati buzilsa ogohlantirish */
  slaAlert: boolean;
  /** Sinfda joy bo'lsa va navbatda lid bo'lsa mas'ullarga xabar */
  waitlistAlert: boolean;
  /** Ota-onaga yuboriladigan xabar shablonlari (qo'lda yuboriladi) */
  messageTemplates: LeadMessageTemplate[];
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
  purgeEnabled: false,
  wonRetentionDays: 90,
  staleDays: 365,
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
  digestTime: '08:30',
  quietFrom: '21:00',
  quietTo: '08:00',
  notifyTaskSoon: true,
  slaAlert: true,
  waitlistAlert: true,
  messageTemplates: [
    {
      key: 'test_day',
      title: 'Test kuni',
      text: "Assalomu alaykum, {ota_ona}! {maktab} qabul bo'limidan yozmoqdamiz. {bola} uchun kirish testi {sana} kuni soat {vaqt} da, manzil: {manzil}. Iltimos, tasdiqlab qo'ying.",
    },
    {
      key: 'trial_lesson',
      title: 'Sinov darsi',
      text: "Assalomu alaykum, {ota_ona}! {bola}ni {maktab}da sinov darsiga taklif qilamiz: {sana} kuni soat {vaqt} da, manzil: {manzil}. Kelishingizni kutamiz.",
    },
    {
      key: 'contract_day',
      title: 'Shartnoma kuni',
      text: "Assalomu alaykum, {ota_ona}! {bola} uchun shartnoma imzolash {sana} kuni soat {vaqt} da, {maktab}, manzil: {manzil}. Iltimos, shu vaqtga tashrif buyuring.",
    },
    {
      key: 'documents_reminder',
      title: 'Hujjatlar eslatmasi',
      text: "Assalomu alaykum, {ota_ona}! {bola}ning {maktab}ga qabuli uchun hujjatlarni topshirishingizni eslatib o'tamiz. Savollar bo'lsa, javob berishga tayyormiz.",
    },
  ],
};

const hhmm = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Vaqt HH:MM ko‘rinishida bo‘lishi kerak');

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
  purgeEnabled: z.boolean().optional(),
  wonRetentionDays: z
    .number()
    .int("Butun son bo'lishi kerak")
    .min(1, "Kamida 1 kun bo'lishi kerak")
    .max(3650, '3650 kundan oshmasligi kerak')
    .optional(),
  staleDays: z
    .number()
    .int("Butun son bo'lishi kerak")
    .min(30, "Kamida 30 kun bo'lishi kerak")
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
  digestTime: hhmm.optional(),
  quietFrom: hhmm.optional(),
  quietTo: hhmm.optional(),
  notifyTaskSoon: z.boolean().optional(),
  slaAlert: z.boolean().optional(),
  waitlistAlert: z.boolean().optional(),
  messageTemplates: z
    .array(
      z.object({
        key: keyStr,
        title: z.string().trim().min(1).max(60),
        text: z.string().trim().min(1, "Matn bo'sh bo'lmasin").max(1000),
      }),
    )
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
  if (dup(m.messageTemplates.map((d) => d.key))) {
    throw AppError.validation('Shablon kalitlari takrorlanmasligi kerak', [
      { path: 'messageTemplates', message: 'Takroriy kalit' },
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
  if (body.values && 'purgeEnabled' in body.values) {
    throw AppError.forbidden("Ma'lumotni avtomatik tozalashni yoqish/o'chirishni faqat superadmin bajaradi");
  }
  const schoolId = actor.schoolId as string;
  const stored = await settingsStore.get<Record<string, unknown>>('school', schoolId, LEADS_KEY);
  const keep = {
    ...(stored && 'enabled' in stored ? { enabled: stored.enabled } : {}),
    ...(stored && 'purgeEnabled' in stored ? { purgeEnabled: stored.purgeEnabled } : {}),
  };
  const keepEnabled = Object.keys(keep).length ? keep : null;
  if (!body.values) return { ...body, schoolId, values: keepEnabled };
  return { ...body, schoolId, values: { ...body.values, ...keepEnabled } };
}
