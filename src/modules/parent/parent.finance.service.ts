import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { buildMeta, skipOf } from '../../core/pagination';
import { Charge } from '../../models/Charge';
import { Contract } from '../../models/Contract';
import { ContractAmendment } from '../../models/ContractAmendment';
import { Discount } from '../../models/Discount';
import { LedgerEntry } from '../../models/LedgerEntry';
import { clock, todayTashkent } from '../../utils/clock';
import { isId } from '../../utils/helpers';
import { computeMonth } from '../finance/charges.compute';
import { contractDocService } from '../finance/contract-doc.service';
import { getFinanceSettings } from '../finance/finance.config';
import { currentPeriod } from '../finance/finance.period';
import { receiptService } from '../finance/receipt.service';
import { studentMonthsService } from '../finance/student-months.service';
import { childNotFound, type ResolvedChild } from './parent.access';

/**
 * Ota-ona kabinetida moliya (FAQAT O'QISH, docs/MOLIYA_REJA.md 5.9). Hamma so'rov FAQAT `resolveChild`
 * qaytargan child.schoolId/studentId bilan. Javob shakli shu yerda qo'lda yig'iladi (oq ro'yxat):
 * hujjatlar to'g'ridan-to'g'ri qaytarilmaydi.
 */

/** `parents.showFinance` va `finance.enabled` — aks holda hamma holatdagi kabi bir xil 404 */
export async function requireFinance(child: ResolvedChild): Promise<void> {
  if (!child.settings.showFinance) throw childNotFound();
  if (!(await getFinanceSettings(child.schoolId)).enabled) throw childNotFound();
}

/** Bosh sahifa uchun: moliya ko'rinadimi (xatosiz, 404 tashlamaydi) */
export async function financeVisible(child: ResolvedChild): Promise<boolean> {
  if (!child.settings.showFinance) return false;
  return (await getFinanceSettings(child.schoolId)).enabled;
}

/** Jurnal yig'indisi (keshdan emas): musbat = qarz, manfiy = avans */
async function ledgerBalance(schoolId: string, studentId: string): Promise<number> {
  const r = await LedgerEntry.aggregate<{ s: number }>([
    {
      $match: {
        schoolId: new Types.ObjectId(schoolId),
        studentId: new Types.ObjectId(studentId),
      },
    },
    { $group: { _id: null, s: { $sum: '$amount' } } },
  ]);
  return r[0]?.s ?? 0;
}

export async function financeOverview(child: ResolvedChild) {
  const { schoolId, studentId } = child;
  const today = todayTashkent();
  const cur = currentPeriod();
  const [balance, m, settings] = await Promise.all([
    ledgerBalance(schoolId, studentId),
    studentMonthsService.months(schoolId, studentId),
    getFinanceSettings(schoolId),
  ]);

  const contract = m.contractId
    ? await Contract.findOne({ _id: m.contractId, schoolId, studentId }).lean()
    : null;

  let charges: { period: string; gross: number; discount: number; net: number }[] = [];
  let discounts: { percent: number; kind: string; fromPeriod: string; toPeriod: string }[] = [];
  let monthly: { gross: number; net: number } | null = null;

  if (contract) {
    const [chargeDocs, amendments, discDocs] = await Promise.all([
      Charge.find({ schoolId, contractId: contract._id })
        .select('period gross discount net')
        .lean(),
      ContractAmendment.find({ schoolId, contractId: contract._id }).lean(),
      Discount.find({ schoolId, studentId, contractId: contract._id, status: 'active' }).lean(),
    ]);
    charges = chargeDocs;
    discounts = discDocs.map((d) => {
      const ps = [...d.periods].sort();
      return {
        percent: d.percent,
        kind: d.kind,
        fromPeriod: ps[0] as string,
        toPeriod: ps[ps.length - 1] as string,
      };
    });
    const curCharge = chargeDocs.find((c) => c.period === cur);
    if (curCharge) monthly = { gross: curCharge.gross, net: curCharge.net };
    else {
      const calc = computeMonth(contract, amendments, discDocs, settings, cur);
      if (calc.billable) monthly = { gross: calc.gross, net: calc.net };
    }
  }

  const chargeBy = new Map(charges.map((c) => [c.period, c]));
  const months = m.months.map((r) => {
    const c = chargeBy.get(r.period);
    return {
      period: r.period,
      gross: c ? c.gross : null,
      discount: c ? c.discount : null,
      due: r.due,
      paid: r.paid,
      status: r.status,
      dueDate: r.dueDate,
    };
  });

  const left = (r: { due: number; paid: number }) => Math.max(r.due - r.paid, 0);
  const overdue =
    months.filter((r) => r.dueDate < today).reduce((a, r) => a + left(r), 0) +
    (m.opening ? left(m.opening) : 0);
  const nextRow = months.find((r) => r.dueDate >= today && r.due > 0 && r.paid < r.due);

  return {
    balance,
    asOf: clock.now().toISOString(),
    contract: contract
      ? {
          number: contract.number,
          status: contract.status,
          startPeriod: contract.startPeriod,
          endPeriod: contract.endPeriod ?? null,
        }
      : null,
    monthly,
    discounts,
    months,
    opening: m.opening ? { due: m.opening.due, paid: m.opening.paid } : null,
    advance: m.advance,
    overdue,
    next: nextRow
      ? { period: nextRow.period, amount: left(nextRow), dueDate: nextRow.dueDate }
      : null,
  };
}

export type FinanceOverview = Awaited<ReturnType<typeof financeOverview>>;

/** Bosh sahifa uchun qisqa ko'rinish */
export const financeBrief = (o: FinanceOverview) => ({
  balance: o.balance,
  overdue: o.overdue,
  next: o.next,
});

export async function financePayments(child: ResolvedChild, q: { page: number; limit: number }) {
  const limit = Math.min(Math.max(q.limit, 1), 50);
  const filter = {
    schoolId: child.schoolId,
    studentId: child.studentId,
    type: { $in: ['payment', 'refund'] as ('payment' | 'refund')[] },
  };
  const [rows, total] = await Promise.all([
    LedgerEntry.find(filter)
      .select('type amount method receiptNo reversedById createdAt')
      .sort({ createdAt: -1, _id: -1 })
      .skip(skipOf(q.page, limit))
      .limit(limit)
      .lean(),
    LedgerEntry.countDocuments(filter),
  ]);
  const items = rows.map((e) => {
    const reversed = !!e.reversedById;
    return {
      id: String(e._id),
      kind: e.type as 'payment' | 'refund',
      amount: Math.abs(e.amount),
      date: e.createdAt.toISOString(),
      method: e.method ?? null,
      receiptNo: e.receiptNo ?? null,
      reversed,
      hasReceipt: !!e.receiptNo && !reversed,
    };
  });
  return { items, meta: buildMeta(q.page, limit, total) };
}

/** Shartnoma PDF: o'quvchining FAOL shartnomasi (yo'q -> 404); PINFL/pasport maskalangan */
export async function financeContractPdf(child: ResolvedChild) {
  const id = await contractDocService.activeContractIdOf(child.schoolId, child.studentId);
  return contractDocService.pdf(child.schoolId, id, {
    kind: 'parent',
    studentId: child.studentId,
    linkId: child.linkId,
  });
}

export async function financeReceiptPdf(child: ResolvedChild, entryId: string) {
  if (!isId(entryId)) throw AppError.notFound('Kvitansiya topilmadi');
  return receiptService.pdf(child.schoolId, entryId, { parent: { studentId: child.studentId } });
}
