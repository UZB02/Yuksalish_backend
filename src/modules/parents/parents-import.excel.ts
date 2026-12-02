import ExcelJS from 'exceljs';
import { AppError } from '../../core/errors';
import type { ParentImportRow } from '../../models/ParentImportSession';
import { cleanText, headerKeyOf } from '../../utils/text';
import { cellRaw, MAX_DATA_ROWS, type RawCell } from '../students/students.excel';

export const PARENT_COLUMNS = {
  studentCode: "O'quvchi ID",
  studentName: "O'quvchi F.I.O.",
  className: 'Sinf',
  parentName: 'Ota-ona F.I.O.',
  phone: 'Telefon',
  relation: 'Kim',
} as const;
export type ParentColumnKey = keyof typeof PARENT_COLUMNS;
export type ParentRawRow = { row: number; cells: Record<ParentColumnKey, RawCell> };

// Sarlavha sinonimlari (headerKeyOf natijasi bo'yicha)
const HEADER_ALIASES: Record<ParentColumnKey, string[]> = {
  studentCode: ['oquvchiid', 'id', 'idraqami', 'studentcode', 'kod', 'oquvchikodi'],
  studentName: ['oquvchifio', 'oquvchifish', 'oquvchi', 'oquvchiismi', 'student', 'studentname'],
  className: ['sinf', 'class'],
  parentName: ['otaonafio', 'otaonafish', 'otaonaismi', 'otaonaning', 'parentname', 'parent'],
  phone: ['telefon', 'otaonatelefoni', 'tel', 'telefonraqami', 'phone'],
  relation: ['kim', 'kimligi', 'qarindoshligi', 'qarindosh', 'relation'],
};

const toBuffer = async (wb: ExcelJS.Workbook) => Buffer.from(await wb.xlsx.writeBuffer());

function styleHeader(ws: ExcelJS.Worksheet) {
  const header = ws.getRow(1);
  header.font = { bold: true };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } };
}

const colWidth = (h: string) => (h.includes('F.I.O.') ? 36 : 20);

export async function buildParentsTemplate(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Ota-onalar');
  ws.columns = Object.values(PARENT_COLUMNS).map((h) => ({ header: h, width: colWidth(h) }));
  // Telefon va ID matn sifatida (boshidagi nol/plyus yo'qolmasin)
  ws.getColumn(1).numFmt = '@';
  ws.getColumn(5).numFmt = '@';
  ws.addRow([
    'S-1001',
    'Aliyev Vali Karimovich',
    '7-A',
    'Aliyev Karim Valiyevich',
    '+998901234567',
    'ota',
  ]);
  styleHeader(ws);

  const notes = wb.addWorksheet("Yo'riqnoma");
  notes.getColumn(1).width = 110;
  [
    "1-qatordagi sarlavhalarni o'zgartirmang. Namuna qatorni o'chirib, o'z ma'lumotlaringizni kiriting.",
    "O'quvchi aniqlanishi: avval 'O'quvchi ID' bo'yicha (maktab ichida). ID bo'sh bo'lsa — 'O'quvchi F.I.O.' va 'Sinf' birga (faqat faol o'quvchilar).",
    "Bir nechta bir xil ismli o'quvchi bir sinfda bo'lsa, qator xato bo'ladi: ID dan foydalaning.",
    "Ota-ona F.I.O. — majburiy. Telefon — majburiy, O'zbekiston raqami (+998901234567 yoki 90 123 45 67). Bir qatorda bitta raqam.",
    'Kim — majburiy: ota, ona, vasiy yoki boshqa.',
    "Bitta telefon bir nechta farzandga bog'lanishi mumkin (aka-uka): har farzand uchun alohida qator yozing.",
    "Mavjud ota-ona hisobining ismi o'zgarmaydi. Qo'shilgan ota-ona parolsiz yaratiladi: kabinetni o'quvchi taklif kodi yoki Telegram orqali faollashtiradi.",
    'Cheklov: faqat .xlsx, 5 MB gacha, 1000 tagacha qator.',
  ].forEach((t) => notes.addRow([t]));
  return toBuffer(wb);
}

/** xlsx ni o'qiydi (hujayralar matn/son sifatida, hech narsa bajarilmaydi) */
export async function parseParentsSheet(buffer: Buffer): Promise<ParentRawRow[]> {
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
  if (ws.rowCount > MAX_DATA_ROWS + 4000 || ws.columnCount > 60) {
    throw AppError.validation('Fayl juda katta', [
      { path: 'file', message: "Qatorlar yoki ustunlar soni juda ko'p" },
    ]);
  }

  const colOf = new Map<ParentColumnKey, number>();
  ws.getRow(1).eachCell((cell, col) => {
    const raw = cellRaw(cell.value);
    if (raw === null) return;
    const key = headerKeyOf(String(raw));
    for (const [k, aliases] of Object.entries(HEADER_ALIASES) as [ParentColumnKey, string[]][]) {
      if (!colOf.has(k) && aliases.includes(key)) colOf.set(k, col);
    }
  });
  const missing = (['parentName', 'phone', 'relation'] as const).filter((k) => !colOf.has(k));
  if (missing.length) {
    const names = missing.map((k) => `'${PARENT_COLUMNS[k]}'`).join(', ');
    throw AppError.validation(`Faylda ustun topilmadi: ${names}`, [
      { path: 'file', message: `1-qatorda ${names} sarlavhalari bo'lishi kerak` },
    ]);
  }
  if (!colOf.has('studentCode') && !(colOf.has('studentName') && colOf.has('className'))) {
    throw AppError.validation("O'quvchini aniqlash ustunlari topilmadi", [
      {
        path: 'file',
        message: "'O'quvchi ID' yoki ('O'quvchi F.I.O.' va 'Sinf') ustunlari bo'lishi kerak",
      },
    ]);
  }

  const rows: ParentRawRow[] = [];
  ws.eachRow({ includeEmpty: false }, (row, n) => {
    if (n === 1) return;
    const cells = {} as Record<ParentColumnKey, RawCell>;
    let any = false;
    for (const k of Object.keys(PARENT_COLUMNS) as ParentColumnKey[]) {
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
  if (rows.length > MAX_DATA_ROWS) {
    throw AppError.validation(`Qatorlar soni ${MAX_DATA_ROWS} tadan oshmasligi kerak`, [
      { path: 'file', message: `Maksimum ${MAX_DATA_ROWS} ta qator` },
    ]);
  }
  return rows;
}

// Excel formula in'ektsiyasidan himoya: =, +, -, @ bilan boshlangan matn oldiga ' qo'yiladi
const safeCell = (v: string): string => (/^[=+\-@]/.test(v) ? `'${v}` : v);

export async function buildParentsErrorsFile(rows: ParentImportRow[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Xatolar');
  ws.columns = [
    { header: 'Qator', width: 8 },
    ...Object.values(PARENT_COLUMNS).map((h) => ({ header: h, width: colWidth(h) })),
    { header: 'Xato sababi', width: 60 },
  ];
  for (const r of rows.filter((x) => x.status === 'error')) {
    ws.addRow([
      r.row,
      safeCell(r.data.studentCode ?? ''),
      safeCell(r.data.studentName),
      safeCell(r.data.className),
      safeCell(r.data.parentName),
      safeCell(r.data.phone),
      safeCell(String(r.data.relation)),
      r.errors.join('; '),
    ]);
  }
  styleHeader(ws);
  return toBuffer(wb);
}
