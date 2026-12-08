import mongoose from 'mongoose';
import { AppError } from '../../core/errors';
import { LedgerEntry, type LedgerEntryDoc } from '../../models/LedgerEntry';
import { Student } from '../../models/Student';
import { StudentBalance } from '../../models/StudentBalance';
import { isDuplicateKeyError, isId } from '../../utils/helpers';
import { auditFinance } from './finance.audit';
import { getFinanceSettings } from './finance.config';
import { isSuperadminCtx, type FinanceCtx } from './finance.runtime';
import { isBalanceRace, ledgerService } from './ledger.service';

export interface OpeningInput {
  kind: 'debt' | 'advance';
  amount: number;
  note?: string | null;
  idempotencyKey: string;
}

export const openingKey = (studentId: string, v: number) => `opening:${studentId}:v${v}`;

/** Chegaradan katta opening yozish/storno faqat superadmin */
export function assertOpeningAllowed(
  ctx: FinanceCtx,
  abs: number,
  threshold: number,
  what: string,
): void {
  if (abs > threshold && !isSuperadminCtx(ctx))
    throw AppError.forbidden(
      `Chegaradan (${threshold} so'm) katta boshlang'ich qoldiq ${what} faqat superadmin tomonidan bajariladi`,
    );
}

/** O'quvchining storno qilingan opening yozuvlari soni + 1 (keyingi versiya) */
export async function nextOpeningVersions(
  schoolId: string,
  studentIds: string[],
  session: mongoose.ClientSession,
): Promise<Map<string, number>> {
  const rows = await LedgerEntry.aggregate<{ _id: mongoose.Types.ObjectId; n: number }>([
    {
      $match: {
        schoolId: new mongoose.Types.ObjectId(schoolId),
        studentId: { $in: studentIds.map((i) => new mongoose.Types.ObjectId(i)) },
        type: 'opening_balance',
        reversedById: { $ne: null },
      },
    },
    { $group: { _id: '$studentId', n: { $sum: 1 } } },
  ]).session(session);
  const m = new Map<string, number>(studentIds.map((i) => [i, 1]));
  for (const r of rows) m.set(String(r._id), r.n + 1);
  return m;
}

export const openingService = {
  async create(
    ctx: FinanceCtx,
    studentId: string,
    input: OpeningInput,
  ): Promise<{ entry: LedgerEntryDoc; balance: number; idempotent: boolean }> {
    if (!isId(studentId)) throw AppError.notFound("O'quvchi topilmadi");
    const signed = input.kind === 'debt' ? input.amount : -input.amount;
    const note = input.note ? input.note : null;
    const same = (e: LedgerEntryDoc) =>
      String(e.studentId) === studentId && e.amount === signed && (e.note ?? null) === note;

    const balanceOf = async (id: string) =>
      (await StudentBalance.findOne({ schoolId: ctx.schoolId, studentId: id }).lean())?.balance ??
      0;
    const replay = async () => {
      const prior = await LedgerEntry.findOne({
        schoolId: ctx.schoolId,
        type: 'opening_balance',
        requestKey: input.idempotencyKey,
      });
      if (!prior) return null;
      if (!same(prior))
        throw AppError.conflict("Idempotentlik kaliti boshqa so'rov bilan ishlatilgan");
      return { entry: prior, balance: await balanceOf(studentId), idempotent: true };
    };

    const prior = await replay();
    if (prior) return prior;

    const student = await Student.findOne({
      _id: studentId,
      schoolId: ctx.schoolId,
      isDeleted: false,
    })
      .select('status')
      .lean();
    if (!student) throw AppError.notFound("O'quvchi topilmadi");
    if (student.status !== 'active')
      throw AppError.conflict("Boshlang'ich qoldiq faqat faol o'quvchiga kiritiladi");
    const settings = await getFinanceSettings(ctx.schoolId);
    assertOpeningAllowed(ctx, input.amount, settings.twoPersonThreshold, 'kiritish');

    const activeExists = AppError.conflict(
      "O'quvchida faol boshlang'ich qoldiq bor: avval storno qiling, so'ng qayta kiriting",
    );
    let entry: LedgerEntryDoc;
    try {
      entry = await withBalanceRetry(() =>
        mongoose.connection.transaction(async (session) => {
          const stu = await Student.findOne({
            _id: studentId,
            schoolId: ctx.schoolId,
            isDeleted: false,
            status: 'active',
          })
            .session(session)
            .select('_id')
            .lean();
          if (!stu) throw AppError.conflict("O'quvchi faol emas yoki topilmadi");
          if (
            await LedgerEntry.exists({
              schoolId: ctx.schoolId,
              studentId,
              type: 'opening_balance',
              reversedById: null,
            }).session(session)
          )
            throw activeExists;
          const v = (await nextOpeningVersions(ctx.schoolId, [studentId], session)).get(studentId)!;
          const [e] = await ledgerService.post(
            [
              {
                studentId,
                type: 'opening_balance',
                amount: signed,
                note,
                period: null,
                idempotencyKey: openingKey(studentId, v),
                requestKey: input.idempotencyKey,
              },
            ],
            ctx,
            session,
          );
          return e as LedgerEntryDoc;
        }),
      );
    } catch (err) {
      if (isDuplicateKeyError(err) || err === activeExists) {
        // Parallel so'rov ulgurdi: xuddi shu mijoz kaliti -> birinchi natija; aks holda faol opening bor
        const again = await replay();
        if (again) return again;
        throw activeExists;
      }
      throw err;
    }
    await auditFinance(ctx, 'finance.opening.create', 'LedgerEntry', entry.id, null, {
      studentId,
      kind: input.kind,
      amount: signed,
      note,
      key: entry.idempotencyKey,
    });
    return { entry, balance: await balanceOf(studentId), idempotent: false };
  },

  async reverse(ctx: FinanceCtx, entryId: string, reason: string): Promise<LedgerEntryDoc> {
    if (!isId(entryId)) throw AppError.notFound('Jurnal yozuvi topilmadi');
    const orig = await LedgerEntry.findOne({ _id: entryId, schoolId: ctx.schoolId });
    if (!orig) throw AppError.notFound('Jurnal yozuvi topilmadi');
    if (orig.type !== 'opening_balance')
      throw AppError.conflict("Bu yo'l faqat boshlang'ich qoldiqni storno qiladi");
    if (orig.reversedById) throw AppError.conflict('Bu yozuv allaqachon storno qilingan');
    const settings = await getFinanceSettings(ctx.schoolId);
    assertOpeningAllowed(ctx, Math.abs(orig.amount), settings.twoPersonThreshold, 'storno qilish');

    const rev = await ledgerService.reverse(entryId, reason, ctx);
    await auditFinance(
      ctx,
      'finance.opening.reverse',
      'LedgerEntry',
      orig.id,
      { studentId: String(orig.studentId), amount: orig.amount, note: orig.note },
      { reversalId: rev.id, reason: reason.trim() },
    );
    return rev;
  },
};

/** StudentBalance birinchi marta parallel yaratilishi: tranzaksiya qayta uriniladi */
export async function withBalanceRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (isBalanceRace(err) && attempt < 3) continue;
      throw err;
    }
  }
}
