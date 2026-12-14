import crypto from 'crypto';

/**
 * Onlayn to'lov hisob raqami (F5, docs/F5_PAYME_REJA.md 4-bo'lim): 8 raqam = 7 tasodifiy + Luhn nazorat raqami.
 * Birinchi raqam 0 emas (Payme/bank interfeyslari boshlang'ich nolni tashlab yubormasligi uchun).
 * Luhn bitta raqam xatosini va qo'shni raqamlar almashishini (ko'pchiligini) ushlaydi.
 */
export const ACCOUNT_NO_RE = /^[1-9]\d{7}$/;

/** Raqamlar qatori uchun Luhn nazorat raqami (payload oxiriga qo'shiladi) */
export function luhnCheckDigit(payload: string): number {
  if (!/^\d+$/.test(payload)) throw new Error('Luhn: faqat raqamlar');
  let sum = 0;
  // o'ngdan: nazorat raqami qo'shilgach payloadning eng o'ng raqami juft o'rinda bo'ladi -> ikkilanadi
  for (let i = 0; i < payload.length; i++) {
    let d = payload.charCodeAt(payload.length - 1 - i) - 48;
    if (i % 2 === 0) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return (10 - (sum % 10)) % 10;
}

/** To'liq raqam (nazorat raqami bilan) Luhn bo'yicha to'g'rimi */
export function luhnValid(full: string): boolean {
  if (!/^\d{2,}$/.test(full)) return false;
  return luhnCheckDigit(full.slice(0, -1)) === Number(full[full.length - 1]);
}

/** Hisob raqami formati va Luhn tekshiruvi (webhook kiruvchi qiymati uchun ham) */
export function isValidAccountNo(v: unknown): v is string {
  return typeof v === 'string' && ACCOUNT_NO_RE.test(v) && luhnValid(v);
}

/** Yangi tasodifiy hisob raqami (unikallik bazadagi unique indeks + qayta urinish bilan ta'minlanadi) */
export function generateAccountNo(): string {
  const payload = String(crypto.randomInt(1_000_000, 10_000_000)); // 7 raqam, birinchisi 1..9
  return payload + String(luhnCheckDigit(payload));
}

/** Testlarda to'qnashuvni simulyatsiya qilish uchun almashtiriladigan manba */
export const accountNoSource = { next: generateAccountNo };
