import type { ParentLocale } from '../../models/Parent';
import { escapeHtml as esc } from '../telegram/telegram.format';

/**
 * Davomat xabarlari matnlari (uz-Latn, uz-Cyrl, ru). HTML parse mode: ism/sinf/fan/maktab ESCAPE qilinadi.
 * Maxfiylik: faqat farzand ismi, sinf, (ko'p maktabda) maktab nomi, fan, holat. Boshqa bola, o'qituvchi, izoh YO'Q.
 */
export interface LessonInfo {
  /** 0 = kunlik rejim (butun kun) */
  lessonNo: number;
  subject: string | null;
  minutes: number | null;
}

export interface ChildLabelInput {
  fullName: string;
  className: string | null;
  /** Faqat ota-onada >1 maktab bo'lganda */
  schoolName: string | null;
}

export type FixKind = 'attended' | 'excused' | 'cancelled';

export interface NoticeInput {
  child: ChildLabelInput;
  /** YYYY-MM-DD */
  date: string;
  today: string;
  absent: LessonInfo[];
  late: LessonInfo[];
}

export interface FixInput {
  child: ChildLabelInput;
  date: string;
  today: string;
  items: { kind: FixKind; lessons: LessonInfo[] }[];
}

export function childLabel(c: ChildLabelInput): string {
  const extra = [c.className, c.schoolName].filter((x): x is string => !!x).map(esc);
  return `${esc(c.fullName)}${extra.length ? ` (${extra.join(', ')})` : ''}`;
}

const dmy = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;
const nums = (ls: LessonInfo[]) => ls.map((l) => l.lessonNo).join(', ');
const hasSubject = (ls: LessonInfo[]) => ls.some((l) => l.subject);
const isDaily = (ls: LessonInfo[]) => ls.every((l) => l.lessonNo === 0);

interface Dict {
  today: string;
  /** "Aziz (7-A) bugun ..." — sana so'zi */
  dayWord: (date: string, today: string) => string;
  absentDay: string;
  absentLessonsCompact: (ls: LessonInfo[]) => string;
  absentLessonsDetailed: (ls: LessonInfo[]) => string;
  lateDay: (m: number | null) => string;
  lateLessons: (ls: LessonInfo[]) => string;
  fixPrefix: string;
  fix: (kind: FixKind, ls: LessonInfo[]) => string;
  more: string;
}

const sub = (l: LessonInfo, open = ' (', close = ')') =>
  l.subject ? `${open}${esc(l.subject)}${close}` : '';

const UZ_LATN: Dict = {
  today: 'bugun',
  dayWord: (d, t) => (d === t ? 'bugun' : dmy(d)),
  absentDay: 'maktabga kelmadi',
  absentLessonsCompact: (ls) =>
    ls.length === 1 ? `${nums(ls)}-darsga kelmadi` : `${nums(ls)}-darslarga kelmadi`,
  absentLessonsDetailed: (ls) =>
    `darslarga kelmadi: ${ls.map((l) => `${l.lessonNo}-dars${sub(l)}`).join(', ')}`,
  lateDay: (m) => (m ? `maktabga ${m} daqiqa kechikdi` : 'maktabga kechikdi'),
  lateLessons: (ls) =>
    `${ls
      .map((l) => `${l.lessonNo}-darsga${sub(l, ' (', ')')}${l.minutes ? ` ${l.minutes} daqiqa` : ''}`)
      .join(', ')} kechikdi`,
  fixPrefix: 'Tuzatish',
  fix: (k, ls) => {
    const daily = isDaily(ls);
    if (k === 'attended')
      return daily
        ? 'maktabda qatnashgan'
        : ls.length === 1
          ? `${nums(ls)}-darsda qatnashgan`
          : `${nums(ls)}-darslarda qatnashgan`;
    if (k === 'excused')
      return daily
        ? 'sababli yo‘q deb belgilandi'
        : `${nums(ls)}-dars bo‘yicha sababli yo‘q deb belgilandi`;
    return daily
      ? 'davomat belgisi bekor qilindi'
      : `${nums(ls)}-dars bo‘yicha davomat belgisi bekor qilindi`;
  },
  more: 'bo‘yicha bugungi davomat yana o‘zgardi. Batafsil ilovada.',
};

