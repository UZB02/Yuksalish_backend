import type { ZodType } from 'zod';
import { AppError } from '../../core/errors';
import type { AuthUser } from '../../types/express';
import {
  ATTENDANCE_DEFAULTS,
  ATTENDANCE_KEY,
  attendanceValuesSchema,
  normalizeAttendance,
} from './attendance.settings';
import { EXAMS_DEFAULTS, EXAMS_KEY, examsValuesSchema, guardExamsWrite } from './exams.settings';
import {
  LEADS_DEFAULTS,
  LEADS_KEY,
  guardLeadsWrite,
  leadsValuesSchema,
  validateLeads,
  type LeadsSettings,
} from './leads.settings';
import {
  FINANCE_DEFAULTS,
  FINANCE_KEY,
  assertFinanceScope,
  financeValuesSchema,
  normalizeFinance,
  validateFinance,
} from './finance.settings';
import {
  PARENTS_DEFAULTS,
  PARENTS_KEY,
  normalizeParents,
  parentsValuesSchema,
} from './parents.settings';
import {
  TELEGRAM_DEFAULTS,
  TELEGRAM_KEY,
  normalizeTelegram,
  telegramValuesSchema,
  validateTelegram,
} from './telegram.settings';
import {
  TEACHER_ACTIVITY_DEFAULTS,
  TEACHER_ACTIVITY_KEY,
  normalizeTeacherActivity,
  teacherActivityValuesSchema,
  validateTeacherActivity,
} from './teacherActivity.settings';
import { TIMETABLE_DEFAULTS, TIMETABLE_KEY, timetableValuesSchema } from './timetable.settings';
import {
  PUBLIC_DEFAULTS,
  PUBLIC_KEY,
  assertPublicScope,
  publicValuesSchema,
} from './public.settings';
import {
  RATING_DEFAULTS,
  RATING_KEY,
  normalizeRating,
  ratingValuesSchema,
  validateRating,
  type RatingSettings,
} from './rating.settings';
import {
  SCORING_DEFAULTS,
  SCORING_KEY,
  scoringValuesSchema,
  validateScoring,
  type ScoringSettings,
} from './scoring.settings';

type Obj = Record<string, unknown>;

/** Sozlama turi tavsifi. Yangi tur qo'shish uchun shu ro'yxatga yozing. */
export interface SettingDef {
  key: string;
  defaults: Obj;
  valuesSchema: ZodType;
  /** Saqlashdan oldin qiymatlarni normallashtirish */
  normalize?: (values: Obj) => Obj;
  /** Birlashgan (defaults <- global <- override) qiymat mantiqan to'g'rimi */
  validateMerged: (merged: Obj) => void;
  /** Scope bo'yicha qo'shimcha qoidalar */
  validateScope?: (scope: 'global' | 'school', values: Obj | null) => void;
  /** Yozish ruxsati (default: faqat superadmin) */
  writeRoles?: ('superadmin' | 'school_admin')[];
  /**
   * writeRoles da school_admin bo'lsa: ruxsat va doirani tekshiradi, to'g'rilangan body qaytaradi
   * (faqat o'z maktabi, scope=school)
   */
  guardWrite?: (actor: AuthUser, body: WriteBody) => WriteBody | Promise<WriteBody>;
  /** global/override ni kim ko'ra oladi (default: override — superadmin, global — hamma) */
  detailAccess?: (actor: AuthUser) => boolean;
}

export interface WriteBody {
  scope: 'global' | 'school';
  schoolId?: string;
  values: Obj | null;
}

/** attendance va timetable bir xil yozish ruxsatiga ega */
const attendanceAccess: Pick<SettingDef, 'writeRoles' | 'guardWrite' | 'detailAccess'> = {
  // Superadmin (global yoki maktab) va attendance.settings li maktab admini (faqat o'z maktabi)
  writeRoles: ['superadmin', 'school_admin'],
  guardWrite: (actor, body) => {
    if (actor.role === 'superadmin') return body;
    if (!actor.permissions.includes('attendance.settings')) throw AppError.forbidden();
    if (body.scope !== 'school')
      throw AppError.forbidden("Umumiy sozlamani faqat superadmin o'zgartiradi");
    if (body.schoolId && body.schoolId !== actor.schoolId) throw AppError.forbidden();
    return { ...body, schoolId: actor.schoolId as string };
  },
  detailAccess: (actor) =>
    actor.role === 'superadmin' || actor.permissions.includes('attendance.settings'),
};

