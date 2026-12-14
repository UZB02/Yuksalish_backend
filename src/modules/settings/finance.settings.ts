import { isIP } from 'net';
import { z } from 'zod';
import { AppError } from '../../core/errors';
import { somSchema } from '../../utils/money';

export const FINANCE_KEY = 'finance';

export const MID_MONTH_MODES = ['full', 'half', 'prorata', 'none'] as const;
export type MidMonthMode = (typeof MID_MONTH_MODES)[number];
export const ROUNDING_STEPS = [1, 100, 500, 1000] as const;
export const ROUNDING_MODES = ['floor', 'round', 'ceil'] as const;

export interface FinanceSettings {
  /** Maktab uchun moliya moduli yoqilganmi (standart: yo'q; faqat superadmin yoqadi) */
  enabled: boolean;
  /** Hisoblanadigan oy raqamlari (1..12), masalan [9,10,11,12,1,2,3,4,5] */
  billableMonths: number[];
  /** To'lov muddati kuni (1..28) */
  dueDay: number;
  /** Ichma-ich obyekt: mergeLayers sayoz, shuning uchun normalizeFinance to'ldiradi */
  rounding: { step: (typeof ROUNDING_STEPS)[number]; mode: (typeof ROUNDING_MODES)[number] };
  midMonthRule: {
    arriveCutoffDay: number;
    arriveMode: MidMonthMode;
    leaveCutoffDay: number;
    leaveMode: MidMonthMode;
  };
  /** Shundan katta adjustment tasdiqlashi faqat superadmin (so'm) */
  twoPersonThreshold: number;
  /** Kassa kunini yopish yoqilganmi (standart: ha). false bo'lsa yopiq kunga yozish bloklanmaydi */
  cashDayClosing: boolean;
  /** Ichma-ich obyekt: normalizeFinance to'ldiradi. 'ofd' hozircha RAD etiladi (keyingi bosqich) */
  fiscal: FiscalSettings;
  /** Ota-onaga to'lov eslatmalari (Telegram). Ichma-ich obyekt: normalizeFinance to'ldiradi */
  reminders: ReminderSettings;
  /** Shartnomada ko'rsatiladigan to'lovchi hujjat maydonlari (standart: o'chiq) */
  contractFields: ContractFieldsSettings;
  /** Shartnoma PDF rekvizitlari va shartlar matni */
  contract: ContractTextSettings;
  /** Onlayn to'lov (F5) bitta to'lovining eng kam summasi, so'm (Q12) */
  onlineMin: number;
  /** Onlayn to'lov bitta to'lovining eng ko'p summasi, so'm (Q12) */
  onlineMax: number;
  /** Payme sozlamalari (faqat superadmin). Ichma-ich obyekt: normalizeFinance to'ldiradi */
  payme: PaymeSettings;
  /**
   * Payme webhook so'rovlari qabul qilinadigan IP/CIDR ro'yxati (Q9; rasmiy ro'yxat Payme hujjatidan).
   * FAQAT GLOBAL qatlamda (assertFinanceScope): maktab override'i uni "muzlatib" qo'ymasligi uchun alohida
   * yuqori darajadagi kalit (mergeLayers sayoz). BO'SH ro'yxat = HAMMASI RAD ETILADI (F5.1 webhook).
   */
  paymeIpAllowlist: string[];
}

export interface PaymeSettings {
  /** Kassa sozlamasidagi hisob maydoni nomi (`params.account.<accountField>`) */
  accountField: string;
  /** Qarzi bo'lmagan faol o'quvchiga avans to'lovi (Q6) */
  allowAdvance: boolean;
  /** To'lovdan keyin ota-ona ilovasida qaytiladigan yo'l (faqat ichki yo'l, '/' bilan) */
  returnPath: string;
}

export interface ReminderSettings {
  enabled: boolean;
  /** Muddatdan necha kun oldin (1..10) */
  beforeDays: number;
  /** Muddat o'tgandan keyin (bir marta, 7 kun oynasida) */
  afterDue: boolean;
  /** To'lov qabul qilindi / bekor qilindi / qaytarildi xabarlari */
  paymentNotify: boolean;
  /** Rejali eslatma vaqti 'HH:mm' (Toshkent) */
  sendTime: string;
}

export interface ContractFieldsSettings {
  pinfl: boolean;
  passport: boolean;
}

export interface ContractTextSettings {
  termsText: string;
  bankName: string;
  account: string;
  mfo: string;
  directorName: string;
  /** Bo'sh bo'lsa fiscal.tin ishlatiladi */
  tin: string;
}

