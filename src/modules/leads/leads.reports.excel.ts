import type { Response } from 'express';
import { School } from '../../models/School';
import { clock } from '../../utils/clock';
import { renderExcel } from '../reports/reports.excel';
import { contentDisposition, contentTypeOf, safeFileName } from '../reports/reports.files';
import type { Column, ReportLayout } from '../reports/reports.layout';
import type { SummaryReport } from './leads.reports.service';

const SOURCE_UZ: Record<string, string> = {
  call: "Qo'ng'iroq",
  walk_in: 'Kelib ketgan',
  telegram: 'Telegram',
  instagram: 'Instagram',
  website: 'Sayt',
  referral: 'Tavsiya',
  open_day: 'Ochiq eshik kuni',
  other: 'Boshqa',
};
const STAGE_UZ: Record<string, string> = {
  new: 'Yangi',
  contacted: 'Aloqa qilindi',
  visit: 'Tashrif',
  assessment: 'Test / suhbat',
  offer: 'Shartnoma',
  won: 'Qabul qilindi',
};
const col = (header: string, key: string, width: number, type?: Column['type']): Column => ({
  header,
  key,
  width,
  type,
});

/**
 * Qabul hisoboti Excel: FAQAT agregat sonlar (ism/telefon yo'q).
 * Varaqlar: Reja, Voronka, Manbalar, Xodimlar, Rad sabablari.
 */
export async function buildLeadReportLayout(
  schoolId: string,
  r: SummaryReport,
): Promise<ReportLayout> {
  const school = await School.findById(schoolId).select('name').lean();
  const p = r.plan;
  return {
    title: 'Qabul hisoboti',
    fileBase: 'qabul-hisobot',
    orientation: 'landscape',
    meta: {
      generatedAt: clock.now().toISOString(),
      period: r.period,
      school: school ? { id: schoolId, name: school.name } : null,
      scope: p.academicYear ? `O'quv yili: ${p.academicYear.name}` : 'Qabul',
    },
    kpis: [
      { label: 'Lidlar (davrda yaratilgan)', value: r.funnel.total },
      { label: 'Qabul qilingan', value: r.funnel.won },
      { label: 'Konversiya, %', value: r.funnel.conversionPercent },
    ],
    tables: [
      {
        title: 'Reja',
        columns: [
          col('Sinf', 'grade', 10, 'text'),
          col('Reja', 'target', 10, 'int'),
          col('Qabul qilingan', 'admitted', 14, 'int'),
          col('Shartnoma bosqichida', 'contract', 16, 'int'),
          col('Ochiq lidlar', 'open', 12, 'int'),
          col('Kutish ro`yxati', 'waitlist', 14, 'int'),
          col('Bajarilish, %', 'fulfilmentPercent', 14, 'percent'),
          col('Bo`sh joy', 'free', 12, 'int'),
        ],
        rows: [
          ...p.rows.map((x) => ({
            ...x,
            grade: x.grade === 0 ? 'Tayyorlov' : `${x.grade}-sinf`,
            free: x.seats ? x.seats.free : null,
          })),
          { ...p.total, grade: 'JAMI', free: null },
        ],
      },
      {
        title: 'Voronka',
        columns: [
          col('Bosqich', 'stage', 22),
          col('Yetganlar', 'reached', 12, 'int'),
          col('Oldingidan, %', 'fromPrevPercent', 14, 'percent'),
          col('Jami lidlardan, %', 'ofTotalPercent', 16, 'percent'),
        ],
        rows: r.funnel.stages.map((s) => ({ ...s, stage: STAGE_UZ[s.stage] ?? s.stage })),
      },
      {
        title: 'Manbalar',
        columns: [
          col('Manba', 'source', 20),
          col('Lidlar', 'leads', 10, 'int'),
          col('Qabul', 'won', 10, 'int'),
          col('Konversiya, %', 'conversionPercent', 14, 'percent'),
          col('Qabul muddati, kun', 'avgAdmissionDays', 16, 'number'),
          col('Xarajat, so`m', 'cost', 16, 'money'),
          col('Lid narxi', 'costPerLead', 14, 'money'),
          col("O'quvchi narxi", 'costPerStudent', 16, 'money'),
        ],
        rows: [
          ...r.sources.rows.map((x) => ({ ...x, source: SOURCE_UZ[x.source] ?? x.source })),
          { ...r.sources.total, source: 'JAMI' },
        ],
      },
      {
        title: 'Xodimlar',
        columns: [
          col('Xodim', 'fullName', 28),
          col('Biriktirilgan', 'assigned', 14, 'int'),
          col('Birinchi aloqagacha, soat', 'avgFirstContactHours', 20, 'number'),
          col("Muddati o'tgan vazifalar", 'overdueTasks', 18, 'int'),
          col('Qabul', 'won', 10, 'int'),
          col('Konversiya, %', 'conversionPercent', 14, 'percent'),
        ],
        rows: r.staff.map((s) => ({ ...s, fullName: s.fullName ?? 'Biriktirilmagan' })),
      },
      {
        title: 'Rad sabablari',
        columns: [
          col('Sabab', 'reason', 36),
          col('Soni', 'count', 10, 'int'),
          col('Ulushi, %', 'sharePercent', 12, 'percent'),
        ],
        rows: r.lostReasons.map((x) => ({ ...x, reason: x.reason ?? "Ko'rsatilmagan" })),
      },
    ],
  };
}

export async function sendLeadReportExcel(
  res: Response,
  schoolId: string,
  r: SummaryReport,
): Promise<number> {
  const layout = await buildLeadReportLayout(schoolId, r);
  const buf = await renderExcel(layout);
  const name = safeFileName(layout.fileBase, r.period.from, r.period.to, 'xlsx');
  res.set({
    'Content-Type': contentTypeOf('xlsx'),
    'Content-Disposition': contentDisposition(name),
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store',
  });
  res.status(200).send(buf);
  return layout.tables.reduce((s, t) => s + t.rows.length, 0);
}
