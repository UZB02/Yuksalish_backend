import { z } from 'zod';
import { AppError } from '../../core/errors';

export const TEACHER_ACTIVITY_KEY = 'teacherActivity';

export const WARN_MODES = ['approve', 'auto', 'off'] as const;
export type WarnMode = (typeof WARN_MODES)[number];

/** TEKIS maydonlar (registry sayoz birlashtiradi: ichma-ich obyekt yo'q). Yozish: faqat superadmin */
export interface TeacherActivitySettings {
  /** Bo'lim maktab uchun yoqilganmi (standart: o'chiq: baholash va ogohlantirish yo'q) */
  enabled: boolean;
  /** Baholangan darslar ulushi shundan past bo'lsa (%) nomzod */
  minGradedPct: number;
  /** Davomat olingan darslar ulushi (faqat `lesson` rejimda), % */
  minAttendancePct: number;
  /** Baholarni kiritishdagi o'rtacha kechikish (kun) shundan oshsa nomzod */
  maxAvgLateDays: number;
  /** Haftada shuncha darsdan kam bo'lsa baholanmaydi ("kam ma'lumot") */
  minPlannedLessons: number;
  /** Haftalik baholash kuni (ISO, 1 = dushanba) */
  evaluateWeekday: number;
  /** Haftalik baholash vaqti (HH:MM, Asia/Tashkent) */
  evaluateTime: string;
  warnMode: WarnMode;
  /** Ketma-ket shuncha hafta past bo'lsa 3-daraja */
  consecutiveWeeksToEscalate: number;
  notifyTeacher: boolean;
  notifyAdmins: boolean;
}

export const TEACHER_ACTIVITY_DEFAULTS: TeacherActivitySettings = {
  enabled: false,
  minGradedPct: 70,
  minAttendancePct: 90,
  maxAvgLateDays: 2,
  minPlannedLessons: 4,
  evaluateWeekday: 3,
  evaluateTime: '09:00',
  warnMode: 'approve',
  consecutiveWeeksToEscalate: 3,
  notifyTeacher: true,
  notifyAdmins: true,
};

const pct = z.number().min(0, '0 dan kam bo‘lmasin').max(100, '100 dan oshmasin');
const hhmm = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Vaqt HH:MM ko‘rinishida bo‘lishi kerak');

export const teacherActivityValuesSchema = z.object({
  enabled: z.boolean().optional(),
  minGradedPct: pct.optional(),
  minAttendancePct: pct.optional(),
  maxAvgLateDays: z.number().min(0).max(60).optional(),
  minPlannedLessons: z.number().int().min(1).max(100).optional(),
  evaluateWeekday: z.number().int().min(1).max(7).optional(),
  evaluateTime: hhmm.optional(),
  warnMode: z.enum(WARN_MODES).optional(),
  consecutiveWeeksToEscalate: z.number().int().min(1).max(12).optional(),
  notifyTeacher: z.boolean().optional(),
  notifyAdmins: z.boolean().optional(),
});

/** Faqat tanilgan kalitlar qoladi */
export function normalizeTeacherActivity(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(TEACHER_ACTIVITY_DEFAULTS)) {
    if (values[k] !== undefined) out[k] = values[k];
  }
  return out;
}

/** Birlashgan qiymat mantiqan to'g'rimi (eski/buzuq saqlangan qiymatga qarshi himoya) */
export function validateTeacherActivity(merged: Record<string, unknown>): void {
  const s = merged as unknown as TeacherActivitySettings;
  const bad = (path: string, message: string) => AppError.validation(message, [{ path, message }]);
  for (const k of ['minGradedPct', 'minAttendancePct'] as const) {
    if (!(s[k] >= 0 && s[k] <= 100)) throw bad(k, 'Foiz 0 dan 100 gacha bo‘lishi kerak');
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(s.evaluateTime)))
    throw bad('evaluateTime', 'Vaqt HH:MM ko‘rinishida bo‘lishi kerak');
  if (!(Number.isInteger(s.evaluateWeekday) && s.evaluateWeekday >= 1 && s.evaluateWeekday <= 7))
    throw bad('evaluateWeekday', 'Hafta kuni 1 dan 7 gacha bo‘lishi kerak');
}
