import { Types } from 'mongoose';
import { env } from '../../config/env';
import { logger } from '../../core/logger';
import { ClassModel } from '../../models/Class';
import { Lead, LEAD_OPEN_STAGES } from '../../models/Lead';
import { LeadActivity } from '../../models/LeadActivity';
import { LeadTask, type LeadTaskType } from '../../models/LeadTask';
import { School } from '../../models/School';
import { Student } from '../../models/Student';
import { User } from '../../models/User';
import { tashkentDate } from '../../utils/clock';
import { isoWeekday } from '../../utils/dates';
import { LEADS_KEY, type LeadsSettings } from '../settings/leads.settings';
import { settingsService } from '../settings/settings.service';
import { dayMonthUz, escapeHtml as esc, hhmmTashkent } from '../telegram/telegram.format';
import { telegramManager } from '../telegram/telegram.manager';
import { telegramNotify, type EnqueueItem } from '../telegram/telegram.outbox';
import { getTelegramSettings } from '../telegram/telegram.schedule';

/**
 * Lidlar eslatmalari xodimlarning Telegram botiga (L4). Mavjud har daqiqalik jobdan chaqiriladi.
 * Faqat `leads.enabled` va Telegram `notify.leads` yoqilgan maktablar; faqat Telegram ulangan,
 * `leadNotify !== false` faol xodimlar. Matnda telefon va tug'ilgan sana YO'Q. Takror — `dedupeKey` bilan.
 */

const TASK_LABEL: Record<LeadTaskType, string> = {
  call: "Qo'ng'iroq",
  meeting: 'Uchrashuv',
  trial: 'Sinov darsi',
  test: 'Test',
  documents: 'Hujjatlar',
  other: 'Vazifa',
};
const SOON_TYPES: LeadTaskType[] = ['meeting', 'trial', 'test'];
const SOON_WINDOW_MS = 30 * 60_000;
const MAX_LINES = 15;
/** SLA: faqat oxirgi kunlardagi lidlar (eski to'plangan lidlar yoqilganda ko'chkidek yog'ilmasin) */
const SLA_LOOKBACK_MS = 14 * 86_400_000;
const SLA_BATCH = 200;
const OPEN = [...LEAD_OPEN_STAGES];

const minutesOf = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number);
  return (h as number) * 60 + (m as number);
};

/**
 * Tinch soatlarda bo'lsa — keyingi `quietTo` lahzasi (Toshkent), aks holda undefined.
 * quietFrom == quietTo — tinch soatlar o'chiq.
 */
export function quietSendAfter(now: Date, from: string, to: string): Date | undefined {
  if (from === to) return undefined;
  const cur = minutesOf(hhmmTashkent(now));
  const f = minutesOf(from);
  const t = minutesOf(to);
  const inQuiet = f < t ? cur >= f && cur < t : cur >= f || cur < t;
  if (!inQuiet) return undefined;
  let at = new Date(`${tashkentDate(now)}T${to}:00+05:00`);
  if (at.getTime() <= now.getTime()) at = new Date(at.getTime() + 86_400_000);
  return at;
}

const adminLink = (): string => `${env.corsOrigins[0]?.replace(/\/+$/, '') ?? ''}/leads`;

/** Chat ulangan, leadNotify o'chirilmagan faol xodimlar (shu maktab) */
async function eligibleUsers(schoolId: string, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const users = await User.find({
    _id: { $in: [...new Set(ids)] },
    schoolId,
    isActive: true,
    leadNotify: { $ne: false },
    'telegram.chatId': { $ne: null },
  })
    .select('_id')
    .lean();
  return new Set(users.map((u) => String(u._id)));
}

/** Maktabning `leads.reports` ruxsatli faol xodimlari (superadmin emas: ular maktabga bog'lanmagan) */
async function reportsUsers(schoolId: string): Promise<string[]> {
  const users = await User.find({
    schoolId,
    isActive: true,
    role: { $ne: 'superadmin' },
    permissions: 'leads.reports',
  })
    .select('_id')
    .lean();
  return users.map((u) => String(u._id));
}

interface Ctx {
  schoolId: string;
  now: Date;
  date: string;
  ls: LeadsSettings;
  workdays: number[];
  sendAfter: Date | undefined;
}

