import type { BotCommand } from './telegram.client';

/** Ota-onalar boti menyusi (setMyCommands) */
export const PARENT_BOT_COMMANDS: BotCommand[] = [
  { command: 'start', description: 'Raqamni ulashish va boshlash' },
  { command: 'farzandlar', description: 'Farzandlarim' },
  { command: 'kod', description: 'Taklif kodi bilan farzand qo‘shish' },
  { command: 'kirish', description: 'Ilovaga kirish havolasi' },
  { command: 'sozlamalar', description: 'Xabar sozlamalari' },
  { command: 'help', description: 'Yordam' },
  { command: 'stop', description: 'Xabarlarni to‘xtatish' },
];
