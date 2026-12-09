import crypto from 'crypto';
import { env } from '../../config/env';

/**
 * Shaxsiy hujjat (PINFL, pasport) shifri. telegram.crypto bilan bir xil sxema (AES-256-GCM + HKDF), LEKIN
 * boshqa SALT/INFO: bir manba maxfiy so'zdan alohida kalit olinadi (kalitlar bir-birini ochmaydi).
 * Ogohlantirish: kalit manbai JWT_ACCESS_SECRET; uni almashtirsangiz saqlangan hujjatlar o'qilmaydi.
 */
const SALT = Buffer.from('yuksalish/pii/v1/salt');
const INFO = Buffer.from('yuksalish/pii/v1');
const IV_LEN = 12;
const TAG_LEN = 16;

export function derivePiiKey(secret: string = env.JWT_ACCESS_SECRET): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', secret, SALT, INFO, 32));
}

/** base64(iv + tag + ciphertext) */
export function encryptPii(plain: string, secret?: string): string {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', derivePiiKey(secret), iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

/** Kalit noto'g'ri yoki ma'lumot buzilgan bo'lsa xato tashlaydi */
export function decryptPii(enc: string, secret?: string): string {
  const buf = Buffer.from(enc, 'base64');
  if (buf.length <= IV_LEN + TAG_LEN) throw new Error('Shifrlangan qiymat formati noto‘g‘ri');
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    derivePiiKey(secret),
    buf.subarray(0, IV_LEN),
  );
  decipher.setAuthTag(buf.subarray(IV_LEN, IV_LEN + TAG_LEN));
  return Buffer.concat([
    decipher.update(buf.subarray(IV_LEN + TAG_LEN)),
    decipher.final(),
  ]).toString('utf8');
}

/** PINFL: aynan 14 raqam */
export const PINFL_RE = /^\d{14}$/;
/** Pasport: 2 katta lotin harfi + 7 raqam (masalan AA1234567) */
export const PASSPORT_RE = /^[A-Z]{2}\d{7}$/;

/** `12345678901234` -> `****1234` */
export const maskPinfl = (v: string): string => `****${v.slice(-4)}`;
/** `AA1234567` -> `AA*****67` */
export const maskPassport = (v: string): string => `${v.slice(0, 2)}*****${v.slice(-2)}`;

/** Shifrlangan qiymatdan maska (o'qib bo'lmasa null: ro'yxat/DTO hech qachon yiqilmasin) */
export function maskedOf(
  enc: string | null | undefined,
  kind: 'pinfl' | 'passport',
): string | null {
  if (!enc) return null;
  try {
    const v = decryptPii(enc);
    return kind === 'pinfl' ? maskPinfl(v) : maskPassport(v);
  } catch {
    return null;
  }
}
