import { AppError } from '../../core/errors';
import { buildMeta, skipOf } from '../../core/pagination';
import { LedgerEntry } from '../../models/LedgerEntry';
import { Student } from '../../models/Student';
import { StudentBalance } from '../../models/StudentBalance';
import { isId } from '../../utils/helpers';

async function assertStudent(schoolId: string, studentId: string) {
  if (!isId(studentId)) throw AppError.notFound("O'quvchi topilmadi");
  if (!(await Student.exists({ _id: studentId, schoolId })))
    throw AppError.notFound("O'quvchi topilmadi");
}

export const financeReadService = {
  /** Qoldiq: musbat = qarz, manfiy = avans. Jurnal bo'lmasa 0 */
  async balance(schoolId: string, studentId: string) {
    await assertStudent(schoolId, studentId);
    const b = await StudentBalance.findOne({ schoolId, studentId });
    return {
      studentId,
      balance: b?.balance ?? 0,
      lastEntryId: b?.lastEntryId ? String(b.lastEntryId) : null,
      updatedAt: b?.updatedAt ?? null,
    };
  },

  async ledger(schoolId: string, studentId: string, q: { page: number; limit: number }) {
    await assertStudent(schoolId, studentId);
    const filter = { schoolId, studentId };
    const [items, total] = await Promise.all([
      LedgerEntry.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skipOf(q.page, q.limit))
        .limit(q.limit),
      LedgerEntry.countDocuments(filter),
    ]);
    return { items, meta: buildMeta(q.page, q.limit, total) };
  },
};
