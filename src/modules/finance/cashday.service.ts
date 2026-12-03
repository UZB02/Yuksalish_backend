import mongoose, { Types, type ClientSession } from 'mongoose';
import { AppError } from '../../core/errors';
import { buildMeta, skipOf } from '../../core/pagination';
import { CashDay, type CashDayDoc } from '../../models/CashDay';
import { LedgerEntry, type LedgerMethod } from '../../models/LedgerEntry';
import { clock, tashkentDate } from '../../utils/clock';
import { isDuplicateKeyError, isId } from '../../utils/helpers';
import { auditFinance } from './finance.audit';
import { getFinanceSettings } from './finance.config';
import { isSuperadminCtx, type FinanceCtx } from './finance.runtime';

const closedError = (date: string) =>
  AppError.coded('CASH_DAY_CLOSED', `Kassa kuni (${date}) yopilgan`, [
    { path: 'date', message: date },
  ]);

/**
 * Kassa kuni hujjati mavjudligini kafolatlaydi (TRANZAKSIYADAN TASHQARI, idempotent). Shunda tranzaksiya
 * ichidagi `findOneAndUpdate` hech qachon yangi hujjat qo'shmaydi: birinchi yaratish poygasi (dup key) yo'q.
 * Mavjud hujjatga TEGMAYDI.
 */
export async function ensureCashDay(ctx: FinanceCtx, date: string): Promise<void> {
  if (!ctx.actorId) throw AppError.forbidden('Kassir aniqlanmadi');
  try {
    await CashDay.updateOne(
      { schoolId: ctx.schoolId, cashierId: ctx.actorId, date },
      { $setOnInsert: { status: 'open' } },
      { upsert: true },
    );
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err; // parallel yaratildi: mavjud
  }
}

/**
 * Har to'lov/storno/qaytarish tranzaksiyasida (shu sessiyada): kassirning bugungi kassa kunini yangilaydi.
 * `enforce` bo'lsa va kun yopiq bo'lsa 409 CASH_DAY_CLOSED (tranzaksiya bekor bo'ladi).
 * Naqd: amount<0 -> cashIn += -amount; amount>0 -> cashOut += amount. Boshqa usullar faqat entryCount.
 */
export async function touchCashDay(
  ctx: FinanceCtx,
  e: { amount: number; method: LedgerMethod | null },
  date: string,
  enforce: boolean,
  session: ClientSession,
): Promise<void> {
  const inc = { entryCount: 1, cashIn: 0, cashOut: 0 };
  if (e.method === 'cash') {
    if (e.amount < 0) inc.cashIn = -e.amount;
    else inc.cashOut = e.amount;
  }
  const day = await CashDay.findOneAndUpdate(
    { schoolId: ctx.schoolId, cashierId: ctx.actorId, date },
    { $inc: inc, $setOnInsert: { status: 'open' } },
    { upsert: true, returnDocument: 'after', session },
  );
  if (enforce && day && day.status === 'closed') throw closedError(date);
}

export const cashDayDto = (d: CashDayDoc) => ({
  id: d.id,
  cashierId: String(d.cashierId),
  date: d.date,
  status: d.status,
  cashIn: d.cashIn,
  cashOut: d.cashOut,
  entryCount: d.entryCount,
  expectedCash: d.expectedCash,
  countedCash: d.countedCash,
  diff: d.diff,
  note: d.note,
  closedAt: d.closedAt,
  closedBy: d.closedBy ? String(d.closedBy) : null,
  reopenedAt: d.reopenedAt,
  reopenedBy: d.reopenedBy ? String(d.reopenedBy) : null,
  reopenReason: d.reopenReason,
  version: d.version,
});

interface LedgerTotals {
  cashIn: number;
  cashOut: number;
  entryCount: number;
}

/** Jurnaldan kassir + biznes kuni bo'yicha yig'indi (haqiqat manbai) */
async function ledgerTotals(
  schoolId: string,
  cashierId: string,
  date: string,
  session: ClientSession,
): Promise<LedgerTotals> {
  const rows = await LedgerEntry.aggregate<{
    _id: { method: string | null; out: boolean };
    sum: number;
    n: number;
  }>([
    {
      $match: {
        schoolId: new Types.ObjectId(schoolId),
        createdBy: new Types.ObjectId(cashierId),
        businessDate: date,
        type: { $in: ['payment', 'refund', 'reversal'] },
      },
    },
    {
      $group: {
        _id: { method: '$method', out: { $gt: ['$amount', 0] } },
        sum: { $sum: '$amount' },
        n: { $sum: 1 },
      },
    },
  ]).session(session);
  let cashIn = 0;
  let cashOut = 0;
  let entryCount = 0;
  for (const r of rows) {
    entryCount += r.n;
    // Naqd: amount<0 kirim, amount>0 chiqim
    if (r._id.method === 'cash') {
      if (r._id.out) cashOut += r.sum;
      else cashIn += -r.sum;
    }
  }
  return { cashIn, cashOut, entryCount };
}

