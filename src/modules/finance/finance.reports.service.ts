import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { AcademicYear } from '../../models/AcademicYear';
import { ClassModel as Class } from '../../models/Class';
import { Contract } from '../../models/Contract';
import { Discount, type DiscountKind } from '../../models/Discount';
import { LEDGER_METHODS, LedgerEntry, type LedgerMethod } from '../../models/LedgerEntry';
import { Student } from '../../models/Student';
import { StudentBalance } from '../../models/StudentBalance';
import { User } from '../../models/User';
import { isId } from '../../utils/helpers';
import { computeDebtors } from './debtors.service';
import { daysInMonth, periodsInRange } from './finance.period';
import { CASH_DATE, loadLedgerGroups, loadPeriodReversals } from './ledger.groups';

/** Faqat o'qish: bu fayldagi hech narsa jurnalga yoki balansga yozmaydi */
export const MAX_MONTHS = 24;
export const NO_CLASS = 'Sinfsiz';

export interface YearInfo {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  periods: string[];
}

export async function resolveYear(schoolId: string, academicYearId?: string): Promise<YearInfo> {
  if (academicYearId !== undefined && !isId(academicYearId))
    throw AppError.notFound("O'quv yili topilmadi");
  const y = await AcademicYear.findOne(
    academicYearId ? { _id: academicYearId, schoolId } : { schoolId, isActive: true },
  )
    .select('name startDate endDate')
    .lean();
  if (!y) throw AppError.notFound("O'quv yili topilmadi");
  const startDate = y.startDate.toISOString().slice(0, 10);
  const endDate = y.endDate.toISOString().slice(0, 10);
  return {
    id: String(y._id),
    name: y.name,
    startDate,
    endDate,
    periods: periodsInRange(startDate.slice(0, 7), endDate.slice(0, 7)),
  };
}

export const rate = (paid: number, charged: number): number | null =>
  charged > 0 ? Math.round((Math.min(Math.max(paid, 0), charged) / charged) * 100) : null;

// ---------- Oylik ----------
export interface MonthlyRow {
  charged: number;
  /** Chegirma summasi (musbat son; storno hisobga olingan) */
  discount: number;
  /** Tuzatish (ishorali: musbat = qarz oshdi) */
  adjustment: number;
  /** charged - discount + adjustment */
  accrualNet: number;
  /** To'lovlar (storno ayirilgan), kassa sanasi oyi bo'yicha */
  collected: number;
  byMethod: Record<LedgerMethod, number>;
  refunds: number;
  netCollected: number;
}
export type MonthlyReport = {
  from: string;
  to: string;
  months: ({ period: string } & MonthlyRow)[];
  totals: MonthlyRow;
};

const emptyRow = (): MonthlyRow => ({
  charged: 0,
  discount: 0,
  adjustment: 0,
  accrualNet: 0,
  collected: 0,
  byMethod: Object.fromEntries(LEDGER_METHODS.map((m) => [m, 0])) as Record<LedgerMethod, number>,
  refunds: 0,
  netCollected: 0,
});

export async function monthlyReport(
  schoolId: string,
  q: { from?: string; to?: string },
): Promise<MonthlyReport> {
  let { from, to } = q;
  if (!from || !to) {
    const y = await resolveYear(schoolId);
    from ??= y.periods[0] as string;
    to ??= y.periods[y.periods.length - 1] as string;
  }
  if (from > to)
    throw AppError.validation("Boshlanish oyi tugash oyidan keyin bo'lmasin", [
      { path: 'from', message: "from <= to bo'lishi kerak" },
    ]);
  const periods = periodsInRange(from, to);
  if (periods.length > MAX_MONTHS)
    throw AppError.validation(`Oraliq ${MAX_MONTHS} oydan oshmasin`, [
      { path: 'to', message: `Ko'pi bilan ${MAX_MONTHS} oy` },
    ]);
  const schId = new Types.ObjectId(schoolId);
  const [{ a, b }, revs] = await Promise.all([loadLedgerGroups(schId), loadPeriodReversals(schId)]);

  const rows = new Map(periods.map((p) => [p, emptyRow()]));
  const cash = (cm: string, method: LedgerMethod | null, signed: number, refund: boolean) => {
    const r = rows.get(cm);
    if (!r) return;
    if (refund) r.refunds += signed;
    else {
      r.collected -= signed;
      if (method) r.byMethod[method] -= signed;
    }
  };
  for (const g of a) {
    const { type, period, cm, method } = g._id;
    if (type === 'payment') cash(cm, method, g.s, false);
    else if (type === 'refund') cash(cm, method, g.s, true);
    else if (type === 'reversal' || !period) continue;
    else {
      const r = rows.get(period);
      if (!r) continue;
      if (type === 'charge') r.charged += g.s;
      else if (type === 'discount') r.discount -= g.s;
      else r.adjustment += g.s;
    }
  }
  // Period'li storno: o'z turiga (asl yozuv turi bo'yicha) qo'shiladi
  for (const g of revs) {
    const r = rows.get(g._id.period);
    if (!r) continue;
    if (g._id.orig === 'charge') r.charged += g.s;
    else if (g._id.orig === 'discount') r.discount -= g.s;
    else r.adjustment += g.s;
  }
  // period=null storno: asl to'lov/qaytarish turi va usuli bo'yicha
  for (const g of b) cash(g._id.cm, g._id.method, g.s, g._id.orig === 'refund');

  const totals = emptyRow();
  const months = periods.map((period) => {
    const r = rows.get(period) as MonthlyRow;
    r.accrualNet = r.charged - r.discount + r.adjustment;
    r.netCollected = r.collected - r.refunds;
    totals.charged += r.charged;
    totals.discount += r.discount;
    totals.adjustment += r.adjustment;
    totals.collected += r.collected;
    totals.refunds += r.refunds;
    for (const m of LEDGER_METHODS) totals.byMethod[m] += r.byMethod[m];
    return { period, ...r };
  });
  totals.accrualNet = totals.charged - totals.discount + totals.adjustment;
  totals.netCollected = totals.collected - totals.refunds;
  return { from, to, months, totals };
}

