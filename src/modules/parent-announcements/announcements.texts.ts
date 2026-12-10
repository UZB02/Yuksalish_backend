import { env } from '../../config/env';
import type { ParentLocale } from '../../models/Parent';
import { escapeHtml as esc } from '../telegram/telegram.format';
import { tashkentDate } from '../../utils/clock';
import type { KeyboardButton } from '../telegram/telegram.client';

/**
 * E'lon Telegram matni (uz-Latn, uz-Cyrl, ru). HTML parse mode: maktab nomi, sarlavha va matn ESCAPE qilinadi,
 * matn kiritilganidek (qator uzilishlari saqlanadi).
 */
interface Dict {
  normal: string;
  important: string;
  validUntil: string;
  ack: string;
  open: string;
  acked: string;
}

const DICT: Record<ParentLocale, Dict> = {
  'uz-Latn': {
    normal: "📢 E'lon",
    important: "📢 MUHIM E'LON",
    validUntil: 'Amal qiladi',
    ack: '✓ Tanishdim',
    open: 'Ilovada ochish',
    acked: '✓ Tanishildi',
  },
  'uz-Cyrl': {
    normal: '📢 Эълон',
    important: '📢 МУҲИМ ЭЪЛОН',
    validUntil: 'Амал қилади',
    ack: '✓ Танишдим',
    open: 'Иловада очиш',
    acked: '✓ Танишилди',
  },
  ru: {
    normal: '📢 Объявление',
    important: '📢 ВАЖНОЕ ОБЪЯВЛЕНИЕ',
    validUntil: 'Действует до',
    ack: '✓ Ознакомлен(а)',
    open: 'Открыть в приложении',
    acked: '✓ Ознакомлен(а)',
  },
};

const dict = (l: ParentLocale | undefined): Dict => DICT[l ?? 'uz-Latn'] ?? DICT['uz-Latn'];

const pad = (n: number) => String(n).padStart(2, '0');
/** Toshkent vaqti: `HH:MM` */
export function hhmmTashkent(d: Date): string {
  const t = new Date(d.getTime() + 5 * 3_600_000);
  return `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`;
}
const dmy = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`;

export interface AnnouncementTextInput {
  locale: ParentLocale | undefined;
  important: boolean;
  schoolName: string;
  title: string;
  body: string;
  expiresAt: Date | null;
}

export function announcementText(i: AnnouncementTextInput): string {
  const d = dict(i.locale);
  const lines = [
    `<b>${i.important ? d.important : d.normal}</b> · ${esc(i.schoolName)}`,
    '',
    `<b>${esc(i.title)}</b>`,
    esc(i.body),
  ];
  if (i.expiresAt) {
    lines.push(
      '',
      `${d.validUntil}: ${dmy(tashkentDate(i.expiresAt))} ${hhmmTashkent(i.expiresAt)}`,
    );
  }
  return lines.join('\n');
}

/** Ilovada ochish havolasi: faqat https (Telegram http/localhost URL tugmani rad etadi va xabar ketmay qoladi) */
export function announcementUrl(announcementId: string): string | null {
  const base = env.PARENT_PUBLIC_URL?.replace(/\/+$/, '');
  if (!base || !/^https:\/\//i.test(base)) return null;
  return `${base}/announcements/${announcementId}`;
}

export const ACK_PREFIX = 'ann_ack:';

export function announcementKeyboard(
  locale: ParentLocale | undefined,
  receiptId: string,
  announcementId: string,
): KeyboardButton[][] {
  const d = dict(locale);
  const rows: KeyboardButton[][] = [[{ text: d.ack, data: `${ACK_PREFIX}${receiptId}` }]];
  const url = announcementUrl(announcementId);
  if (url) rows.push([{ text: d.open, url }]);
  return rows;
}

/** Tanishilgandan keyingi klaviatura: "✓ Tanishildi · HH:MM" (+ ilovada ochish) */
export function ackedKeyboard(
  locale: ParentLocale | undefined,
  at: Date,
  announcementId: string,
): KeyboardButton[][] {
  const d = dict(locale);
  const rows: KeyboardButton[][] = [
    [{ text: `${d.acked} · ${hhmmTashkent(at)}`, data: 'ann_done' }],
  ];
  const url = announcementUrl(announcementId);
  if (url) rows.push([{ text: d.open, url }]);
  return rows;
}