export const FISCAL_MODES = ['off', 'local'] as const;
export interface FiscalSettings {
  mode: (typeof FISCAL_MODES)[number];
  ikpu: string;
  packageCode: string;
  /** QQS stavkasi foizi, narx ICHIDA (0..100) */
  vatPercent: number;
  /** Maktab STIR */
  tin: string;
}

export const FINANCE_DEFAULTS: FinanceSettings = {
  enabled: false,
  billableMonths: [9, 10, 11, 12, 1, 2, 3, 4, 5],
  dueDay: 10,
  rounding: { step: 100, mode: 'floor' },
  midMonthRule: { arriveCutoffDay: 15, arriveMode: 'half', leaveCutoffDay: 15, leaveMode: 'half' },
  twoPersonThreshold: 1_000_000,
  cashDayClosing: true,
  fiscal: { mode: 'off', ikpu: '', packageCode: '', vatPercent: 0, tin: '' },
  reminders: {
    enabled: true,
    beforeDays: 3,
    afterDue: true,
    paymentNotify: true,
    sendTime: '10:00',
  },
  contractFields: { pinfl: false, passport: false },
  contract: { termsText: '', bankName: '', account: '', mfo: '', directorName: '', tin: '' },
  onlineMin: 1_000,
  onlineMax: 20_000_000,
  payme: { accountField: 'account', allowAdvance: true, returnPath: '' },
  paymeIpAllowlist: [],
};

/** IPv4/IPv6 manzil yoki CIDR (IPv4 /8-32, IPv6 /16-128; /0 kabi "hamma" diapazonlar va zona '%' rad) */
export function isIpOrCidr(v: string): boolean {
  if (v.includes('%')) return false;
  const [ip, bits, ...rest] = v.split('/');
  if (rest.length) return false;
  const kind = isIP(ip);
  if (!kind) return false;
  if (bits === undefined) return true;
  if (!/^\d{1,3}$/.test(bits)) return false;
  const n = Number(bits);
  return kind === 4 ? n >= 8 && n <= 32 : n >= 16 && n <= 128;
}

const monthNo = z.number().int().min(1).max(12);
const cutoffDay = z.number().int().min(1).max(31);
const mode = z.enum(MID_MONTH_MODES);

