import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { AcademicYear } from '../../models/AcademicYear';
import { AuditLog } from '../../models/AuditLog';
import { CashDay } from '../../models/CashDay';
import { Contract } from '../../models/Contract';
import { LEDGER_METHODS, LedgerEntry, type LedgerMethod } from '../../models/LedgerEntry';
import { School } from '../../models/School';
import { Student } from '../../models/Student';
import { User } from '../../models/User';
import { clock, todayTashkent } from '../../utils/clock';
import { getFinanceSettings } from './finance.config';
import { currentPeriod, periodsInRange } from './finance.period';
import { MAX_MONTHS, monthlyReport, rate, type MonthlyRow } from './finance.reports.service';
import { financePosition, type FinancePosition } from './overview.service';

/** Faqat o'qish: superadmin uchun barcha maktablar moliyasi. Hech narsaga yozmaydi. */
const ALERT_CAP = 50;
const OPEN_DAYS_LIST = 5;
const RECONCILE_DAYS = 30;
const REVERSAL_DAYS = 7;
const CASH_DIFF_DAYS = 7;
const DAY_MS = 86_400_000;

export interface NetworkSchoolRow extends FinancePosition {
  schoolId: string;
  name: string;
  enabled: boolean;
  studentsCount: number;
  activeContracts: number;
  charged: number;
  discount: number;
  adjustment: number;
  accrualNet: number;
  collected: number;
  byMethod: Record<LedgerMethod, number>;
  refunds: number;
  netCollected: number;
  /** Naqd ulushi, %: byMethod.cash / collected; collected <= 0 bo'lsa null */
  cashShare: number | null;
  /** Yig'ilish darajasi, %: netCollected / accrualNet; accrualNet <= 0 bo'lsa null */
  collectionRate: number | null;
  openCashDays: { count: number; items: { date: string; cashierName: string | null }[] };
}

export type NetworkAlert = { schoolId: string; schoolName: string; at: Date } & (
  | { type: 'reconcile_fix'; studentId: string | null; before: number | null; after: number | null }
  | { type: 'big_reversal'; amount: number; receiptNo: string | null; createdByName: string | null }
  | { type: 'cash_diff'; date: string; diff: number; cashierName: string | null }
  | { type: 'open_cash_day'; date: string; cashierName: string | null }
);

export interface NetworkReport {
  period: string;
  from: string;
  to: string;
  schools: NetworkSchoolRow[];
  months: {
    period: string;
    charged: number;
    collected: number;
    bySchool: { schoolId: string; charged: number; collected: number }[];
  }[];
  totals: Omit<NetworkSchoolRow, 'schoolId' | 'name' | 'enabled' | 'openCashDays'> & {
    openCashDays: number;
  };
  alerts: NetworkAlert[];
  generatedAt: Date;
  tookMs: number;
}

/** O'quv yili (Sen..Avg), period qaysi yilga tegishli bo'lsa */
export function academicYearRange(period: string): { from: string; to: string } {
  const y = Number(period.slice(0, 4));
  const m = Number(period.slice(5, 7));
  const start = m >= 9 ? y : y - 1;
  return { from: `${start}-09`, to: `${start + 1}-08` };
}

export function resolveNetworkRange(q: { period?: string; from?: string; to?: string }) {
  const period = q.period ?? currentPeriod();
  const def = academicYearRange(period);
  const from = q.from ?? def.from;
  const to = q.to ?? def.to;
  if (from > to)
    throw AppError.validation("Boshlanish oyi tugash oyidan keyin bo'lmasin", [
      { path: 'from', message: "from <= to bo'lishi kerak" },
    ]);
  if (periodsInRange(from, to).length > MAX_MONTHS)
    throw AppError.validation(`Oraliq ${MAX_MONTHS} oydan oshmasin`, [
      { path: 'to', message: `Ko'pi bilan ${MAX_MONTHS} oy` },
    ]);
  if (period < from || period > to)
    throw AppError.validation('Oy tanlangan oraliqdan tashqarida', [
      { path: 'period', message: "period from..to ichida bo'lishi kerak" },
    ]);
  return { period, from, to };
}

