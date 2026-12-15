import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { AcademicYear } from '../../models/AcademicYear';
import { AdmissionTarget } from '../../models/AdmissionTarget';
import { ClassModel } from '../../models/Class';
import { Lead, LEAD_OPEN_STAGES, type LeadSource } from '../../models/Lead';
import { LeadSourceCost } from '../../models/LeadSourceCost';
import { LeadTask } from '../../models/LeadTask';
import { Student } from '../../models/Student';
import { addDaysStr, clock, todayTashkent } from '../../utils/clock';
import { periodsInRange } from '../finance/finance.period';
import {
  admissionDays,
  firstContactHours,
  funnel,
  lostReasons,
  pct,
  sourcesTable,
  staffTable,
  totalCost,
  type CohortLead,
} from './leads.reports.calc';
import { ensureDerivedFields } from './leads.derived';
import type { LeadCtx } from './leads.gate';
import type { ReportQuery } from './leads.reports.schema';
import { userNames } from './leads.shared';

/** Davr chegarasi: 2 yil (731 kun, kabisa yili) */
export const MAX_PERIOD_DAYS = 731;
const TZ = '+05:00';

export interface Range {
  from: string;
  to: string;
  start: Date;
  /** Eksklyuziv */
  end: Date;
}

/** from/to (Toshkent kunlari, ikkalasi kiradi). Standart: oxirgi 90 kun. 2 yildan oshsa 400 */
export function resolveRange(q: { from?: string; to?: string }): Range {
  const to = q.to ?? todayTashkent();
  const from = q.from ?? addDaysStr(to, -89);
  if (from > to) throw AppError.validation("Davr boshi oxiridan keyin bo'lmasligi kerak");
  if (addDaysStr(from, MAX_PERIOD_DAYS) <= to)
    throw AppError.validation('Davr ko`pi bilan 2 yil bo`lishi mumkin');
  return {
    from,
    to,
    start: new Date(`${from}T00:00:00${TZ}`),
    end: new Date(`${addDaysStr(to, 1)}T00:00:00${TZ}`),
  };
}

const oid = (v: string | Types.ObjectId) => new Types.ObjectId(String(v));

/** O'quv yili: aniq berilsa shu maktabniki bo'lishi shart, aks holda faol yil (yo'q bo'lsa eng oxirgisi) */
export async function resolveYear(schoolId: string, academicYearId?: string) {
  if (academicYearId) {
    const y = await AcademicYear.findOne({ _id: academicYearId, schoolId }).select('name').lean();
    if (!y) throw AppError.notFound("O'quv yili topilmadi");
    return { id: String(y._id), name: y.name };
  }
  const y =
    (await AcademicYear.findOne({ schoolId, isActive: true }).select('name').lean()) ??
    (await AcademicYear.findOne({ schoolId }).sort({ startDate: -1 }).select('name').lean());
  return y ? { id: String(y._id), name: y.name } : null;
}

type LeanCohort = {
  stage: string;
  maxStage?: CohortLead['maxStage'];
  source: string;
  ownerId?: Types.ObjectId | null;
  createdAt: Date;
  firstContactAt?: Date | null;
  convertedAt?: Date | null;
  lostReason?: string | null;
};

const toCohort = (l: LeanCohort): CohortLead => ({
  stage: l.stage,
  maxStage: l.maxStage ?? null,
  source: l.source,
  ownerId: l.ownerId ? String(l.ownerId) : null,
  createdAt: l.createdAt,
  firstContactAt: l.firstContactAt ?? null,
  convertedAt: l.convertedAt ?? null,
  lostReason: l.lostReason ?? null,
});

/** Davrda yaratilgan lidlar (kogorta). ownerScope='own' bo'lsa faqat o'zinikilar */
export async function loadCohort(
  schoolId: string,
  start: Date,
  end: Date,
  f: { ownerId?: string | null; source?: string; academicYearId?: string; ownOnly?: string | null },
): Promise<CohortLead[]> {
  await ensureDerivedFields(schoolId);
  const owner = f.ownOnly ?? f.ownerId ?? null;
  const docs = await Lead.find({
    schoolId: oid(schoolId),
    isDeleted: false,
    createdAt: { $gte: start, $lt: end },
    ...(owner ? { ownerId: oid(owner) } : {}),
    ...(f.source ? { source: f.source as LeadSource } : {}),
    ...(f.academicYearId ? { targetAcademicYearId: oid(f.academicYearId) } : {}),
  })
    .select('stage maxStage source ownerId createdAt firstContactAt convertedAt lostReason')
    .lean();
  return (docs as LeanCohort[]).map(toCohort);
}

