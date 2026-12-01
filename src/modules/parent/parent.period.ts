import { z } from 'zod';
import { AppError } from '../../core/errors';
import { dateStrSchema } from '../../core/validators';
import { AcademicYear } from '../../models/AcademicYear';
import { ClassModel } from '../../models/Class';
import { Student } from '../../models/Student';
import { addDaysStr, tashkentDate, todayTashkent } from '../../utils/clock';
import type { ResolvedChild } from './parent.access';

/**
 * Davr qoidalari: standart joriy (faol) o'quv yili; `showPastYears` bo'lsa farzand o'qigan boshqa yillar ham
 * (sinf tarixi bo'yicha). Sana/oy/davr so'rovlari faqat ruxsat etilgan yillar ichida. Ketgan o'quvchi uchun
 * oxiri `dataUntil` bilan kesiladi. Ichki davr id lari chiqmaydi: davr kaliti `p1..pN` (boshlanish sanasi tartibida).
 */

export interface YearInfo {
  id: string;
  name: string;
  from: string;
  to: string;
  isActive: boolean;
  periods: { key: string; name: string; from: string; to: string }[];
}

export interface Range {
  from: string;
  to: string;
}

export interface PeriodSel extends Range {
  type: 'year' | 'quarter' | 'month';
  key: string;
  label: string;
}

const notFound = () => AppError.notFound('Davr topilmadi');

export const monthSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Oy formati noto'g'ri (YYYY-MM)");
export const dateParamSchema = dateStrSchema;
export const periodSchema = z
  .string()
  .regex(
    /^(year|p[1-9]|month:\d{4}-(0[1-9]|1[0-2]))$/,
    "Davr noto'g'ri (year, p1.., month:YYYY-MM)",
  );

export async function loadYears(child: ResolvedChild): Promise<YearInfo[]> {
  const ids = new Set<string>();
  if (child.settings.showPastYears) {
    const st = await Student.findOne({ _id: child.studentId, schoolId: child.schoolId })
      .select('classHistory classId')
      .lean();
    const classIds = [
      ...new Set([
        String(st?.classId ?? child.classId),
        ...(st?.classHistory ?? []).map((h) => String(h.classId)),
      ]),
    ];
    const classes = await ClassModel.find({ _id: { $in: classIds }, schoolId: child.schoolId })
      .select('academicYearId')
      .lean();
    for (const c of classes) ids.add(String(c.academicYearId));
  }
  const years = await AcademicYear.find({
    schoolId: child.schoolId,
    $or: [{ isActive: true }, ...(ids.size ? [{ _id: { $in: [...ids] } }] : [])],
  }).lean();
  return years
    .map((y) => ({
      id: String(y._id),
      name: y.name,
      from: tashkentDate(y.startDate),
      to: tashkentDate(y.endDate),
      isActive: y.isActive,
      periods: [...(y.periods ?? [])]
        .sort((a, b) => +a.startDate - +b.startDate)
        .map((p, i) => ({
          key: `p${i + 1}`,
          name: p.name,
          from: tashkentDate(p.startDate),
          to: tashkentDate(p.endDate),
        })),
    }))
    .sort((a, b) => b.from.localeCompare(a.from));
}

/** Tanlangan yil: `yearId` (faqat ruxsat etilganlar ichida) yoki faol yil; topilmasa 404 */
export function pickYear(years: YearInfo[], yearId?: string): YearInfo {
  const y = yearId ? years.find((x) => x.id === yearId) : years.find((x) => x.isActive);
  if (!y) throw notFound();
  return y;
}

export const yearOfDate = (years: YearInfo[], date: string): YearInfo | undefined =>
  years.find((y) => date >= y.from && date <= y.to);

/** Oxirini ketgan sanagacha kesadi; bo'sh bo'lib qolsa null */
export function capRange(child: ResolvedChild, r: Range): Range | null {
  const to = child.dataUntil && r.to > child.dataUntil ? child.dataUntil : r.to;
  return r.from > to ? null : { from: r.from, to };
}

export function monthRange(month: string): Range {
  const from = `${month}-01`;
  const next = new Date(`${from}T00:00:00Z`);
  next.setUTCMonth(next.getUTCMonth() + 1);
  return { from, to: addDaysStr(next.toISOString().slice(0, 10), -1) };
}

/** Oy so'rovi: oy ruxsat etilgan yilga to'g'ri kelishi shart, oraliq yil va ketgan sana bilan kesiladi */
export function monthWindow(
  child: ResolvedChild,
  years: YearInfo[],
  month: string,
): { year: YearInfo; range: Range } {
  const m = monthRange(month);
  const year = yearOfDate(years, m.from) ?? yearOfDate(years, m.to);
  if (!year) throw notFound();
  const clamped = capRange(child, {
    from: m.from < year.from ? year.from : m.from,
    to: m.to > year.to ? year.to : m.to,
  });
  if (!clamped) throw notFound();
  return { year, range: clamped };
}

/** Bitta kun: ruxsat etilgan yil ichida va ketgan sanadan oshmagan bo'lishi shart */
export function assertDayAllowed(child: ResolvedChild, years: YearInfo[], date: string): void {
  if (!yearOfDate(years, date) || (child.dataUntil && date > child.dataUntil)) throw notFound();
}

/** `period` parametri: year (standart) | p1..pN (yil davri) | month:YYYY-MM */
export function resolvePeriod(child: ResolvedChild, year: YearInfo, param?: string): PeriodSel {
  const p = param ?? 'year';
  let sel: PeriodSel;
  if (p === 'year') {
    sel = { type: 'year', key: 'year', label: year.name, from: year.from, to: year.to };
  } else if (p.startsWith('month:')) {
    const r = monthRange(p.slice(6));
    if (r.to < year.from || r.from > year.to) throw notFound();
    sel = {
      type: 'month',
      key: p,
      label: p.slice(6),
      from: r.from < year.from ? year.from : r.from,
      to: r.to > year.to ? year.to : r.to,
    };
  } else {
    const q = year.periods.find((x) => x.key === p);
    if (!q) throw notFound();
    sel = { type: 'quarter', key: q.key, label: q.name, from: q.from, to: q.to };
  }
  const capped = capRange(child, sel);
  if (!capped) throw notFound();
  return { ...sel, ...capped };
}

/** Joriy davr: bugun tushgan chorak, bo'lmasa butun yil (bosh sahifa o'rtachasi uchun) */
export function currentPeriod(child: ResolvedChild, year: YearInfo): PeriodSel {
  const today = todayTashkent();
  const q = year.periods.find((x) => today >= x.from && today <= x.to);
  return resolvePeriod(child, year, q?.key ?? 'year');
}

export const periodOptions = (year: YearInfo) => [
  { key: 'year', label: year.name },
  ...year.periods.map((p) => ({ key: p.key, label: p.name })),
];

/** Haftaning dushanbasi (YYYY-MM-DD) */
export function mondayOf(date: string): string {
  const wd = new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
  return addDaysStr(date, 1 - wd);
}
