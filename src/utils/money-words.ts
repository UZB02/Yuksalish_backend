/**
 * Butun so'm summasini o'zbek (lotin) so'zlari bilan yozadi: 2500000 -> "ikki million besh yuz ming".
 * Kvitansiyada "so'm" so'zini chaqiruvchi qo'shadi. Qo'llab-quvvatlanadi: 0..999 999 999 999 999.
 */
const ONES = ['', 'bir', 'ikki', 'uch', "to'rt", 'besh', 'olti', 'yetti', 'sakkiz', "to'qqiz"];
const TENS = [
  '',
  "o'n",
  'yigirma',
  "o'ttiz",
  'qirq',
  'ellik',
  'oltmish',
  'yetmish',
  'sakson',
  "to'qson",
];
/** 1000^i guruh nomlari */
const SCALES = ['', 'ming', 'million', 'milliard', 'trillion'];

/** 1..999 */
function triple(n: number): string {
  const parts: string[] = [];
  const h = Math.floor(n / 100);
  const t = Math.floor((n % 100) / 10);
  const o = n % 10;
  if (h > 0) parts.push(ONES[h]!, 'yuz');
  if (t > 0) parts.push(TENS[t]!);
  if (o > 0) parts.push(ONES[o]!);
  return parts.join(' ');
}

export function somInWords(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("Summa manfiy bo'lmagan butun son");
  if (n === 0) return 'nol';
  const groups: number[] = [];
  let rest = n;
  while (rest > 0) {
    groups.push(rest % 1000);
    rest = Math.floor(rest / 1000);
  }
  if (groups.length > SCALES.length) throw new RangeError('Summa juda katta');
  const out: string[] = [];
  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i]!;
    if (g === 0) continue;
    out.push(triple(g));
    if (SCALES[i]) out.push(SCALES[i]!);
  }
  return out.join(' ');
}