// ---------- Sinflar ----------
export interface ClassRow {
  classId: string | null;
  className: string;
  studentsCount: number;
  charged: number;
  discount: number;
  paid: number;
  debt: number;
  overdue: number;
  advance: number;
  collectionRate: number | null;
}
export interface ClassesReport {
  academicYearId: string;
  academicYearName: string;
  startDate: string;
  endDate: string;
  classes: ClassRow[];
  totals: Omit<ClassRow, 'classId' | 'className'>;
}

export async function classesReport(
  schoolId: string,
  academicYearId?: string,
): Promise<ClassesReport> {
  const year = await resolveYear(schoolId, academicYearId);
  const schId = new Types.ObjectId(schoolId);
  const inYear = new Set(year.periods);

  const [accr, revs, pay, payRev, contracts, balances, debtors] = await Promise.all([
    LedgerEntry.aggregate<{ _id: { studentId: Types.ObjectId; type: string }; s: number }>([
      {
        $match: {
          schoolId: schId,
          type: { $in: ['charge', 'discount', 'adjustment'] },
          period: { $in: year.periods },
        },
      },
      { $group: { _id: { studentId: '$studentId', type: '$type' }, s: { $sum: '$amount' } } },
    ]),
    loadPeriodReversals(schId, true),
    LedgerEntry.aggregate<{ _id: { studentId: Types.ObjectId; cm: string }; s: number }>([
      { $match: { schoolId: schId, type: { $in: ['payment', 'refund'] } } },
      { $addFields: { cd: CASH_DATE } },
      {
        $group: {
          _id: { studentId: '$studentId', cm: { $substrBytes: ['$cd', 0, 7] } },
          s: { $sum: '$amount' },
        },
      },
    ]),
    LedgerEntry.aggregate<{ _id: { studentId: Types.ObjectId; cm: string }; s: number }>([
      { $match: { schoolId: schId, type: 'reversal', period: null } },
      {
        $lookup: {
          from: LedgerEntry.collection.name,
          localField: 'reversesId',
          foreignField: '_id',
          as: 'orig',
        },
      },
      { $unwind: '$orig' },
      { $match: { 'orig.type': { $in: ['payment', 'refund'] } } },
      { $addFields: { cd: CASH_DATE } },
      {
        $group: {
          _id: { studentId: '$studentId', cm: { $substrBytes: ['$cd', 0, 7] } },
          s: { $sum: '$amount' },
        },
      },
    ]),
    Contract.find({
      schoolId: schId,
      academicYearId: new Types.ObjectId(year.id),
      status: { $in: ['active', 'terminated'] },
    })
      .select('studentId')
      .lean(),
    StudentBalance.find({ schoolId: schId, balance: { $ne: 0 } })
      .select('studentId balance')
      .lean(),
    computeDebtors(schoolId, { includeInactive: true }),
  ]);

  interface Acc {
    charged: number;
    discount: number;
    paid: number;
    debt: number;
    advance: number;
    overdue: number;
    contract: boolean;
  }
  const per = new Map<string, Acc>();
  const of = (id: unknown): Acc => {
    const k = String(id);
    let a = per.get(k);
    if (!a)
      per.set(
        k,
        (a = {
          charged: 0,
          discount: 0,
          paid: 0,
          debt: 0,
          advance: 0,
          overdue: 0,
          contract: false,
        }),
      );
    return a;
  };
  for (const g of accr) {
    const a = of(g._id.studentId);
    a.charged += g.s;
    if (g._id.type === 'discount') a.discount -= g.s;
  }
  for (const g of revs) {
    if (!inYear.has(g._id.period)) continue;
    const a = of(g._id.studentId);
    a.charged += g.s;
    if (g._id.orig === 'discount') a.discount -= g.s;
  }
  for (const g of [...pay, ...payRev]) if (inYear.has(g._id.cm)) of(g._id.studentId).paid -= g.s;
  for (const c of contracts) of(c.studentId).contract = true;
  for (const bl of balances) {
    const a = of(bl.studentId);
    if (bl.balance > 0) a.debt = bl.balance;
    else a.advance = -bl.balance;
  }
  for (const d of debtors) of(d.studentId).overdue = d.overdue;

  const students = await Student.find({
    schoolId: schId,
    _id: { $in: [...per.keys()].map((k) => new Types.ObjectId(k)) },
  })
    .select('classId')
    .lean();
  const classOf = new Map(students.map((s) => [String(s._id), String(s.classId)]));
  const classDocs = await Class.find({
    schoolId: schId,
    _id: { $in: [...new Set(classOf.values())].map((k) => new Types.ObjectId(k)) },
  })
    .select('name')
    .lean();
  const nameOf = new Map(classDocs.map((c) => [String(c._id), c.name]));

  const byClass = new Map<string | null, ClassRow>();
  const blank = (classId: string | null): ClassRow => ({
    classId,
    className: classId ? (nameOf.get(classId) as string) : NO_CLASS,
    studentsCount: 0,
    charged: 0,
    discount: 0,
    paid: 0,
    debt: 0,
    overdue: 0,
    advance: 0,
    collectionRate: null,
  });
  for (const [sid, a] of per) {
    const cid = classOf.get(sid);
    const key = cid && nameOf.has(cid) ? cid : null;
    let r = byClass.get(key);
    if (!r) byClass.set(key, (r = blank(key)));
    if (a.contract) r.studentsCount += 1;
    r.charged += a.charged;
    r.discount += a.discount;
    r.paid += a.paid;
    r.debt += a.debt;
    r.overdue += a.overdue;
    r.advance += a.advance;
  }
  const classes = [...byClass.values()].sort((x, y) => {
    if ((x.classId === null) !== (y.classId === null)) return x.classId === null ? 1 : -1;
    return x.className.localeCompare(y.className, 'uz', { numeric: true });
  });
  const totals = {
    studentsCount: 0,
    charged: 0,
    discount: 0,
    paid: 0,
    debt: 0,
    overdue: 0,
    advance: 0,
    collectionRate: null as number | null,
  };
  for (const r of classes) {
    r.collectionRate = rate(r.paid, r.charged);
    totals.studentsCount += r.studentsCount;
    totals.charged += r.charged;
    totals.discount += r.discount;
    totals.paid += r.paid;
    totals.debt += r.debt;
    totals.overdue += r.overdue;
    totals.advance += r.advance;
  }
  totals.collectionRate = rate(totals.paid, totals.charged);
  return {
    academicYearId: year.id,
    academicYearName: year.name,
    startDate: year.startDate,
    endDate: year.endDate,
    classes,
    totals,
  };
}

