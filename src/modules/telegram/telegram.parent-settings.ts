import type { BotReply, CallbackResult, IncomingCallback } from './telegram.client';
import { escapeHtml as esc } from './telegram.format';
import { parentOfChat } from './telegram.parent-link.service';
import {
  getNotifyPrefs,
  PREF_KEYS,
  setNotifyPrefs,
  type PrefKey,
} from '../parent-notify/parent-notify.prefs';

/**
 * Ota-onalar boti `/sozlamalar`: xabar turlarini (davomat, baho, kunlik yakun, imtihon) yoqish/o'chirish — umumiy va
 * farzand bo'yicha, inline tugmalar. Faqat maktab sozlamasida ishlaydigan turlar ko'rsatiladi.
 * Callback data: `pn:<a|g|d|e|f|n>` (umumiy) | `pn:c:<linkId>` (farzand, davomat — eski) | `pn:c<g|d|e|f>:<linkId>` (farzand).
 * Chat egasi serverda aniqlanadi (data'ga ishonilmaydi).
 */
const on = (v: boolean) => (v ? '✅ yoqilgan' : '⛔ o‘chirilgan');

const LABEL: Record<PrefKey, string> = {
  attendance: 'Davomat xabarlari',
  grades: 'Baho xabarlari (darhol)',
  digest: 'Kunlik yakun',
  exams: 'Imtihon natijalari',
  finance: 'To‘lov eslatmalari',
  announcements: 'Maktab e‘lonlari (oddiy)',
};
const SHORT: Record<PrefKey, string> = {
  attendance: 'Davomat',
  grades: 'Baho',
  digest: 'Yakun',
  exams: 'Imtihon',
  finance: 'To‘lov',
  announcements: 'E‘lon',
};
const GENERAL: Record<string, PrefKey> = {
  a: 'attendance',
  g: 'grades',
  d: 'digest',
  e: 'exams',
  f: 'finance',
  n: 'announcements',
};
const CODE: Record<PrefKey, string> = {
  attendance: 'a',
  grades: 'g',
  digest: 'd',
  exams: 'e',
  finance: 'f',
  announcements: 'n',
};
const CHILD_PREFIX: Record<string, PrefKey> = {
  'pn:c:': 'attendance',
  'pn:cg:': 'grades',
  'pn:cd:': 'digest',
  'pn:ce:': 'exams',
  'pn:cf:': 'finance',
  'pn:cn:': 'announcements',
};

export async function settingsReply(parentId: string): Promise<BotReply> {
  const p = await getNotifyPrefs(parentId);
  const keys = PREF_KEYS.filter((k) => p.available[k]);
  const lines = ['<b>Xabar sozlamalari</b>', ''];
  for (const k of keys) lines.push(`${LABEL[k]}: ${on(p[k])}`);
  if (p.children.length) {
    lines.push('', 'Farzandlar bo‘yicha:');
    for (const c of p.children) {
      const parts = keys
        .filter((k) => c.available[k])
        .map((k) => `${SHORT[k]} ${c[k] ? '✅' : '⛔'}`);
      if (parts.length) lines.push(`• ${esc(c.fullName)}: ${parts.join(', ')}`);
    }
  }
  lines.push('', 'Tugmani bossangiz holat almashadi.');
  const keyboard = [
    ...keys.map((k) => [
      { text: `${SHORT[k]}: ${p[k] ? 'o‘chirish' : 'yoqish'}`, data: `pn:${CODE[k]}` },
    ]),
    ...p.children.flatMap((c) =>
      keys
        .filter((k) => c.available[k])
        .map((k) => [
          {
            text: `${c.fullName.split(' ').slice(0, 2).join(' ')} · ${SHORT[k]}: ${c[k] ? 'o‘chirish' : 'yoqish'}`,
            data: `pn:c${k === 'attendance' ? '' : CODE[k]}:${c.linkId}`,
          },
        ]),
    ),
  ];
  return { text: lines.join('\n'), keyboard };
}

export async function handleParentSettings(chatId: number): Promise<BotReply | string> {
  const parent = await parentOfChat(chatId);
  if (!parent) {
    return 'Avval raqamingizni ulashing: /start ni yuboring va «Raqamni ulashish» tugmasini bosing.';
  }
  return settingsReply(parent.id as string);
}

export async function handleParentCallback(c: IncomingCallback): Promise<CallbackResult | null> {
  if (c.chatType !== 'private' || !c.data.startsWith('pn:')) return null;
  const parent = await parentOfChat(c.chatId);
  if (!parent) return { answer: 'Chat ulanmagan' };
  const id = parent.id as string;
  const prefs = await getNotifyPrefs(id);
  try {
    const general = /^pn:([agdefn])$/.exec(c.data);
    const childPrefix = Object.keys(CHILD_PREFIX).find((p) => c.data.startsWith(p));
    if (general) {
      const key = GENERAL[general[1] as string] as PrefKey;
      await setNotifyPrefs(id, { [key]: !prefs[key] });
    } else if (childPrefix) {
      const key = CHILD_PREFIX[childPrefix] as PrefKey;
      const linkId = c.data.slice(childPrefix.length);
      const child = prefs.children.find((k) => k.linkId === linkId);
      if (!child) return { answer: 'Farzand topilmadi' };
      await setNotifyPrefs(id, { children: [{ linkId, [key]: !child[key] }] });
    } else {
      return null;
    }
  } catch {
    return { answer: 'Saqlab bo‘lmadi' };
  }
  return { answer: 'Saqlandi', edit: await settingsReply(id) };
}
