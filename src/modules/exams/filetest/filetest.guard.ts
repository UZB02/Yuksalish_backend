import { Types } from 'mongoose';
import { AppError } from '../../../core/errors';
import { ExamFile } from '../../../models/ExamFile';
import type { ExamSessionDoc } from '../../../models/ExamSession';
import {
  blockHasFile,
  groupContentOf,
  groupFileTestOf,
  normalizeBlocks,
  type NBlock,
} from '../blocks/blocks.core';
import { validateFileTest } from './filetest.core';

const oid = (s: string) => new Types.ObjectId(s);

/**
 * Fayllar shu imtihonning shu blokiga tegishli yozuvlar ekanini tekshiradi (boshqa maktab/imtihon/blok fayli mumkin emas).
 * `groupId`: guruhli blokda fayl aynan shu guruhniki bo'lishi shart (boshqa guruh faylini o'z kalitiga bog'lab bo'lmaydi);
 * guruhsiz blokda guruhli fayl ham, aksincha ham qabul qilinmaydi.
 */
export async function assertFilesExist(
  schoolId: string,
  sessionId: string,
  blockId: string,
  ids: string[],
  groupId: string | null = null,
) {
  const uniq = [...new Set(ids)];
  if (!uniq.length) return;
  const n = await ExamFile.countDocuments({
    schoolId,
    sessionId,
    blockId,
    groupId: groupId ?? null,
    _id: { $in: uniq.map(oid) },
  });
  if (n !== uniq.length) {
    throw AppError.validation('Fayl topilmadi', [
      { path: 'fileTest', message: 'Ba‘zi fayllar topilmadi: qayta yuklang' },
    ]);
  }
}

/**
 * Rejalashtirish/"tayyor" uchun to'liq tekshiruv (faqat faol rejim `file`): har variantda kalit (ekranda: fayl ham),
 * savollar va ballar teng; ekranda fayllar diskda bo'lishi (muddati o'tmagan) shart.
 */
export async function assertFileBlockReady(schoolId: string, sessionId: string, b: NBlock) {
  // Faqat fayl usulidagi guruhlar/blok tekshiriladi (bank guruhi uchun fayl talab qilinmaydi)
  if (!blockHasFile(b)) return;
  if (b.groupsEnabled) return assertGroupedFileBlockReady(schoolId, sessionId, b);
  const issues = validateFileTest(b.fileTest, true);
  if (issues.length) {
    throw AppError.validation(
      `${b.title || 'Fan'}: fayl testi to'liq emas`,
      issues.map((i) => ({ path: 'fileTest', message: `${b.title || 'Fan'}: ${i.message}` })),
    );
  }
  if (b.fileTest!.delivery !== 'screen') return;
  const ids = b.fileTest!.variants.flatMap((v) => v.files);
  await assertFilesExist(schoolId, sessionId, b.blockId, ids);
  const notReady = await ExamFile.countDocuments({
    _id: { $in: ids.map(oid) },
    state: { $ne: 'ready' },
  });
  if (notReady) {
    throw AppError.validation(`${b.title || 'Fan'}: test fayli muddati tugagan`, [
      {
        path: 'fileTest',
        message: `${b.title || 'Fan'}: test fayli muddati tugagan yoki yuklanmagan: faylni qayta yuklang`,
      },
    ]);
  }
}

/**
 * Guruhli fayl bloki: HAR guruh to'liq (strict) tekshiriladi, xato guruh nomi bilan. Ekranda har guruh fayllari
 * shu guruhniki va diskda (muddati o'tmagan) bo'lishi shart. Guruhlar orasidagi tenglik: assertBlockGroups.
 */
async function assertGroupedFileBlockReady(schoolId: string, sessionId: string, b: NBlock) {
  const label = b.title || 'Fan';
  if (!b.groups.length) {
    throw AppError.validation(`${label}: guruhlar yaratilmagan`, [
      { path: 'fileTest', message: `${label}: guruhlar yaratilmagan` },
    ]);
  }
  const all: { path: string; message: string }[] = [];
  const fileGroups = b.groups.filter((g) => groupContentOf(b, g) === 'file');
  for (const g of fileGroups) {
    for (const i of validateFileTest(groupFileTestOf(b, g), true)) {
      all.push({ path: 'fileTest', message: `${label}: «${g.name}» guruhi: ${i.message}` });
    }
  }
  if (all.length) throw AppError.validation(`${label}: fayl testi to'liq emas`, all);
  if ((b.fileTest?.delivery ?? 'screen') !== 'screen') return;
  for (const g of fileGroups) {
    const ids = g.fileTest!.variants.flatMap((v) => v.files);
    await assertFilesExist(schoolId, sessionId, b.blockId, ids, g.groupId);
    const notReady = await ExamFile.countDocuments({
      _id: { $in: ids.map(oid) },
      state: { $ne: 'ready' },
    });
    if (notReady) {
      throw AppError.validation(`${label}: test fayli muddati tugagan`, [
        {
          path: 'fileTest',
          message: `${label}: «${g.name}» guruhi test fayli muddati tugagan yoki yuklanmagan: faylni qayta yuklang`,
        },
      ]);
    }
  }
}

/** Sessiyadagi barcha fayl bloklarini tekshiradi (rejalashtirishdan oldin) */
export async function assertFileBlocksReady(schoolId: string, s: ExamSessionDoc) {
  for (const b of normalizeBlocks(s)) await assertFileBlockReady(schoolId, String(s._id), b);
}

/** Faol fayl+ekran bloklaridagi muddati tugagan fayllar (qayta ochishdan oldin tekshiriladi) */
export async function expiredFilesOf(s: ExamSessionDoc): Promise<string[]> {
  const ids: string[] = [];
  for (const b of normalizeBlocks(s)) {
    if (blockHasFile(b) && b.fileTest?.delivery === 'screen') {
      if (b.groupsEnabled) {
        for (const g of b.groups.filter((x) => groupContentOf(b, x) === 'file'))
          ids.push(...(g.fileTest?.variants ?? []).flatMap((v) => v.files));
      } else {
        ids.push(...b.fileTest.variants.flatMap((v) => v.files));
      }
    }
  }
  if (!ids.length) return [];
  const bad = await ExamFile.find({ _id: { $in: ids.map(oid) }, state: { $ne: 'ready' } })
    .select('_id')
    .lean();
  return bad.map((x) => String(x._id));
}