// ---------- Chegirmalar ----------
export interface DiscountReportRow {
  id: string;
  studentId: string;
  studentName: string;
  className: string;
  contractId: string;
  contractNumber: string;
  percent: number;
  periods: string[];
  kind: DiscountKind;
  reason: string;
  status: 'active' | 'revoked';
  approvedByName: string | null;
  createdAt: Date;
  /** Jurnaldagi chegirma yozuvlari summasi (musbat, storno ayirilgan) */
  givenAmount: number;
  /** true: shu shartnoma+oyda bir nechta chegirma bor edi, summa foizlarga mutanosib bo'lingan (taxminiy) */
  shared: boolean;
}
export interface DiscountsReport {
  academicYearId: string;
  academicYearName: string;
  startDate: string;
  endDate: string;
  /** Jurnalda chegirmaga bog'liqlik maydoni yo'q: summa contractId+period bo'yicha olinadi */
  basis: 'contract_period';
  items: DiscountReportRow[];
  byKind: { kind: DiscountKind; count: number; givenAmount: number }[];
  totals: { count: number; givenAmount: number };
}

export async function discountsReport(
  schoolId: string,
  q: { academicYearId?: string; kind?: DiscountKind; status?: 'active' | 'revoked' },
): Promise<DiscountsReport> {
  const year = await resolveYear(schoolId, q.academicYearId);
  const schId = new Types.ObjectId(schoolId);
  const contracts = await Contract.find({
    schoolId: schId,
    academicYearId: new Types.ObjectId(year.id),
  })
    .select('number')
    .lean();
  const numberOf = new Map(contracts.map((c) => [String(c._id), c.number]));
  const cIds = contracts.map((c) => c._id);

  // Shartnomadagi BARCHA chegirmalar (taqsimot uchun), filtr faqat ko'rsatishga
  const all = await Discount.find({ schoolId: schId, contractId: { $in: cIds } })
    .sort({ createdAt: -1, _id: -1 })
    .lean();
  const ledger = await LedgerEntry.find({
    schoolId: schId,
    type: 'discount',
    contractId: { $in: cIds },
  })
    .select('contractId period amount')
    .lean();
  const reversals = ledger.length
    ? await LedgerEntry.find({
        schoolId: schId,
        type: 'reversal',
        reversesId: { $in: ledger.map((l) => l._id) },
      })
        .select('contractId period amount')
        .lean()
    : [];
  // given[contract|period] = -(discount + uning stornosi), musbat
  const given = new Map<string, number>();
  for (const e of [...ledger, ...reversals]) {
    if (!e.period) continue;
    const k = `${e.contractId}|${e.period}`;
    given.set(k, (given.get(k) ?? 0) - e.amount);
  }
  const weights = new Map<string, number>(); // contract|period -> foizlar yig'indi
  const counts = new Map<string, number>();
  for (const d of all)
    for (const p of d.periods) {
      const k = `${d.contractId}|${p}`;
      weights.set(k, (weights.get(k) ?? 0) + d.percent);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }

  const shown = all.filter(
    (d) => (!q.kind || d.kind === q.kind) && (!q.status || d.status === q.status),
  );
  const [students, users] = await Promise.all([
    Student.find({ schoolId: schId, _id: { $in: shown.map((d) => d.studentId) } })
      .select('fullName classId')
      .lean(),
    User.find({ _id: { $in: shown.map((d) => d.approvedBy).filter(Boolean) } })
      .select('fullName')
      .lean(),
  ]);
  const classDocs = await Class.find({
    schoolId: schId,
    _id: { $in: students.map((s) => s.classId) },
  })
    .select('name')
    .lean();
  const stOf = new Map(students.map((s) => [String(s._id), s]));
  const clsOf = new Map(classDocs.map((c) => [String(c._id), c.name]));
  const usrOf = new Map(users.map((u) => [String(u._id), u.fullName]));

  const byKind = new Map<DiscountKind, { count: number; givenAmount: number }>();
  const items = shown.map((d): DiscountReportRow => {
    let amount = 0;
    let shared = false;
    for (const p of d.periods) {
      const k = `${d.contractId}|${p}`;
      const g = given.get(k) ?? 0;
      if ((counts.get(k) as number) > 1) {
        shared = true;
        amount += (g * d.percent) / (weights.get(k) as number);
      } else amount += g;
    }
    const givenAmount = Math.round(amount);
    const st = stOf.get(String(d.studentId));
    const bk = byKind.get(d.kind) ?? { count: 0, givenAmount: 0 };
    bk.count += 1;
    bk.givenAmount += givenAmount;
    byKind.set(d.kind, bk);
    return {
      id: String(d._id),
      studentId: String(d.studentId),
      studentName: st?.fullName ?? '',
      className: st ? (clsOf.get(String(st.classId)) ?? NO_CLASS) : NO_CLASS,
      contractId: String(d.contractId),
      contractNumber: numberOf.get(String(d.contractId)) ?? '',
      percent: d.percent,
      periods: [...d.periods].sort(),
      kind: d.kind,
      reason: d.reason,
      status: d.status,
      approvedByName: d.approvedBy ? (usrOf.get(String(d.approvedBy)) ?? null) : null,
      createdAt: d.createdAt,
      givenAmount,
      shared,
    };
  });
  const kinds = [...byKind.entries()].map(([kind, v]) => ({ kind, ...v }));
  return {
    academicYearId: year.id,
    academicYearName: year.name,
    startDate: year.startDate,
    endDate: year.endDate,
    basis: 'contract_period',
    items,
    byKind: kinds,
    totals: {
      count: items.length,
      givenAmount: kinds.reduce((t, k) => t + k.givenAmount, 0),
    },
  };
}

/** 'YYYY-MM' oyning oxirgi kuni ('YYYY-MM-DD') */
export const endOfPeriod = (p: string): string => `${p}-${String(daysInMonth(p)).padStart(2, '0')}`;
