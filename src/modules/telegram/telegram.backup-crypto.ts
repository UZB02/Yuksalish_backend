import crypto from 'crypto';
import { createWriteStream } from 'fs';
import { open } from 'fs/promises';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { OPEN_FLAGS } from './telegram.backup-files';

/**
 * Qabul qilinadigan ochiq kalitlar (ikkalasi `age -d -i key.txt` bilan ochiladi):
 * - X25519 `age1...` (bech32: 4 + 58 belgi; `age-keygen -pq=false`);
 * - post-kvant gibrid ML-KEM-768 + X25519 `age1pq1...` (~1960 belgi; age >= 1.3 da `age-keygen` standarti).
 * Tag/plugin turlari qabul qilinmaydi.
 */
export const AGE_RECIPIENT_RE = /^age1(?:[02-9ac-hj-np-z]{58}|pq1[02-9ac-hj-np-z]{1500,2500})$/;
/** zod chegarasi (gibrid kalit uchun) */
export const AGE_RECIPIENT_MAX = 2600;

// age-encryption faqat ESM: CJS loyihadan dinamik import bilan chaqiriladi
const loadAge = () => import('age-encryption');

/** Format + kutubxona bilan tekshiradi (bech32 nazorat yig'indisi ham): kichik matnni shifrlab ko'radi */
export async function isValidAgeRecipient(key: string): Promise<boolean> {
  if (!AGE_RECIPIENT_RE.test(key)) return false;
  try {
    const { Encrypter } = await loadAge();
    const e = new Encrypter();
    e.addRecipient(key);
    await e.encrypt('x');
    return true;
  } catch {
    return false;
  }
}

/** Fayl -> age (oqim) -> dest. Butun fayl xotiraga yuklanmaydi. Shifrlangan baytlar sha256 va hajmi qaytariladi */
export async function encryptFileToAge(
  src: string,
  dest: string,
  recipient: string,
): Promise<{ size: number; sha256: string }> {
  const { Encrypter } = await loadAge();
  const e = new Encrypter();
  e.addRecipient(recipient);
  // O_NOFOLLOW: tekshiruvdan keyin symlink bilan almashtirilgan bo'lsa ochilmaydi
  const fh = await open(src, OPEN_FLAGS);
  const input = Readable.toWeb(fh.createReadStream()) as unknown as ReadableStream<Uint8Array>;
  let encrypted;
  try {
    encrypted = await e.encrypt(input);
  } catch (err) {
    await fh.close().catch(() => undefined);
    throw err;
  }
  const hash = crypto.createHash('sha256');
  let size = 0;
  await pipeline(
    Readable.fromWeb(encrypted as unknown as import('stream/web').ReadableStream<Uint8Array>),
    async function* (source: AsyncIterable<Uint8Array>) {
      for await (const chunk of source) {
        hash.update(chunk);
        size += chunk.length;
        yield chunk;
      }
    },
    createWriteStream(dest, { mode: 0o600 }),
  );
  return { size, sha256: hash.digest('hex') };
}

export const PART_BYTES = 45 * 1024 * 1024;

export interface PartPlan {
  /** `.age` yoki `.age.partNN` */
  name: string;
  start: number;
  /** Inklyuziv */
  end: number;
}

/** Shifrlangan faylni qismlarga bo'lish: size <= partBytes bo'lsa bitta `.age`, aks holda `.age.part01..NN` */
export function planParts(
  baseName: string,
  size: number,
  partBytes: number = PART_BYTES,
): PartPlan[] {
  if (size <= partBytes) return [{ name: `${baseName}.age`, start: 0, end: Math.max(size - 1, 0) }];
  const n = Math.ceil(size / partBytes);
  const pad = Math.max(2, String(n).length);
  return Array.from({ length: n }, (_, i) => ({
    name: `${baseName}.age.part${String(i + 1).padStart(pad, '0')}`,
    start: i * partBytes,
    end: Math.min((i + 1) * partBytes, size) - 1,
  }));
}