async function openLeadNames(schoolId: string, ids: Types.ObjectId[]) {
  const leads = await Lead.find({
    _id: { $in: ids },
    schoolId,
    isDeleted: false,
    stage: { $in: OPEN },
  })
    .select('childFullName')
    .lean();
  return new Map(leads.map((l) => [String(l._id), l.childFullName]));
}

/** 1) Ertalabki xulosa: har xodimga o'z bugungi va muddati o'tgan ochiq vazifalari */
async function digest(c: Ctx): Promise<number> {
  const dayStart = new Date(`${c.date}T00:00:00+05:00`);
  const dayEnd = new Date(dayStart.getTime() + 86_400_000);
  const tasks = await LeadTask.find({
    schoolId: c.schoolId,
    status: 'open',
    assigneeId: { $ne: null },
    dueAt: { $lt: dayEnd },
  })
    .sort({ dueAt: 1 })
    .limit(2000)
    .lean();
  if (!tasks.length) return 0;
  const names = await openLeadNames(
    c.schoolId,
    tasks.map((t) => t.leadId),
  );
  const eligible = await eligibleUsers(
    c.schoolId,
    tasks.map((t) => String(t.assigneeId)),
  );
  const byUser = new Map<string, typeof tasks>();
  for (const t of tasks) {
    const uid = String(t.assigneeId);
    if (!eligible.has(uid) || !names.has(String(t.leadId))) continue;
    byUser.set(uid, [...(byUser.get(uid) ?? []), t]);
  }
  const items: EnqueueItem[] = [];
  for (const [userId, list] of byUser) {
    const overdue = list.filter((t) => t.dueAt < dayStart);
    const today = list.filter((t) => t.dueAt >= dayStart);
    const line = (t: (typeof list)[number]) => {
      const when =
        t.dueAt < dayStart
          ? `${dayMonthUz(tashkentDate(t.dueAt))} ${hhmmTashkent(t.dueAt)}`
          : hhmmTashkent(t.dueAt);
      return `${when} · ${esc(names.get(String(t.leadId)) as string)} · ${TASK_LABEL[t.type]}`;
    };
    const shown = [...overdue, ...today];
    const lines = shown.slice(0, MAX_LINES).map((t) => (t.dueAt < dayStart ? `⚠️ ${line(t)}` : line(t)));
    if (shown.length > MAX_LINES) lines.push(`…va yana ${shown.length - MAX_LINES} ta`);
    const head =
      `📋 <b>Lidlar: bugun ${today.length} ta vazifa</b>` +
      (overdue.length ? `, ${overdue.length} ta muddati o'tgan` : '');
    items.push({
      userId,
      kind: 'leadDigest',
      parseMode: 'HTML',
      dedupeKey: `lead-digest:${userId}:${c.date}`,
      text: [head, '', ...lines, '', esc(adminLink())].join('\n'),
      ...(c.sendAfter ? { sendAfter: c.sendAfter } : {}),
    });
  }
  return telegramNotify.enqueueMany(items);
}

/** 2) Uchrashuv/sinov/test vazifasidan 30 daqiqa oldin, bir marta */
async function taskSoon(c: Ctx): Promise<number> {
  const tasks = await LeadTask.find({
    schoolId: c.schoolId,
    status: 'open',
    type: { $in: SOON_TYPES },
    assigneeId: { $ne: null },
    dueAt: { $gt: c.now, $lte: new Date(c.now.getTime() + SOON_WINDOW_MS) },
  })
    .limit(500)
    .lean();
  if (!tasks.length) return 0;
  const names = await openLeadNames(
    c.schoolId,
    tasks.map((t) => t.leadId),
  );
  const eligible = await eligibleUsers(
    c.schoolId,
    tasks.map((t) => String(t.assigneeId)),
  );
  const items: EnqueueItem[] = [];
  for (const t of tasks) {
    const userId = String(t.assigneeId);
    const name = names.get(String(t.leadId));
    if (!eligible.has(userId) || !name) continue;
    items.push({
      userId,
      kind: 'leadTask',
      parseMode: 'HTML',
      dedupeKey: `lead-task:${t._id}:${t.dueAt.toISOString()}`,
      text: `⏰ <b>${TASK_LABEL[t.type]}</b> ${hhmmTashkent(t.dueAt)} da\n${esc(name)}\n\n${esc(adminLink())}`,
      ...(c.sendAfter ? { sendAfter: c.sendAfter } : {}),
    });
  }
  return telegramNotify.enqueueMany(items);
}

