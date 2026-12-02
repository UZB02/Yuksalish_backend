import { env } from '../../config/env';
import { AppError } from '../../core/errors';
import { clock } from '../../utils/clock';
import { normalizeUzPhone } from '../../utils/phone';
import { auditService } from '../audit/audit.service';
import { issueLoginToken, revokeLoginTokens } from '../parent-auth/parent-login-token.service';
import { listVisibleChildren, type ResolvedChild } from '../parent/parent.access';
import { parentCabinetService } from '../parent/parent.service';
import type { BotReply, IncomingMessage } from './telegram.client';
import { escapeHtml as esc } from './telegram.format';
import {
  linkParentByContact,
  parentOfChat,
  type PendingChild,
} from './telegram.parent-link.service';
import { unlinkParentChat } from './telegram.parent-outbox';
import { handleParentSettings } from './telegram.parent-settings';

/**
 * Ota-onalar boti xabar ishlovchisi. Telegram klientidan mustaqil: testlarda to'g'ridan-to'g'ri chaqiriladi.
 * Faqat shaxsiy (private) chatlar. Xodim botidagi `/start <token>` oqimiga aloqasi yo'q.
 */

export const SHARE_BUTTON = 'Raqamni ulashish';

export const PARENT_HELP_TEXT = [
  'Yuksalish EDU ota-onalar botiga xush kelibsiz.',
  '',
  'Farzandingiz davomati va baholari haqida xabar olish uchun telefon raqamingizni ulashing: pastdagi «Raqamni ulashish» tugmasini bosing. Faqat o‘zingizning Telegram raqamingiz qabul qilinadi.',
  '',
  'Buyruqlar:',
  '/farzandlar — ulangan farzandlarim',
  '/kod XXXX-XXXX — maktab bergan taklif kodi bilan farzand qo‘shish',
  '/kirish — ilovaga kirish havolasi',
  '/sozlamalar — xabar sozlamalari',
  '/help — yordam',
  '/stop — xabarlarni to‘xtatish',
].join('\n');

const LINKED_TEXT = [
  'Hisobingiz ulangan.',
  '',
  '/farzandlar — ulangan farzandlarim',
  '/kod XXXX-XXXX — taklif kodi bilan farzand qo‘shish',
  '/kirish — ilovaga kirish havolasi',
  '/sozlamalar — xabar sozlamalari',
  '/stop — xabarlarni to‘xtatish',
].join('\n');

const NOT_LINKED_TEXT =
  'Avval raqamingizni ulashing: /start ni yuboring va «Raqamni ulashish» tugmasini bosing.';
const SHARE_REJECT_TEXT = 'Iltimos, pastdagi tugmani bosing.';
const NOT_IN_LIST_TEXT =
  'Raqamingiz maktab ro‘yxatida yo‘q. Maktab bergan taklif kodini /kod XXXX-XXXX ko‘rinishida yuboring.';
const INVALID_CODE_TEXT = 'Taklif kodi yaroqsiz yoki muddati tugagan.';
const TOO_MANY_TEXT = 'Urinishlar juda ko‘p. 15 daqiqadan so‘ng qayta urinib ko‘ring.';

const shareReply = (text: string): BotReply => ({ text, contactButton: SHARE_BUTTON });

// ---- Chat bo'yicha limit: 5 urinish / 15 daqiqa (xotirada; bitta jarayon taxmini, xodim worker'i kabi) ----
const WINDOW_MS = 15 * 60_000;
const MAX_ATTEMPTS = 5;
const attempts = new Map<string, number[]>();

function hit(bucket: 'kod' | 'kirish', chatId: number): boolean {
  const key = `${bucket}:${chatId}`;
  const now = clock.now().getTime();
  const recent = (attempts.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= MAX_ATTEMPTS) {
    attempts.set(key, recent);
    return false;
  }
  recent.push(now);
  attempts.set(key, recent);
  return true;
}

/** Faqat testlar uchun */
export const resetParentBotLimits = () => attempts.clear();

const childLine = (c: { fullName: string; className: string | null; schoolName: string }) =>
  `• ${esc(c.fullName)} — ${c.className ? `${esc(c.className)}, ` : ''}${esc(c.schoolName)}`;

const childrenText = (kids: ResolvedChild[]) => kids.map(childLine).join('\n');

function afterContactText(kids: ResolvedChild[], pending: PendingChild[]): string {
  const lines = ['Raqamingiz tasdiqlandi.'];
  if (kids.length) lines.push('', 'Ulangan farzandlar:', childrenText(kids));
  if (pending.length) {
    lines.push('', 'Maktab tasdig‘ini kutmoqda:', pending.map(childLine).join('\n'));
  }
  if (!kids.length && !pending.length) lines.push('', NOT_IN_LIST_TEXT);
  else lines.push('', 'Davomat va baho xabarlari shu yerga keladi. Buyruqlar: /help');
  return lines.join('\n');
}

