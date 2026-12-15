import { LEAD_FUNNEL_STAGES, LEAD_OPEN_STAGES, type LeadFunnelStage } from '../../models/Lead';
import { stageRank } from './leads.derived';

/** Hisobot hisoblari: toza funksiyalar (DB yo'q), aniq ma'lumotli testlar uchun */

export interface CohortLead {
  stage: string;
  maxStage: LeadFunnelStage | null;
  source: string;
  ownerId: string | null;
  createdAt: Date;
  firstContactAt: Date | null;
  convertedAt: Date | null;
  lostReason: string | null;
}

export const round1 = (n: number): number => Math.round(n * 10) / 10;
/** n/d foiz (1 xona), d = 0 bo'lsa null */
export const pct = (n: number, d: number): number | null => (d > 0 ? round1((n / d) * 100) : null);
const avg = (xs: number[]): number | null =>
  xs.length ? round1(xs.reduce((a, b) => a + b, 0) / xs.length) : null;

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Birinchi aloqagacha kalendar soatlar (manfiy bo'lmaydi) */
export function firstContactHours(leads: CohortLead[]): { avg: number | null; count: number } {
  const hs = leads
    .filter((l) => l.firstContactAt)
    .map((l) => Math.max(0, (l.firstContactAt!.getTime() - l.createdAt.getTime()) / HOUR));
  return { avg: avg(hs), count: hs.length };
}

export function admissionDays(leads: CohortLead[]): number | null {
  return avg(
    leads
      .filter((l) => l.stage === 'won' && l.convertedAt)
      .map((l) => Math.max(0, (l.convertedAt!.getTime() - l.createdAt.getTime()) / DAY)),
  );
}

const reached = (l: CohortLead, i: number) => stageRank(l.maxStage ?? (l.stage as never)) >= i;

export function funnel(leads: CohortLead[]) {
  const total = leads.length;
  const won = leads.filter((l) => l.stage === 'won').length;
  const lost = leads.filter((l) => l.stage === 'lost').length;
  let prev = total;
  const stages = LEAD_FUNNEL_STAGES.map((stage, i) => {
    const n = leads.filter((l) => reached(l, i)).length;
    const row = { stage, reached: n, fromPrevPercent: pct(n, prev), ofTotalPercent: pct(n, total) };
    prev = n;
    return row;
  });
  return {
    total,
    won,
    lost,
    open: leads.filter((l) => (LEAD_OPEN_STAGES as readonly string[]).includes(l.stage)).length,
    conversionPercent: pct(won, total),
    stages,
  };
}

export function lostReasons(leads: CohortLead[]) {
  const lost = leads.filter((l) => l.stage === 'lost');
  const m = new Map<string | null, number>();
  for (const l of lost) m.set(l.lostReason ?? null, (m.get(l.lostReason ?? null) ?? 0) + 1);
  return [...m.entries()]
    .map(([reason, count]) => ({ reason, count, sharePercent: pct(count, lost.length) }))
    .sort((a, b) => b.count - a.count || String(a.reason).localeCompare(String(b.reason)));
}

export interface SourceRow {
  source: string;
  leads: number;
  won: number;
  conversionPercent: number | null;
  avgAdmissionDays: number | null;
  /** Davr oylari bo'yicha kiritilgan xarajat; kiritilmagan bo'lsa null */
  cost: number | null;
  costPerLead: number | null;
  costPerStudent: number | null;
}

const perUnit = (cost: number | null, n: number): number | null =>
  cost === null || n === 0 ? null : Math.round(cost / n);

export function sourcesTable(leads: CohortLead[], costBySource: Map<string, number>): SourceRow[] {
  const keys = new Set<string>([...leads.map((l) => l.source), ...costBySource.keys()]);
  const rows = [...keys].map((source) => {
    const ls = leads.filter((l) => l.source === source);
    const won = ls.filter((l) => l.stage === 'won').length;
    const cost = costBySource.has(source) ? costBySource.get(source)! : null;
    return {
      source,
      leads: ls.length,
      won,
      conversionPercent: pct(won, ls.length),
      avgAdmissionDays: admissionDays(ls),
      cost,
      costPerLead: perUnit(cost, ls.length),
      costPerStudent: perUnit(cost, won),
    };
  });
  return rows.sort((a, b) => b.leads - a.leads || a.source.localeCompare(b.source));
}

export function totalCost(costBySource: Map<string, number>): number | null {
  return costBySource.size ? [...costBySource.values()].reduce((a, b) => a + b, 0) : null;
}

export interface StaffRow {
  ownerId: string | null;
  assigned: number;
  avgFirstContactHours: number | null;
  overdueTasks: number;
  won: number;
  conversionPercent: number | null;
}

export function staffTable(leads: CohortLead[], overdue: Map<string, number>): StaffRow[] {
  const keys = new Set<string | null>(leads.map((l) => l.ownerId));
  for (const k of overdue.keys()) keys.add(k);
  const rows = [...keys].map((ownerId) => {
    const ls = leads.filter((l) => l.ownerId === ownerId);
    const won = ls.filter((l) => l.stage === 'won').length;
    return {
      ownerId,
      assigned: ls.length,
      avgFirstContactHours: firstContactHours(ls).avg,
      overdueTasks: ownerId ? (overdue.get(ownerId) ?? 0) : 0,
      won,
      conversionPercent: pct(won, ls.length),
    };
  });
  return rows.sort(
    (a, b) => b.assigned - a.assigned || String(a.ownerId).localeCompare(String(b.ownerId)),
  );
}