/** 3) SLA: `new` bosqichida firstContactSlaHours dan oshgan, qo'ng'iroq/izoh yo'q — mas'ul + leads.reports, bir marta */
async function sla(c: Ctx): Promise<number> {
  const deadline = new Date(c.now.getTime() - c.ls.firstContactSlaHours * 3_600_000);
  const leads = await Lead.find({
    schoolId: c.schoolId,
    isDeleted: false,
    stage: 'new',
    createdAt: { $lte: deadline, $gte: new Date(c.now.getTime() - SLA_LOOKBACK_MS) },
  })
    .select('childFullName ownerId')
    .sort({ createdAt: 1 })
    .limit(SLA_BATCH)
    .lean();
  if (!leads.length) return 0;
  const contacted = new Set(
    (
      await LeadActivity.distinct('leadId', {
        schoolId: c.schoolId,
        leadId: { $in: leads.map((l) => l._id) },
        type: { $in: ['call', 'note'] },
      })
    ).map(String),
  );
  const late = leads.filter((l) => !contacted.has(String(l._id)));
  if (!late.length) return 0;
  const managers = await reportsUsers(c.schoolId);
  const eligible = await eligibleUsers(c.schoolId, [
    ...managers,
    ...late.flatMap((l) => (l.ownerId ? [String(l.ownerId)] : [])),
  ]);
  const items: EnqueueItem[] = [];
  for (const l of late) {
    const recipients = new Set([...(l.ownerId ? [String(l.ownerId)] : []), ...managers]);
    for (const userId of recipients) {
      if (!eligible.has(userId)) continue;
      items.push({
        userId,
        kind: 'leadSla',
        parseMode: 'HTML',
        dedupeKey: `lead-sla:${l._id}:${userId}`,
        text: `⚠️ <b>Birinchi aloqa muddati o'tdi</b> (${c.ls.firstContactSlaHours} soat)\n${esc(l.childFullName)}\n\n${esc(adminLink())}`,
        ...(c.sendAfter ? { sendAfter: c.sendAfter } : {}),
      });
    }
  }
  return telegramNotify.enqueueMany(items);
}

/** 4) Kutish ro'yxati: sinfda joy bor va shu sinf+yil uchun navbatda lid bor — navbatdagi lidlar mas'ullariga */
async function seats(c: Ctx): Promise<number> {
  const classes = await ClassModel.find({
    schoolId: c.schoolId,
    isArchived: false,
    capacity: { $ne: null },
  })
    .select('name grade academicYearId capacity')
    .lean();
  if (!classes.length) return 0;
  const waiting = await Lead.find({
    schoolId: c.schoolId,
    isDeleted: false,
    stage: { $in: OPEN },
    waitlist: { $ne: null },
  })
    .select('ownerId waitlist')
    .lean();
  if (!waiting.length) return 0;
  const counts = await Student.aggregate<{ _id: Types.ObjectId; n: number }>([
    {
      $match: {
        schoolId: new Types.ObjectId(c.schoolId),
        status: 'active',
        classId: { $in: classes.map((k) => k._id) },
      },
    },
    { $group: { _id: '$classId', n: { $sum: 1 } } },
  ]);
  const taken = new Map(counts.map((r) => [String(r._id), r.n]));
  const owners = waiting.flatMap((l) => (l.ownerId ? [String(l.ownerId)] : []));
  const eligible = await eligibleUsers(c.schoolId, owners);
  const items: EnqueueItem[] = [];
  for (const k of classes) {
    const free = (k.capacity as number) - (taken.get(String(k._id)) ?? 0);
    if (free <= 0) continue;
    const queue = waiting.filter(
      (l) =>
        l.waitlist &&
        l.waitlist.grade === k.grade &&
        String(l.waitlist.academicYearId) === String(k.academicYearId),
    );
    if (!queue.length) continue;
    const perOwner = new Map<string, number>();
    for (const l of queue) {
      if (l.ownerId) perOwner.set(String(l.ownerId), (perOwner.get(String(l.ownerId)) ?? 0) + 1);
    }
    for (const [userId, n] of perOwner) {
      if (!eligible.has(userId)) continue;
      items.push({
        userId,
        kind: 'leadSeat',
        parseMode: 'HTML',
        dedupeKey: `lead-seat:${k._id}:${userId}:${c.date}`,
        text: `🪑 <b>${esc(k.name)}</b> sinfida ${free} ta bo'sh joy bor\nNavbatda sizning ${n} ta lidingiz (jami ${queue.length}).\n\n${esc(adminLink())}`,
        ...(c.sendAfter ? { sendAfter: c.sendAfter } : {}),
      });
    }
  }
  return telegramNotify.enqueueMany(items);
}

