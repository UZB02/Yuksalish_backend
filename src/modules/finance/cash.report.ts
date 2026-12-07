import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { CashDay } from '../../models/CashDay';
import { LedgerEntry } from '../../models/LedgerEntry';
import { Student } from '../../models/Student';
import { User } from '../../models/User';
import { todayTashkent } from '../../utils/clock';
import { isSuperadminCtx, type FinanceCtx } from './finance.runtime';

interface Bucket {
  count: number;
  sum: number;
}
/** Kunlik ro'yxat chegarasi */
const LIST_CAP = 500;
const empty = (): Bucket => ({ count: 0, sum: 0 });

interface Totals {
  payments: Bucket;
  /** sum = Σ|amount|; paymentsSum/refundsSum: qaysi turdagi yozuv storno qilinganini ajratadi */
  reversals: Bucket & { paymentsSum: number; refundsSum: number };
  refunds: Bucket;
  /** Σ(-amount): pul kirimi - chiqimi (so'm) */
  net: number;
}
const emptyTotals = (): Totals => ({
  payments: empty(),
  reversals: { count: 0, sum: 0, paymentsSum: 0, refundsSum: 0 },
  refunds: empty(),
  net: 0,
});

function add(t: Totals, type: string, neg: boolean, count: number, abs: number, net: number) {
  if (type === 'payment') {
    t.payments.count += count;
    t.payments.sum += abs;
  } else if (type === 'refund') {
    t.refunds.count += count;
    t.refunds.sum += abs;
  } else {
    t.reversals.count += count;
    t.reversals.sum += abs;
    // reversal summasi musbat = to'lov storno qilingan; manfiy = qaytarish storno qilingan
    if (neg) t.reversals.refundsSum += abs;
    else t.reversals.paymentsSum += abs;
  }
  t.net += net;
}

function merge(into: Totals, from: Totals) {
  into.payments.count += from.payments.count;
  into.payments.sum += from.payments.sum;
  into.refunds.count += from.refunds.count;
  into.refunds.sum += from.refunds.sum;
  into.reversals.count += from.reversals.count;
  into.reversals.sum += from.reversals.sum;
  into.reversals.paymentsSum += from.reversals.paymentsSum;
  into.reversals.refundsSum += from.reversals.refundsSum;
  into.net += from.net;
}

