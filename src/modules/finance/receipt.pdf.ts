import { formatSom } from '../../utils/money';
import { somInWords } from '../../utils/money-words';
import { createDoc } from '../reports/reports.pdf';

const FONT = 'Body';
const FONT_BOLD = 'BodyBold';

export interface ReceiptModel {
  kind: 'payment' | 'refund';
  schoolName: string;
  receiptNo: string;
  /** Toshkent "DD.MM.YYYY HH:mm" */
  when: string;
  studentName: string;
  className: string | null;
  contractNo: string | null;
  /** Musbat so'm */
  amount: number;
  methodLabel: string;
  cashierName: string | null;
  note: string | null;
  /** Storno qilingan bo'lsa storno vaqti ("DD.MM.YYYY HH:mm") */
  reversedAt: string | null;
  fiscal: {
    ikpu: string;
    packageCode: string;
    vatPercent: number;
    vat: number;
    tin: string;
  } | null;
}

export const METHOD_LABEL: Record<string, string> = {
  cash: 'Naqd',
  card_terminal: 'Plastik karta (terminal)',
  bank: "Bank o'tkazmasi",
  click: 'Click',
  payme: 'Payme',
  transfer: "O'tkazma",
};

/** Kvitansiya satrlari (PDF va testlar uchun bir manba) */
export function receiptRows(m: ReceiptModel): [string, string][] {
  const rows: [string, string][] = [
    ['Sana va vaqt', m.when],
    ["O'quvchi", m.studentName],
  ];
  if (m.className) rows.push(['Sinf', m.className]);
  if (m.contractNo) rows.push(['Shartnoma', m.contractNo]);
  rows.push(
    ['Summa', `${formatSom(m.amount)} so'm`],
    ['Summa (so‘z bilan)', `${somInWords(m.amount)} so'm`],
    ['To‘lov usuli', m.methodLabel],
  );
  if (m.cashierName) rows.push(['Kassir', m.cashierName]);
  if (m.note) rows.push(['Izoh', m.note]);
  return rows;
}

export function renderReceiptPdf(m: ReceiptModel): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const reversed = !!m.reversedAt;
    const doc = createDoc({
      size: 'A5',
      margin: 30,
      info: {
        Title: `Kvitansiya ${m.receiptNo}`,
        Subject: reversed ? 'BEKOR QILINGAN' : 'Kvitansiya',
      },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = doc.page.margins.left;
    const width = doc.page.width - left - doc.page.margins.right;
    const labelW = 110;

    doc.fillColor('#000').font(FONT_BOLD).fontSize(13).text(m.schoolName, left, 30, { width });
    doc.moveDown(0.3);
    doc
      .font(FONT_BOLD)
      .fontSize(11)
      .text(
        m.kind === 'refund'
          ? `Qaytarish kvitansiyasi № ${m.receiptNo}`
          : `Kvitansiya № ${m.receiptNo}`,
        left,
        doc.y,
        { width },
      );
    doc.moveDown(0.6);
    doc
      .moveTo(left, doc.y)
      .lineTo(left + width, doc.y)
      .lineWidth(0.6)
      .strokeColor('#888')
      .stroke();
    doc.moveDown(0.6);

    for (const [k, v] of receiptRows(m)) {
      const y = doc.y;
      doc.font(FONT).fontSize(8.5).fillColor('#555').text(k, left, y, { width: labelW });
      const afterLabel = doc.y;
      doc
        .font(FONT_BOLD)
        .fontSize(9.5)
        .fillColor('#000')
        .text(v, left + labelW, y, { width: width - labelW });
      doc.y = Math.max(afterLabel, doc.y) + 5;
    }

    if (m.fiscal) {
      doc.moveDown(0.4);
      doc
        .moveTo(left, doc.y)
        .lineTo(left + width, doc.y)
        .lineWidth(0.4)
        .strokeColor('#bbb')
        .stroke();
      doc.moveDown(0.5);
      doc.font(FONT_BOLD).fontSize(9).fillColor('#000').text('Fiskal ma’lumotlar', left, doc.y);
      doc.moveDown(0.3);
      const f = m.fiscal;
      const frows: [string, string][] = [
        ['IKPU', f.ikpu || '—'],
        ['Paket kodi', f.packageCode || '—'],
        ['QQS stavkasi', `${f.vatPercent}%`],
        ['QQS summasi', `${formatSom(f.vat)} so'm`],
        ['STIR', f.tin || '—'],
      ];
      for (const [k, v] of frows) {
        const y = doc.y;
        doc.font(FONT).fontSize(8).fillColor('#555').text(k, left, y, { width: labelW });
        doc
          .font(FONT)
          .fontSize(8.5)
          .fillColor('#000')
          .text(v, left + labelW, y, {
            width: width - labelW,
          });
        doc.y = y + 12;
      }
      doc.moveDown(0.3);
      doc
        .font(FONT_BOLD)
        .fontSize(8.5)
        .fillColor('#a00000')
        .text('FISKAL CHEK EMAS', left, doc.y, { width });
    }

    if (reversed) {
      const cx = doc.page.width / 2;
      const cy = doc.page.height / 2;
      doc.save();
      doc.rotate(-30, { origin: [cx, cy] });
      doc.fillColor('#d00000').opacity(0.55).font(FONT_BOLD).fontSize(40);
      doc.text('BEKOR QILINGAN', 0, cy - 20, {
        width: doc.page.width,
        align: 'center',
        lineBreak: false,
      });
      doc.restore();
      doc.opacity(1);
      doc
        .font(FONT_BOLD)
        .fontSize(9)
        .fillColor('#d00000')
        .text(`Storno sanasi: ${m.reversedAt}`, left, doc.page.height - 56, {
          width,
          lineBreak: false,
        });
    }
    doc.end();
  });
}
