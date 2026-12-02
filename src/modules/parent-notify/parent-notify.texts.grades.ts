import type { ParentLocale } from '../../models/Parent';
import { escapeHtml as esc } from '../telegram/telegram.format';
import { childLabel, type ChildLabelInput } from './parent-notify.texts';

/**
 * Baho, kunlik yakun va imtihon natijasi matnlari (uz-Latn, uz-Cyrl, ru). HTML parse mode: ism/sinf/fan/maktab/
 * imtihon nomi ESCAPE qilinadi. Maxfiylik: faqat shu farzand; o'qituvchi ismi va izoh YO'Q.
 */
const dmy = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;

export interface GradeNoticeInput {
  child: ChildLabelInput;
  date: string;
  today: string;
  subject: string;
  value: number;
}

export interface DigestAttendance {
  /** Sababsiz yo'q, kechikkan, sababli yo'q: dars raqamlari (0 = butun kun) */
  absent: number[];
  late: number[];
  excused: number[];
}

export interface DigestChild {
  child: ChildLabelInput;
  /** Fan -> shu kungi baholar (tartib bilan) */
  grades: { subject: string; values: number[] }[];
  /** Xulq: tur nomi (yo'q bo'lsa null) va ball (jarima-qayd bo'lsa null) */
  conduct: { type: string | null; value: number | null }[];
  attendance: DigestAttendance | null;
}

export interface ExamResultInput {
  child: ChildLabelInput;
  title: string;
  earned: number;
  max: number;
  percent: number;
}

interface Dict {
  dayWord: (date: string, today: string) => string;
  grade: (who: string, day: string, subject: string, value: number) => string;
  digestTitle: (date: string) => string;
  gradesLabel: string;
  conductLabel: string;
  attendanceLabel: string;
  conductDefault: string;
  absent: string;
  late: string;
  excused: string;
  lessons: (nos: number[]) => string;
  exam: (who: string, title: string, earned: number, max: number, percent: number) => string;
}

const nosOf = (nos: number[]) => [...new Set(nos)].filter((n) => n > 0).sort((a, b) => a - b);
const num = (n: number) => String(Math.round(n * 10) / 10);

const UZ_LATN: Dict = {
  dayWord: (d, t) => (d === t ? 'bugun' : dmy(d)),
  grade: (who, day, subject, v) => `${who} ${day} ${esc(subject)} fanidan ${v} baho oldi.`,
  digestTitle: (d) => `Kunlik yakun, ${dmy(d)}`,
  gradesLabel: 'Baholar',
  conductLabel: 'Xulq',
  attendanceLabel: 'Davomat',
  conductDefault: 'Xulq',
  absent: 'kelmadi',
  late: 'kechikdi',
  excused: 'sababli yo‘q',
  lessons: (nos) => (nos.length === 1 ? ` (${nos[0]}-dars)` : ` (${nos.join(', ')}-darslar)`),
  exam: (who, title, e, m, p) =>
    `${who}: «${esc(title)}» imtihoni natijasi: ${num(e)}/${num(m)} (${num(p)}%).`,
};

const UZ_CYRL: Dict = {
  dayWord: (d, t) => (d === t ? 'бугун' : dmy(d)),
  grade: (who, day, subject, v) => `${who} ${day} ${esc(subject)} фанидан ${v} баҳо олди.`,
  digestTitle: (d) => `Кунлик якун, ${dmy(d)}`,
  gradesLabel: 'Баҳолар',
  conductLabel: 'Хулқ',
  attendanceLabel: 'Давомат',
  conductDefault: 'Хулқ',
  absent: 'келмади',
  late: 'кечикди',
  excused: 'сабабли йўқ',
  lessons: (nos) => (nos.length === 1 ? ` (${nos[0]}-дарс)` : ` (${nos.join(', ')}-дарслар)`),
  exam: (who, title, e, m, p) =>
    `${who}: «${esc(title)}» имтиҳони натижаси: ${num(e)}/${num(m)} (${num(p)}%).`,
};

const RU: Dict = {
  dayWord: (d, t) => (d === t ? 'сегодня' : dmy(d)),
  grade: (who, day, subject, v) => `${who} ${day} получил(а) оценку ${v} по предмету ${esc(subject)}.`,
  digestTitle: (d) => `Итоги дня, ${dmy(d)}`,
  gradesLabel: 'Оценки',
  conductLabel: 'Поведение',
  attendanceLabel: 'Посещаемость',
  conductDefault: 'Поведение',
  absent: 'отсутствовал(а)',
  late: 'опоздал(а)',
  excused: 'отсутствие по уважительной причине',
  lessons: (nos) => (nos.length === 1 ? ` (урок ${nos[0]})` : ` (уроки ${nos.join(', ')})`),
  exam: (who, title, e, m, p) =>
    `${who}: результат экзамена «${esc(title)}»: ${num(e)}/${num(m)} (${num(p)}%).`,
};

const DICTS: Record<ParentLocale, Dict> = { 'uz-Latn': UZ_LATN, 'uz-Cyrl': UZ_CYRL, ru: RU };
const dict = (l: ParentLocale) => DICTS[l] ?? UZ_LATN;

export function gradeText(locale: ParentLocale, g: GradeNoticeInput): string {
  const d = dict(locale);
  return d.grade(childLabel(g.child), d.dayWord(g.date, g.today), g.subject, g.value);
}

export function examText(locale: ParentLocale, e: ExamResultInput): string {
  return dict(locale).exam(childLabel(e.child), e.title, e.earned, e.max, e.percent);
}

/** Bo'sh bo'lmagan bo'limlari bor farzandlar bitta xabarda. Hech narsa yo'q bo'lsa chaqiruvchi xabar yaratmaydi */
export function digestText(locale: ParentLocale, date: string, children: DigestChild[]): string {
  const d = dict(locale);
  const att = (a: DigestAttendance) =>
    [
      { nos: a.absent, word: d.absent, on: a.absent.length > 0 },
      { nos: a.late, word: d.late, on: a.late.length > 0 },
      { nos: a.excused, word: d.excused, on: a.excused.length > 0 },
    ]
      .filter((x) => x.on)
      .map((x) => {
        const n = nosOf(x.nos);
        return `${x.word}${n.length ? d.lessons(n) : ''}`;
      })
      .join('; ');
  const blocks = children.map((c) => {
    const lines = [`<b>${childLabel(c.child)}</b>`];
    if (c.grades.length)
      lines.push(
        `${d.gradesLabel}: ${c.grades.map((g) => `${esc(g.subject)} — ${g.values.join(', ')}`).join('; ')}`,
      );
    if (c.conduct.length)
      lines.push(
        `${d.conductLabel}: ${c.conduct
          .map((x) => `${esc(x.type ?? d.conductDefault)}${x.value === null ? '' : ` — ${num(x.value)}`}`)
          .join('; ')}`,
      );
    if (c.attendance) lines.push(`${d.attendanceLabel}: ${att(c.attendance)}`);
    return lines.join('\n');
  });
  return [`<b>${d.digestTitle(date)}</b>`, ...blocks].join('\n\n');
}