export const cashDayService = {
  async list(
    ctx: FinanceCtx,
    q: { date?: string; cashierId?: string; page: number; limit: number },
  ) {
    const all = isSuperadminCtx(ctx) || ctx.permissions.includes('finance.reports');
    if (!all && q.cashierId && q.cashierId !== ctx.actorId)
      throw AppError.forbidden("Faqat o'z kassa kuningizni ko'ra olasiz");
    const filter: Record<string, unknown> = { schoolId: ctx.schoolId };
    if (q.date) filter.date = q.date;
    const cashier = all ? q.cashierId : ctx.actorId;
    if (cashier) filter.cashierId = cashier;
    const [items, total] = await Promise.all([
      CashDay.find(filter).sort({ date: -1, _id: -1 }).skip(skipOf(q.page, q.limit)).limit(q.limit),
      CashDay.countDocuments(filter),
    ]);
    return { items, meta: buildMeta(q.page, q.limit, total) };
  },

  /**
   * O'z kassa kunini yopish. Tranzaksiyada jurnaldan qayta hisoblanadi (jurnal ustun); hujjatga yozish
   * to'lov tranzaksiyalari bilan WriteConflict orqali seriyalanadi: to'lov yo yopishdan oldin yozilib
   * expectedCash ichiga kiradi, yo yopiqdan keyin rad etiladi.
   */
  async close(
    ctx: FinanceCtx,
    input: { date?: string; countedCash: number; note?: string | null },
  ) {
    if (!ctx.actorId) throw AppError.forbidden('Kassir aniqlanmadi');
    const settings = await getFinanceSettings(ctx.schoolId);
    if (!settings.cashDayClosing)
      throw AppError.conflict("Kassa kunini yopish sozlamada o'chirilgan");
    const today = tashkentDate();
    const date = input.date ?? today;
    if (date > today)
      throw AppError.validation('Kelajak sanasini yopib bo‘lmaydi', [
        { path: 'date', message: `Eng ko'pi bilan ${today}` },
      ]);
    const cashierId = ctx.actorId;
    const now = clock.now();

    for (let attempt = 0; ; attempt++) {
      try {
        const res = await mongoose.connection.transaction(async (session) => {
          const prev = await CashDay.findOne({ schoolId: ctx.schoolId, cashierId, date }).session(
            session,
          );
          if (prev?.status === 'closed') throw AppError.conflict('Kassa kuni allaqachon yopilgan');
          const t = await ledgerTotals(ctx.schoolId, cashierId, date, session);
          const expected = t.cashIn - t.cashOut;
          const day = await CashDay.findOneAndUpdate(
            { schoolId: ctx.schoolId, cashierId, date, status: { $ne: 'closed' } },
            {
              $set: {
                status: 'closed',
                cashIn: t.cashIn,
                cashOut: t.cashOut,
                entryCount: t.entryCount,
                expectedCash: expected,
                countedCash: input.countedCash,
                diff: input.countedCash - expected,
                note: input.note ?? null,
                closedAt: now,
                closedBy: cashierId,
              },
              $inc: { version: 1 },
            },
            { upsert: true, returnDocument: 'after', session },
          );
          return { day: day as CashDayDoc, prev, totals: t };
        });
        const { day, prev, totals } = res;
        const mismatch =
          prev && (prev.cashIn !== totals.cashIn || prev.cashOut !== totals.cashOut)
            ? {
                counterCashIn: prev.cashIn,
                counterCashOut: prev.cashOut,
                ledgerCashIn: totals.cashIn,
                ledgerCashOut: totals.cashOut,
              }
            : null;
        await auditFinance(
          ctx,
          'finance.cashday.close',
          'CashDay',
          day.id,
          prev ? { status: prev.status, cashIn: prev.cashIn, cashOut: prev.cashOut } : null,
          {
            date,
            expectedCash: day.expectedCash,
            countedCash: day.countedCash,
            diff: day.diff,
            entryCount: day.entryCount,
            ...(mismatch ? { counterMismatch: mismatch } : {}),
          },
        );
        return day;
      } catch (err) {
        if (isDuplicateKeyError(err) && attempt < 4) {
          // Filtr yopiq hujjatga mos kelmadi (yoki parallel yaratildi): holatni qayta o'qib qaror qilamiz
          const cur = await CashDay.findOne({ schoolId: ctx.schoolId, cashierId, date });
          if (cur?.status === 'closed') throw AppError.conflict('Kassa kuni allaqachon yopilgan');
          continue;
        }
        if (isDuplicateKeyError(err)) throw AppError.conflict('Kassa kuni allaqachon yopilgan');
        throw err;
      }
    }
  },

  /** Yopilgan kunni qayta ochish (finance.approve) */
  async reopen(ctx: FinanceCtx, id: string, reason: string) {
    if (!isId(id)) throw AppError.notFound('Kassa kuni topilmadi');
    const why = reason.trim();
    const day = await CashDay.findOne({ _id: id, schoolId: ctx.schoolId });
    if (!day) throw AppError.notFound('Kassa kuni topilmadi');
    if (day.status !== 'closed') throw AppError.conflict('Kassa kuni yopiq emas');
    const upd = await CashDay.findOneAndUpdate(
      { _id: id, schoolId: ctx.schoolId, status: 'closed' },
      {
        $set: {
          status: 'open',
          reopenedAt: clock.now(),
          reopenedBy: ctx.actorId,
          reopenReason: why,
        },
        $inc: { version: 1 },
      },
      { returnDocument: 'after' },
    );
    if (!upd) throw AppError.conflict('Kassa kuni yopiq emas');
    await auditFinance(
      ctx,
      'finance.cashday.reopen',
      'CashDay',
      upd.id,
      { status: 'closed', closedAt: day.closedAt, diff: day.diff },
      { date: upd.date, cashierId: String(upd.cashierId), reason: why },
    );
    return upd;
  },
};
