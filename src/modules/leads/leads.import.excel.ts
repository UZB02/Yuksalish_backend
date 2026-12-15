import ExcelJS from 'exceljs';
import { AppError } from '../../core/errors';
import type { LeadImportRow } from '../../models/LeadImportSession';
import { headerKeyOf } from '../../utils/text';
import type { LeadsSettings } from '../settings/leads.settings';
import { cellRaw, type RawCell } from '../students/students.excel';

/** Excel import chegaralari (reja §3): 5 MB (multer), 2000 qator */
export const LEAD_IMPORT_MAX_ROWS = 2000;

export const LEAD_COLUMNS = {
  childName: 'Bola F.I.Sh.',
  phone: 'Telefon',
  contactName: 'Ota-ona ismi',
  relation: 'Kim',
  birthDate: "Tug'ilgan sana",
  targetGrade: 'Maqsad sinf',
  year: "O'quv yili",
  source: 'Manba',
  stage: 'Bosqich',
  lostReason: 'Rad etish sababi',
  owner: "Mas'ul (login)",
  createdOn: 'Murojaat sanasi',
  note: 'Izoh',
} as const;
export type LeadColumnKey = keyof typeof LEAD_COLUMNS;
export type LeadRawRow = { row: number; cells: Record<LeadColumnKey, RawCell> };

// Sarlavha sinonimlari (headerKeyOf natijasi bo'yicha)
const HEADER_ALIASES: Record<LeadColumnKey, string[]> = {
  childName: ['bolafish', 'bolafio', 'bola', 'bolaismi', 'oquvchi', 'child', 'fish', 'fio'],
  phone: ['telefon', 'tel', 'telefonraqami', 'phone', 'otaonatelefoni'],
  contactName: ['otaonaismi', 'otaonafish', 'otaonafio', 'otaona', 'aloqaismi', 'contact'],
  relation: ['kim', 'kimligi', 'qarindoshligi', 'relation'],
  birthDate: ['tugilgansana', 'tugilgansanasi', 'tugilgan', 'birthdate'],
  targetGrade: ['maqsadsinf', 'sinf', 'qabulsinfi', 'grade'],
  year: ['oquvyili', 'oquvyil', 'yil', 'year'],
  source: ['manba', 'source'],
  stage: ['bosqich', 'holat', 'stage'],
  lostReason: ['radetishsababi', 'radsababi', 'sabab', 'lostreason'],
  owner: ['masullogin', 'masul(login)', 'masul', 'login', 'owner'],
  createdOn: ['murojaatsanasi', 'murojaat', 'sana', 'createdon'],
  note: ['izoh', 'eslatma', 'note', 'izohlar'],
};

export const SOURCE_NAMES: Record<string, string[]> = {
  call: ["Qo'ng'iroq", 'call'],
  walk_in: ['Tashrif', 'Kelgan', 'walk_in', 'walkin'],
  telegram: ['Telegram'],
  instagram: ['Instagram'],
  website: ['Sayt', 'Veb-sayt', 'website', 'web'],
  referral: ['Tavsiya', 'referral'],
  open_day: ['Ochiq eshik', 'open_day', 'openday'],
  other: ['Boshqa', 'other'],
};

export const STAGE_NAMES: Record<string, string[]> = {
  new: ['Yangi', 'new'],
  contacted: ["Bog'lanildi", 'Aloqa', 'Aloqa qilindi', 'contacted'],
  visit: ['Tashrif', 'Tashrif buyurdi', 'Kelgan', 'visit'],
  assessment: ['Test', 'Baholash', 'Imtihon', 'assessment'],
  offer: ['Taklif', 'offer'],
  lost: ['Rad etildi', 'Rad', 'lost'],
  won: ['Qabul qilindi', 'Qabul', 'won'],
};

export const RELATION_NAMES: Record<string, string[]> = {
  mother: ['Ona', 'mother'],
  father: ['Ota', 'father'],
  other: ['Boshqa', 'other', 'Vasiy'],
};

/** Qiymatni nomlar jadvalidan topadi (apostrof/registr/bo'shliqqa befarq) */
export function matchName(table: Record<string, string[]>, text: string): string | null {
  const k = headerKeyOf(text);
  if (!k) return null;
  for (const [key, names] of Object.entries(table)) {
    if (names.some((n) => headerKeyOf(n) === k)) return key;
  }
  return null;
}

const toBuffer = async (wb: ExcelJS.Workbook) => Buffer.from(await wb.xlsx.writeBuffer());

function styleHeader(ws: ExcelJS.Worksheet) {
  const header = ws.getRow(1);
  header.font = { bold: true };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } };
}

const colWidth = (h: string) => (h.includes('F.I.Sh.') || h === 'Izoh' ? 34 : 20);

