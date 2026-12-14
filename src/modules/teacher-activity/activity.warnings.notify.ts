import { Types } from 'mongoose';
import { School } from '../../models/School';
import { TeacherWarning, type ITeacherWarning } from '../../models/TeacherWarning';
import { User } from '../../models/User';
import { addDaysStr, clock } from '../../utils/clock';
import { settingsService } from '../settings/settings.service';
import {
  TEACHER_ACTIVITY_KEY,
  type TeacherActivitySettings,
} from '../settings/teacherActivity.settings';
import { dayMonthUz, escapeHtml as esc } from '../telegram/telegram.format';
import { telegramNotify, type EnqueueItem } from '../telegram/telegram.outbox';
import { quietAwareSendAfter } from '../telegram/telegram.parent-quiet';
import { reportRecipients } from '../telegram/telegram.report';
import { getTelegramSettings } from '../telegram/telegram.schedule';

/** O'qituvchiga xabar faqat ish kuni 08:00-20:00 (Toshkent) oralig'ida yuboriladi */
export const TEACHER_WINDOW = { startHour: 8, endHour: 20 } as const;
export const ACTIVITY_PERMISSION = 'teachers.activity';

const fmtNum = (n: number) => String(Math.round(n * 10) / 10).replace('.', ',');

/** Ayblovsiz, raqamli matn (HTML escape qilingan) */
export function teacherWarningText(
  fullName: string,
  w: Pick<ITeacherWarning, 'weekKey' | 'reasons' | 'metrics'>,
): string {
  const m = w.metrics;
  const lines = [
    '📋 <b>Haftalik faollik bo‘yicha ma’lumot</b>',
    `${esc(fullName)}, ${dayMonthUz(w.weekKey)} – ${dayMonthUz(addDaysStr(w.weekKey, 6))} haftasi bo‘yicha jurnal holati:`,
  ];
  lines.push(
    `• O‘tgan hafta ${m.planned} darsdan ${m.graded} tasiga baho qo‘yilgan` +
      (m.gradedPct !== null ? ` (${fmtNum(m.gradedPct)}%)` : ''),
  );
  if (w.reasons.includes('attendance') && m.attendedPct !== null)
    lines.push(`• Davomat olingan darslar: ${fmtNum(m.attendedPct)}%`);
  if (w.reasons.includes('late') && m.avgLateDays !== null)
    lines.push(`• Baholar o‘rtacha ${fmtNum(m.avgLateDays)} kun kechikib kiritilgan`);
  lines.push(
    '',
    'Iltimos, jurnalni ko‘rib chiqing va qolgan darslarga ma’lumot kiriting. Savol bo‘lsa, maktab rahbariyatiga murojaat qiling.',
  );
  return lines.join('\n');
}

/** Tasdiqlangan ogohlantirishni o'qituvchining Telegramiga navbatga qo'yadi (ulanmagan bo'lsa jim o'tadi) */
export async function notifyTeacherOfWarning(
  w: Pick<ITeacherWarning, 'schoolId' | 'teacherId' | 'weekKey' | 'reasons' | 'metrics'> & {
    _id: Types.ObjectId;
  },
): Promise<number> {
  const schoolId = String(w.schoolId);
  const s = await settingsService.getEffective<TeacherActivitySettings>(
    TEACHER_ACTIVITY_KEY,
    schoolId,
  );
  if (!s.notifyTeacher) return 0;
  const teacher = await User.findOne({
    _id: w.teacherId,
    schoolId,
    role: 'teacher',
    isActive: true,
  })
    .select('fullName')
    .lean();
  if (!teacher) return 0;
  const tg = await getTelegramSettings(schoolId);
  return telegramNotify.enqueue({
    userId: String(w.teacherId),
    kind: 'teacher_activity',
    parseMode: 'HTML',
    dedupeKey: `tact:${String(w._id)}`,
    sendAfter: quietAwareSendAfter(clock.now(), tg.workdays, TEACHER_WINDOW),
    text: teacherWarningText(teacher.fullName, w),
  });
}

/** Yig'ma oluvchilari: rahbariyat va obunachi superadminlar, school_admin lardan faqat `teachers.activity` lilar */
export async function activityRecipients(schoolId: string): Promise<string[]> {
  const ids = await reportRecipients(schoolId);
  if (!ids.length) return [];
  const users = await User.find({ _id: { $in: ids } })
    .select('role permissions')
    .lean();
  return users
    .filter(
      (u) =>
        u.role === 'superadmin' ||
        (u.role === 'school_admin' && (u.permissions ?? []).includes(ACTIVITY_PERMISSION)),
    )
    .map((u) => String(u._id));
}

/**
 * Rahbariyatga haftalik yig'ma: nomzodlar / yuborilganlar soni va 3-daraja o'qituvchilar. Nomzod ham yuborilgan ham
 * yo'q bo'lsa yuborilmaydi. dedupeKey `tactsum:<maktab>:<foydalanuvchi>:<weekKey>`: qayta baholashda takrorlanmaydi.
 */
export async function sendAdminSummary(schoolId: string, weekKey: string): Promise<number> {
  const s = await settingsService.getEffective<TeacherActivitySettings>(
    TEACHER_ACTIVITY_KEY,
    schoolId,
  );
  if (!s.notifyAdmins) return 0;
  const tg = await getTelegramSettings(schoolId);
  if (!tg.notify.teacherActivity) return 0;
  const sid = new Types.ObjectId(schoolId);
  const warnings = await TeacherWarning.find({
    schoolId: sid,
    weekKey,
    status: { $in: ['candidate', 'sent'] },
  })
    .select('teacherId level status')
    .lean();
  if (!warnings.length) return 0;
  const recipients = await activityRecipients(schoolId);
  if (!recipients.length) return 0;
  const candidates = warnings.filter((w) => w.status === 'candidate').length;
  const sent = warnings.length - candidates;
  const level3Ids = warnings.filter((w) => w.level === 3).map((w) => w.teacherId);
  const [school, level3] = await Promise.all([
    School.findById(sid).select('name').lean(),
    level3Ids.length
      ? User.find({ _id: { $in: level3Ids } })
          .select('fullName')
          .sort({ fullName: 1 })
          .lean()
      : [],
  ]);
  const lines = [
    `📋 <b>O‘qituvchilar faolligi — haftalik yig‘ma</b>`,
    esc(school?.name ?? ''),
    `${dayMonthUz(weekKey)} – ${dayMonthUz(addDaysStr(weekKey, 6))}`,
    '',
    `Tasdiq kutayotgan nomzodlar: ${candidates}`,
    `O‘qituvchilarga yuborilgan: ${sent}`,
  ];
  if (level3.length) {
    lines.push('', '3-daraja (bir necha hafta ketma-ket past):');
    level3.forEach((u, i) => lines.push(`${i + 1}. ${esc(u.fullName)}`));
  }
  const text = lines.join('\n');
  const now = clock.now();
  const items: EnqueueItem[] = recipients.map((userId) => ({
    userId,
    kind: 'teacher_activity_summary',
    parseMode: 'HTML',
    dedupeKey: `tactsum:${schoolId}:${userId}:${weekKey}`,
    sendAfter: quietAwareSendAfter(now, tg.workdays),
    text,
  }));
  return telegramNotify.enqueueMany(items);
}
