import { todayTashkent } from '../../utils/clock';

/** 'YYYY-MM-DD' -> 'YYYY-MM' */
export const periodOf = (date: string): string => date.slice(0, 7);
/** 'YYYY-MM-DD' -> kun (1..31) */
export const dayOf = (date: string): number => Number(date.slice(8, 10));
/** 'YYYY-MM' -> oy raqami (1..12) */
export const monthNo = (period: string): number => Number(period.slice(5, 7));
export const yearNo = (period: string): number => Number(period.slice(0, 4));

/** Toshkent bo'yicha joriy oy */
export const currentPeriod = (): string => todayTashkent().slice(0, 7);

/** Oydagi kunlar soni (fevral 28/29 kabisa yillarda to'g'ri) */
export function daysInMonth(period: string): number {
  return new Date(Date.UTC(yearNo(period), monthNo(period), 0)).getUTCDate();
}

/** 'YYYY-MM' ga n oy qo'shadi (manfiy ham mumkin; dekabr -> yanvar) */
export function addMonths(period: string, n: number): string {
  const idx = yearNo(period) * 12 + (monthNo(period) - 1) + n;
  const y = Math.floor(idx / 12);
  const m = (idx % 12) + 1;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`;
}

/** from..to (ikkalasi ham kiradi), o'sish tartibida. from > to bo'lsa bo'sh */
export function periodsInRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let p = from; p <= to; p = addMonths(p, 1)) out.push(p);
  return out;
}
