import { constants } from 'fs';
import { lstat, readdir } from 'fs/promises';
import path from 'path';
import { env } from '../../config/env';

/** backup.sh nomi: yuksalish_YYYY-MM-DD_HHMM.archive.gz (.tmp va boshqalar e'tiborsiz) */
export const BACKUP_NAME_RE = /^yuksalish_\d{4}-\d{2}-\d{2}_\d{4}\.archive\.gz$/;

export interface BackupFile {
  name: string;
  path: string;
  size: number;
  mtime: Date;
}

export const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

/**
 * Eng yangi zaxira fayli (nomdagi vaqt bo'yicha; mtime emas). Faqat oddiy fayl: symlink va papkalar o'tkazib yuboriladi.
 * Papka yo'q/o'qib bo'lmasa null.
 */
export async function findLatestBackup(
  dir: string = env.BACKUP_DIR_RO,
): Promise<BackupFile | null> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  const sorted = names
    .filter((n) => BACKUP_NAME_RE.test(n))
    .sort()
    .reverse();
  for (const name of sorted) {
    const full = path.join(dir, name);
    try {
      const st = await lstat(full);
      if (st.isFile() && !st.isSymbolicLink() && st.size > 0) {
        return { name, path: full, size: st.size, mtime: st.mtime };
      }
    } catch {
      // o'qib bo'lmadi: keyingisi
    }
  }
  return null;
}