export const cashReportService = {
  /**
   * Kunlik hisobot: jurnaldan `businessDate === date`, kassir x usul.
   * finance.reports (yoki superadmin): hammasi (+ ixtiyoriy cashierId); faqat finance.cash: majburan o'zi.
   */
  async daily(ctx: FinanceCtx, q: { date?: string; cashierId?: string }) {
    const all = isSuperadminCtx(ctx) || ctx.permissions.includes('finance.reports');
    const canCash = ctx.permissions.includes('finance.cash');
    if (!all && !canCash) throw AppError.forbidden();
    if (!all && q.cashierId && q.cashierId !== ctx.actorId)
      throw AppError.forbidden("Faqat o'z hisobotingizni ko'ra olasiz");
    const date = q.date ?? todayTashkent();
    const cashier = all ? q.cashierId : (ctx.actorId as string);

    const match: Record<string, unknown> = {
      schoolId: new Types.ObjectId(ctx.schoolId),
      businessDate: date,
      type: { $in: ['payment', 'refund', 'reversal'] },
    };
    if (cashier) match.createdBy = new Types.ObjectId(cashier);

    const rows = await LedgerEntry.aggregate<{
      _id: { cashier: Types.ObjectId | null; method: string | null; type: string; neg: boolean };
      n: number;
      abs: number;
      net: number;
    }>([
      { $match: match },
      {
        $group: {
          _id: {
            cashier: '$createdBy',
            method: '$method',
            type: '$type',
            neg: { $lt: ['$amount', 0] },
          },
          n: { $sum: 1 },
          abs: { $sum: { $abs: '$amount' } },
          net: { $sum: { $multiply: ['$amount', -1] } },
        },
      },
    ]);

    // Kutilgan naqd: HAR DOIM jurnaldan (naqd usul, Σ(-amount))
    const cashOf = new Map<string, number>();
    for (const r of rows)
      if (r._id.method === 'cash')
        cashOf.set(String(r._id.cashier), (cashOf.get(String(r._id.cashier)) ?? 0) + r.net);
    const byCashier = new Map<string, { methods: Map<string, Totals>; total: Totals }>();
    for (const r of rows) {
      const cid = String(r._id.cashier);
      const c = byCashier.get(cid) ?? { methods: new Map(), total: emptyTotals() };
      byCashier.set(cid, c);
      const mk = r._id.method ?? 'other';
      const m = c.methods.get(mk) ?? emptyTotals();
      c.methods.set(mk, m);
      add(m, r._id.type, r._id.neg, r.n, r.abs, r.net);
      add(c.total, r._id.type, r._id.neg, r.n, r.abs, r.net);
    }

    const dayFilter: Record<string, unknown> = { schoolId: ctx.schoolId, date };
    if (cashier) dayFilter.cashierId = cashier;
    const days = await CashDay.find(dayFilter);
    // Yozuvsiz, lekin kassa kuni hujjati bor kassirlar ham ko'rinadi
    for (const d of days) {
      const cid = String(d.cashierId);
      if (!byCashier.has(cid)) byCashier.set(cid, { methods: new Map(), total: emptyTotals() });
    }
    const dayOf = new Map(days.map((d) => [String(d.cashierId), d]));
    const ids = [...byCashier.keys()];
    // Kunlik to'lovlar ro'yxati ("Bugungi tushum"): payment/refund, yangi -> eski, ko'pi bilan LIST_CAP
    const listRows = await LedgerEntry.find({ ...match, type: { $in: ['payment', 'refund'] } })
      .sort({ createdAt: -1, _id: -1 })
      .limit(LIST_CAP + 1)
      .select('type amount method receiptNo studentId reversedById createdBy createdAt')
      .lean();
    const payments = listRows.slice(0, LIST_CAP);
    const studentIds = [...new Set(payments.map((p) => String(p.studentId)))];
    const userIds = [...new Set([...ids, ...payments.map((p) => String(p.createdBy))])];
    const [users, studs] = await Promise.all([
      User.find({ _id: { $in: userIds } }).select('fullName'),
      studentIds.length
        ? Student.find({ schoolId: ctx.schoolId, _id: { $in: studentIds } })
            .select('fullName')
            .lean()
        : Promise.resolve([] as { _id: unknown; fullName: string }[]),
    ]);
    const nameOf = new Map(users.map((u) => [u.id as string, u.fullName]));
    const studentNameOf = new Map(studs.map((st) => [String(st._id), st.fullName]));

    const grand = emptyTotals();
    const cashiers = ids
      .map((cid) => {
        const c = byCashier.get(cid)!;
        merge(grand, c.total);
        const d = dayOf.get(cid);
        return {
          cashierId: cid,
          cashierName: nameOf.get(cid) ?? null,
          methods: [...c.methods.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([method, t]) => ({ method, ...t })),
          total: c.total,
          cashDay: d
            ? {
                id: d.id as string,
                status: d.status,
                // Jurnaldan (hozirgi); yopilgan kunda yopish paytidagi qiymat alohida
                expectedCash: cashOf.get(cid) ?? 0,
                expectedCashAtClose: d.status === 'closed' ? d.expectedCash : null,
                countedCash: d.countedCash,
                diff: d.diff,
              }
            : null,
        };
      })
      .sort((a, b) => (a.cashierName ?? '').localeCompare(b.cashierName ?? ''));
    return {
      date,
      cashiers,
      total: grand,
      // Qo'shimcha (eski maydonlar o'zgarmagan)
      payments: payments.map((p) => ({
        id: String(p._id),
        type: p.type as 'payment' | 'refund',
        receiptNo: p.receiptNo ?? null,
        time: p.createdAt,
        method: p.method ?? null,
        amount: Math.abs(p.amount),
        studentId: String(p.studentId),
        studentName: studentNameOf.get(String(p.studentId)) ?? null,
        reversed: !!p.reversedById,
        createdBy: p.createdBy ? String(p.createdBy) : null,
        createdByName: p.createdBy ? (nameOf.get(String(p.createdBy)) ?? null) : null,
      })),
      paymentsTruncated: listRows.length > LIST_CAP,
    };
  },
};
