import ExcelJS from 'exceljs';
import type { TeacherRow } from './activity.read.service';

const fmtDate = (d: Date | null) =>
  d ? new Date(d.getTime() + 5 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ') : '';

/** O'qituvchilar yig'masi -> xlsx (faqat o'qituvchilar bo'yicha raqamlar) */
export async function renderTeachersExcel(
  schoolName: string,
  from: string,
  to: string,
  teachers: TeacherRow[],
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("O'qituvchilar faolligi");
  ws.addRow([`${schoolName}: o'qituvchilar faolligi, ${from} - ${to}`]).font = { bold: true };
  ws.addRow([]);
  const head = ws.addRow([
    "O'qituvchi",
    'Rejadagi darslar',
    'Baholangan darslar',
    'Baholash %',
    'Davomat %',
    "O'rtacha kechikish (kun)",
    'Faol kunlar',
    'Boshqalar qo`ygan baholar',
    'Rejasiz baholar',
    'Oxirgi faollik',
    'Jadvalsiz',
    "Kam ma'lumot",
    'Fanlar',
  ]);
  head.font = { bold: true };
  for (const t of teachers) {
    ws.addRow([
      t.fullName,
      t.planned,
      t.graded,
      t.gradedPct ?? '',
      t.attendedPct ?? '',
      t.avgLateDays ?? '',
      t.activeDays,
      t.gradedByOthers,
      t.unplannedGrades,
      fmtDate(t.lastActivityAt),
      t.noTimetable ? 'ha' : '',
      t.lowData ? 'ha' : '',
      (t.subjects ?? []).join(', '),
    ]);
  }
  ws.columns.forEach((c, i) => (c.width = i === 0 ? 32 : 16));
  return Buffer.from(await wb.xlsx.writeBuffer());
}