export const financeValuesSchema = z.object({
  enabled: z.boolean().optional(),
  billableMonths: z
    .array(monthNo)
    .min(1)
    .max(12)
    .refine((a) => new Set(a).size === a.length, { message: 'Oylar takrorlanmasligi kerak' })
    .optional(),
  dueDay: z.number().int().min(1).max(28).optional(),
  rounding: z
    .object({
      step: z.union([z.literal(1), z.literal(100), z.literal(500), z.literal(1000)]).optional(),
      mode: z.enum(ROUNDING_MODES).optional(),
    })
    .optional(),
  midMonthRule: z
    .object({
      arriveCutoffDay: cutoffDay.optional(),
      arriveMode: mode.optional(),
      leaveCutoffDay: cutoffDay.optional(),
      leaveMode: mode.optional(),
    })
    .optional(),
  twoPersonThreshold: somSchema.optional(),
  cashDayClosing: z.boolean().optional(),
  fiscal: z
    .object({
      mode: z.enum(FISCAL_MODES).optional(),
      ikpu: z.string().trim().max(50).optional(),
      packageCode: z.string().trim().max(50).optional(),
      vatPercent: z.number().int().min(0).max(100).optional(),
      tin: z.string().trim().max(20).optional(),
    })
    .optional(),
  reminders: z
    .object({
      enabled: z.boolean().optional(),
      beforeDays: z.number().int().min(1).max(10).optional(),
      afterDue: z.boolean().optional(),
      paymentNotify: z.boolean().optional(),
      sendTime: z
        .string()
        .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Vaqt 'HH:mm' ko'rinishida bo'lishi kerak")
        .optional(),
    })
    .optional(),
  contractFields: z
    .object({ pinfl: z.boolean().optional(), passport: z.boolean().optional() })
    .optional(),
  contract: z
    .object({
      termsText: z.string().max(8000).optional(),
      bankName: z.string().trim().max(200).optional(),
      account: z.string().trim().max(50).optional(),
      mfo: z.string().trim().max(20).optional(),
      directorName: z.string().trim().max(200).optional(),
      tin: z.string().trim().max(20).optional(),
    })
    .optional(),
  onlineMin: z.number().int().min(1).max(1_000_000_000).optional(),
  onlineMax: z.number().int().min(1).max(1_000_000_000).optional(),
  paymeIpAllowlist: z
    .array(
      z.string().trim().max(64).refine(isIpOrCidr, { message: "IP manzil yoki CIDR noto'g'ri" }),
    )
    .max(50)
    .refine((a) => new Set(a).size === a.length, { message: 'Takrorlanmasligi kerak' })
    .optional(),
  payme: z
    .object({
      accountField: z
        .string()
        .trim()
        .regex(/^[a-z][a-z0-9_]{0,31}$/, "Maydon nomi: kichik lotin harflari, raqam, '_'")
        .optional(),
      allowAdvance: z.boolean().optional(),
      // Faqat ichki yo'l: '/' bilan boshlanadi, '//' va '\\' yo'q (ochiq yo'naltirish himoyasi)
      returnPath: z
        .string()
        .trim()
        .max(200)
        .regex(/^(\/(?!\/)[A-Za-z0-9\-._~/?=&#]*)?$/, "Yo'l '/' bilan boshlanishi kerak")
        .refine((v) => !v.includes('//') && !v.includes('\\'), { message: "Yo'l noto'g'ri" })
        .optional(),
    })
    .optional(),
});

/** Ichma-ich obyektlarda yetishmayotgan kalitlarni standart bilan to'ldiradi (saqlashda ham, o'qishda ham) */
export function normalizeFinance(values: Record<string, unknown>): Record<string, unknown> {
  const out = { ...values };
  if (out.rounding)
    out.rounding = { ...FINANCE_DEFAULTS.rounding, ...(out.rounding as Record<string, unknown>) };
  if (out.midMonthRule)
    out.midMonthRule = {
      ...FINANCE_DEFAULTS.midMonthRule,
      ...(out.midMonthRule as Record<string, unknown>),
    };
  if (out.fiscal)
    out.fiscal = { ...FINANCE_DEFAULTS.fiscal, ...(out.fiscal as Record<string, unknown>) };
  if (out.reminders)
    out.reminders = {
      ...FINANCE_DEFAULTS.reminders,
      ...(out.reminders as Record<string, unknown>),
    };
  if (out.contractFields)
    out.contractFields = {
      ...FINANCE_DEFAULTS.contractFields,
      ...(out.contractFields as Record<string, unknown>),
    };
  if (out.contract)
    out.contract = { ...FINANCE_DEFAULTS.contract, ...(out.contract as Record<string, unknown>) };
  if (out.payme)
    out.payme = { ...FINANCE_DEFAULTS.payme, ...(out.payme as Record<string, unknown>) };
  return out;
}

/**
 * Qamrov tekshiruvi: global qatlamda `enabled:true` taqiqlangan — aks holda moliya BARCHA maktablarda
 * birdan yoqiladi (har kuni 06:00 hisob yoziladi). Moliya faqat maktab bo'yicha yoqiladi.
 * `enabled:false` globalda ruxsat (forma barcha kalitlarni yuboradi).
 */
export function assertFinanceScope(
  scope: 'global' | 'school',
  values: Record<string, unknown> | null,
): void {
  if (scope === 'global' && values && values.enabled === true) {
    throw AppError.validation("Sozlamalar noto'g'ri", [
      { path: 'values.enabled', message: 'Moliya faqat maktab bo‘yicha yoqiladi' },
    ]);
  }
  // Payme IP ro'yxati faqat global: maktab override'i global yangilanishni to'sib qo'ymasin
  if (scope === 'school' && values && values.paymeIpAllowlist !== undefined) {
    throw AppError.validation("Sozlamalar noto'g'ri", [
      { path: 'values.paymeIpAllowlist', message: 'Payme IP ro‘yxati faqat global sozlamada' },
    ]);
  }
}

/** Birlashgan qiymat mantiqan to'g'rimi (eski saqlangan qiymatlar bilan ham o'tishi kerak) */
export function validateFinance(merged: Record<string, unknown>): void {
  const m = normalizeFinance(merged) as unknown as FinanceSettings;
  const months = m.billableMonths;
  if (
    !Array.isArray(months) ||
    months.length === 0 ||
    months.some((x) => !Number.isInteger(x) || x < 1 || x > 12) ||
    new Set(months).size !== months.length
  ) {
    throw AppError.validation("Hisoblanadigan oylar noto'g'ri", [
      { path: 'billableMonths', message: "1..12 oralig'ida takrorsiz kamida bitta oy" },
    ]);
  }
  // Onlayn chegaralar: eski saqlangan qiymatlarda maydon yo'q -> mergeLayers standartni beradi
  const min = m.onlineMin ?? FINANCE_DEFAULTS.onlineMin;
  const max = m.onlineMax ?? FINANCE_DEFAULTS.onlineMax;
  if (min > max) {
    throw AppError.validation("Onlayn to'lov chegaralari noto'g'ri", [
      { path: 'onlineMin', message: "Eng kam summa eng ko'pidan katta bo'lmasligi kerak" },
    ]);
  }
}
