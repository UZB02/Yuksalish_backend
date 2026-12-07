import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { AcademicYear } from '../../models/AcademicYear';
import { Charge } from '../../models/Charge';
import { Contract, type ContractDoc } from '../../models/Contract';
import { LedgerEntry } from '../../models/LedgerEntry';
import { Student } from '../../models/Student';
import { StudentBalance } from '../../models/StudentBalance';
import { todayTashkent } from '../../utils/clock';
import { isId } from '../../utils/helpers';
import { billablePeriodsOf } from './charges.compute';
import { getFinanceSettings } from './finance.config';
import { currentPeriod, periodsInRange } from './finance.period';

export type MonthStatus = 'paid' | 'partial' | 'debt' | 'current' | 'future' | 'none';

export interface MonthRow {
  period: string;
  due: number;
  paid: number;
  status: MonthStatus;
  dueDate: string;
}

export interface MonthsResult {
  contractId: string | null;
  months: MonthRow[];
  opening: { due: number; paid: number } | null;
  advance: number;
  balance: number;
  recalcPendingAt: Date | null;
}

/** Taqsimlash uchun jurnaldan olingan yozuv (faqat kerakli maydonlar) */
export interface AllocEntry {
  type: string;
  amount: number;
  period: string | null;
  contractId: string | null;
}

/**
 * SOF taqsimlash (FIFO). Jurnal turlari va davr (period) qanday yozilishi (modeldan):
 *  - charge (+), discount (-), adjustment (+/-): shartnoma + OY (period) bilan yoziladi -> oy `due` ga;
 *  - reversal: asl yozuvning period'ini ko'chiradi: to'lov/qaytarish stornosi period=null -> kredit havzasiga;
 *    (period bilan reversal bo'lsa oyga qo'shiladi);
 *  - payment (-), refund (+): period=null (shartnomaga bog'lanmagan kredit/debet) -> KREDIT HAVZASI = -Σamount;
 *  - opening_balance (+/-): period=null, "boshlang'ich qoldiq".
 * "Boshlang'ich" (opening) = opening_balance + tanlangan shartnomaga tegishli bo'lmagan oy yozuvlari (boshqa
 * shartnoma/o'quv yili qarzi). Havza manfiy bo'lsa (to'lov storno qilingan, lekin qaytarish qolgan) — farq
 * boshlang'ich qarzga qo'shiladi. Manfiy `due` li oy (adjustment ortiqcha) to'lovni qabul qilmaydi (paid=0).
 * INVARIANT: Σdue + opening.due − Σpaid − opening.paid − advance === Σ(amount).
 */
export function allocate(
  entries: AllocEntry[],
  contractId: string | null,
  periods: string[],
): {
  due: Map<string, number>;
  paid: Map<string, number>;
  openingDue: number;
  openingPaid: number;
  advance: number;
} {
  const due = new Map<string, number>(periods.map((p) => [p, 0]));
  let openingNet = 0;
  let pool = 0; // kredit = -Σ(havza yozuvlari)
  for (const e of entries) {
    const monthClass =
      e.period !== null &&
      e.type !== 'payment' &&
      e.type !== 'refund' &&
      e.type !== 'opening_balance';
    if (monthClass && contractId !== null && e.contractId === contractId) {
      due.set(e.period as string, (due.get(e.period as string) ?? 0) + e.amount);
    } else if (e.type === 'opening_balance' || monthClass) {
      openingNet += e.amount;
    } else {
      pool -= e.amount;
    }
  }
  let openingDue = 0;
  if (openingNet > 0) openingDue = openingNet;
  else pool -= openingNet; // manfiy boshlang'ich = kredit
  if (pool < 0) {
    openingDue += -pool;
    pool = 0;
  }
  const openingPaid = Math.min(pool, openingDue);
  pool -= openingPaid;
  const paid = new Map<string, number>();
  for (const p of [...due.keys()].sort()) {
    const d = due.get(p) as number;
    const take = Math.min(pool, Math.max(d, 0));
    paid.set(p, take);
    pool -= take;
  }
  return { due, paid, openingDue, openingPaid, advance: pool };
}

const pad2 = (n: number) => String(n).padStart(2, '0');

export const studentMonthsService = {
  async months(
    schoolId: string,
    studentId: string,
    academicYearId?: string,
  ): Promise<MonthsResult> {
    if (!isId(studentId) || !(await Student.exists({ _id: studentId, schoolId })))
      throw AppError.notFound("O'quvchi topilmadi");
    const sId = new Types.ObjectId(studentId);
    const schId = new Types.ObjectId(schoolId);

    // Shartnoma: berilgan yil, yo'q bo'lsa faol, yo'q bo'lsa oxirgisi (draft/cancelled hisoblanmaydi)
    const contracts = await Contract.find({
      schoolId,
      studentId,
      status: { $in: ['active', 'terminated'] },
      ...(academicYearId ? { academicYearId } : {}),
    }).sort({ startDate: -1 });
    const contract: ContractDoc | null =
      contracts.find((c) => c.status === 'active') ?? contracts[0] ?? null;

    const [settings, rows, bal] = await Promise.all([
      getFinanceSettings(schoolId),
      LedgerEntry.find({ schoolId: schId, studentId: sId })
        .select('type amount period contractId')
        .lean(),
      StudentBalance.findOne({ schoolId, studentId }).lean(),
    ]);
    const entries: AllocEntry[] = rows.map((r) => ({
      type: r.type,
      amount: r.amount,
      period: r.period ?? null,
      contractId: r.contractId ? String(r.contractId) : null,
    }));

    let periods: string[] = [];
    const charged = new Set<string>();
    if (contract) {
      const [year, charges] = await Promise.all([
        AcademicYear.findOne({ _id: contract.academicYearId, schoolId }).select('endDate').lean(),
        Charge.find({ schoolId, contractId: contract._id }).select('period').lean(),
      ]);
      for (const c of charges) charged.add(c.period);
      const last =
        contract.endPeriod ?? (year ? year.endDate.toISOString().slice(0, 7) : currentPeriod());
      const set = new Set<string>(
        billablePeriodsOf(contract, settings, periodsInRange(contract.startPeriod, last)),
      );
      for (const c of charged) set.add(c);
      for (const e of entries) if (e.contractId === contract.id && e.period) set.add(e.period);
      periods = [...set].sort();
    }

    const a = allocate(entries, contract ? contract.id : null, periods);
    const today = todayTashkent();
    const cur = currentPeriod();
    const months: MonthRow[] = periods.map((period) => {
      const due = a.due.get(period) as number;
      const paid = a.paid.get(period) as number;
      const dueDate = `${period}-${pad2(settings.dueDay)}`;
      const touched = charged.has(period) || due !== 0;
      let status: MonthStatus;
      if (!touched) status = 'future';
      else if (due <= 0) status = 'none';
      else if (paid >= due) status = 'paid';
      else if (paid > 0) status = 'partial';
      else if (today > dueDate) status = 'debt';
      else status = period >= cur ? 'current' : 'debt';
      return { period, due, paid, status, dueDate };
    });

    return {
      contractId: contract ? contract.id : null,
      months,
      opening: a.openingDue > 0 ? { due: a.openingDue, paid: a.openingPaid } : null,
      advance: a.advance,
      balance: bal?.balance ?? 0,
      recalcPendingAt: contract?.recalcPendingAt ?? null,
    };
  },
};
