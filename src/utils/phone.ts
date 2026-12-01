/**
 * O'zbekiston telefon raqamlarini yagona `+998XXXXXXXXX` ko'rinishiga keltirish.
 * Ota-ona hisobi (login) va `Student.parentPhone` mosligi shu formatga tayanadi (docs/OTA_ONA_REJA.md).
 */

export type PhoneIssue = 'empty' | 'foreign' | 'multiple' | 'invalid';

export interface PhoneParse {
  /** Normallashtirilgan raqam (`+998901234567`) yoki aniqlab bo'lmasa null */
  phone: string | null;
  issue: PhoneIssue | null;
}

/** Mobil operator kodlari (Telegram va SMS uchun). Boshqa kodlar — shahar raqami bo'lishi mumkin */
const UZ_MOBILE_CODES = new Set([
  '20',
  '33',
  '50',
  '55',
  '77',
  '88',
  '90',
  '91',
  '93',
  '94',
  '95',
  '97',
  '98',
  '99',
]);

const ok = (national: string): PhoneParse =>
  /^[1-9]\d{8}$/.test(national)
    ? { phone: `+998${national}`, issue: null }
    : { phone: null, issue: 'invalid' };

export function parseUzPhone(raw: string | null | undefined): PhoneParse {
  const s = (raw ?? '').trim();
  if (!s) return { phone: null, issue: 'empty' };

  // "90 123 45 67, 93 765 43 21" yoki "901234567 / 931234567": bir maydonda bir nechta raqam
  const groups = s
    .split(/[,;/|\n]+/)
    .map((g) => g.replace(/\D/g, ''))
    .filter((g) => g.length >= 7);
  if (groups.length > 1) return { phone: null, issue: 'multiple' };

  let digits = s.replace(/\D/g, '');
  // Ajratuvchisiz ikki raqam: "+998901234567 +998931234567", "901234567 931234567"
  if (digits.length >= 18) return { phone: null, issue: 'multiple' };
  let international = s.startsWith('+');
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
    international = true;
  }

  if (digits.length === 12 && digits.startsWith('998')) return ok(digits.slice(3));
  if (international) {
    // "+998" bilan boshlanib uzunligi noto'g'ri — chet el emas, xato yozilgan raqam
    const foreign = !digits.startsWith('998') && digits.length >= 8;
    return { phone: null, issue: foreign ? 'foreign' : 'invalid' };
  }
  if (digits.length === 9) return ok(digits);
  // Eski yozuv: "8 (90) 123-45-67"
  if (digits.length === 10 && digits.startsWith('8')) return ok(digits.slice(1));
  return { phone: null, issue: 'invalid' };
}

export const normalizeUzPhone = (raw: string | null | undefined): string | null =>
  parseUzPhone(raw).phone;

/** Normallashtirilgan raqam mobil operatorga tegishlimi */
export const isUzMobile = (phone: string): boolean =>
  /^\+998\d{9}$/.test(phone) && UZ_MOBILE_CODES.has(phone.slice(4, 6));

/** Hisobot va loglar uchun: oxirgi 2 raqamdan boshqa raqamlar yashiriladi (`+99890*****67`) */
export function maskPhoneValue(value: string): string {
  const total = value.replace(/\D/g, '').length;
  if (value.startsWith('+998') && total === 12) {
    return `+998${value.slice(4, 6)}*****${value.slice(-2)}`;
  }
  let seen = 0;
  return value.replace(/\d/g, (d) => (++seen > total - 2 ? d : '*'));
}
