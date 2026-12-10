import { TelegramBotConfig } from '../../models/TelegramBotConfig';
import { TelegramManager, type ResolvedToken } from './telegram.manager';
import { decryptToken } from './telegram.crypto';
import { handleParentIncoming } from './telegram.parent-bot';
import { handleParentCallback } from './telegram.parent-settings';
import { handleAnnouncementCallback } from '../parent-announcements/announcements.callback';
import { PARENT_BOT_COMMANDS } from './telegram.parent-menu';

/**
 * Ota-onalar boti tokeni: FAQAT bazadan (`key: 'parents'`). Env zaxirasi yo'q:
 * xodim botining `TELEGRAM_BOT_TOKEN` i bu yerga hech qachon tushmaydi.
 */
export async function resolveParentToken(): Promise<ResolvedToken> {
  const doc = await TelegramBotConfig.findOne({ key: 'parents' });
  if (!doc?.tokenEnc) {
    return {
      configured: false,
      source: null,
      enabled: doc ? doc.enabled : false,
      token: null,
      tokenLast4: null,
      botUsername: null,
      botName: null,
      updatedAt: doc?.updatedAt ?? null,
      decryptError: false,
    };
  }
  let token: string | null = null;
  let decryptError = false;
  try {
    token = decryptToken(doc.tokenEnc);
  } catch {
    decryptError = true;
  }
  return {
    configured: true,
    source: 'db',
    enabled: doc.enabled,
    token,
    tokenLast4: doc.tokenLast4,
    botUsername: doc.botUsername,
    botName: doc.botName,
    updatedAt: doc.updatedAt,
    decryptError,
  };
}

/** Ota-onalar boti (xodim botidan mustaqil: alohida polling, holat va reload) */
export const parentTelegramManager = new TelegramManager({
  name: 'parents',
  resolve: resolveParentToken,
  onMessage: handleParentIncoming,
  onCallback: async (c) => (await handleAnnouncementCallback(c)) ?? handleParentCallback(c),
  onStarted: async (client) => {
    await client.setCommands?.(PARENT_BOT_COMMANDS);
  },
});