const UZ_CYRL: Dict = {
  today: 'бугун',
  dayWord: (d, t) => (d === t ? 'бугун' : dmy(d)),
  absentDay: 'мактабга келмади',
  absentLessonsCompact: (ls) =>
    ls.length === 1 ? `${nums(ls)}-дарсга келмади` : `${nums(ls)}-дарсларга келмади`,
  absentLessonsDetailed: (ls) =>
    `дарсларга келмади: ${ls.map((l) => `${l.lessonNo}-дарс${sub(l)}`).join(', ')}`,
  lateDay: (m) => (m ? `мактабга ${m} дақиқа кечикди` : 'мактабга кечикди'),
  lateLessons: (ls) =>
    `${ls
      .map((l) => `${l.lessonNo}-дарсга${sub(l, ' (', ')')}${l.minutes ? ` ${l.minutes} дақиқа` : ''}`)
      .join(', ')} кечикди`,
  fixPrefix: 'Тузатиш',
  fix: (k, ls) => {
    const daily = isDaily(ls);
    if (k === 'attended')
      return daily
        ? 'мактабда қатнашган'
        : ls.length === 1
          ? `${nums(ls)}-дарсда қатнашган`
          : `${nums(ls)}-дарсларда қатнашган`;
    if (k === 'excused')
      return daily
        ? 'сабабли йўқ деб белгиланди'
        : `${nums(ls)}-дарс бўйича сабабли йўқ деб белгиланди`;
    return daily
      ? 'давомат белгиси бекор қилинди'
      : `${nums(ls)}-дарс бўйича давомат белгиси бекор қилинди`;
  },
  more: 'бўйича бугунги давомат яна ўзгарди. Батафсил иловада.',
};

const RU: Dict = {
  today: 'сегодня',
  dayWord: (d, t) => (d === t ? 'сегодня' : dmy(d)),
  absentDay: 'не пришёл(а) в школу',
  absentLessonsCompact: (ls) => `отсутствовал(а) на уроках: ${nums(ls)}`,
  absentLessonsDetailed: (ls) =>
    `отсутствовал(а) на уроках: ${ls.map((l) => `${l.lessonNo}${sub(l)}`).join(', ')}`,
  lateDay: (m) => (m ? `опоздал(а) в школу на ${m} мин` : 'опоздал(а) в школу'),
  lateLessons: (ls) =>
    `опоздал(а): ${ls
      .map((l) => `урок ${l.lessonNo}${sub(l)}${l.minutes ? ` — ${l.minutes} мин` : ''}`)
      .join(', ')}`,
  fixPrefix: 'Исправление',
  fix: (k, ls) => {
    const daily = isDaily(ls);
    if (k === 'attended') return daily ? 'был(а) в школе' : `был(а) на уроках: ${nums(ls)}`;
    if (k === 'excused')
      return daily ? 'отсутствие отмечено как уважительное' : `уроки ${nums(ls)}: отсутствие отмечено как уважительное`;
    return daily ? 'отметка о посещаемости отменена' : `уроки ${nums(ls)}: отметка о посещаемости отменена`;
  },
  more: 'сегодня снова изменилась посещаемость. Подробнее в приложении.',
};

const DICTS: Record<ParentLocale, Dict> = { 'uz-Latn': UZ_LATN, 'uz-Cyrl': UZ_CYRL, ru: RU };
const dict = (l: ParentLocale) => DICTS[l] ?? UZ_LATN;

/** "kelmadi" va "kechikdi" jumlalari (har kategoriya alohida qator) */
export function noticeText(locale: ParentLocale, n: NoticeInput): string {
  const d = dict(locale);
  const who = childLabel(n.child);
  const day = d.dayWord(n.date, n.today);
  const lines: string[] = [];
  if (n.absent.length) {
    const what = isDaily(n.absent)
      ? d.absentDay
      : hasSubject(n.absent)
        ? d.absentLessonsDetailed(n.absent)
        : d.absentLessonsCompact(n.absent);
    lines.push(`${who} ${day} ${what}.`);
  }
  if (n.late.length) {
    const what = isDaily(n.late) ? d.lateDay(n.late[0]?.minutes ?? null) : d.lateLessons(n.late);
    lines.push(`${who} ${day} ${what}.`);
  }
  return lines.join('\n');
}

export function fixText(locale: ParentLocale, f: FixInput): string {
  const d = dict(locale);
  const who = childLabel(f.child);
  const day = d.dayWord(f.date, f.today);
  return f.items.map((i) => `${d.fixPrefix}: ${who} ${day} ${d.fix(i.kind, i.lessons)}.`).join('\n');
}

/** Kunlik limitdan oshganda bitta yig'ma xabar */
export function moreText(locale: ParentLocale, child: ChildLabelInput): string {
  return `${childLabel(child)} ${dict(locale).more}`;
}
