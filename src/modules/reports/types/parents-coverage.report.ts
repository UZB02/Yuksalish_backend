import { z } from 'zod';
import { School } from '../../../models/School';
import { AppError } from '../../../core/errors';
import { todayTashkent } from '../../../utils/clock';
import { parentsStatsService } from '../../parents/parents.stats';
import { metaOf } from '../reports.data';
import type { ReportLayout } from '../reports.layout';

/** Davrsiz hisobot: bugungi holat. Ruxsat `parents.manage` (registry `permission`) */
export const parentsCoverageQuery = z.object({});

export async function buildParentsCoverageReport(schoolId: string) {
  const school = await School.findById(schoolId).select('name').lean();
  if (!school) throw AppError.notFound('Maktab topilmadi');
  const today = todayTashkent();
  const [stats, { rows }] = await Promise.all([
    parentsStatsService.stats(schoolId),
    parentsStatsService.loadCoverage(schoolId),
  ]);
  return {
    meta: metaOf(null, 'parents-coverage', { from: today, to: today }, { id: schoolId, name: school.name }),
    stats,
    students: rows,
  };
}
export type ParentsCoverageReport = Awaited<ReturnType<typeof buildParentsCoverageReport>>;

const STATUS: Record<string, string> = {
  no_parent: "Ota-ona yo'q",
  not_activated: 'Kirmagan',
  activated: 'Kirgan',
};

export function parentsCoverageLayout(d: ParentsCoverageReport): ReportLayout {
  const s = d.stats;
  return {
    title: 'Ota-onalar qamrovi',
    fileBase: 'ota-onalar-qamrovi',
    orientation: 'landscape',
    meta: d.meta,
    kpis: [
      { label: "O'quvchilar", value: s.students },
      { label: "Faol ota-onasi bor, %", value: s.withParentPct },
      { label: 'Kabinetga kirgan, %', value: s.activatedPct },
      { label: 'Telegram ulangan, %', value: s.telegramPct },
      { label: "Ota-ona telefoni yo'q", value: s.noPhone },
      { label: 'Kutilayotgan bog\'lanish', value: s.pendingLinks },
      { label: 'Ishlatilmagan kodlar', value: s.unusedInvites },
    ],
    tables: [
      {
        title: 'Sinflar',
        columns: [
          { header: 'Sinf', key: 'className', width: 12 },
          { header: "O'quvchilar", key: 'students', width: 11, type: 'int', align: 'right' },
          { header: 'Ota-onasi bor', key: 'withParent', width: 12, type: 'int', align: 'right' },
          { header: 'Bor, %', key: 'withParentPct', width: 9, type: 'percent', align: 'right' },
          { header: 'Kirgan', key: 'activated', width: 9, type: 'int', align: 'right' },
          { header: 'Kirgan, %', key: 'activatedPct', width: 10, type: 'percent', align: 'right' },
          { header: 'Telegram', key: 'telegram', width: 10, type: 'int', align: 'right' },
          { header: 'Telegram, %', key: 'telegramPct', width: 11, type: 'percent', align: 'right' },
          { header: "Telefon yo'q", key: 'noPhone', width: 11, type: 'int', align: 'right' },
          { header: 'Kutilmoqda', key: 'pendingLinks', width: 11, type: 'int', align: 'right' },
          { header: 'Kodlar', key: 'unusedInvites', width: 9, type: 'int', align: 'right' },
        ],
        rows: s.classes.map((c) => ({ ...c })),
      },
      {
        title: "O'quvchilar",
        columns: [
          { header: 'F.I.Sh.', key: 'fullName', width: 32 },
          { header: 'Sinf', key: 'className', width: 10 },
          // Faqat admin (parents.manage) oladi; Telegram chatId hech qachon chiqmaydi
          { header: 'Ota-ona telefoni', key: 'parentPhone', width: 18 },
          { header: 'Holat', key: 'status', width: 14 },
          { header: 'Telegram', key: 'telegram', width: 10, align: 'center' },
          { header: 'Kutilmoqda', key: 'pendingLinks', width: 11, type: 'int', align: 'right' },
          { header: 'Amaldagi kod', key: 'unusedInvites', width: 12, type: 'int', align: 'right' },
        ],
        rows: d.students.map((r) => ({
          fullName: r.fullName,
          className: r.className,
          parentPhone: r.parentPhone ?? '',
          status: STATUS[r.status],
          telegram: r.telegramLinked ? 'Ha' : "Yo'q",
          pendingLinks: r.pendingLinks,
          unusedInvites: r.unusedInvites,
        })),
      },
    ],
  };
}
