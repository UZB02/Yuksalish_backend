import { School } from '../../models/School';
import { User } from '../../models/User';
import { todayTashkent } from '../../utils/clock';
import type { BotReply, IncomingMessage } from './telegram.client';
import { escapeHtml } from './telegram.format';
import { linkChat, unlinkUser } from './telegram.link.service';
import { REPORT_COMMANDS, reportCommandReply, type ReportCommand } from './telegram.report';
import { settingsCommandReply } from './telegram.superadmin';
import { TEACHER_COMMANDS, teacherCommandReply, type TeacherCommand } from './telegram.teacher';

export const HELP_TEXT = [
  'Yuksalish EDU botiga xush kelibsiz.',
  '',
  'Hisobingizni ulash uchun:',
  '1. Admin panelga kiring va profil sahifasini oching.',
  '2. "Telegramni ulash" tugmasini bosing.',
  '3. Hosil bo‘lgan havola orqali shu botga qayting va "Start" tugmasini bosing.',
  '',
  'Buyruqlar:',
  "O'qituvchilar uchun:",
  '/bugun — bugungi darslar',
  '/ertaga — ertangi (yoki keyingi ish kuni) darslar',
  '/hafta — haftalik jadval',
  '',
  'Rahbariyat uchun:',
  '/hisobot — bugungi davomat hisoboti',
  '/haftalik — haftalik xulosa (hafta boshidan)',
  '',
  'Faqat superadmin uchun:',
  '/sozlamalar — rejali hisobotlar qaysi maktab bo‘yicha yuborilishini tanlash',
  '',
  'Hamma uchun:',
  '/help — yordam',
  '/stop — hisobni uzish',
].join('\n');

const SCHOOL_INACTIVE_REPLY = 'Maktabingiz nofaol. Batafsil maktab rahbariyatidan so‘rang.';

/** Maktabga bog'langan foydalanuvchi: maktab faol (chiqindonda/o'chirilmoqda emas) bo'lishi shart */
async function schoolUsable(schoolId: unknown): Promise<boolean> {
  if (!schoolId) return true;
  return !!(await School.exists({ _id: schoolId, isActive: true, deletingAt: null, trashedAt: null }));
}

const NEW_LINK_HINT =
  "Admin panelda profil sahifasidan yangi havola oling va qayta urinib ko'ring.";

/**
 * Kiruvchi xabarga javob matni (yoki null). Telegram klientidan mustaqil — testlarda to'g'ridan-to'g'ri chaqiriladi.
 * Faqat shaxsiy (private) chatlar qayta ishlanadi.
 */
export async function handleIncoming(msg: IncomingMessage): Promise<string | null> {
  if (msg.chatType !== 'private') return null;
  const m = /^\/([A-Za-z_]+)(?:@\w+)?(?:\s+(\S+))?/.exec(msg.text.trim());
  if (!m) return HELP_TEXT;
  const cmd = m[1]!.toLowerCase();
  const payload = m[2];

  if (cmd === 'start') {
    if (!payload) return HELP_TEXT;
    const r = await linkChat(payload, { chatId: msg.chatId, username: msg.username });
    if (r.ok) {
      return `Salom, ${escapeHtml(r.fullName)}! Hisobingiz Yuksalish EDU tizimiga ulandi. Endi bildirishnomalar shu yerga keladi. Uzish uchun /stop buyrug'ini yuboring.`;
    }
    if (r.reason === 'inactive') {
      return "Bu hisob faol emas, shuning uchun ulab bo'lmaydi. Maktab ma'muriyatiga murojaat qiling.";
    }
    return `Havola yaroqsiz yoki muddati tugagan. ${NEW_LINK_HINT}`;
  }

  if (cmd === 'stop') {
    const user = await User.findOne({ 'telegram.chatId': msg.chatId }).select('_id');
    if (!user) return 'Bu chat hech qaysi hisobga ulanmagan. Yordam uchun /help.';
    await unlinkUser(user._id, { actorId: user._id.toString(), reason: 'bot_stop' });
    return 'Hisobingiz Telegramdan uzildi. Qayta ulash uchun admin panelda profil sahifasidan yangi havola oling.';
  }

  if ((TEACHER_COMMANDS as string[]).includes(cmd)) {
    const user = await User.findOne({ 'telegram.chatId': msg.chatId, isActive: true }).select(
      'role schoolId',
    );
    if (!user) {
      return 'Bu chat hisobga ulanmagan. Avval hisobingizni ulang: admin panelda profil sahifasidan havola oling (yordam: /help).';
    }
    if (user.role !== 'teacher') {
      return "Bu buyruqlar faqat o'qituvchilar uchun.";
    }
    if (!(await schoolUsable(user.schoolId))) return SCHOOL_INACTIVE_REPLY;
    return teacherCommandReply(
      { id: user.id, schoolId: user.schoolId ? String(user.schoolId) : null },
      cmd as TeacherCommand,
      todayTashkent(),
    );
  }

  if ((REPORT_COMMANDS as readonly string[]).includes(cmd)) {
    const user = await User.findOne({ 'telegram.chatId': msg.chatId, isActive: true }).select(
      'role schoolId',
    );
    if (!user) {
      return 'Bu chat hisobga ulanmagan. Avval hisobingizni ulang: admin panelda profil sahifasidan havola oling (yordam: /help).';
    }
    if (user.role !== 'school_admin' && user.role !== 'superadmin') {
      return 'Bu buyruq rahbariyat uchun.';
    }
    if (!(await schoolUsable(user.schoolId))) return SCHOOL_INACTIVE_REPLY;
    return reportCommandReply(
      { role: user.role, schoolId: user.schoolId ? String(user.schoolId) : null },
      cmd as ReportCommand,
      todayTashkent(),
    );
  }

  return HELP_TEXT;
}

/**
 * Bot klienti uchun: inline klaviaturali javoblar (/sozlamalar) va oddiy matnli javoblar.
 * handleIncoming o'zgarishsiz qoladi.
 */
export async function handleIncomingRich(msg: IncomingMessage): Promise<string | BotReply | null> {
  // Contact xabarlari faqat ota-onalar botiga tegishli: xodim boti avvalgidek e'tiborsiz qoldiradi
  if (msg.contact) return null;
  if (msg.chatType === 'private') {
    const m = /^\/([A-Za-z_]+)(?:@\w+)?/.exec(msg.text.trim());
    if (m && m[1]!.toLowerCase() === 'sozlamalar') return settingsCommandReply(msg.chatId);
  }
  return handleIncoming(msg);
}