export const networkService = {
  async report(q: { period?: string; from?: string; to?: string }): Promise<NetworkReport> {
    const t0 = Date.now();
    const { period, from, to } = resolveNetworkRange(q);
    const now = clock.now();
    const today = todayTashkent();
    const schools = await School.find().select('name').sort({ name: 1, _id: 1 }).lean();
    const periods = periodsInRange(from, to);

    const rows: NetworkSchoolRow[] = [];
    const monthRows: Map<string, { charged: number; collected: number }>[] = [];
    const alerts: NetworkAlert[] = [];

    // KETMA-KET: har maktab o'z hisobotini yig'adi (parallel yuk bermaslik uchun)
    for (const school of schools) {
      const schoolId = String(school._id);
      const schId = school._id as Types.ObjectId;
      const settings = await getFinanceSettings(schoolId);
      const report = await monthlyReport(schoolId, { from, to });
      const position = await financePosition(schoolId);
      const m = report.months.find((x) => x.period === period) as MonthlyRow;

      const [studentsCount, activeContracts, openCount, openItems] = await Promise.all([
        Student.countDocuments({ schoolId: schId, status: 'active' }),
        this.activeContracts(schId),
        CashDay.countDocuments({ schoolId: schId, status: 'open', date: { $lt: today } }),
        CashDay.find({ schoolId: schId, status: 'open', date: { $lt: today } })
          .select('cashierId date')
          .sort({ date: -1 })
          .limit(OPEN_DAYS_LIST)
          .lean(),
      ]);
      const closedDiffs = await CashDay.find({
        schoolId: schId,
        status: 'closed',
        closedAt: { $gte: new Date(now.getTime() - CASH_DIFF_DAYS * DAY_MS) },
        diff: { $nin: [0, null] },
      })
        .select('cashierId date diff closedAt')
        .sort({ closedAt: -1 })
        .limit(ALERT_CAP)
        .lean();
      const reconcile = await AuditLog.find({
        schoolId: schId,
        action: 'finance.reconcile_mismatch',
        createdAt: { $gte: new Date(now.getTime() - RECONCILE_DAYS * DAY_MS) },
      })
        .select('entityId before after createdAt')
        .sort({ createdAt: -1 })
        .limit(ALERT_CAP)
        .lean();
      const reversals = await this.bigReversals(schId, settings.twoPersonThreshold, now);

      const userIds = [
        ...openItems.map((d) => d.cashierId),
        ...closedDiffs.map((d) => d.cashierId),
        ...reversals.map((r) => r.createdBy).filter((x): x is Types.ObjectId => !!x),
      ];
      const names = await nameMap(userIds);
      const nm = (id: unknown) => (id ? (names.get(String(id)) ?? null) : null);

      const openList = openItems.map((d) => ({ date: d.date, cashierName: nm(d.cashierId) }));
      const base = { schoolId, schoolName: school.name };
      for (const d of openItems)
        alerts.push({
          ...base,
          type: 'open_cash_day',
          at: new Date(`${d.date}T00:00:00+05:00`),
          date: d.date,
          cashierName: nm(d.cashierId),
        });
      for (const d of closedDiffs)
        alerts.push({
          ...base,
          type: 'cash_diff',
          at: d.closedAt as Date,
          date: d.date,
          diff: d.diff as number,
          cashierName: nm(d.cashierId),
        });
      for (const a of reconcile)
        alerts.push({
          ...base,
          type: 'reconcile_fix',
          at: a.createdAt,
          studentId: a.entityId ?? null,
          before: balanceOf(a.before),
          after: balanceOf(a.after),
        });
      for (const r of reversals)
        alerts.push({
          ...base,
          type: 'big_reversal',
          at: r.at,
          amount: r.amount,
          receiptNo: r.receiptNo,
          createdByName: nm(r.createdBy),
        });

      rows.push({
        schoolId,
        name: school.name,
        enabled: settings.enabled === true,
        studentsCount,
        activeContracts,
        charged: m.charged,
        discount: m.discount,
        adjustment: m.adjustment,
        accrualNet: m.accrualNet,
        collected: m.collected,
        byMethod: m.byMethod,
        refunds: m.refunds,
        netCollected: m.netCollected,
        cashShare: cashShare(m.byMethod.cash, m.collected),
        collectionRate: rate(m.netCollected, m.accrualNet),
        ...position,
        openCashDays: { count: openCount, items: openList },
      });
      monthRows.push(
        new Map(
          report.months.map((x) => [
            x.period,
            { charged: x.accrualNet, collected: x.netCollected },
          ]),
        ),
      );
    }

    const months = periods.map((p) => {
      const bySchool = rows.map((r, i) => ({
        schoolId: r.schoolId,
        charged: monthRows[i]?.get(p)?.charged ?? 0,
        collected: monthRows[i]?.get(p)?.collected ?? 0,
      }));
      return {
        period: p,
        charged: bySchool.reduce((t, x) => t + x.charged, 0),
        collected: bySchool.reduce((t, x) => t + x.collected, 0),
        bySchool,
      };
    });

    const sum = (k: keyof NetworkSchoolRow) => rows.reduce((t, r) => t + (r[k] as number), 0);
    const byMethod = Object.fromEntries(
      LEDGER_METHODS.map((k) => [k, rows.reduce((t, r) => t + r.byMethod[k], 0)]),
    ) as Record<LedgerMethod, number>;
    const totals: NetworkReport['totals'] = {
      studentsCount: sum('studentsCount'),
      activeContracts: sum('activeContracts'),
      charged: sum('charged'),
      discount: sum('discount'),
      adjustment: sum('adjustment'),
      accrualNet: sum('accrualNet'),
      collected: sum('collected'),
      byMethod,
      refunds: sum('refunds'),
      netCollected: sum('netCollected'),
      cashShare: null,
      collectionRate: null,
      debt: sum('debt'),
      debtorsCount: sum('debtorsCount'),
      overdue: sum('overdue'),
      advance: sum('advance'),
      advanceCount: sum('advanceCount'),
      openCashDays: rows.reduce((t, r) => t + r.openCashDays.count, 0),
    };
    totals.cashShare = cashShare(byMethod.cash, totals.collected);
    totals.collectionRate = rate(totals.netCollected, totals.accrualNet);

    alerts.sort((x, y) => y.at.getTime() - x.at.getTime());
    return {
      period,
      from,
      to,
      schools: rows,
      months,
      totals,
      alerts: alerts.slice(0, ALERT_CAP),
      generatedAt: new Date(),
      tookMs: Date.now() - t0,
    };
  },

  /** Overview bilan bir xil: faol o'quv yilidagi faol shartnomalar (faol yil bo'lmasa 0) */
  async activeContracts(schId: Types.ObjectId): Promise<number> {
    const year = await AcademicYear.findOne({ schoolId: schId, isActive: true })
      .select('_id')
      .lean();
    if (!year) return 0;
    return Contract.countDocuments({ schoolId: schId, status: 'active', academicYearId: year._id });
  },

  /** Oxirgi 7 kunda yozilgan, summasi chegaradan kam bo'lmagan to'lov stornolari (period=null, asl yozuv payment) */
  async bigReversals(schId: Types.ObjectId, threshold: number, now: Date) {
    const recent = await LedgerEntry.find({
      schoolId: schId,
      type: 'reversal',
      period: null,
      createdAt: { $gte: new Date(now.getTime() - REVERSAL_DAYS * DAY_MS) },
    })
      .select('amount reversesId createdBy createdAt')
      .sort({ createdAt: -1 })
      .lean();
    const big = recent.filter((r) => Math.abs(r.amount) >= threshold && r.reversesId);
    if (big.length === 0) return [];
    const origs = await LedgerEntry.find({
      schoolId: schId,
      _id: { $in: big.map((r) => r.reversesId) },
      type: 'payment',
    })
      .select('receiptNo')
      .lean();
    const origOf = new Map(origs.map((o) => [String(o._id), o]));
    return big
      .filter((r) => origOf.has(String(r.reversesId)))
      .slice(0, ALERT_CAP)
      .map((r) => ({
        at: r.createdAt,
        amount: Math.abs(r.amount),
        receiptNo: origOf.get(String(r.reversesId))?.receiptNo ?? null,
        createdBy: r.createdBy ?? null,
      }));
  },
};

const cashShare = (cash: number, collected: number): number | null =>
  collected > 0 ? Math.round((cash / collected) * 100) : null;

const balanceOf = (v: unknown): number | null => {
  const b = (v as { balance?: unknown } | null)?.balance;
  return typeof b === 'number' ? b : null;
};

async function nameMap(ids: unknown[]): Promise<Map<string, string>> {
  const uniq = [...new Set(ids.map(String))].filter(Boolean);
  if (uniq.length === 0) return new Map();
  const users = await User.find({ _id: { $in: uniq } })
    .select('fullName')
    .lean();
  return new Map(users.map((u) => [String(u._id), u.fullName]));
}
