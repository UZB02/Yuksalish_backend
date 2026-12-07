import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { buildMeta, skipOf } from '../../core/pagination';
import { AcademicYear } from '../../models/AcademicYear';
import { ClassModel as Class } from '../../models/Class';
import { Contract } from '../../models/Contract';
import { LedgerEntry } from '../../models/LedgerEntry';
import { Parent } from '../../models/Parent';
import { ParentLink } from '../../models/ParentLink';
import { Student, type StudentStatus } from '../../models/Student';
import { StudentBalance } from '../../models/StudentBalance';
import { todayTashkent } from '../../utils/clock';
import { escapeRegex } from '../../utils/helpers';
import { getFinanceSettings } from './finance.config';
import { allocate, type AllocEntry } from './student-months.service';

const pad2 = (n: number) => String(n).padStart(2, '0');

export interface DebtorCore {
  studentId: string;
  fullName: string;
  classId: string;
  studentStatus: StudentStatus;
  balance: number;
  overdue: number;
  oldestOverduePeriod: string | null;
  /** Maktab sozlamasidagi to'lov muddati kuni (joriy oy belgisi uchun) */
  dueDay: number;
}

export interface DebtorRow extends DebtorCore {
  className: string;
  payerName: string | null;
}
/** Eksport uchun: to'lovchi telefoni bilan (ro'yxat javobida YO'Q) */
export interface DebtorExportRow extends DebtorRow {
  payerPhone: string | null;
}

export interface DebtorsQuery {
  classId?: string;
  status?: 'all' | 'overdue';
  q?: string;
  includeInactive?: boolean;
  page: number;
  limit: number;
}

/**
 * Qarzdorlar (filtr + kechikkan hisobi), sahifalashsiz. Xotirada ishlaydi: 5000 o'quvchigacha yetarli
 * (har biri bitta $in so'rov: Student, LedgerEntry, Contract; N+1 yo'q).
 *
 * Kechikkan = months() bilan BIR XIL taqsimlash: o'quvchining shartnomasi (faol, yo'q bo'lsa eng oxirgi
 * startDate) tanlanadi, jurnal allocate() (FIFO) dan o'tadi; kechikkan = boshlang'ich (opening) to'lanmagan
 * qismi + muddati o'tgan (bugun > period-dueDay) oylarning qolig'i (due - paid), qoldiqdan oshmaydi.
 * oldestOverduePeriod: qoldig'i bor eng eski kechikkan oy (faqat boshlang'ich qarz bo'lsa null).
 */
export async function computeDebtors(
  schoolId: string,
  opts: { classId?: string; q?: string; includeInactive?: boolean; overdueOnly?: boolean },
): Promise<DebtorCore[]> {
  const schId = new Types.ObjectId(schoolId);
  const balances = await StudentBalance.find({ schoolId: schId, balance: { $gt: 0 } })
    .select('studentId balance')
    .lean();
  if (balances.length === 0) return [];
  const balOf = new Map(balances.map((b) => [String(b.studentId), b.balance]));
  const students = await Student.find({
    schoolId: schId,
    _id: { $in: balances.map((b) => b.studentId) },
    ...(opts.includeInactive ? {} : { status: 'active' }),
    ...(opts.classId ? { classId: new Types.ObjectId(opts.classId) } : {}),
    ...(opts.q ? { fullName: new RegExp(escapeRegex(opts.q.trim()), 'i') } : {}),
  })
    .select('fullName classId status')
    .lean();
  if (students.length === 0) return [];
  const ids = students.map((s) => s._id);

  const [settings, ledger, contracts] = await Promise.all([
    getFinanceSettings(schoolId),
    LedgerEntry.find({ schoolId: schId, studentId: { $in: ids } })
      .select('studentId type amount period contractId')
      .lean(),
    Contract.find({
      schoolId: schId,
      studentId: { $in: ids },
      status: { $in: ['active', 'terminated'] },
    })
      .select('studentId status startDate')
      .sort({ startDate: -1 })
      .lean(),
  ]);
  const entriesOf = new Map<string, AllocEntry[]>();
  for (const r of ledger) {
    const k = String(r.studentId);
    let arr = entriesOf.get(k);
    if (!arr) entriesOf.set(k, (arr = []));
    arr.push({
      type: r.type,
      amount: r.amount,
      period: r.period ?? null,
      contractId: r.contractId ? String(r.contractId) : null,
    });
  }
  // months() bilan bir xil tanlov: faol, yo'q bo'lsa startDate bo'yicha eng yangisi (contracts tartiblangan)
  const contractOf = new Map<string, string>();
  const activeOf = new Map<string, string>();
  for (const c of contracts) {
    const k = String(c.studentId);
    if (!contractOf.has(k)) contractOf.set(k, String(c._id));
    if (c.status === 'active' && !activeOf.has(k)) activeOf.set(k, String(c._id));
  }

  const today = todayTashkent();
  const out: DebtorCore[] = [];
  for (const s of students) {
    const k = String(s._id);
    const balance = balOf.get(k) as number;
    const a = allocate(entriesOf.get(k) ?? [], activeOf.get(k) ?? contractOf.get(k) ?? null, []);
    let overdue = a.openingDue - a.openingPaid;
    let oldest: string | null = null;
    for (const p of [...a.due.keys()].sort()) {
      const rest = (a.due.get(p) as number) - (a.paid.get(p) as number);
      if (rest > 0 && today > `${p}-${pad2(settings.dueDay)}`) {
        overdue += rest;
        if (oldest === null) oldest = p;
      }
    }
    overdue = Math.min(balance, overdue);
    if (opts.overdueOnly && overdue <= 0) continue;
    out.push({
      studentId: k,
      fullName: s.fullName,
      classId: String(s.classId),
      studentStatus: s.status,
      balance,
      overdue,
      oldestOverduePeriod: overdue > 0 ? oldest : null,
      dueDay: settings.dueDay,
    });
  }
  out.sort((x, y) => y.balance - x.balance || x.fullName.localeCompare(y.fullName));
  return out;
}

