import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { AcademicYear } from '../../models/AcademicYear';
import { AdmissionTarget } from '../../models/AdmissionTarget';
import { Lead } from '../../models/Lead';
import { School } from '../../models/School';
import { LEADS_KEY, type LeadsSettings } from '../settings/leads.settings';
import { settingsService } from '../settings/settings.service';
import { pct } from './leads.reports.calc';
import type { NetworkQuery } from './leads.reports.schema';
import { costsBySource, loadCohort, resolveRange, resolveYear } from './leads.reports.service';

export interface NetworkRow {
  schoolId: string;
  name: string;
  leadsEnabled: boolean;
  academicYear: string | null;
  leads: number | null;
  won: number | null;
  conversionPercent: number | null;
  targetTotal: number | null;
  admittedTotal: number | null;
  fulfilmentPercent: number | null;
  cost: number | null;
  costPerStudent: number | null;
}

const empty = (schoolId: string, name: string, leadsEnabled: boolean): NetworkRow => ({
  schoolId,
  name,
  leadsEnabled,
  academicYear: null,
  leads: null,
  won: null,
  conversionPercent: null,
  targetTotal: null,
  admittedTotal: null,
  fulfilmentPercent: null,
  cost: null,
  costPerStudent: null,
});

const sumOf = (
  rows: NetworkRow[],
  k: 'leads' | 'won' | 'targetTotal' | 'admittedTotal' | 'cost',
) => {
  const vals = rows.map((r) => r[k]).filter((v): v is number => v !== null);
  return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
};

/** Faqat o'qish: superadmin uchun barcha maktablar qabul ko'rsatkichlari. Maktablar KETMA-KET (RAM) */
export const leadNetworkService = {
  async report(q: NetworkQuery) {
    const r = resolveRange(q);
    // academicYearId har maktabda boshqa hujjat: nomi bo'yicha moslashtiriladi, bo'lmasa maktabning faol yili
    let yearName: string | null = null;
    if (q.academicYearId) {
      const ref = await AcademicYear.findById(q.academicYearId).select('name').lean();
      if (!ref) throw AppError.notFound("O'quv yili topilmadi");
      yearName = ref.name;
    }
    const schools = await School.find({ isActive: true })
      .select('name')
      .sort({ name: 1, _id: 1 })
      .lean();
    const rows: NetworkRow[] = [];
    for (const s of schools) {
      const schoolId = String(s._id);
      const ls = await settingsService.getEffective<LeadsSettings>(LEADS_KEY, schoolId);
      if (!ls.enabled) {
        rows.push(empty(schoolId, s.name, false));
        continue;
      }
      const yearDoc = yearName
        ? await AcademicYear.findOne({ schoolId, name: yearName }).select('name').lean()
        : null;
      const year = await resolveYear(schoolId, yearDoc ? String(yearDoc._id) : undefined);
      const [cohort, costs] = await Promise.all([
        loadCohort(schoolId, r.start, r.end, {}),
        costsBySource(schoolId, r.from, r.to),
      ]);
      const [targets, admitted] = year
        ? await Promise.all([
            AdmissionTarget.aggregate<{ n: number }>([
              { $match: { schoolId: s._id, academicYearId: new Types.ObjectId(year.id) } },
              { $group: { _id: null, n: { $sum: '$targetCount' } } },
            ]),
            Lead.countDocuments({
              schoolId: s._id,
              isDeleted: false,
              stage: 'won',
              targetAcademicYearId: year.id,
            }),
          ])
        : [[], 0];
      const won = cohort.filter((l) => l.stage === 'won').length;
      const cost = costs.size ? [...costs.values()].reduce((a, b) => a + b, 0) : null;
      const target = targets[0]?.n ?? 0;
      rows.push({
        schoolId,
        name: s.name,
        leadsEnabled: true,
        academicYear: year?.name ?? null,
        leads: cohort.length,
        won,
        conversionPercent: pct(won, cohort.length),
        targetTotal: target,
        admittedTotal: admitted,
        fulfilmentPercent: pct(admitted, target),
        cost,
        costPerStudent: cost === null || !won ? null : Math.round(cost / won),
      });
    }
    const leads = sumOf(rows, 'leads');
    const won = sumOf(rows, 'won');
    const target = sumOf(rows, 'targetTotal');
    const admitted = sumOf(rows, 'admittedTotal');
    const cost = sumOf(rows, 'cost');
    return {
      period: { from: r.from, to: r.to },
      schools: rows,
      total: {
        leads,
        won,
        conversionPercent: pct(won ?? 0, leads ?? 0),
        targetTotal: target,
        admittedTotal: admitted,
        fulfilmentPercent: pct(admitted ?? 0, target ?? 0),
        cost,
        costPerStudent: cost === null || !won ? null : Math.round(cost / won),
      },
    };
  },
};
