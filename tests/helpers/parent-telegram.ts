import { TelegramBotConfig } from '../../src/models/TelegramBotConfig';
import type { BotReply, IncomingMessage } from '../../src/modules/telegram/telegram.client';
import { encryptToken } from '../../src/modules/telegram/telegram.crypto';
import { handleParentIncoming } from '../../src/modules/telegram/telegram.parent-bot';
import { parentTelegramManager } from '../../src/modules/telegram/telegram.parent-manager';
import { FakeTelegram, PARENT_TOKEN } from './telegram';

/** Soxta Telegram + ishlayotgan ota-onalar boti (token bazada, shifrlangan) */
export async function startParentBot(): Promise<FakeTelegram> {
  const fake = new FakeTelegram();
  fake.install();
  await TelegramBotConfig.create({
    key: 'parents',
    tokenEnc: encryptToken(PARENT_TOKEN),
    tokenLast4: PARENT_TOKEN.slice(-4),
    botUsername: 'yuksalish_parents_bot',
    enabled: true,
  });
  await parentTelegramManager.reload();
  return fake;
}

/** Foydalanuvchi o'z kontaktini ulashdi (chat id == from id, private) */
export const ownContact = (tgId: number, phone: string): IncomingMessage => ({
  chatId: tgId,
  chatType: 'private',
  text: '',
  username: `u${tgId}`,
  fromId: tgId,
  contact: { phoneNumber: phone, userId: tgId },
});

export const textMsg = (chatId: number, text: string): IncomingMessage => ({
  chatId,
  chatType: 'private',
  text,
  username: null,
  fromId: chatId,
});

export const replyText = (r: string | BotReply | null): string =>
  r === null ? '' : typeof r === 'string' ? r : r.text;

/** Botga xabar yuboradi va javob matnini qaytaradi */
export async function say(msg: IncomingMessage) {
  return handleParentIncoming(msg);
}
