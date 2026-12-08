import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { AcademicYear } from '../../models/AcademicYear';
import { ClassModel as Class } from '../../models/Class';
import { Contract } from '../../models/Contract';
import { LedgerEntry, type LedgerMethod, type LedgerType } from '../../models/LedgerEntry';
import { Student } from '../../models/Student';
import { StudentBalance } from '../../models/StudentBalance';
import { User } from '../../models/User';
import { isId } from '../../utils/helpers';
import { computeDebtors } from './debtors.service';
import { currentPeriod, periodsInRange } from './finance.period';
import { loadLedgerGroups } from './ledger.groups';

export interface OverviewMonth {
  period: string;
  charged: number;
  collected: number;
}

export interface FinanceOverview {
  academicYearId: string;
  months: OverviewMonth[];
  current: OverviewMonth;
  totals: {
    debt: number;
    debtorsCount: number;
    overdue: number;
    advance: number;
    advanceCount: number;
    activeContracts: number;
    yearCharged: number;
    yearCollected: number;
    collectionRate: number | null;
  };
  methods: { method: LedgerMethod; amount: number }[];
  recent: {
    id: string;
    createdAt: Date;
    type: LedgerType;
    method: LedgerMethod | null;
    receiptNo: string | null;
    amount: number;
    studentId: string;
    studentName: string;
    className: string;
    createdByName: string | null;
    reversed: boolean;
    note: string | null;
  }[];
}

export interface FinancePosition {
  debt: number;
  debtorsCount: number;
  overdue: number;
  advance: number;
  advanceCount: number;
}

/** Bugungi holat: qarz/muddati o'tgan (nofaol o'quvchilar ham) va avans. Overview va tarmoq hisoboti SHU funksiyadan foydalanadi */
export async function financePosition(schoolId: string): Promise<FinancePosition> {
  const schId = new Types.ObjectId(schoolId);
  const [debtors, adv] = await Promise.all([
    computeDebtors(schoolId, { includeInactive: true }),
    StudentBalance.aggregate<{ s: number; n: number }>([
      { $match: { schoolId: schId, balance: { $lt: 0 } } },
      { $group: { _id: null, s: { $sum: { $multiply: ['$balance', -1] } }, n: { $sum: 1 } } },
    ]),
  ]);
  return {
    debt: debtors.reduce((t, d) => t + d.balance, 0),
    debtorsCount: debtors.length,
    overdue: debtors.reduce((t, d) => t + d.overdue, 0),
    advance: adv[0]?.s ?? 0,
    advanceCount: adv[0]?.n ?? 0,
  };
}

export const overviewService = {
  async overview(schoolId: string, academicYearId?: string): Promise<FinanceOverview> {
    if (academicYearId !== undefined && !isId(academicYearId))
      throw AppError.notFound("O'quv yili topilmadi");
    const year = await AcademicYear.findOne(
      academicYearId ? { _id: academicYearId, schoolId } : { schoolId, isActive: true },
    )
      .select('startDate endDate')
      .lean();
    if (!year) throw AppError.notFound("O'quv yili topilmadi");
    const schId = new Types.ObjectId(schoolId);
    const periods = periodsInRange(
      year.startDate.toISOString().slice(0, 7),
      year.endDate.toISOString().slice(0, 7),
    );
    const inYear = new Set(periods);

    const [{ a, b }, position, activeContracts, recentRows] = await Promise.all([
      loadLedgerGroups(schId),
      financePosition(schoolId),
      Contract.countDocuments({ schoolId: schId, status: 'active', academicYearId: year._id }),
      LedgerEntry.find({ schoolId: schId, type: { $ne: 'charge' } })
        .sort({ createdAt: -1, _id: -1 })
        .limit(8)
        .lean(),
    ]);

    const charged = new Map<string, number>(periods.map((p) => [p, 0]));
    const collected = new Map<string, number>(periods.map((p) => [p, 0]));
    const byMethod = new Map<LedgerMethod, number>();
    const cash = (cm: string, method: LedgerMethod | null, signed: number) => {
      if (!inYear.has(cm)) return;
      collected.set(cm, (collected.get(cm) as number) - signed);
      if (method) byMethod.set(method, (byMethod.get(method) ?? 0) - signed);
    };
    for (const g of a) {
      const { type, period, cm, method } = g._id;
      if (type === 'payment' || type === 'refund') cash(cm, method, g.s);
      else if (period && inYear.has(period))
        charged.set(period, (charged.get(period) as number) + g.s);
    }
    for (const g of b) cash(g._id.cm, g._id.method, g.s);

    const months = periods.map((period) => ({
      period,
      charged: charged.get(period) as number,
      collected: collected.get(period) as number,
    }));
    const cur = currentPeriod();
    const current =
      months.find((m) => m.period === cur) ?? (months[months.length - 1] as OverviewMonth);
    const yearCharged = months.reduce((t, m) => t + m.charged, 0);
    const yearCollected = months.reduce((t, m) => t + m.collected, 0);

    const sIds = [...new Set(recentRows.map((r) => String(r.studentId)))];
    const uIds = [
      ...new Set(recentRows.map((r) => (r.createdBy ? String(r.createdBy) : ''))),
    ].filter(Boolean);
    const [students, users] = await Promise.all([
      Student.find({ schoolId: schId, _id: { $in: sIds } })
        .select('fullName classId')
        .lean(),
      uIds.length
        ? User.find({ _id: { $in: uIds } })
            .select('fullName')
            .lean()
        : [],
    ]);
    const classes = await Class.find({
      schoolId: schId,
      _id: { $in: students.map((s) => s.classId) },
    })
      .select('name')
      .lean();
    const stOf = new Map(students.map((s) => [String(s._id), s]));
    const clsOf = new Map(classes.map((c) => [String(c._id), c.name]));
    const usrOf = new Map(users.map((u) => [String(u._id), u.fullName]));

    return {
      academicYearId: String(year._id),
      months,
      current,
      totals: {
        ...position,
        activeContracts,
        yearCharged,
        yearCollected,
        collectionRate:
          yearCharged > 0 ? Math.min(100, Math.round((yearCollected / yearCharged) * 100)) : null,
      },
      methods: [...byMethod.entries()]
        .filter(([, amount]) => amount !== 0)
        .map(([method, amount]) => ({ method, amount }))
        .sort((x, y) => y.amount - x.amount),
      recent: recentRows.map((r) => {
        const st = stOf.get(String(r.studentId));
        return {
          id: String(r._id),
          createdAt: r.createdAt,
          type: r.type,
          method: r.method ?? null,
          receiptNo: r.receiptNo ?? null,
          amount: r.amount,
          studentId: String(r.studentId),
          studentName: st?.fullName ?? '',
          className: st ? (clsOf.get(String(st.classId)) ?? '') : '',
          createdByName: r.createdBy ? (usrOf.get(String(r.createdBy)) ?? null) : null,
          reversed: !!r.reversedById,
          note: r.note ?? null,
        };
      }),
    };
  },
};