/** Davr oylari ('YYYY-MM') bo'yicha manba xarajatlari: Map<source, jami>. Yozuv yo'q manba kiritilmaydi */
export async function costsBySource(
  schoolId: string,
  from: string,
  to: string,
  source?: string,
): Promise<Map<string, number>> {
  const rows = await LeadSourceCost.aggregate<{ _id: string; total: number }>([
    {
      $match: {
        schoolId: oid(schoolId),
        period: { $in: periodsInRange(from.slice(0, 7), to.slice(0, 7)) },
        ...(source ? { source } : {}),
      },
    },
    { $group: { _id: '$source', total: { $sum: '$amount' } } },
  ]);
  return new Map(rows.map((r) => [r._id, r.total]));
}

async function overdueTasks(schoolId: string, ownerId?: string): Promise<Map<string, number>> {
  const rows = await LeadTask.aggregate<{ _id: Types.ObjectId; n: number }>([
    {
      $match: {
        schoolId: oid(schoolId),
        status: 'open',
        dueAt: { $lt: clock.now() },
        assigneeId: ownerId ? oid(ownerId) : { $ne: null },
      },
    },
    { $group: { _id: '$assigneeId', n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.n]));
}

/** Sinflar bo'yicha bo'sh joy: capacity belgilangan sinflar yig'indisi */
async function seatsByGrade(schoolId: string, yearId: string) {
  const classes = await ClassModel.find({
    schoolId: oid(schoolId),
    academicYearId: oid(yearId),
    isArchived: false,
  })
    .select('grade capacity')
    .lean();
  const counts = classes.length
    ? await Student.aggregate<{ _id: Types.ObjectId; n: number }>([
        {
          $match: {
            schoolId: oid(schoolId),
            classId: { $in: classes.map((c) => c._id) },
            status: 'active',
            isDeleted: false,
          },
        },
        { $group: { _id: '$classId', n: { $sum: 1 } } },
      ])
    : [];
  const countOf = new Map(counts.map((c) => [String(c._id), c.n]));
  const by = new Map<
    number,
    { classes: number; capacity: number; students: number; free: number; unlimited: boolean }
  >();
  for (const c of classes) {
    const s = by.get(c.grade) ?? {
      classes: 0,
      capacity: 0,
      students: 0,
      free: 0,
      unlimited: false,
    };
    const n = countOf.get(String(c._id)) ?? 0;
    s.classes += 1;
    if (c.capacity == null) s.unlimited = true;
    else {
      s.capacity += c.capacity;
      s.students += n;
      s.free += Math.max(0, c.capacity - n);
    }
    by.set(c.grade, s);
  }
  return by;
}

/** Qabul rejasi: sinf bo'yicha reja/fakt (davrga bog'liq emas, o'quv yili bo'yicha) */
export async function planSection(schoolId: string, year: { id: string; name: string } | null) {
  if (!year) return { academicYear: null, rows: [], total: planTotal([]) };
  const [targets, agg, wait, seats] = await Promise.all([
    AdmissionTarget.find({ schoolId: oid(schoolId), academicYearId: oid(year.id) }).lean(),
    Lead.aggregate<{ _id: { g: number | null; s: string }; n: number }>([
      {
        $match: {
          schoolId: oid(schoolId),
          isDeleted: false,
          targetAcademicYearId: oid(year.id),
          stage: { $ne: 'lost' },
        },
      },
      { $group: { _id: { g: '$targetGrade', s: '$stage' }, n: { $sum: 1 } } },
    ]),
    Lead.aggregate<{ _id: number; n: number }>([
      {
        $match: {
          schoolId: oid(schoolId),
          isDeleted: false,
          stage: { $in: [...LEAD_OPEN_STAGES] },
          'waitlist.grade': { $ne: null },
          'waitlist.academicYearId': oid(year.id),
        },
      },
      { $group: { _id: '$waitlist.grade', n: { $sum: 1 } } },
    ]),
    seatsByGrade(schoolId, year.id),
  ]);
  const targetOf = new Map(targets.map((t) => [t.grade, t.targetCount]));
  const waitOf = new Map(wait.map((w) => [w._id, w.n]));
  const rows = Array.from({ length: 12 }, (_, grade) => {
    const n = (stage: string) => agg.find((a) => a._id.g === grade && a._id.s === stage)?.n ?? 0;
    const admitted = n('won');
    const contract = n('offer');
    const open = n('new') + n('contacted') + n('visit') + n('assessment');
    const target = targetOf.get(grade) ?? 0;
    return {
      grade,
      target,
      admitted,
      contract,
      /** Ochiq lidlar: shartnoma bosqichidagilarsiz (ustunlar kesishmaydi) */
      open,
      /** Kutish ro'yxatida (ochiq lidlardan, qo'shimcha ma'lumot) */
      waitlist: waitOf.get(grade) ?? 0,
      fulfilmentPercent: pct(admitted, target),
      seats: seats.get(grade) ?? null,
    };
  });
  return { academicYear: year, rows, total: planTotal(rows) };
}

function planTotal(
  rows: { target: number; admitted: number; contract: number; open: number; waitlist: number }[],
) {
  const sum = (k: 'target' | 'admitted' | 'contract' | 'open' | 'waitlist') =>
    rows.reduce((a, r) => a + r[k], 0);
  const target = sum('target');
  const admitted = sum('admitted');
  return {
    target,
    admitted,
    contract: sum('contract'),
    open: sum('open'),
    waitlist: sum('waitlist'),
    fulfilmentPercent: pct(admitted, target),
  };
}

/** Talab: ochiq lidlar maqsad sinf va yo'nalish bo'yicha */
async function demandSection(schoolId: string, academicYearId?: string) {
  const rows = await Lead.aggregate<{ _id: { g: number | null; d: string | null }; n: number }>([
    {
      $match: {
        schoolId: oid(schoolId),
        isDeleted: false,
        stage: { $in: [...LEAD_OPEN_STAGES] },
        ...(academicYearId ? { targetAcademicYearId: oid(academicYearId) } : {}),
      },
    },
    { $group: { _id: { g: '$targetGrade', d: '$direction' }, n: { $sum: 1 } } },
  ]);
  return rows
    .map((r) => ({ grade: r._id.g ?? null, direction: r._id.d ?? null, count: r.n }))
    .sort(
      (a, b) =>
        (a.grade ?? 99) - (b.grade ?? 99) ||
        b.count - a.count ||
        String(a.direction).localeCompare(String(b.direction)),
    );
}

export type SummaryReport = Awaited<ReturnType<typeof leadReportsService.summary>>;

export const leadReportsService = {
  async summary(lc: LeadCtx, q: ReportQuery) {
    const r = resolveRange(q);
    const schoolId = lc.schoolId;
    const [cohort, costs, overdue, year] = await Promise.all([
      loadCohort(schoolId, r.start, r.end, { ...q, ownOnly: lc.ownOnly }),
      costsBySource(schoolId, r.from, r.to, q.source),
      overdueTasks(schoolId, q.ownerId),
      resolveYear(schoolId, q.academicYearId),
    ]);
    const [plan, demand] = await Promise.all([
      planSection(schoolId, year),
      demandSection(schoolId, q.academicYearId),
    ]);
    const names = await userNames([...cohort.map((l) => l.ownerId), ...overdue.keys()]);
    const total = totalCost(costs);
    const won = cohort.filter((l) => l.stage === 'won').length;
    return {
      period: { from: r.from, to: r.to },
      filters: {
        academicYearId: q.academicYearId ?? null,
        ownerId: q.ownerId ?? null,
        source: q.source ?? null,
      },
      funnel: funnel(cohort),
      lostReasons: lostReasons(cohort),
      sources: {
        rows: sourcesTable(cohort, costs),
        total: {
          leads: cohort.length,
          won,
          conversionPercent: pct(won, cohort.length),
          avgAdmissionDays: admissionDays(cohort),
          cost: total,
          costPerLead: total === null || !cohort.length ? null : Math.round(total / cohort.length),
          costPerStudent: total === null || !won ? null : Math.round(total / won),
        },
      },
      staff: staffTable(cohort, overdue).map((s) => ({
        ...s,
        fullName: s.ownerId ? (names.get(s.ownerId) ?? null) : null,
      })),
      plan,
      demand,
    };
  },

  /** Lidlar sahifasi kartalari: oxirgi 30 kun kogortasi */
  async kpi(lc: LeadCtx) {
    const end = clock.now();
    const start = new Date(end.getTime() - 30 * 86_400_000);
    const cohort = await loadCohort(lc.schoolId, start, new Date(end.getTime() + 1), {
      ownOnly: lc.ownOnly,
    });
    const won = cohort.filter((l) => l.stage === 'won').length;
    const fc = firstContactHours(cohort);
    return {
      days: 30,
      leads: cohort.length,
      won,
      conversionPercent: pct(won, cohort.length),
      avgFirstContactHours: fc.avg,
      contactedCount: fc.count,
    };
  },
};
