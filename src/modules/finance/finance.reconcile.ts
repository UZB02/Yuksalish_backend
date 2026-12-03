import mongoose, { Types } from 'mongoose';
import { logger } from '../../core/logger';
import { LedgerEntry } from '../../models/LedgerEntry';
import { StudentBalance } from '../../models/StudentBalance';
import { auditFinance } from './finance.audit';
import { financeRuntime, systemCtx } from './finance.runtime';

export interface ReconcileResult {
  checked: number;
  fixed: number;
  skipped?: 'no_replica_set';
}

const keyOf = (schoolId: unknown, studentId: unknown) => `${String(schoolId)}:${String(studentId)}`;

/** Bitta o'quvchi: tranzaksiya (snapshot) ichida jurnal yig'indisi va keshni qayta o'qib, farq bo'lsa tuzatadi */
async function verifyAndFix(schoolId: Types.ObjectId, studentId: Types.ObjectId): Promise<boolean> {
  const outcome = await mongoose.connection.transaction(async (session) => {
    const agg = await LedgerEntry.aggregate<{ sum: number; last: Types.ObjectId }>([
      { $match: { schoolId, studentId } },
      { $sort: { createdAt: 1, _id: 1 } },
      { $group: { _id: null, sum: { $sum: '$amount' }, last: { $last: '$_id' } } },
    ]).session(session);
    const sum = agg[0]?.sum ?? 0;
    const bal = await StudentBalance.findOne({ schoolId, studentId }).session(session);
    if (bal && bal.balance === sum) return null;
    if (!bal && sum === 0) return null;
    await StudentBalance.updateOne(
      { schoolId, studentId },
      { $set: { balance: sum, lastEntryId: agg[0]?.last ?? null } },
      { upsert: true, session },
    );
    return { before: bal?.balance ?? null, after: sum };
  });
  if (!outcome) return false;
  logger.error(
    { schoolId: String(schoolId), studentId: String(studentId), ...outcome },
    'Moliya qoldiq keshi jurnalga mos emas: tuzatildi',
  );
  await auditFinance(
    systemCtx(String(schoolId)),
    'finance.reconcile_mismatch',
    'student_balance',
    String(studentId),
    { balance: outcome.before },
    { balance: outcome.after },
  );
  return true;
}

/**
 * Kechki sverka: har o'quvchi uchun sum(LedgerEntry.amount) va StudentBalance.balance. Farq topilsa keshni
 * jurnalga moslab tuzatadi, logger.error va audit `finance.reconcile_mismatch` yozadi.
 */
export async function runFinanceReconcile(): Promise<ReconcileResult> {
  if (!(await financeRuntime.hasReplicaSet())) {
    logger.warn('Moliya sverkasi o‘tkazib yuborildi: MongoDB replica set yo‘q');
    return { checked: 0, fixed: 0, skipped: 'no_replica_set' };
  }
  const cached = new Map<string, number>();
  for await (const b of StudentBalance.find()
    .select('schoolId studentId balance')
    .lean()
    .cursor()) {
    cached.set(keyOf(b.schoolId, b.studentId), b.balance);
  }

  let checked = 0;
  let fixed = 0;
  const seen = new Set<string>();
  const sums = LedgerEntry.aggregate<{
    _id: { s: Types.ObjectId; st: Types.ObjectId };
    sum: number;
  }>([
    { $group: { _id: { s: '$schoolId', st: '$studentId' }, sum: { $sum: '$amount' } } },
  ]).cursor();

  for await (const g of sums) {
    const key = keyOf(g._id.s, g._id.st);
    seen.add(key);
    checked++;
    if (cached.get(key) !== g.sum && (await verifyAndFix(g._id.s, g._id.st))) fixed++;
  }
  // Jurnalsiz, lekin kesh yozuvi bor o'quvchilar (kutilgan qoldiq 0)
  for (const [key, balance] of cached) {
    if (seen.has(key)) continue;
    checked++;
    if (balance === 0) continue;
    const [s, st] = key.split(':') as [string, string];
    if (await verifyAndFix(new Types.ObjectId(s), new Types.ObjectId(st))) fixed++;
  }
  return { checked, fixed };
}
