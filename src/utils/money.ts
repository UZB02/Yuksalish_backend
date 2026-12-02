import { z } from 'zod';
import { AppError } from '../core/errors';

/**
 * Pul yordamchilari. Qoida: pul = BUTUN SO'M (Number), float hech qayerda yo'q.
 * Payme tiyinda (x100), Click so'mda kasr satr bilan ("500000.00") yuboradi: shu yerda qat'iy tekshiriladi.
 */

/** Bitta summa uchun yuqori chegara (1 trillion so'm): Number xavfsiz butun oralig'ida katta zaxira bilan */
export const MAX_SOM = 1e12;

const bad = (message: string) => AppError.validation(message);

/** 0 <= n <= 1e12, butun */
export function assertSom(n: number, label = 'Summa'): number {
  if (typeof n !== 'number' || !Number.isSafeInteger(n))
    throw bad(`${label} butun son bo'lishi kerak`);
  if (n < 0) throw bad(`${label} manfiy bo'lmasligi kerak`);
  if (n > MAX_SOM) throw bad(`${label} juda katta`);
  return n;
}

/** -1e12 <= n <= 1e12, butun (jurnal yozuvlari: storno manfiy) */
export function assertSignedSom(n: number, label = 'Summa'): number {
  if (typeof n !== 'number' || !Number.isSafeInteger(n))
    throw bad(`${label} butun son bo'lishi kerak`);
  if (Math.abs(n) > MAX_SOM) throw bad(`${label} juda katta`);
  return n;
}

/** zod: butun, manfiy emas, <= 1e12 */
export const somSchema = z.number().int().nonnegative().max(MAX_SOM);

const SOM_RE = /^(0|[1-9]\d*)(\.0{1,2})?$/;

/**
 * Qat'iy so'm o'qish. Faqat raqamlar va ixtiyoriy ".0"/".00" ("500000.00").
 * Rad etiladi: "500000.5", "1e5", "-1", "", " ", "1 000", "+5", "007", NaN, Infinity, kasrli son, MAX_SAFE_INTEGER dan katta.
 */
export function parseSom(input: string | number): number {
  if (typeof input === 'number') {
    if (!Number.isSafeInteger(input) || input < 0) throw bad("Summa noto'g'ri");
    return assertSom(input);
  }
  if (typeof input !== 'string' || !SOM_RE.test(input)) throw bad("Summa noto'g'ri");
  const intPart = input.split('.')[0]!;
  const n = Number(intPart);
  if (!Number.isSafeInteger(n)) throw bad('Summa juda katta');
  return assertSom(n);
}

/** Tiyin -> so'm. 100 ga bo'linmasa xato (Payme tiyinda yuboradi) */
export function fromTiyin(tiyin: number): number {
  if (!Number.isSafeInteger(tiyin) || tiyin < 0) throw bad("Tiyin summasi noto'g'ri");
  if (tiyin % 100 !== 0) throw bad("Tiyin summasi 100 ga bo'linmaydi");
  return tiyin / 100;
}

/** So'm -> tiyin */
export function toTiyin(som: number): number {
  return assertSom(som) * 100;
}

export type RoundMode = 'floor' | 'round' | 'ceil';

/**
 * Foizli chegirma, faqat butun arifmetika (BigInt oraliq hisob: 1e12 x 1e4 Number xavfsiz oralig'idan oshadi).
 * pct: 0..100, ko'pi bilan 2 ta kasr raqam (12.5, 33.33); ichkarida bazis punkt (pct x 100).
 * discount `step` (standart 100 so'm) ga yaxlitlanadi (mode), 0..gross oralig'ida; net = gross - discount.
 * pct = 100 bo'lsa chegirma to'liq (discount = gross): 100% stipendiyadan 99 so'm qarz qolmasin.
 */
export function applyPercent(
  gross: number,
  pct: number,
  step = 100,
  mode: RoundMode = 'floor',
): { gross: number; discount: number; net: number } {
  assertSom(gross);
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100) {
    throw bad("Foiz 0 dan 100 gacha bo'lishi kerak");
  }
  const bp = Math.round(pct * 100);
  if (Math.abs(pct * 100 - bp) > 1e-6)
    throw bad("Foizda ko'pi bilan 2 ta kasr raqam bo'lishi mumkin");
  if (!Number.isSafeInteger(step) || step < 1) throw bad("Yaxlitlash qadami noto'g'ri");
  if (mode !== 'floor' && mode !== 'round' && mode !== 'ceil')
    throw bad("Yaxlitlash rejimi noto'g'ri");

  let discount: number;
  if (bp === 10000) {
    discount = gross;
  } else {
    const num = BigInt(gross) * BigInt(bp);
    const den = 10000n * BigInt(step);
    let units: bigint;
    if (mode === 'floor') units = num / den;
    else if (mode === 'ceil') units = (num + den - 1n) / den;
    else units = (2n * num + den) / (2n * den);
    discount = Number(units * BigInt(step));
    if (discount > gross) discount = gross;
  }
  return { gross, discount, net: gross - discount };
}

/** 1250000 -> "1 250 000" (oddiy bo'shliq), manfiy: "-1 250 000" */
export function formatSom(n: number): string {
  assertSignedSom(n);
  const s = String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return n < 0 ? `-${s}` : s;
}
