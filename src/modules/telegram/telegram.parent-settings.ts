import type { BotReply, CallbackResult, IncomingCallback } from './telegram.client';
import { escapeHtml as esc } from './telegram.format';
import { parentOfChat } from './telegram.parent-link.service';
import { getNotifyPrefs, setNotifyPrefs } from '../parent-notify/parent-notify.prefs';

/**
 * Ota-onalar boti `/sozlamalar`: davomat xabarlarini yoqish/o'chirish (umumiy va farzand bo'yicha), inline tugmalar.
 * Callback data: `pn:a` (umumiy) | `pn:c:<linkId>` (farzand). Chat egasi serverda aniqlanadi (data'ga ishonilmaydi).
 */
const on = (v: boolean) => (v ? '✅ yoqilgan' : '⛔ o‘chirilgan');

export async function settingsReply(parentId: string): Promise<BotReply> {
  const p = await getNotifyPrefs(parentId);
  const lines = ['<b>Xabar sozlamalari</b>', '', `Davomat xabarlari: ${on(p.attendance)}`];
  if (p.children.length) {
    lines.push('', 'Farzandlar bo‘yicha:');
    for (const c of p.children) lines.push(`• ${esc(c.fullName)}: ${on(c.attendance)}`);
  }
  lines.push('', 'Tugmani bossangiz holat almashadi.');
  const keyboard = [
    [{ text: `Davomat: ${p.attendance ? 'o‘chirish' : 'yoqish'}`, data: 'pn:a' }],
    ...p.children.map((c) => [
      {
        text: `${c.fullName.split(' ').slice(0, 2).join(' ')}: ${c.attendance ? 'o‘chirish' : 'yoqish'}`,
        data: `pn:c:${c.linkId}`,
      },
    ]),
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
    if (c.data === 'pn:a') {
      await setNotifyPrefs(id, { attendance: !prefs.attendance });
    } else if (c.data.startsWith('pn:c:')) {
      const linkId = c.data.slice(5);
      const child = prefs.children.find((k) => k.linkId === linkId);
      if (!child) return { answer: 'Farzand topilmadi' };
      await setNotifyPrefs(id, { children: [{ linkId, attendance: !child.attendance }] });
    } else {
      return null;
    }
  } catch {
    return { answer: 'Saqlab bo‘lmadi' };
  }
  return { answer: 'Saqlandi', edit: await settingsReply(id) };
}
