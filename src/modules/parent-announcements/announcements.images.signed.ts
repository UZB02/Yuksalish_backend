import crypto from 'crypto';
import { env } from '../../config/env';

/**
 * Ota-ona rasm URL imzosi. `<img>` tegi Authorization sarlavhasini yubormaydi, shuning uchun URL qisqa muddatli
 * (10 daqiqa) HMAC imzo bilan beriladi. Kalit: HMAC-SHA256(JWT_ACCESS_SECRET, 'parent-ann-image-v1') (sir o'zgarmaydi,
 * ota-ona access tokeni kaliti bilan aralashmaydi). Imzolanadigan maydonlar: parentId, annId, imageId, v, exp.
 * `sig` = `<parentId>.<hmac hex>`: parentId imzodan olinadi, lekin imzo tekshirilgach ham izolyatsiya qoidasi
 * (`findVisible`) HAR so'rovda qayta tekshiriladi.
 */
export const IMAGE_URL_TTL_SEC = 600;
export type ImageVariant = 'full' | 'thumb';

const key = crypto
  .createHmac('sha256', env.JWT_ACCESS_SECRET)
  .update('parent-ann-image-v1')
  .digest();

const mac = (parentId: string, annId: string, imageId: string, v: string, exp: number) =>
  crypto
    .createHmac('sha256', key)
    .update([parentId, annId, imageId, v, String(exp)].join('|'))
    .digest('hex');

export function signedImageUrl(
  parentId: string,
  annId: string,
  imageId: string,
  v: ImageVariant,
  now: Date,
): string {
  const exp = Math.floor(now.getTime() / 1000) + IMAGE_URL_TTL_SEC;
  const sig = `${parentId}.${mac(parentId, annId, imageId, v, exp)}`;
  return `/api/v1/parent/announcements/${annId}/images/${imageId}?v=${v}&exp=${exp}&sig=${sig}`;
}

const SIG_RE = /^([0-9a-f]{24})\.([0-9a-f]{64})$/;

/** To'g'ri va muddati o'tmagan imzo bo'lsa parentId, aks holda null */
export function verifyImageSig(
  q: { v?: unknown; exp?: unknown; sig?: unknown },
  annId: string,
  imageId: string,
  now: Date,
): { parentId: string; v: ImageVariant } | null {
  const { v, exp, sig } = q;
  if (v !== 'full' && v !== 'thumb') return null;
  if (typeof exp !== 'string' || !/^\d{1,12}$/.test(exp)) return null;
  if (typeof sig !== 'string') return null;
  const m = SIG_RE.exec(sig);
  if (!m) return null;
  const expN = Number(exp);
  if (expN * 1000 <= now.getTime()) return null;
  const expected = Buffer.from(mac(m[1] as string, annId, imageId, v, expN), 'hex');
  const given = Buffer.from(m[2] as string, 'hex');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  return { parentId: m[1] as string, v };
}
