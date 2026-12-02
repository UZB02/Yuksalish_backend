import { env } from '../../config/env';
import { logger } from '../../core/logger';
import { telegramManager } from './telegram.manager';
import { startOutboxWorker, stopOutboxWorker } from './telegram.outbox';
import { parentTelegramManager } from './telegram.parent-manager';
import { startParentOutboxWorker, stopParentOutboxWorker } from './telegram.parent-outbox';

/** Server ishga tushganda: ikkala bot (token va enabled bo'lsa) va xabar yuboruvchilar. Test muhitida hech narsa qilmaydi. */
export function startTelegram(): void {
  if (env.isTest) return;
  startOutboxWorker();
  startParentOutboxWorker();
  void telegramManager.reload().then(() => {
    if (telegramManager.status === 'error') {
      logger.warn({ lastError: telegramManager.lastError }, 'Telegram bot xato holatida');
    }
  });
  void parentTelegramManager.reload().then(() => {
    if (parentTelegramManager.status === 'error') {
      logger.warn(
        { lastError: parentTelegramManager.lastError },
        'Ota-onalar Telegram boti xato holatida',
      );
    }
  });
}

export async function stopTelegram(): Promise<void> {
  stopOutboxWorker();
  stopParentOutboxWorker();
  await Promise.all([telegramManager.stop(), parentTelegramManager.stop()]);
}
