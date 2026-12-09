import { formatSom } from '../../utils/money';
import { somInWords } from '../../utils/money-words';
import { createDoc } from '../reports/reports.pdf';

const FONT = 'Body';
const FONT_BOLD = 'BodyBold';

export const DISCOUNT_KIND_LABEL: Record<string, string> = {
  sibling: 'Aka-uka / opa-singil chegirmasi',
  staff_child: 'Xodim farzandi chegirmasi',
  achievement: 'Yutuq uchun chegirma',
  social: 'Ijtimoiy chegirma',
  other: 'Boshqa chegirma',
};

/** Shartnoma PDF modeli (xizmat va testlar uchun bir manba). Erkin matnli ichki izohlar (chegirma sababi, kelishuv sababi) YO'Q */
export interface ContractModel {
  number: string;
  /** 'DD.MM.YYYY' */
  date: string;
  academicYear: string;
  school: {
    name: string;
    address: string | null;
    phone: string | null;
    tin: string;
    bankName: string;
    account: string;
    mfo: string;
    directorName: string;
  };
  student: { fullName: string; birthDate: string | null; className: string | null };
  /** To'lovchi aniqlanmasa va hujjat yo'q bo'lsa null: imzo qatorlari bo'sh qoladi */
  payer: {
    /** To'lovchi havolasi aniqlanmasa null (masalan bir nechta isPayer) — qo'lda yoziladi */
    fullName: string | null;
    phone: string | null;
    /** To'liq (admin) yoki maska (ota-ona); sozlama o'chiq bo'lsa null */
    pinfl: string | null;
    passport: string | null;
  } | null;
  monthlyAmount: number;
  billableMonths: string[];
  dueDay: number;
  discounts: { percent: number; kindLabel: string; from: string; to: string }[];
  amendments: { number: number; effectiveFrom: string; monthlyAmount: number }[];
  termsText: string;
}

/** PDF satrlari (testlar PDF matnini emas shu qatorlarni tekshiradi) */
export function contractRows(m: ContractModel): { title: string; rows: [string, string][] }[] {
  const sections: { title: string; rows: [string, string][] }[] = [];
  const school: [string, string][] = [['Maktab', m.school.name]];
  if (m.school.address) school.push(['Manzil', m.school.address]);
  if (m.school.phone) school.push(['Telefon', m.school.phone]);
  if (m.school.tin) school.push(['STIR', m.school.tin]);
  if (m.school.bankName) school.push(['Bank', m.school.bankName]);
  if (m.school.account) school.push(['Hisob raqami', m.school.account]);
  if (m.school.mfo) school.push(['MFO', m.school.mfo]);
  if (m.school.directorName) school.push(['Direktor', m.school.directorName]);
  sections.push({ title: 'Maktab (Ijrochi)', rows: school });

  const student: [string, string][] = [['F.I.O.', m.student.fullName]];
  if (m.student.birthDate) student.push(['Tug‘ilgan sana', m.student.birthDate]);
  if (m.student.className) student.push(['Sinf', m.student.className]);
  sections.push({ title: 'O‘quvchi', rows: student });

  const payer: [string, string][] = [
    ['F.I.O.', m.payer?.fullName || '______________________________'],
  ];
  if (m.payer?.phone) payer.push(['Telefon', m.payer.phone]);
  if (m.payer?.pinfl) payer.push(['PINFL', m.payer.pinfl]);
  if (m.payer?.passport) payer.push(['Pasport', m.payer.passport]);
  sections.push({ title: 'To‘lovchi (Buyurtmachi)', rows: payer });

  const pay: [string, string][] = [
    ['Oylik to‘lov', `${formatSom(m.monthlyAmount)} so'm`],
    ['Summa (so‘z bilan)', `${somInWords(m.monthlyAmount)} so'm`],
    ['To‘lov oylari', m.billableMonths.join(', ')],
    ['To‘lov muddati', `har oyning ${m.dueDay}-kuniga qadar`],
  ];
  sections.push({ title: 'To‘lov shartlari', rows: pay });

  if (m.discounts.length)
    sections.push({
      title: 'Chegirmalar',
      rows: m.discounts.map((d) => [
        d.kindLabel,
        `${d.percent}% (${d.from === d.to ? d.from : `${d.from} — ${d.to}`})`,
      ]),
    });
  if (m.amendments.length)
    sections.push({
      title: 'Qo‘shimcha kelishuvlar',
      rows: m.amendments.map((a) => [
        `№ ${a.number}`,
        `${a.effectiveFrom} dan: oylik ${formatSom(a.monthlyAmount)} so'm`,
      ]),
    });
  return sections;
}

export function renderContractPdf(m: ContractModel): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = createDoc({
      size: 'A4',
      margin: 50,
      info: { Title: `Shartnoma ${m.number}`, Subject: 'Ta‘lim xizmatlari shartnomasi' },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;
    const labelW = 130;

    doc
      .font(FONT_BOLD)
      .fontSize(14)
      .fillColor('#000')
      .text(`Ta‘lim xizmatlari shartnomasi № ${m.number}`, left, 50, { width, align: 'center' });
    doc.moveDown(0.3);
    doc
      .font(FONT)
      .fontSize(10)
      .text(`${m.date} · O‘quv yili: ${m.academicYear}`, left, doc.y, { width, align: 'center' });
    doc.moveDown(1);

    for (const sec of contractRows(m)) {
      if (doc.y > doc.page.height - 140) doc.addPage();
      doc.font(FONT_BOLD).fontSize(11).fillColor('#000').text(sec.title, left, doc.y, { width });
      doc.moveDown(0.3);
      for (const [k, v] of sec.rows) {
        if (doc.y > doc.page.height - 80) doc.addPage();
        const y = doc.y;
        doc.font(FONT).fontSize(9).fillColor('#555').text(k, left, y, { width: labelW });
        const afterLabel = doc.y;
        doc
          .font(FONT_BOLD)
          .fontSize(10)
          .fillColor('#000')
          .text(v, left + labelW, y, { width: width - labelW });
        doc.y = Math.max(afterLabel, doc.y) + 4;
      }
      doc.moveDown(0.8);
    }

    if (m.termsText.trim()) {
      if (doc.y > doc.page.height - 140) doc.addPage();
      doc.font(FONT_BOLD).fontSize(11).fillColor('#000').text('Shartlar', left, doc.y, { width });
      doc.moveDown(0.3);
      doc
        .font(FONT)
        .fontSize(9.5)
        .text(m.termsText.trim(), left, doc.y, { width, align: 'justify' });
      doc.moveDown(1);
    }

    if (doc.y > doc.page.height - 120) doc.addPage();
    doc.moveDown(1.5);
    const y = doc.y;
    const half = width / 2 - 10;
    doc.font(FONT_BOLD).fontSize(10).fillColor('#000');
    doc.text('Maktab', left, y, { width: half });
    doc.text('To‘lovchi', left + half + 20, y, { width: half });
    const ly = y + 42;
    doc.lineWidth(0.6).strokeColor('#000');
    doc
      .moveTo(left, ly)
      .lineTo(left + half, ly)
      .stroke();
    doc
      .moveTo(left + half + 20, ly)
      .lineTo(left + width, ly)
      .stroke();
    doc.font(FONT).fontSize(8.5).fillColor('#555');
    doc.text(m.school.directorName || 'imzo', left, ly + 3, { width: half });
    doc.text(m.payer?.fullName || 'imzo', left + half + 20, ly + 3, { width: half });
    doc.end();
  });
}
