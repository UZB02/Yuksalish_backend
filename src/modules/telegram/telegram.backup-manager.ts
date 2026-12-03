import { TelegramBotConfig } from '../../models/TelegramBotConfig';
import { handleBackupIncoming } from './telegram.backup-bot';
import { decryptToken } from './telegram.crypto';
import { TelegramManager, type ResolvedToken } from './telegram.manager';

/** Zaxira boti tokeni: FAQAT bazadan (`key: 'backup'`), env zaxirasi yo'q */
export async function resolveBackupToken(): Promise<ResolvedToken> {
  const doc = await TelegramBotConfig.findOne({ key: 'backup' });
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

/** Zaxira boti (uchinchi bot): faqat `/start <kod>` ni tushunadi; boshqa botlardan mustaqil */
export const backupTelegramManager = new TelegramManager({
  name: 'backup',
  resolve: resolveBackupToken,
  onMessage: handleBackupIncoming,
});
