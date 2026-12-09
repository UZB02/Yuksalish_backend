import type { ParentLocale } from '../../models/Parent';
import { formatSom } from '../../utils/money';
import { escapeHtml as esc } from '../telegram/telegram.format';
import { childLabel, type ChildLabelInput } from './parent-notify.texts';

/**
 * Moliya xabarlari matnlari (uz-Latn, uz-Cyrl, ru). HTML parse mode: ism/sinf/maktab/kvitansiya ESCAPE qilinadi.
 * Maxfiylik: faqat shu farzand, oy nomi, summa, muddat, umumiy qarz. Kassir ismi, izoh, storno sababi va boshqa
 * ichki ma'lumot YO'Q.
 */
const dmy = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;
const som = (n: number) => formatSom(Math.abs(n));

const MONTHS: Record<ParentLocale, string[]> = {
  'uz-Latn': [
    'yanvar',
    'fevral',
    'mart',
    'aprel',
    'may',
    'iyun',
    'iyul',
    'avgust',
    'sentabr',
    'oktabr',
    'noyabr',
    'dekabr',
  ],
  'uz-Cyrl': [
    'январь',
    'февраль',
    'март',
    'апрель',
    'май',
    'июнь',
    'июль',
    'август',
    'сентябрь',
    'октябрь',
    'ноябрь',
    'декабрь',
  ],
  ru: [
    'январь',
    'февраль',
    'март',
    'апрель',
    'май',
    'июнь',
    'июль',
    'август',
    'сентябрь',
    'октябрь',
    'ноябрь',
    'декабрь',
  ],
};

export const monthName = (locale: ParentLocale, period: string): string =>
  (MONTHS[locale] ?? MONTHS['uz-Latn'])[Number(period.slice(5, 7)) - 1] ?? period;

export interface FinanceReminderInput {
  child: ChildLabelInput;
  /** 'YYYY-MM' */
  period: string;
  /** Shu oy qolig'i (musbat so'm) */
  amount: number;
  /** 'YYYY-MM-DD' */
  dueDate: string;
  /** Umumiy qarz (musbat so'm) yoki 0 */
  totalDebt: number;
}

export interface FinancePaymentInput {
  child: ChildLabelInput;
  amount: number;
  receiptNo: string | null;
  /** Umumiy qarz (musbat so'm) yoki 0 */
  totalDebt: number;
}

interface Dict {
  before: (who: string, month: string, amount: string, due: string) => string;
  over: (who: string, month: string, amount: string, due: string) => string;
  total: (amount: string) => string;
  paid: (who: string, amount: string, receipt: string | null) => string;
  reversedPayment: (who: string, amount: string, receipt: string | null) => string;
  reversedRefund: (who: string, amount: string, receipt: string | null) => string;
  refund: (who: string, amount: string, receipt: string | null) => string;
}

const rc = (r: string | null, word: string) => (r ? ` (${word} ${esc(r)})` : '');

const UZ_LATN: Dict = {
  before: (w, m, a, d) => `${w}: ${m} oyi uchun to‘lov muddati ${d}. To‘lanishi kerak: ${a} so‘m.`,
  over: (w, m, a, d) =>
    `${w}: ${m} oyi uchun to‘lov muddati (${d}) o‘tdi. Qolgan summa: ${a} so‘m.`,
  total: (a) => `Umumiy qarz: ${a} so‘m.`,
  paid: (w, a, r) => `${w}: to‘lov qabul qilindi — ${a} so‘m${rc(r, 'kvitansiya')}.`,
  reversedPayment: (w, a, r) => `${w}: ${a} so‘mlik to‘lov bekor qilindi${rc(r, 'kvitansiya')}.`,
  reversedRefund: (w, a, r) => `${w}: ${a} so‘mlik qaytarish bekor qilindi${rc(r, 'kvitansiya')}.`,
  refund: (w, a, r) => `${w}: ortiqcha to‘lov qaytarildi — ${a} so‘m${rc(r, 'kvitansiya')}.`,
};

