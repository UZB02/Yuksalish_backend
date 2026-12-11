import { createReadStream } from 'fs';
import {
  Bot,
  GrammyError,
  HttpError,
  InlineKeyboard,
  InputFile,
  InputMediaBuilder,
  Keyboard,
} from 'grammy';
import { env } from '../../config/env';
import { logger } from '../../core/logger';

export interface BotInfo {
  username: string;
  name: string;
}

/** Telegram `contact` xabari (faqat ota-onalar boti ishlatadi) */
export interface IncomingContact {
  phoneNumber: string;
  /** Kontakt egasining Telegram id si (kontaktda Telegram hisobi bo'lmasa yo'q) */
  userId: number | null;
}

export interface IncomingMessage {
  chatId: number;
  chatType: string;
  text: string;
  username: string | null;
  /** Xabarni yuborgan Telegram foydalanuvchisi (ixtiyoriy: eski chaqiruvlar bermaydi) */
  fromId?: number | null;
  contact?: IncomingContact;
  /** Xabar boshqa joydan forward qilingan */
  forwarded?: boolean;
}

export interface InlineButton {
  text: string;
  /** Telegram cheklovi: <= 64 bayt */
  data: string;
}

/** URL tugma (https) */
export interface UrlButton {
  text: string;
  url: string;
}

export type KeyboardButton = InlineButton | UrlButton;

/** Matn (HTML) va ixtiyoriy inline klaviatura (qatorlar bo'yicha) */
export interface BotReply {
  text: string;
  keyboard?: InlineButton[][];
  /** Reply-keyboard: telefon raqamini ulashish tugmasi (`request_contact`), matni shu */
  contactButton?: string;
  /** Reply-keyboard ni olib tashlaydi (`remove_keyboard`) */
  removeKeyboard?: boolean;
}

export interface IncomingCallback {
  chatId: number;
  chatType: string;
  data: string;
}

/** Callback natijasi: answer = tugma bosilganda qisqa bildirishnoma, edit = xabarni yangilash */
export interface CallbackResult {
  answer?: string;
  edit?: BotReply;
  /** Xabar matniga tegmay, faqat inline klaviaturani almashtiradi (xato bo'lsa jim) */
  editKeyboard?: KeyboardButton[][];
}

/** Fayl yuborish: diskdagi fayl (ixtiyoriy bayt oralig'i, ikkala chegara ham kiritiladi). Oqim qayta urinishda qayta ochiladi */
export interface SendDocumentSource {
  /** Telegramda ko'rinadigan fayl nomi */
  filename: string;
  path: string;
  start?: number;
  end?: number;
}

/** Rasm manbai: Telegram file_id yoki diskdagi fayl yo'li */
export type PhotoSource = { fileId: string } | { path: string };

export interface SendPhotoOptions extends SendOptions {
  caption?: string;
}

export interface SendOptions {
  parseMode?: 'HTML' | 'MarkdownV2' | null;
  /** Inline klaviatura (ixtiyoriy; berilmasa avvalgi xatti-harakat) */
  replyMarkup?: KeyboardButton[][] | null;
}

/** Telegram API xatosi (client qatlami). network=true: Telegram ga yetib bo'lmadi */
export class TelegramApiError extends Error {
  constructor(
    message: string,
    readonly opts: { code?: number; retryAfter?: number; network?: boolean } = {},
  ) {
    super(message);
  }
  get code() {
    return this.opts.code;
  }
  get retryAfter() {
    return this.opts.retryAfter;
  }
  get network() {
    return this.opts.network === true;
  }
}

export interface BotCommand {
  command: string;
  description: string;
}

/** Telegram BotCommandScope: default (berilmasa) yoki aniq chat */
export type CommandScope = { type: 'chat'; chat_id: number };