export interface LeadRemindersResult {
  schools: number;
  digest: number;
  taskSoon: number;
  sla: number;
  seats: number;
}

/** Maktab uchun eslatmalar yoqilganmi: `leads.enabled` + Telegram `notify.leads` */
async function schoolGate(schoolId: string) {
  const ls = await settingsService.getEffective<LeadsSettings>(LEADS_KEY, schoolId);
  if (!ls.enabled) return null;
  const ts = await getTelegramSettings(schoolId);
  if (!ts.notify.leads) return null;
  return { ls, workdays: ts.workdays };
}

/**
 * Har daqiqalik job: barcha turdagi eslatmalar. Idempotent (dedupeKey). Testlarda `now` beriladi.
 * Bir maktabdagi xato boshqalarni to'xtatmaydi.
 */
export async function runLeadReminders(now: Date = new Date()): Promise<LeadRemindersResult> {
  const result: LeadRemindersResult = { schools: 0, digest: 0, taskSoon: 0, sla: 0, seats: 0 };
  if (!telegramManager.isRunning()) return result;
  const hhmm = hhmmTashkent(now);
  const date = tashkentDate(now);
  const weekday = isoWeekday(date);
  const schools = await School.find({ isActive: true }).select('_id').lean();
  for (const school of schools) {
    const schoolId = String(school._id);
    try {
      const gate = await schoolGate(schoolId);
      if (!gate) continue;
      result.schools++;
      const { ls, workdays } = gate;
      const c: Ctx = {
        schoolId,
        now,
        date,
        ls,
        workdays,
        sendAfter: quietSendAfter(now, ls.quietFrom, ls.quietTo),
      };
      if (hhmm === ls.digestTime && workdays.includes(weekday)) result.digest += await digest(c);
      if (ls.notifyTaskSoon) result.taskSoon += await taskSoon(c);
      if (ls.slaAlert) result.sla += await sla(c);
      if (ls.waitlistAlert && hhmm.endsWith(':00')) result.seats += await seats(c);
    } catch (err) {
      logger.error({ err, schoolId }, 'Lidlar eslatmalarini yuborishda xato');
    }
  }
  return result;
}

/**
 * Saytdan yangi lid (L6 da ulanadi; hozircha chaqirilmaydi): mas'ulga, yo'q bo'lsa `leads.reports` rahbarlarga.
 * Hech qachon tashlamaydi. dedupeKey `lead-web:<leadId>:<userId>`.
 */
export async function notifyNewWebLead(leadId: string, now: Date = new Date()): Promise<number> {
  try {
    if (!telegramManager.isRunning()) return 0;
    const lead = await Lead.findById(leadId).select('schoolId childFullName ownerId targetGrade').lean();
    if (!lead) return 0;
    const schoolId = String(lead.schoolId);
    const gate = await schoolGate(schoolId);
    if (!gate) return 0;
    const ids = lead.ownerId ? [String(lead.ownerId)] : await reportsUsers(schoolId);
    const eligible = await eligibleUsers(schoolId, ids);
    const sendAfter = quietSendAfter(now, gate.ls.quietFrom, gate.ls.quietTo);
    const grade = lead.targetGrade !== null && lead.targetGrade !== undefined ? ` · ${lead.targetGrade}-sinf` : '';
    const items: EnqueueItem[] = [...eligible].map((userId) => ({
      userId,
      kind: 'leadWeb',
      parseMode: 'HTML' as const,
      dedupeKey: `lead-web:${leadId}:${userId}`,
      text: `🌐 <b>Saytdan yangi so'rov</b>\n${esc(lead.childFullName)}${grade}\n\n${esc(adminLink())}`,
      ...(sendAfter ? { sendAfter } : {}),
    }));
    return await telegramNotify.enqueueMany(items);
  } catch (err) {
    logger.error({ err, leadId }, 'Yangi sayt lidi xabarida xato');
    return 0;
  }
}
