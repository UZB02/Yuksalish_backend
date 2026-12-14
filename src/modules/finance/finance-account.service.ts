import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { FinanceAccount, type IFinanceAccount } from '../../models/FinanceAccount';
import { Student } from '../../models/Student';
import { isDuplicateKeyError, isId } from '../../utils/helpers';
import { accountNoSource } from './account-no';

/** accountNo to'qnashuvida qayta urinishlar soni (9 mln maydonda amalda 1-2 yetadi) */
const MAX_ATTEMPTS = 10;

export type FinanceAccountLean = Pick<IFinanceAccount, 'schoolId' | 'studentId' | 'accountNo'> & {
  _id: Types.ObjectId;
};

const findOwn = (schoolId: string, studentId: string) =>
  FinanceAccount.findOne({ schoolId, studentId })
    .select('schoolId studentId accountNo')
    .lean<FinanceAccountLean>();

/**
 * O'quvchining hisob raqamini qaytaradi, yo'q bo'lsa yaratadi (lazy). IDEMPOTENT va poygaga chidamli:
 * parallel chaqiriqlarda `{schoolId, studentId}` unique indeksi bittasini o'tkazadi, qolganlari mavjudini o'qiydi;
 * `accountNo` to'qnashsa yangi raqam bilan qayta urinadi. O'quvchi aynan shu maktabniki bo'lishi shart (aks holda 404).
 */
export async function ensureFinanceAccount(
  schoolId: string,
  studentId: string,
): Promise<FinanceAccountLean> {
  if (!isId(studentId) || !isId(schoolId)) throw AppError.notFound("O'quvchi topilmadi");
  const existing = await findOwn(schoolId, studentId);
  if (existing) return existing;
  if (!(await Student.exists({ _id: studentId, schoolId })))
    throw AppError.notFound("O'quvchi topilmadi");

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      const doc = await FinanceAccount.create({
        schoolId,
        studentId,
        accountNo: accountNoSource.next(),
      });
      return {
        _id: doc._id,
        schoolId: doc.schoolId,
        studentId: doc.studentId,
        accountNo: doc.accountNo,
      };
    } catch (e) {
      if (!isDuplicateKeyError(e)) throw e;
      // parallel chaqiriq shu o'quvchiga allaqachon yaratgan bo'lsa — o'shani qaytaramiz
      const raced = await findOwn(schoolId, studentId);
      if (raced) return raced;
      // aks holda accountNo to'qnashdi -> yangi raqam bilan qayta
    }
  }
  throw new Error('Hisob raqami yaratilmadi: unikal raqam topilmadi (qayta urinishlar tugadi)');
}

/**
 * Mavjud o'quvchilarga hisob raqami berish (bir martalik skript uchun). Idempotent: qayta ishga tushirish xavfsiz.
 * `schoolIds` berilmasa barcha maktablar. Qaytaradi: tekshirilgan va yangi yaratilganlar soni.
 */
export async function backfillFinanceAccounts(
  opts: { schoolIds?: string[]; dryRun?: boolean } = {},
): Promise<{ scanned: number; created: number }> {
  const filter: Record<string, unknown> = {};
  if (opts.schoolIds) filter.schoolId = { $in: opts.schoolIds.map((s) => new Types.ObjectId(s)) };
  let scanned = 0;
  let created = 0;
  const cursor = Student.find(filter).select('_id schoolId').lean().cursor();
  for await (const s of cursor) {
    scanned++;
    const has = await FinanceAccount.exists({ schoolId: s.schoolId, studentId: s._id });
    if (has) continue;
    if (!opts.dryRun) await ensureFinanceAccount(String(s.schoolId), String(s._id));
    created++;
  }
  return { scanned, created };
}
