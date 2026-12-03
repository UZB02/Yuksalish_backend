import { applyPercent } from '../../utils/money';
import type { FinanceSettings, MidMonthMode } from '../settings/finance.settings';
import { dayOf, daysInMonth, monthNo, periodOf } from './finance.period';

export interface ComputeContract {
  monthlyAmount: number;
  /** 'YYYY-MM-DD' */
  startDate: string;
  endDate: string | null;
}
export interface ComputeAmendment {
  effectiveFrom: string;
  monthlyAmount: number;
  number: number;
}
export interface ComputeDiscount {
  percent: number;
  periods: string[];
  status: 'active' | 'revoked';
}
export interface Fraction {
  num: number;
  den: number;
}
export interface MonthCalc {
  period: string;
  /** Oy hisoblanadimi (billableMonths, shartnoma oralig'i) */
  billable: boolean;
  base: number;
  factor: Fraction;
  gross: number;
  /** Jami chegirma foizi (qo'shilgan, <= 100) */
  discountPercent: number;
  discount: number;
  net: number;
}

const ONE: Fraction = { num: 1, den: 1 };
const ZERO: Fraction = { num: 0, den: 1 };
const mul = (a: Fraction, b: Fraction): Fraction => ({ num: a.num * b.num, den: a.den * b.den });

/** Oy summasi: effectiveFrom <= period bo'lgan oxirgi amendment, yo'q bo'lsa shartnoma summasi */
export function baseFor(
  contract: ComputeContract,
  amendments: ComputeAmendment[],
  period: string,
): number {
  let best: ComputeAmendment | null = null;
  for (const a of amendments) {
    if (a.effectiveFrom > period) continue;
    if (
      !best ||
      a.effectiveFrom > best.effectiveFrom ||
      (a.effectiveFrom === best.effectiveFrom && a.number > best.number)
    )
      best = a;
  }
  return best ? best.monthlyAmount : contract.monthlyAmount;
}

function modeFraction(mode: MidMonthMode, prorata: Fraction): Fraction {
  if (mode === 'full') return ONE;
  if (mode === 'half') return { num: 1, den: 2 };
  if (mode === 'none') return ZERO;
  return prorata;
}

/** Oy koeffitsienti (kasr). Kelish/ketish qoidasi: sozlamadagi midMonthRule */
export function monthFactor(
  contract: ComputeContract,
  settings: FinanceSettings,
  period: string,
): Fraction {
  const rule = settings.midMonthRule;
  const dim = daysInMonth(period);
  const arrives = periodOf(contract.startDate) === period;
  const leaves = contract.endDate !== null && periodOf(contract.endDate) === period;

  const ds = dayOf(contract.startDate);
  const de = contract.endDate ? dayOf(contract.endDate) : dim;
  const arriveProrata = arrives && ds > rule.arriveCutoffDay && rule.arriveMode === 'prorata';
  const leaveProrata = leaves && de <= rule.leaveCutoffDay && rule.leaveMode === 'prorata';

  // Ikkalasi bir oyda va ikkalasi prorata: (end - start + 1) / dim
  if (arrives && leaves && arriveProrata && leaveProrata) {
    return { num: de - ds + 1, den: dim };
  }

  let f: Fraction = ONE;
  if (arrives && ds > rule.arriveCutoffDay) {
    f = mul(f, modeFraction(rule.arriveMode, { num: dim - ds + 1, den: dim }));
  }
  if (leaves && de <= rule.leaveCutoffDay) {
    f = mul(f, modeFraction(rule.leaveMode, { num: de, den: dim }));
  }
  return f;
}

/** round(base * num / den) ni `step` ga yaxlitlaydi, yarim yuqoriga; butun (BigInt) arifmetika */
export function scaleAmount(base: number, f: Fraction, step: number): number {
  if (f.num === f.den) return base;
  if (f.num === 0) return 0;
  const num = BigInt(base) * BigInt(f.num);
  const den = BigInt(f.den) * BigInt(step);
  const units = (2n * num + den) / (2n * den);
  return Number(units * BigInt(step));
}

