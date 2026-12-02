import { addDaysStr, tashkentDate } from '../../utils/clock';
import { isoWeekday } from '../../utils/dates';
import { getTelegramSettings, nextWorkday } from './telegram.schedule';

/** Tungi soatlar (Asia/Tashkent): 21:00 dan 07:00 gacha ota-onaga xabar yuborilmaydi */
export const QUIET_START_HOUR = 21;
export const QUIET_END_HOUR = 7;

const TASHKENT_OFFSET_MS = 5 * 3_600_000;

/** Toshkent sanasi + soat -> UTC Date */
export const tashkentAt = (date: string, hour: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + (hour * 3_600_000 - TASHKENT_OFFSET_MS));

/**
 * Xabar eng erta qachon yuborilishi mumkin (sof funksiya).
 * - ish kuni 07:00-21:00 Toshkent: darhol (`now`)
 * - ish kuni 00:00-07:00: shu kuni 07:00
 * - ish kuni 21:00 dan keyin yoki dam olish kuni: keyingi ish kuni 07:00
 * `workdays`: ISO hafta kunlari (1 = dushanba). Bo'sh ro'yxat: faqat tungi qoida (dam olish kuni yo'q deb olinadi)
 */
export function quietAwareSendAfter(now: Date, workdays: number[]): Date {
  const date = tashkentDate(now);
  const hour = Math.floor(((now.getTime() + TASHKENT_OFFSET_MS) % 86_400_000) / 3_600_000);
  const isWorkday = workdays.length === 0 || workdays.includes(isoWeekday(date));
  if (isWorkday) {
    if (hour >= QUIET_END_HOUR && hour < QUIET_START_HOUR) return now;
    if (hour < QUIET_END_HOUR) return tashkentAt(date, QUIET_END_HOUR);
  }
  const next = workdays.length === 0 ? addDaysStr(date, 1) : nextWorkday(date, workdays);
  return tashkentAt(next, QUIET_END_HOUR);
}

/** Maktab ish kunlari (`telegram.workdays`, bo'lmasa `attendance.workingWeekdays`) bilan hisoblaydi. P4b/P4c ishlatadi */
export async function parentSendAfter(schoolId: string, now: Date = new Date()): Promise<Date> {
  const { workdays } = await getTelegramSettings(schoolId);
  return quietAwareSendAfter(now, workdays);
}