async function handleContact(msg: IncomingMessage): Promise<BotReply> {
  const c = msg.contact;
  // Faqat O'Z kontakti: contact.user_id == xabar yuboruvchi. Forward, boshqa kontakt, user_id yo'q — rad
  if (
    !c ||
    msg.forwarded ||
    c.userId === null ||
    msg.fromId === undefined ||
    msg.fromId === null ||
    c.userId !== msg.fromId
  ) {
    return shareReply(SHARE_REJECT_TEXT);
  }
  const phone = normalizeUzPhone(c.phoneNumber);
  if (!phone) return shareReply('Faqat O‘zbekiston raqamlari qabul qilinadi.');

  const res = await linkParentByContact({ chatId: msg.chatId, username: msg.username, phone });
  if (!res.ok) {
    return { text: 'Hisob faol emas. Maktab ma‘muriyatiga murojaat qiling.', removeKeyboard: true };
  }
  const kids = await listVisibleChildren(res.parentId);
  return { text: afterContactText(kids, res.pending), removeKeyboard: true };
}

async function handleCode(msg: IncomingMessage, arg: string | undefined): Promise<string> {
  const parent = await parentOfChat(msg.chatId);
  if (!parent) return NOT_LINKED_TEXT;
  if (!arg?.trim()) return 'Kodni shunday yuboring: /kod XXXX-XXXX';
  if (!hit('kod', msg.chatId)) return TOO_MANY_TEXT;
  try {
    // Mavjud ParentInvite qoidalari (P1): maktab/o'quvchi/sozlama holati, atomik iste'mol, blocked link
    const res = await parentCabinetService.claimChild(
      parent.id as string,
      { code: arg, relation: 'other' },
      {},
    );
    const kids = await listVisibleChildren(parent.id as string);
    const added = kids.find((k) => k.linkId === res.linkId);
    return added
      ? `Farzand qo‘shildi:\n${childLine(added)}`
      : 'Taklif kodi qabul qilindi. Farzandlar ro‘yxati: /farzandlar';
  } catch (e) {
    if (e instanceof AppError && e.status === 409) return 'Bu farzand allaqachon qo‘shilgan.';
    if (e instanceof AppError && e.status === 400) return INVALID_CODE_TEXT;
    throw e;
  }
}

async function handleChildren(msg: IncomingMessage): Promise<string> {
  const parent = await parentOfChat(msg.chatId);
  if (!parent) return NOT_LINKED_TEXT;
  const kids = await listVisibleChildren(parent.id as string);
  if (!kids.length) return `Hozircha ulangan farzand yo‘q. ${NOT_IN_LIST_TEXT}`;
  return `Farzandlaringiz:\n${childrenText(kids)}`;
}

async function handleLogin(msg: IncomingMessage): Promise<string> {
  const parent = await parentOfChat(msg.chatId);
  if (!parent) return NOT_LINKED_TEXT;
  if (!hit('kirish', msg.chatId)) return TOO_MANY_TEXT;
  const issued = await issueLoginToken(parent);
  if (!issued) return NOT_LINKED_TEXT;
  await auditService.log({
    actorType: 'parent',
    actorId: parent.id as string,
    action: 'parent.login_token',
    entity: 'parent',
    entityId: parent.id as string,
  });
  const base = env.PARENT_PUBLIC_URL?.replace(/\/+$/, '');
  if (base) {
    return `Ilovaga kirish havolasi (10 daqiqa amal qiladi, bir marta ishlaydi):\n${base}/login?t=${issued.token}\n\nHavolani hech kimga bermang.`;
  }
  return `Kirish kodi (10 daqiqa amal qiladi, bir marta ishlaydi):\n<code>${issued.token}</code>\n\nKodni hech kimga bermang.`;
}

async function handleStop(msg: IncomingMessage): Promise<BotReply> {
  const parent = await parentOfChat(msg.chatId);
  if (!parent) return { text: 'Bu chat ulanmagan. Yordam: /help', removeKeyboard: true };
  await unlinkParentChat(parent._id, {
    actorId: null,
    reason: 'bot_stop',
  });
  await revokeLoginTokens(parent._id);
  return {
    text: 'Xabarlar to‘xtatildi, chat uzildi. Qayta ulash uchun /start ni yuboring.',
    removeKeyboard: true,
  };
}

export async function handleParentIncoming(
  msg: IncomingMessage,
): Promise<string | BotReply | null> {
  if (msg.chatType !== 'private') return null;
  if (msg.contact) return handleContact(msg);

  const m = /^\/([A-Za-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(msg.text.trim());
  const cmd = m?.[1]?.toLowerCase();
  const arg = m?.[2]?.trim();

  switch (cmd) {
    case 'kod':
      return handleCode(msg, arg);
    case 'farzandlar':
      return handleChildren(msg);
    case 'kirish':
      return handleLogin(msg);
    case 'sozlamalar':
      return handleParentSettings(msg.chatId);
    case 'stop':
      return handleStop(msg);
    default: {
      // /start, /help va boshqa matnlar: ulangan bo'lsa qisqa menyu, aks holda raqam tugmasi
      if (await parentOfChat(msg.chatId)) return cmd === 'help' ? PARENT_HELP_TEXT : LINKED_TEXT;
      return shareReply(PARENT_HELP_TEXT);
    }
  }
}