/** Chegirmalar QO'SHILADI (bazis punktda butun), maksimum 100%, yaxlitlash bir marta yig'indiga */
export function assemble(
  base: number,
  factor: Fraction,
  discounts: ComputeDiscount[],
  period: string,
  step: number,
  mode: 'floor' | 'round' | 'ceil',
) {
  const gross = scaleAmount(base, factor, step);
  let bp = 0;
  for (const d of discounts) {
    if (d.status === 'active' && d.periods.includes(period)) bp += Math.round(d.percent * 100);
  }
  bp = Math.min(bp, 10000);
  let discount = 0;
  if (bp > 0 && gross > 0) discount = applyPercent(gross, bp / 100, step, mode).discount;
  return { gross, discountPercent: bp / 100, discount, net: gross - discount };
}

/**
 * SOF funksiya: bitta oy uchun hisob. Hisoblanmaydigan oy (billableMonths dan tashqari, shartnoma
 * oralig'idan tashqari) uchun `billable:false` va nol summalar.
 */
export function computeMonth(
  contract: ComputeContract,
  amendments: ComputeAmendment[],
  discounts: ComputeDiscount[],
  settings: FinanceSettings,
  period: string,
): MonthCalc {
  const startPeriod = periodOf(contract.startDate);
  const endPeriod = contract.endDate ? periodOf(contract.endDate) : null;
  const inRange = period >= startPeriod && (endPeriod === null || period <= endPeriod);
  const billable = inRange && settings.billableMonths.includes(monthNo(period));
  if (!billable) {
    return {
      period,
      billable: false,
      base: 0,
      factor: ZERO,
      gross: 0,
      discountPercent: 0,
      discount: 0,
      net: 0,
    };
  }
  const base = baseFor(contract, amendments, period);
  const factor = monthFactor(contract, settings, period);
  const a = assemble(
    base,
    factor,
    discounts,
    period,
    settings.rounding.step,
    settings.rounding.mode,
  );
  return { period, billable: true, base, factor, ...a };
}

export interface ChargeSnapshot {
  period: string;
  factor: Fraction;
  roundingStep: number;
  roundingMode: 'floor' | 'round' | 'ceil';
  startDate: string | null;
  endDate: string | null;
}

/**
 * QAYTA HISOB uchun oy netto'si: o'tgan oy JORIY sozlama bilan emas, Charge snapshot'i bilan solishtiriladi.
 * base — amendment bo'yicha; koeffitsient — Charge.factor (faqat shu oy shartnoma boshlanish/tugash oyi bo'lib,
 * sana hisoblashdan keyin o'zgargan bo'lsa joriy midMonthRule bilan qayta); yaxlitlash — Charge snapshot;
 * chegirma — joriy faol chegirmalar. Charge bor oy hisoblanadigan sanaladi (billableMonths tekshirilmaydi).
 */
export function recalcMonth(
  contract: ComputeContract,
  charge: ChargeSnapshot,
  amendments: ComputeAmendment[],
  discounts: ComputeDiscount[],
  settings: FinanceSettings,
): number {
  const { period } = charge;
  const startPeriod = periodOf(contract.startDate);
  const endPeriod = contract.endDate ? periodOf(contract.endDate) : null;
  if (period < startPeriod || (endPeriod !== null && period > endPeriod)) return 0;
  const base = baseFor(contract, amendments, period);
  const datesChanged =
    (charge.startDate !== null && charge.startDate !== contract.startDate) ||
    charge.endDate !== contract.endDate;
  const edge = period === startPeriod || period === endPeriod;
  const factor = datesChanged && edge ? monthFactor(contract, settings, period) : charge.factor;
  return assemble(base, factor, discounts, period, charge.roundingStep, charge.roundingMode).net;
}

/** Sozlamadagi billableMonths bo'yicha shartnomaning hisoblanadigan oylari: from..to */
export function billablePeriodsOf(
  contract: ComputeContract,
  settings: FinanceSettings,
  periods: string[],
): string[] {
  const startPeriod = periodOf(contract.startDate);
  const endPeriod = contract.endDate ? periodOf(contract.endDate) : null;
  return periods.filter(
    (p) =>
      p >= startPeriod &&
      (endPeriod === null || p <= endPeriod) &&
      settings.billableMonths.includes(monthNo(p)),
  );
}