export const debtorsService = {
  async list(schoolId: string, q: DebtorsQuery) {
    const all = await computeDebtors(schoolId, {
      classId: q.classId,
      q: q.q,
      includeInactive: q.includeInactive ?? false,
      overdueOnly: q.status === 'overdue',
    });
    // totals: filtrdan keyin, sahifalashdan oldin
    const totals = {
      count: all.length,
      sum: all.reduce((t, r) => t + r.balance, 0),
      overdueSum: all.reduce((t, r) => t + r.overdue, 0),
    };
    const page = all.slice(skipOf(q.page, q.limit), skipOf(q.page, q.limit) + q.limit);
    // Sinf filtri uchun: joriy o'quv yili sinflari (finance.view foydalanuvchisida classes ruxsati bo'lmasligi mumkin)
    const year = await AcademicYear.findOne({ schoolId, isActive: true }).select('_id').lean();
    const [items, classDocs] = await Promise.all([
      withDetails(schoolId, page),
      year
        ? Class.find({ schoolId, academicYearId: year._id }).select('name').lean()
        : Promise.resolve([]),
    ]);
    const classes = classDocs
      .map((c) => ({ id: String(c._id), name: c.name }))
      .sort((x, y) => x.name.localeCompare(y.name, 'uz', { numeric: true }));
    return { items, meta: buildMeta(q.page, q.limit, all.length), totals, classes };
  },

  /** Eksport: sahifalashsiz, to'lovchi telefoni bilan. Faqat o'qish. */
  async exportRows(
    schoolId: string,
    q: Omit<DebtorsQuery, 'page' | 'limit'>,
    cap: number,
  ): Promise<{
    rows: DebtorExportRow[];
    totals: { count: number; sum: number; overdueSum: number };
  }> {
    const all = await computeDebtors(schoolId, {
      classId: q.classId,
      q: q.q,
      includeInactive: q.includeInactive ?? false,
      overdueOnly: q.status === 'overdue',
    });
    if (all.length > cap)
      throw AppError.validation(
        `Qarzdorlar soni ${all.length} ta: eksport chegarasi ${cap} qator. Filtr (sinf, kechikkan) bilan toraytiring`,
        [{ path: 'filter', message: `Ko'pi bilan ${cap} qator` }],
      );
    return {
      rows: await withDetails(schoolId, all, true),
      totals: {
        count: all.length,
        sum: all.reduce((t, r) => t + r.balance, 0),
        overdueSum: all.reduce((t, r) => t + r.overdue, 0),
      },
    };
  },
};

/** Sahifadagi qatorlarga sinf nomi va to'lovchi ismi (har biri bitta $in so'rov) */
async function withDetails(schoolId: string, rows: DebtorCore[]): Promise<DebtorRow[]>;
async function withDetails(
  schoolId: string,
  rows: DebtorCore[],
  withPhone: true,
): Promise<DebtorExportRow[]>;
async function withDetails(
  schoolId: string,
  rows: DebtorCore[],
  withPhone = false,
): Promise<DebtorRow[] | DebtorExportRow[]> {
  if (rows.length === 0) return [];
  const schId = new Types.ObjectId(schoolId);
  const sIds = rows.map((r) => new Types.ObjectId(r.studentId));
  const [classes, contracts, links] = await Promise.all([
    Class.find({ schoolId: schId, _id: { $in: rows.map((r) => r.classId) } })
      .select('name')
      .lean(),
    Contract.find({
      schoolId: schId,
      studentId: { $in: sIds },
      status: { $in: ['active', 'terminated'] },
    })
      .select('studentId status payerLinkId')
      .sort({ startDate: -1 })
      .lean(),
    ParentLink.find({ schoolId: schId, studentId: { $in: sIds }, status: { $ne: 'blocked' } })
      .select('studentId parentId isPayer')
      .lean(),
  ]);
  const className = new Map(classes.map((c) => [String(c._id), c.name]));
  const linkById = new Map(links.map((l) => [String(l._id), l]));
  const payerLink = new Map<string, string>(); // studentId -> parentId
  for (const l of links)
    if (l.isPayer && !payerLink.has(String(l.studentId)))
      payerLink.set(String(l.studentId), String(l.parentId));
  const chosen = new Map<string, (typeof contracts)[number]>();
  for (const c of contracts) {
    const k = String(c.studentId);
    const cur = chosen.get(k);
    if (!cur || (c.status === 'active' && cur.status !== 'active')) chosen.set(k, c);
  }
  const parentOf = new Map<string, string>();
  for (const r of rows) {
    const c = chosen.get(r.studentId);
    const l = c?.payerLinkId ? linkById.get(String(c.payerLinkId)) : undefined;
    const pid = l ? String(l.parentId) : payerLink.get(r.studentId);
    if (pid) parentOf.set(r.studentId, pid);
  }
  const parents = parentOf.size
    ? await Parent.find({ _id: { $in: [...new Set(parentOf.values())] } })
        .select('fullName phone')
        .lean()
    : [];
  const nameOf = new Map(parents.map((p) => [String(p._id), p.fullName]));
  const phoneOf = new Map(parents.map((p) => [String(p._id), p.phone]));
  return rows.map((r) => ({
    ...r,
    className: className.get(r.classId) ?? '',
    payerName: nameOf.get(parentOf.get(r.studentId) ?? '') ?? null,
    ...(withPhone ? { payerPhone: phoneOf.get(parentOf.get(r.studentId) ?? '') ?? null } : {}),
  }));
}