/** Telegram ga yupqa interfeys: testlarda soxtasi bilan almashtiriladi, tarmoqqa chiqmaydi */
export interface TelegramClient {
  getMe(): Promise<BotInfo>;
  sendMessage(chatId: number, text: string, opts?: SendOptions): Promise<void>;
  /** Fayl yuboradi (faqat zaxira boti ishlatadi). Ixtiyoriy: boshqa botlar chaqirmaydi */
  sendDocument?(chatId: number, doc: SendDocumentSource, caption?: string): Promise<void>;
  /** Rasm yuboradi; Telegram saqlagan eng katta o'lchamdagi file_id qaytadi. Ixtiyoriy: faqat e'lon rasmlari */
  sendPhoto?(
    chatId: number,
    photo: PhotoSource,
    opts?: SendPhotoOptions,
  ): Promise<{ fileId: string }>;
  /** Albom (2-10 rasm; caption va tugmasiz). Har rasm uchun file_id (kirish tartibida) qaytadi. Ixtiyoriy */
  sendMediaGroup?(chatId: number, items: PhotoSource[]): Promise<string[]>;
  /** Long polling ni boshlaydi; getMe tayyor bo'lgach qaytadi. Keyingi halokatli xato onFatal ga */
  start(
    onMessage: (m: IncomingMessage) => Promise<string | BotReply | null>,
    onFatal: (err: Error) => void,
    onCallback?: (c: IncomingCallback) => Promise<CallbackResult | null>,
  ): Promise<BotInfo>;
  /** Bot menyusidagi buyruqlar (setMyCommands). Ixtiyoriy: xato bot ishini to'xtatmaydi */
  setCommands?(commands: BotCommand[], scope?: CommandScope): Promise<void>;
  /** Scope uchun buyruqlarni o'chiradi (chat menyusi defaultga qaytadi). Ixtiyoriy */
  deleteCommands?(scope: CommandScope): Promise<void>;
  stop(): Promise<void>;
}

export type ClientFactory = (token: string) => TelegramClient;

function toApiError(err: unknown, token: string): TelegramApiError {
  const scrub = (m: string) => (token ? m.split(token).join('***') : m);
  if (err instanceof GrammyError) {
    return new TelegramApiError(scrub(err.description), {
      code: err.error_code,
      retryAfter: err.parameters?.retry_after,
    });
  }
  if (err instanceof HttpError) {
    return new TelegramApiError("Telegram bilan bog'lanib bo'lmadi", { network: true });
  }
  const msg = err instanceof Error ? err.message : String(err);
  return new TelegramApiError(scrub(msg), { network: true });
}

function toInlineKeyboard(rows: KeyboardButton[][]): InlineKeyboard {
  const kb = new InlineKeyboard();
  rows.forEach((row, i) => {
    for (const b of row) {
      if ('url' in b) kb.url(b.text, b.url);
      else kb.text(b.text, b.data);
    }
    if (i < rows.length - 1) kb.row();
  });
  return kb;
}

function replyMarkupOf(r: BotReply) {
  if (r.keyboard) return { reply_markup: toInlineKeyboard(r.keyboard) };
  if (r.contactButton) {
    return {
      reply_markup: new Keyboard().requestContact(r.contactButton).oneTime().resized(),
    };
  }
  if (r.removeKeyboard) return { reply_markup: { remove_keyboard: true as const } };
  return {};
}

const photoInput = (p: PhotoSource) =>
  'fileId' in p ? p.fileId : new InputFile(() => createReadStream(p.path), 'photo.jpg');

/** Eng katta o'lchamdagi PhotoSize file_id si */
function largestFileId(photo: { file_id: string; width: number; height: number }[] | undefined) {
  if (!photo?.length) throw new TelegramApiError('Telegram rasm javobi bo‘sh', { network: false });
  return photo.reduce((a, b) => (b.width * b.height >= a.width * a.height ? b : a)).file_id;
}