export const SETTING_DEFS: Record<string, SettingDef> = {
  [SCORING_KEY]: {
    key: SCORING_KEY,
    defaults: SCORING_DEFAULTS as unknown as Obj,
    valuesSchema: scoringValuesSchema,
    validateMerged: (m) => validateScoring(m as unknown as ScoringSettings),
  },
  [RATING_KEY]: {
    key: RATING_KEY,
    defaults: RATING_DEFAULTS as unknown as Obj,
    valuesSchema: ratingValuesSchema,
    normalize: normalizeRating,
    validateMerged: (m) => validateRating(m as unknown as RatingSettings),
  },
  [PUBLIC_KEY]: {
    key: PUBLIC_KEY,
    defaults: PUBLIC_DEFAULTS as unknown as Obj,
    valuesSchema: publicValuesSchema,
    validateMerged: () => undefined,
    validateScope: assertPublicScope,
  },
  [ATTENDANCE_KEY]: {
    key: ATTENDANCE_KEY,
    defaults: ATTENDANCE_DEFAULTS as unknown as Obj,
    valuesSchema: attendanceValuesSchema,
    normalize: normalizeAttendance,
    validateMerged: () => undefined,
    ...attendanceAccess,
  },
  [TIMETABLE_KEY]: {
    key: TIMETABLE_KEY,
    defaults: TIMETABLE_DEFAULTS as unknown as Obj,
    valuesSchema: timetableValuesSchema,
    validateMerged: () => undefined,
    ...attendanceAccess,
  },
  [TELEGRAM_KEY]: {
    key: TELEGRAM_KEY,
    defaults: TELEGRAM_DEFAULTS as unknown as Obj,
    valuesSchema: telegramValuesSchema,
    normalize: normalizeTelegram,
    validateMerged: validateTelegram,
    ...attendanceAccess,
  },
  // Ota-ona kabineti: faqat superadmin yozadi (writeRoles standarti), reytingga ta'sir qilmaydi
  [PARENTS_KEY]: {
    key: PARENTS_KEY,
    defaults: PARENTS_DEFAULTS as unknown as Obj,
    valuesSchema: parentsValuesSchema,
    normalize: normalizeParents,
    validateMerged: () => undefined,
  },
  // Moliya: faqat superadmin yozadi (writeRoles standarti); maktab admini o'qiydi. Reytingga ta'sir qilmaydi
  [FINANCE_KEY]: {
    key: FINANCE_KEY,
    defaults: FINANCE_DEFAULTS as unknown as Obj,
    valuesSchema: financeValuesSchema,
    normalize: normalizeFinance,
    validateMerged: validateFinance,
    validateScope: assertFinanceScope,
  },
  // O'qituvchilar faolligi: faqat superadmin yozadi (writeRoles standarti); reytingga ta'sir qilmaydi
  [TEACHER_ACTIVITY_KEY]: {
    key: TEACHER_ACTIVITY_KEY,
    defaults: TEACHER_ACTIVITY_DEFAULTS as unknown as Obj,
    valuesSchema: teacherActivityValuesSchema,
    normalize: normalizeTeacherActivity,
    validateMerged: validateTeacherActivity,
  },
  // Imtihon: yozish — superadmin (hammasi) yoki exams.manage li maktab admini (enabled dan tashqari).
  // Reytingni qayta hisoblashga ta'sir qilmaydi (ratings.events faqat scoring/rating/attendance).
  [EXAMS_KEY]: {
    key: EXAMS_KEY,
    defaults: EXAMS_DEFAULTS as unknown as Obj,
    valuesSchema: examsValuesSchema,
    validateMerged: () => undefined,
    writeRoles: ['superadmin', 'school_admin'],
    guardWrite: guardExamsWrite,
    detailAccess: (actor) =>
      actor.role === 'superadmin' || actor.permissions.includes('exams.manage'),
  },
  // Lidlar (qabul CRM): yozish — superadmin (hammasi) yoki leads.manage li maktab admini (enabled dan tashqari)
  [LEADS_KEY]: {
    key: LEADS_KEY,
    defaults: LEADS_DEFAULTS as unknown as Obj,
    valuesSchema: leadsValuesSchema,
    validateMerged: (m) => validateLeads(m as unknown as LeadsSettings),
    writeRoles: ['superadmin', 'school_admin'],
    guardWrite: guardLeadsWrite,
    detailAccess: (actor) =>
      actor.role === 'superadmin' || actor.permissions.includes('leads.manage'),
  },
};

export function mergeLayers(defaults: Obj, ...layers: (Obj | null | undefined)[]): Obj {
  const out: Obj = { ...defaults };
  for (const layer of layers) {
    if (!layer) continue;
    for (const [k, v] of Object.entries(layer)) if (v !== undefined) out[k] = v;
  }
  return out;
}
