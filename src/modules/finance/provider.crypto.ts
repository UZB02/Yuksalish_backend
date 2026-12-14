import crypto from 'crypto';
import { env } from '../../config/env';

/**
 * To'lov provayderi (Payme, keyin Click) maxfiy kalitlari shifri (F5, docs/F5_PAYME_REJA.md 4-bo'lim).
 * telegram.crypto / pii.crypto bilan bir xil sxema (AES-256-GCM + HKDF-SHA256, manba JWT_ACCESS_SECRET),
 * LEKIN o'z SALT/INFO si: kalitlar bir-birini ochmaydi. `.env` yo'qolsa kalitlar qayta kiritiladi va qayta
 * tasdiqlanadi (M6 da qabul qilingan). Ochiq kalit hech qachon log/audit/API javobiga chiqmaydi.
 */
const SALT = Buffer.from('yuksalish/provider-secrets/v1/salt');
export const PROVIDER_INFO = 'provider-secrets/v1';
const IV_LEN = 12;
const TAG_LEN = 16;

export function deriveProviderKey(
  secret: string = env.JWT_ACCESS_SECRET,
  info: string = PROVIDER_INFO,
): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', secret, SALT, Buffer.from(info), 32));
}

/**
 * base64(iv + tag + ciphertext). `info` faqat testlar uchun (kalitlar ajralishini tekshirish).
 * `aad` — qo'shimcha autentifikatsiya ma'lumoti: F5.2 da `${schoolId}|payme|keyEnc` kabi beriladi, shunda
 * shifr boshqa maktab/maydonga ko'chirilsa ochilmaydi. Ochishda AYNAN shu aad berilishi shart.
 */
export function encryptProviderSecret(
  plain: string,
  secret?: string,
  info?: string,
  aad?: string,
): string {
  if (typeof plain !== 'string' || !plain) throw new Error("Shifrlanadigan qiymat bo'sh");
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveProviderKey(secret, info), iv);
  if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

/** Kalit noto'g'ri, boshqa info bilan shifrlangan yoki ma'lumot buzilgan bo'lsa XATO tashlaydi */
export function decryptProviderSecret(
  enc: string,
  secret?: string,
  info?: string,
  aad?: string,
): string {
  const buf = Buffer.from(enc, 'base64');
  if (buf.length <= IV_LEN + TAG_LEN) throw new Error('Shifrlangan qiymat formati noto‘g‘ri');
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    deriveProviderKey(secret, info),
    buf.subarray(0, IV_LEN),
  );
  decipher.setAuthTag(buf.subarray(IV_LEN, IV_LEN + TAG_LEN));
  if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'));
  return Buffer.concat([
    decipher.update(buf.subarray(IV_LEN + TAG_LEN)),
    decipher.final(),
  ]).toString('utf8');
}

/** Kalitning oxirgi 4 belgisi (UI da ko'rsatish uchun yagona ochiq qism) */
export const last4Of = (plain: string): string => plain.slice(-4);