export const grammyClientFactory: ClientFactory = (token) => {
  if (env.isTest) {
    throw new Error('Test muhitida haqiqiy Telegram klienti ishlatilmaydi');
  }
  const bot = new Bot(token);
  return {
    async getMe() {
      try {
        const me = await bot.api.getMe();
        return { username: me.username, name: me.first_name };
      } catch (err) {
        throw toApiError(err, token);
      }
    },
    async sendMessage(chatId, text, opts) {
      try {
        await bot.api.sendMessage(chatId, text, {
          ...(opts?.parseMode ? { parse_mode: opts.parseMode } : {}),
          link_preview_options: { is_disabled: true },
          ...(opts?.replyMarkup?.length
            ? { reply_markup: toInlineKeyboard(opts.replyMarkup) }
            : {}),
        });
      } catch (err) {
        throw toApiError(err, token);
      }
    },
    async sendPhoto(chatId, photo, opts) {
      try {
        const msg = await bot.api.sendPhoto(chatId, photoInput(photo), {
          ...(opts?.caption ? { caption: opts.caption } : {}),
          ...(opts?.parseMode ? { parse_mode: opts.parseMode } : {}),
          ...(opts?.replyMarkup?.length
            ? { reply_markup: toInlineKeyboard(opts.replyMarkup) }
            : {}),
        });
        return { fileId: largestFileId(msg.photo) };
      } catch (err) {
        throw err instanceof TelegramApiError ? err : toApiError(err, token);
      }
    },
    async sendMediaGroup(chatId, items) {
      try {
        const msgs = await bot.api.sendMediaGroup(
          chatId,
          items.map((i) => InputMediaBuilder.photo(photoInput(i))),
        );
        return msgs.map((m) => largestFileId('photo' in m ? m.photo : undefined));
      } catch (err) {
        throw err instanceof TelegramApiError ? err : toApiError(err, token);
      }
    },
    async sendDocument(chatId, doc, caption) {
      try {
        const range =
          doc.start !== undefined && doc.end !== undefined
            ? { start: doc.start, end: doc.end }
            : {};
        await bot.api.sendDocument(
          chatId,
          new InputFile(() => createReadStream(doc.path, range), doc.filename),
          caption ? { caption } : undefined,
        );
      } catch (err) {
        throw toApiError(err, token);
      }
    },
    async start(onMessage, onFatal, onCallback) {
      bot.on('message:text', async (ctx) => {
        const reply = await onMessage({
          chatId: ctx.chat.id,
          chatType: ctx.chat.type,
          text: ctx.message.text,
          username: ctx.from?.username ?? null,
          fromId: ctx.from?.id ?? null,
          forwarded: ctx.message.forward_origin !== undefined,
        });
        if (reply) {
          const r = typeof reply === 'string' ? { text: reply } : reply;
          // Javoblar HTML parse mode da (dinamik qismlar handleIncoming da escapeHtml qilinadi)
          await ctx.reply(r.text, {
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
            ...replyMarkupOf(r),
          });
        }
      });
      // Contact (telefon raqami) xabarlari. Xodim boti ularni e'tiborsiz qoldiradi (handler null qaytaradi)
      bot.on('message:contact', async (ctx) => {
        const c = ctx.message.contact;
        const reply = await onMessage({
          chatId: ctx.chat.id,
          chatType: ctx.chat.type,
          text: '',
          username: ctx.from?.username ?? null,
          fromId: ctx.from?.id ?? null,
          contact: { phoneNumber: c.phone_number, userId: c.user_id ?? null },
          forwarded: ctx.message.forward_origin !== undefined,
        });
        if (reply) {
          const r = typeof reply === 'string' ? { text: reply } : reply;
          await ctx.reply(r.text, {
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
            ...replyMarkupOf(r),
          });
        }
      });
      if (onCallback) {
        bot.on('callback_query:data', async (ctx) => {
          const chat = ctx.callbackQuery.message?.chat;
          const res = chat
            ? await onCallback({
                chatId: chat.id,
                chatType: chat.type,
                data: ctx.callbackQuery.data,
              })
            : null;
          if (res?.edit) {
            try {
              await ctx.editMessageText(res.edit.text, {
                parse_mode: 'HTML',
                link_preview_options: { is_disabled: true },
                ...(res.edit.keyboard ? { reply_markup: toInlineKeyboard(res.edit.keyboard) } : {}),
              });
            } catch (err) {
              // Matn o'zgarmagan bo'lsa Telegram xato qaytaradi: e'tiborsiz
              if (!(err instanceof GrammyError && /not modified/i.test(err.description))) throw err;
            }
          }
          if (res?.editKeyboard) {
            try {
              await ctx.editMessageReplyMarkup({
                reply_markup: toInlineKeyboard(res.editKeyboard),
              });
            } catch {
              // Xabar eskirgan/o'zgarmagan: jim
            }
          }
          await ctx.answerCallbackQuery(res?.answer ? { text: res.answer } : undefined);
        });
      }
      // Bitta xabarni qayta ishlashdagi xato botni to'xtatmasin
      bot.catch((e) =>
        logger.error({ err: toApiError(e.error, token).message }, 'Telegram handler xatosi'),
      );
      return new Promise<BotInfo>((resolve, reject) => {
        let started = false;
        bot
          .start({
            allowed_updates: onCallback ? ['message', 'callback_query'] : ['message'],
            onStart: (me) => {
              started = true;
              resolve({ username: me.username, name: me.first_name });
            },
          })
          .catch((err) => {
            const e = toApiError(err, token);
            if (started) onFatal(e);
            else reject(e);
          });
      });
    },
    async setCommands(commands, scope) {
      await bot.api.setMyCommands(commands, scope ? { scope } : undefined);
    },
    async deleteCommands(scope) {
      await bot.api.deleteMyCommands({ scope });
    },
    async stop() {
      await bot.stop().catch(() => undefined);
    },
  };
};
