import ExcelJS from 'exceljs';
import { AppError } from '../../core/errors';
import type { OpeningImportRow } from '../../models/OpeningImportSession';
import { MAX_SOM } from '../../utils/money';
import { headerKeyOf } from '../../utils/text';
import { cellRaw, type RawCell } from '../students/students.excel';

export const OPENING_MAX_ROWS = 500;

export const OPENING_COLUMNS = {
  studentCode: "O'quvchi kodi",
  studentName: 'F.I.Sh.',
  className: 'Sinf',
  debt: 'Qarz',
  advance: 'Avans',
  note: 'Izoh',
} as const;
export type OpeningColumnKey = keyof typeof OPENING_COLUMNS;
export type OpeningRawRow = { row: number; cells: Record<OpeningColumnKey, RawCell> };

const HEADER_ALIASES: Record<OpeningColumnKey, string[]> = {
  studentCode: ['oquvchikodi', 'oquvchiid', 'id', 'kod', 'studentcode', 'idraqami'],
  studentName: ['fish', 'fio', 'oquvchifish', 'oquvchifio', 'oquvchi', 'ism', 'studentname'],
  className: ['sinf', 'class'],
  debt: ['qarz', 'qarzsom', 'debt'],
  advance: ['avans', 'avanssom', 'advance'],
  note: ['izoh', 'izohi', 'note', 'comment'],
};

const toBuffer = async (wb: ExcelJS.Workbook) => Buffer.from(await wb.xlsx.writeBuffer());

function styleHeader(ws: ExcelJS.Worksheet) {
  const header = ws.getRow(1);
  header.font = { bold: true };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } };
}
const colWidth = (h: string) => (h === 'F.I.Sh.' ? 36 : h === 'Izoh' ? 40 : 20);

export async function buildOpeningTemplate(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Boshlang'ich qoldiq");
  ws.columns = Object.values(OPENING_COLUMNS).map((h) => ({ header: h, width: colWidth(h) }));
  ws.getColumn(1).numFmt = '@';
  ws.addRow(['S-1001', 'Aliyev Vali Karimovich', '7-A', 1500000, null, "2025-26 o'quv yili qarzi"]);
  ws.addRow(['S-1002', 'Karimova Dilnoza Akramovna', '7-A', null, 300000, 'Oldindan to‘langan']);
  styleHeader(ws);

  const notes = wb.addWorksheet("Yo'riqnoma");
  notes.getColumn(1).width = 110;
  [
    "1-qatordagi sarlavhalarni o'zgartirmang. Namuna qatorlarni o'chirib, o'z ma'lumotlaringizni kiriting.",
    "O'quvchi aniqlanishi: avval 'O'quvchi kodi' bo'yicha (maktab ichida). Kod bo'sh bo'lsa — 'F.I.Sh.' va 'Sinf' birga (faqat faol o'quvchilar).",
    "Bitta qatorda FAQAT bitta summa: yoki 'Qarz' (o'quvchi to'lashi kerak), yoki 'Avans' (oldindan to'langan). Ikkalasi yoki hech biri — xato.",
    "Summa butun so'mda, noldan katta (kasr, manfiy va 0 qabul qilinmaydi).",
    "O'quvchida allaqachon faol boshlang'ich qoldiq bo'lsa, qator o'tkazib yuboriladi. Tuzatish: o'quvchi kartasida storno qilib, qayta kiriting.",
    "Bir o'quvchi faylda faqat bir marta bo'lishi mumkin.",
    `Cheklov: faqat .xlsx, 5 MB gacha, ${OPENING_MAX_ROWS} tagacha qator.`,
  ].forEach((t) => notes.addRow([t]));
  return toBuffer(wb);
}