export async function buildLeadsTemplate(settings: Pick<LeadsSettings, 'lostReasons'>) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Lidlar');
  ws.columns = Object.values(LEAD_COLUMNS).map((h) => ({ header: h, width: colWidth(h) }));
  // Telefon, sana va sinf matn sifatida (boshidagi nol/plyus yo'qolmasin)
  ws.getColumn(2).numFmt = '@';
  ws.getColumn(5).numFmt = '@';
  ws.getColumn(12).numFmt = '@';
  ws.addRow([
    'Aliyev Vali Karimovich',
    '+998901234567',
    'Aliyev Karim',
    'Ota',
    '12.03.2018',
    1,
    '2026-2027',
    "Qo'ng'iroq",
    'Yangi',
    '',
    '',
    '01.12.2026',
    'Qo‘ng‘iroq qilib so‘radi',
  ]);
  styleHeader(ws);

  const notes = wb.addWorksheet("Yo'riqnoma");
  notes.getColumn(1).width = 120;
  const list = (t: Record<string, string[]>, skip: string[] = []) =>
    Object.entries(t)
      .filter(([k]) => !skip.includes(k))
      .map(([, v]) => v[0])
      .join(', ');
  [
    "1-qatordagi sarlavhalarni o'zgartirmang. Namuna qatorni o'chirib, o'z ma'lumotlaringizni kiriting.",
    "Majburiy ustunlar: 'Bola F.I.Sh.' va 'Telefon'. Telefon: O'zbekiston raqami (+998901234567 yoki 90 123 45 67), bir qatorda bitta raqam.",
    `Kim: ${list(RELATION_NAMES)}. Bo'sh bo'lsa 'Boshqa'.`,
    "Tug'ilgan sana: kk.oo.yyyy. Maqsad sinf: 0 (tayyorlov) dan 11 gacha. O'quv yili: tizimdagi nom bilan bir xil (masalan 2026-2027).",
    `Manba: ${list(SOURCE_NAMES)}. Bo'sh bo'lsa 'Boshqa'.`,
    `Bosqich: ${list(STAGE_NAMES, ['won'])}. Bo'sh bo'lsa 'Yangi'. 'Qabul qilindi' import qilinmaydi: lidni qabul ustasi orqali o'quvchiga aylantiring.`,
    `Bosqich 'Rad etildi' bo'lsa 'Rad etish sababi' majburiy: ${settings.lostReasons.join(', ')}.`,
    "Mas'ul (login): shu maktabning faol administratori logini. Bo'sh bo'lsa import qilgan xodim mas'ul bo'ladi.",
    "Murojaat sanasi: kk.oo.yyyy, kelajak sanasi bo'lmasin. Bo'sh bo'lsa import kuni olinadi. Hisobotlar shu sana bo'yicha hisoblanadi.",
    "Mavjud ochiq lid bilan telefon va o'xshash ism mos kelsa qator 'takror' deb belgilanadi va standart bo'yicha o'tkazib yuboriladi.",
    'Cheklov: faqat .xlsx, 5 MB gacha, 2000 tagacha qator.',
  ].forEach((t) => notes.addRow([t]));
  return toBuffer(wb);
}

/** xlsx ni o'qiydi (hujayralar matn/son sifatida, hech narsa bajarilmaydi) */
export async function parseLeadsSheet(buffer: Buffer): Promise<LeadRawRow[]> {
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
  if (ws.rowCount > LEAD_IMPORT_MAX_ROWS + 4000 || ws.columnCount > 60) {
    throw AppError.validation('Fayl juda katta', [
      { path: 'file', message: "Qatorlar yoki ustunlar soni juda ko'p" },
    ]);
  }

  const colOf = new Map<LeadColumnKey, number>();
  ws.getRow(1).eachCell((cell, col) => {
    const raw = cellRaw(cell.value);
    if (raw === null) return;
    const key = headerKeyOf(String(raw));
    for (const [k, aliases] of Object.entries(HEADER_ALIASES) as [LeadColumnKey, string[]][]) {
      if (!colOf.has(k) && aliases.includes(key)) colOf.set(k, col);
    }
  });
  const missing = (['childName', 'phone'] as const).filter((k) => !colOf.has(k));
  if (missing.length) {
    const names = missing.map((k) => `'${LEAD_COLUMNS[k]}'`).join(', ');
    throw AppError.validation(`Faylda ustun topilmadi: ${names}`, [
      { path: 'file', message: `1-qatorda ${names} sarlavhalari bo'lishi kerak` },
    ]);
  }

  const rows: LeadRawRow[] = [];
  ws.eachRow({ includeEmpty: false }, (row, n) => {
    if (n === 1) return;
    const cells = {} as Record<LeadColumnKey, RawCell>;
    let any = false;
    for (const k of Object.keys(LEAD_COLUMNS) as LeadColumnKey[]) {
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
  if (rows.length > LEAD_IMPORT_MAX_ROWS) {
    throw AppError.validation(`Qatorlar soni ${LEAD_IMPORT_MAX_ROWS} tadan oshmasligi kerak`, [
      { path: 'file', message: `Maksimum ${LEAD_IMPORT_MAX_ROWS} ta qator` },
    ]);
  }
  return rows;
}

// Excel formula in'ektsiyasidan himoya: =, +, -, @ bilan boshlangan matn oldiga ' qo'yiladi
const safeCell = (v: string): string => (/^[=+\-@]/.test(v) ? `'${v}` : v);

export async function buildLeadsErrorsFile(rows: LeadImportRow[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Xatolar');
  const keys = Object.keys(LEAD_COLUMNS) as LeadColumnKey[];
  ws.columns = [
    { header: 'Qator', width: 8 },
    ...keys.map((k) => ({ header: LEAD_COLUMNS[k], width: colWidth(LEAD_COLUMNS[k]) })),
    { header: 'Xato sababi', width: 70 },
  ];
  for (const r of rows.filter((x) => x.status === 'error')) {
    ws.addRow([r.row, ...keys.map((k) => safeCell(r.raw[k] ?? '')), r.errors.join('; ')]);
  }
  styleHeader(ws);
  return toBuffer(wb);
}