const UZ_CYRL: Dict = {
  before: (w, m, a, d) => `${w}: ${m} ойи учун тўлов муддати ${d}. Тўланиши керак: ${a} сўм.`,
  over: (w, m, a, d) => `${w}: ${m} ойи учун тўлов муддати (${d}) ўтди. Қолган сумма: ${a} сўм.`,
  total: (a) => `Умумий қарз: ${a} сўм.`,
  paid: (w, a, r) => `${w}: тўлов қабул қилинди — ${a} сўм${rc(r, 'квитанция')}.`,
  reversedPayment: (w, a, r) => `${w}: ${a} сўмлик тўлов бекор қилинди${rc(r, 'квитанция')}.`,
  reversedRefund: (w, a, r) => `${w}: ${a} сўмлик қайтариш бекор қилинди${rc(r, 'квитанция')}.`,
  refund: (w, a, r) => `${w}: ортиқча тўлов қайтарилди — ${a} сўм${rc(r, 'квитанция')}.`,
};

const RU: Dict = {
  before: (w, m, a, d) => `${w}: срок оплаты за ${m} — ${d}. К оплате: ${a} сум.`,
  over: (w, m, a, d) => `${w}: срок оплаты за ${m} (${d}) истёк. Остаток: ${a} сум.`,
  total: (a) => `Общая задолженность: ${a} сум.`,
  paid: (w, a, r) => `${w}: платёж принят — ${a} сум${rc(r, 'квитанция')}.`,
  reversedPayment: (w, a, r) => `${w}: платёж на ${a} сум отменён${rc(r, 'квитанция')}.`,
  reversedRefund: (w, a, r) => `${w}: возврат на ${a} сум отменён${rc(r, 'квитанция')}.`,
  refund: (w, a, r) => `${w}: возвращена переплата — ${a} сум${rc(r, 'квитанция')}.`,
};

const DICTS: Record<ParentLocale, Dict> = { 'uz-Latn': UZ_LATN, 'uz-Cyrl': UZ_CYRL, ru: RU };
const dict = (l: ParentLocale) => DICTS[l] ?? UZ_LATN;

function withTotal(d: Dict, main: string, total: number, shownAmount: number): string {
  // Umumiy qarz faqat oy qolig'idan KATTA bo'lsa foydali (aks holda takror)
  return total > shownAmount ? `${main}\n${d.total(som(total))}` : main;
}

export function reminderBeforeText(locale: ParentLocale, r: FinanceReminderInput): string {
  const d = dict(locale);
  return withTotal(
    d,
    d.before(childLabel(r.child), monthName(locale, r.period), som(r.amount), dmy(r.dueDate)),
    r.totalDebt,
    r.amount,
  );
}

export function reminderOverText(locale: ParentLocale, r: FinanceReminderInput): string {
  const d = dict(locale);
  return withTotal(
    d,
    d.over(childLabel(r.child), monthName(locale, r.period), som(r.amount), dmy(r.dueDate)),
    r.totalDebt,
    r.amount,
  );
}

export function paymentPaidText(locale: ParentLocale, p: FinancePaymentInput): string {
  const d = dict(locale);
  const main = d.paid(childLabel(p.child), som(p.amount), p.receiptNo);
  return p.totalDebt > 0 ? `${main}\n${d.total(som(p.totalDebt))}` : main;
}

export function paymentReversedText(
  locale: ParentLocale,
  p: FinancePaymentInput & { original: 'payment' | 'refund' },
): string {
  const d = dict(locale);
  const f = p.original === 'refund' ? d.reversedRefund : d.reversedPayment;
  const main = f(childLabel(p.child), som(p.amount), p.receiptNo);
  return p.totalDebt > 0 ? `${main}\n${d.total(som(p.totalDebt))}` : main;
}

export function refundText(locale: ParentLocale, p: FinancePaymentInput): string {
  return dict(locale).refund(childLabel(p.child), som(p.amount), p.receiptNo);
}