export async function parseOpeningSheet(buffer: Buffer): Promise<OpeningRawRow[]> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer as never);
  } catch {
    throw AppError.validation("Faylni o'qib bo'lmadi", [
      { path: 'file', message: 'Fayl buzilgan' },
    ]);
  }
  const ws = wb.worksheets[0];
  if (!ws)
    throw AppError.validation('Faylda varaq topilmadi', [{ path: 'file', message: "Bo'sh fayl" }]);
  if (ws.rowCount > OPENING_MAX_ROWS + 4000 || ws.columnCount > 60)
    throw AppError.validation('Fayl juda katta', [
      { path: 'file', message: "Qatorlar yoki ustunlar soni juda ko'p" },
    ]);

  const colOf = new Map<OpeningColumnKey, number>();
  ws.getRow(1).eachCell((cell, col) => {
    const raw = cellRaw(cell.value);
    if (raw === null) return;
    const key = headerKeyOf(String(raw));
    for (const [k, aliases] of Object.entries(HEADER_ALIASES) as [OpeningColumnKey, string[]][])
      if (!colOf.has(k) && aliases.includes(key)) colOf.set(k, col);
  });
  const missing = (['debt', 'advance'] as const).filter((k) => !colOf.has(k));
  if (missing.length) {
    const names = missing.map((k) => `'${OPENING_COLUMNS[k]}'`).join(', ');
    throw AppError.validation(`Faylda ustun topilmadi: ${names}`, [
      { path: 'file', message: `1-qatorda ${names} sarlavhalari bo'lishi kerak` },
    ]);
  }
  if (!colOf.has('studentCode') && !(colOf.has('studentName') && colOf.has('className')))
    throw AppError.validation("O'quvchini aniqlash ustunlari topilmadi", [
      {
        path: 'file',
        message: "'O'quvchi kodi' yoki ('F.I.Sh.' va 'Sinf') ustunlari bo'lishi kerak",
      },
    ]);

  const rows: OpeningRawRow[] = [];
  ws.eachRow({ includeEmpty: false }, (row, n) => {
    if (n === 1) return;
    const cells = {} as Record<OpeningColumnKey, RawCell>;
    let any = false;
    for (const k of Object.keys(OPENING_COLUMNS) as OpeningColumnKey[]) {
      const col = colOf.get(k);
      const v = col ? cellRaw(row.getCell(col).value) : null;
      cells[k] = v;
      if (v !== null && String(v).trim() !== '') any = true;
    }
    if (any) rows.push({ row: n, cells });
  });
  if (rows.length === 0)
    throw AppError.validation("Faylda ma'lumot qatorlari yo'q", [
      { path: 'file', message: "Bo'sh fayl" },
    ]);
  if (rows.length > OPENING_MAX_ROWS)
    throw AppError.validation(`Qatorlar soni ${OPENING_MAX_ROWS} tadan oshmasligi kerak`, [
      { path: 'file', message: `Maksimum ${OPENING_MAX_ROWS} ta qator` },
    ]);
  return rows;
}

/** Summa hujayrasi: bo'sh -> {empty}; butun musbat son yoki xato matni */
export function parseAmountCell(
  v: RawCell,
): { empty: true } | { empty: false; value: number } | { empty: false; error: string } {
  if (v === null) return { empty: true };
  if (v instanceof Date) return { empty: false, error: "Summa noto'g'ri (sana kiritilgan)" };
  let n: number;
  if (typeof v === 'number') n = v;
  else {
    const t = String(v)
      .replace(/[\s\u00A0']/g, '')
      .replace(/(so'm|som|sum)$/i, '');
    if (t === '') return { empty: true };
    if (/^-/.test(t)) return { empty: false, error: 'Summa manfiy bo‘lishi mumkin emas' };
    if (/^\d{1,3}(,\d{3})+$/.test(t)) n = Number(t.replace(/,/g, ''));
    else if (/^\d+$/.test(t)) n = Number(t);
    else
      return { empty: false, error: "Summa butun son bo'lishi kerak (kasr yoki matn mumkin emas)" };
  }
  if (!Number.isFinite(n)) return { empty: false, error: "Summa noto'g'ri" };
  if (n < 0) return { empty: false, error: 'Summa manfiy bo‘lishi mumkin emas' };
  if (!Number.isInteger(n))
    return { empty: false, error: "Summa butun so'm bo'lishi kerak (kasr mumkin emas)" };
  if (n === 0) return { empty: false, error: "Summa 0 bo'lishi mumkin emas" };
  if (n > MAX_SOM) return { empty: false, error: 'Summa juda katta' };
  return { empty: false, value: n };
}

// Excel formula in'ektsiyasidan himoya
const safeCell = (v: string): string => (/^[=+\-@]/.test(v) ? `'${v}` : v);

export async function buildOpeningErrorsFile(rows: OpeningImportRow[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Xatolar');
  ws.columns = [
    { header: 'Qator', width: 8 },
    ...Object.values(OPENING_COLUMNS).map((h) => ({ header: h, width: colWidth(h) })),
    { header: 'Xato sababi', width: 60 },
  ];
  for (const r of rows.filter((x) => x.status === 'error')) {
    const d = r.data;
    ws.addRow([
      r.row,
      safeCell(d.studentCode ?? ''),
      safeCell(d.studentName),
      safeCell(d.className),
      safeCell(d.debtText),
      safeCell(d.advanceText),
      safeCell(d.note ?? ''),
      r.errors.join('; '),
    ]);
  }
  styleHeader(ws);
  return toBuffer(wb);
}
