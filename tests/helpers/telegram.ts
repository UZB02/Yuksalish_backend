import {
  TelegramApiError,
  type BotCommand,
  type BotInfo,
  type ClientFactory,
  type CommandScope,
  type SendDocumentSource,
  type SendOptions,
  type TelegramClient,
} from '../../src/modules/telegram/telegram.client';
import { telegramManager } from '../../src/modules/telegram/telegram.manager';
import { backupTelegramManager } from '../../src/modules/telegram/telegram.backup-manager';
import { parentTelegramManager } from '../../src/modules/telegram/telegram.parent-manager';

export const VALID_TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw_x';
export const OTHER_TOKEN = '987654321:BBHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw_y';
/** Ota-onalar boti tokeni (xodim botidan boshqa bot id) */
/** Zaxira boti tokeni (boshqa bot id) */
export const BACKUP_TOKEN = '777000222:DDHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw_w';
export const PARENT_TOKEN = '555000111:CCHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw_z';

export interface CommandCall {
  op: 'set' | 'delete';
  /** undefined = default scope */
  chatId?: number;
  commands?: string[];
}

/** sendDocument chaqiruvi: bayt oralig'i yuborish paytida o'qib olinadi (vaqtinchalik fayl keyin o'chadi) */
export interface SentDoc {
  token: string;
  chatId: number;
  filename: string;
  caption?: string;
  /** Yuborish paytidagi fayl yo'li (keyin o'chirilishi kerak) */
  path: string;
  data: Buffer;
}

export interface Sent {
  token: string;
  chatId: number;
  text: string;
  opts?: SendOptions;
}

/** Tarmoqqa chiqmaydigan soxta Telegram */
export class FakeTelegram {
  sent: Sent[] = [];
  docs: SentDoc[] = [];
  /** Keyingi sendDocument chaqiruvlari uchun xatolar navbati (null = muvaffaqiyat) */
  docErrors: (Error | null)[] = [];
  /** Har sendDocument boshida (n = 1 dan) chaqiriladi: testda yuborish o'rtasida holatni o'zgartirish uchun */
  beforeDoc: ((n: number) => Promise<void>) | null = null;
  private docCalls = 0;
  started: string[] = [];
  stopped = 0;
  /** setMyCommands / deleteMyCommands chaqiruvlari tartibi bilan */
  commandCalls: CommandCall[] = [];
  failCommands = false;
  validTokens = new Map<string, BotInfo>([
    [VALID_TOKEN, { username: 'yuksalish_test_bot', name: 'Yuksalish Test' }],
    [PARENT_TOKEN, { username: 'yuksalish_parents_bot', name: 'Yuksalish Ota-onalar' }],
    [BACKUP_TOKEN, { username: 'yuksalish_backup_bot', name: 'Yuksalish Zaxira' }],
  ]);
  networkDown = false;
  failStart: Error | null = null;
  /** Keyingi sendMessage chaqiruvlari uchun xatolar navbati (null = muvaffaqiyat) */
  sendErrors: (Error | null)[] = [];

  factory: ClientFactory = (token) => {
    const client: TelegramClient = {
      getMe: async () => {
        if (this.networkDown) throw new TelegramApiError('network', { network: true });
        const info = this.validTokens.get(token);
        if (!info) throw new TelegramApiError('Unauthorized', { code: 401 });
        return info;
      },
      sendMessage: async (chatId, text, opts) => {
        const err = this.sendErrors.shift();
        if (err) throw err;
        this.sent.push({ token, chatId, text, opts });
      },
      sendDocument: async (chatId: number, doc: SendDocumentSource, caption?: string) => {
        await this.beforeDoc?.(++this.docCalls);
        const err = this.docErrors.shift();
        if (err) throw err;
        const { open } = await import('fs/promises');
        const fh = await open(doc.path, 'r');
        try {
          const st = await fh.stat();
          const start = doc.start ?? 0;
          const end = doc.end ?? st.size - 1;
          const buf = Buffer.alloc(end - start + 1);
          await fh.read(buf, 0, buf.length, start);
          this.docs.push({
            token,
            chatId,
            filename: doc.filename,
            caption,
            path: doc.path,
            data: buf,
          });
        } finally {
          await fh.close();
        }
      },
      start: async () => {
        if (this.failStart) throw this.failStart;
        const info = this.validTokens.get(token);
        if (!info) throw new TelegramApiError('Unauthorized', { code: 401 });
        this.started.push(token);
        return info;
      },
      setCommands: async (commands: BotCommand[], scope?: CommandScope) => {
        if (this.failCommands) throw new TelegramApiError('boom', { code: 500 });
        this.commandCalls.push({
          op: 'set',
          chatId: scope?.chat_id,
          commands: commands.map((c) => c.command),
        });
      },
      deleteCommands: async (scope: CommandScope) => {
        if (this.failCommands) throw new TelegramApiError('boom', { code: 500 });
        this.commandCalls.push({ op: 'delete', chatId: scope.chat_id });
      },
      stop: async () => {
        this.stopped++;
      },
    };
    return client;
  };

  /** Berilgan chat uchun oxirgi buyruqlar to'plami (delete bo'lsa null) */
  menuOf(chatId: number): string[] | null {
    const last = [...this.commandCalls].reverse().find((c) => c.chatId === chatId);
    return last?.op === 'set' ? (last.commands ?? null) : null;
  }

  install() {
    telegramManager.setClientFactory(this.factory);
    parentTelegramManager.setClientFactory(this.factory);
    backupTelegramManager.setClientFactory(this.factory);
  }
}

export async function uninstallTelegram() {
  await telegramManager.stop();
  telegramManager.setClientFactory(null);
  await parentTelegramManager.stop();
  parentTelegramManager.setClientFactory(null);
  await backupTelegramManager.stop();
  backupTelegramManager.setClientFactory(null);
}
