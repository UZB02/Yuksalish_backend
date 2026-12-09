import type { Types } from 'mongoose';
import { logger } from '../../core/logger';
import { ClassModel } from '../../models/Class';
import { Contract } from '../../models/Contract';
import { FinanceReminderLog, type ReminderKind } from '../../models/FinanceReminderLog';
import { LedgerEntry } from '../../models/LedgerEntry';
import { ParentLink } from '../../models/ParentLink';
import { ParentTelegramOutbox } from '../../models/ParentTelegramOutbox';
import { School } from '../../models/School';
import { Student } from '../../models/Student';
import { StudentBalance } from '../../models/StudentBalance';
import { addDaysStr, clock, tashkentDate } from '../../utils/clock';
import { isDuplicateKeyError } from '../../utils/helpers';
import { getFinanceSettings } from '../finance/finance.config';
import { selectPayerLinks } from '../finance/payer.links';
import { studentMonthsService } from '../finance/student-months.service';
import type { FinanceSettings } from '../settings/finance.settings';
import { settingsService } from '../settings/settings.service';
import { CLEANUP_MS } from '../telegram/telegram.outbox';
import { parentTelegramManager } from '../telegram/telegram.parent-manager';
import { enqueueParentMessages, type ParentEnqueueItem } from '../telegram/telegram.parent-outbox';
import { quietAwareSendAfter } from '../telegram/telegram.parent-quiet';
import { getTelegramSettings } from '../telegram/telegram.schedule';
import { loadRecipients, VisibleCache, type Recipient } from './parent-notify.recipients';
import {
  paymentPaidText,
  paymentReversedText,
  refundText,
  reminderBeforeText,
  reminderOverText,
} from './parent-notify.texts.finance';

/** To'lov xabarlari (kassa hodisasi) rejali eslatmadan oldin ketadi */
export const FINANCE_PAYMENT_PRIORITY = 6;
export const FINANCE_REMINDER_PRIORITY = 2;
/** Muddat o'tgandan keyin eslatma oynasi (kun) */
export const OVERDUE_WINDOW_DAYS = 7;
/** sendTime dan keyin shuncha daqiqagacha urinish (jarayon qayta ishga tushsa ham yo'qolmasin) */
const CATCHUP_MIN = 30;

const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const nowMinutes = (now: Date) =>
  Math.floor(((now.getTime() + 5 * 3_600_000) % 86_400_000) / 60_000);
const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * Rejali eslatma turi (sof funksiya): bugun muddatdan `beforeDays` kun oldin..1 kun oldin -> 'before';
 * muddatdan 1..7 kun keyin va `afterDue` -> 'over'; boshqa kun -> null.
 */
export function reminderKindFor(
  today: string,
  dueDate: string,
  r: { beforeDays: number; afterDue: boolean },
): 'before' | 'over' | null {
  if (today >= addDaysStr(dueDate, -r.beforeDays) && today <= addDaysStr(dueDate, -1))
    return 'before';
  if (
    r.afterDue &&
    today >= addDaysStr(dueDate, 1) &&
    today <= addDaysStr(dueDate, OVERDUE_WINDOW_DAYS)
  )
    return 'over';
  return null;
}

const periodKey = (p: string, delta: number) => {
  const [y, m] = [Number(p.slice(0, 4)), Number(p.slice(5, 7))];
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`;
};

/** Bugun uchun (dueDay bo'yicha) hech bo'lmasa bitta oy oynaga tushadimi: aks holda maktab butunlay o'tkaziladi */
function anyWindowToday(today: string, f: FinanceSettings): boolean {
  const cur = today.slice(0, 7);
  return [-1, 0, 1].some(
    (d) => reminderKindFor(today, `${periodKey(cur, d)}-${pad2(f.dueDay)}`, f.reminders) !== null,
  );
}

const doneToday = new Set<string>();
/** Faqat testlar uchun */
export const resetFinanceReminderMemory = () => doneToday.clear();

/** Maktab gate'i: faol maktab + finance.enabled + parents.enabled + parents.showFinance + tur bayrog'i */
async function schoolGate(
  schoolId: string,
  flag: 'reminders' | 'payment',
): Promise<FinanceSettings | null> {
  if (!(await School.exists({ _id: schoolId, isActive: true, deletingAt: null }))) return null;
  const fin = await getFinanceSettings(schoolId);
  if (!fin.enabled) return null;
  if (flag === 'reminders' ? !fin.reminders.enabled : !fin.reminders.paymentNotify) return null;
  const parents = await settingsService.getEffectiveParents(schoolId);
  if (!parents.enabled || !parents.showFinance) return null;
  return fin;
}

/**
 * Qabul qiluvchilar: shartnomadagi to'lovchi havolasi (faol) -> isPayer faol havolalar -> barcha faol havolalar;
 * so'ng Telegram ulangan va sozlama o'chirilmagan (`reminder`: finance prefs; `payment`: prefs hisobga olinmaydi).
 */
async function financeRecipients(
  schoolId: string,
  studentId: string,
  payerLinkId: unknown,
  kind: 'reminder' | 'payment',
): Promise<{ chosen: number; recipients: Recipient[] }> {
  const links = await ParentLink.find({ schoolId, studentId, status: 'active' })
    .select('parentId isPayer')
    .sort({ createdAt: 1 })
    .lean();
  const chosen = selectPayerLinks(payerLinkId, links, { fallbackAll: true });
  if (!chosen.length) return { chosen: 0, recipients: [] };
  const recipients = await loadRecipients(schoolId, [studentId], 'finance', {
    linkIds: chosen.map((l) => String(l._id)),
    ignorePrefs: kind === 'payment',
  });
  return { chosen: chosen.length, recipients };
}

async function writeLog(entry: {
  schoolId: string;
  contractId: Types.ObjectId | null;
  studentId: string;
  kind: ReminderKind;
  period: string | null;
  entryId: string | null;
  key: string;
}): Promise<void> {
  try {
    await FinanceReminderLog.create({
      schoolId: entry.schoolId,
      contractId: entry.contractId,
      studentId: entry.studentId,
      kind: entry.kind,
      period: entry.period,
      entryId: entry.entryId,
      key: entry.key,
    });
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
  }
}

const logged = (key: string) => FinanceReminderLog.exists({ key });

async function childInfo(schoolId: string, studentIds: string[]) {
  const students = await Student.find({ _id: { $in: studentIds }, schoolId, isDeleted: false })
    .select('fullName classId')
    .lean();
  const classes = await ClassModel.find({ _id: { $in: students.map((s) => s.classId) } })
    .select('name')
    .lean();
  const className = new Map(classes.map((c) => [String(c._id), c.name]));
  return new Map(
    students.map((s) => [
      String(s._id),
      { fullName: s.fullName, className: className.get(String(s.classId)) ?? null },
    ]),
  );
}

const debtOf = async (schoolId: string, studentId: string): Promise<number> =>
  Math.max((await StudentBalance.findOne({ schoolId, studentId }).lean())?.balance ?? 0, 0);

// ----------------------------------------------------------------------------------------------------------
// Rejali eslatmalar (before / over)
// ----------------------------------------------------------------------------------------------------------

export interface FinanceReminderStats {
  schools: number;
  messages: number;
}

/**
 * Rejali yugurish (cron har daqiqa): maktab `reminders.sendTime` kelganda (CATCHUP oynasi). `doneToday` faqat
 * optimallashtirish; HAQIQIY takror himoyasi: `FinanceReminderLog.key` unique + outbox `dedupeKey`.
 * Bot o'chiq: hech narsa yozilmaydi (log ham) — keyingi yugurishda yetib oladi. Ish kuni emas / tungi soat: o'sha kuni yo'q.
 */
export async function runFinanceReminders(now: Date = clock.now()): Promise<FinanceReminderStats> {
  const stats: FinanceReminderStats = { schools: 0, messages: 0 };
  if (!parentTelegramManager.isRunning()) return stats;
  const today = tashkentDate(now);
  for (const k of doneToday) if (!k.endsWith(`:${today}`)) doneToday.delete(k);
  const m = nowMinutes(now);

  const schools = await School.find({ isActive: true, deletingAt: null }).select('_id').lean();
  for (const school of schools) {
    const schoolId = String(school._id);
    const key = `${schoolId}:${today}`;
    if (doneToday.has(key)) continue;
    try {
      const fin = await schoolGate(schoolId, 'reminders');
      if (!fin) continue;
      const since = m - minutesOf(fin.reminders.sendTime);
      if (since < 0 || since >= CATCHUP_MIN) continue;
      const tg = await getTelegramSettings(schoolId);
      if (quietAwareSendAfter(now, tg.workdays).getTime() !== now.getTime()) {
        doneToday.add(key);
        continue;
      }
      if (!anyWindowToday(today, fin)) {
        doneToday.add(key);
        continue;
      }
      stats.schools++;
      stats.messages += await remindersForSchool(schoolId, fin, today, now);
      doneToday.add(key);
    } catch (err) {
      logger.error({ err, schoolId }, "To'lov eslatmalari xatosi");
    }
  }
  return stats;
}

async function remindersForSchool(
  schoolId: string,
  fin: FinanceSettings,
  today: string,
  now: Date,
): Promise<number> {
  const contracts = await Contract.find({ schoolId, status: 'active', recalcPendingAt: null })
    .select('studentId academicYearId payerLinkId')
    .lean();
  if (!contracts.length) return 0;
  const infos = await childInfo(
    schoolId,
    contracts.map((c) => String(c.studentId)),
  );
  const activeIds = new Set(
    (
      await Student.find({
        _id: { $in: contracts.map((c) => c.studentId) },
        schoolId,
        isDeleted: false,
        status: 'active',
      })
        .select('_id')
        .lean()
    ).map((s) => String(s._id)),
  );
  const cache = new VisibleCache();
  let total = 0;

  for (const c of contracts) {
    const studentId = String(c.studentId);
    if (!activeIds.has(studentId)) continue;
    const contractId = String(c._id);
    const months = await studentMonthsService.months(schoolId, studentId, String(c.academicYearId));
    // months() boshqa shartnomani tanlagan bo'lsa (bir o'quvchida bir nechta faol yil) — o'tkazamiz
    if (months.contractId !== contractId) continue;

    // Eng eski davrdan boshlab: kuniga bir farzand bo'yicha bitta xabar
    const candidates = months.months
      .flatMap((r) => {
        const left = r.due - r.paid;
        if (r.due <= 0 || left <= 0) return []; // avans qoplagan yoki qarz yo'q: yuborilmaydi, log ham yo'q
        const kind = reminderKindFor(today, r.dueDate, fin.reminders);
        return kind ? [{ kind, period: r.period, dueDate: r.dueDate, left }] : [];
      })
      .sort((a, b) => a.period.localeCompare(b.period));
    let pick: (typeof candidates)[number] | null = null;
    for (const cand of candidates) {
      if (
        !(await logged(
          `fr:${cand.kind === 'before' ? 'before' : 'over'}:${contractId}:${cand.period}`,
        ))
      ) {
        pick = cand;
        break;
      }
    }
    if (!pick) continue;
    const key = `fr:${pick.kind === 'before' ? 'before' : 'over'}:${contractId}:${pick.period}`;
    const logKind: ReminderKind = pick.kind === 'before' ? 'before' : 'over';
    const info = infos.get(studentId);
    if (!info) continue;

    const { recipients } = await financeRecipients(schoolId, studentId, c.payerLinkId, 'reminder');
    const items: ParentEnqueueItem[] = [];
    const totalDebt = Math.max(months.balance, 0);
    for (const r of recipients) {
      const kid = await cache.kid(r.parentId, r.linkId);
      if (!kid || kid.schoolId !== schoolId || !kid.settings.showFinance) continue;
      if (kid.status !== 'active') continue;
      const input = {
        child: {
          fullName: info.fullName,
          className: info.className,
          schoolName: (await cache.multiSchool(r.parentId)) ? kid.schoolName : null,
        },
        period: pick.period,
        amount: pick.left,
        dueDate: pick.dueDate,
        totalDebt,
      };
      items.push({
        parentId: r.parentId,
        kind: 'finance',
        parseMode: 'HTML',
        priority: FINANCE_REMINDER_PRIORITY,
        sendAfter: now,
        text:
          pick.kind === 'before'
            ? reminderBeforeText(r.locale, input)
            : reminderOverText(r.locale, input),
        dedupeKey: `${key}:${r.parentId}`,
      });
    }
    const base = {
      schoolId,
      contractId: c._id,
      studentId,
      kind: logKind,
      period: pick.period,
      entryId: null,
      key,
    };
    if (!items.length) {
      // Qabul qiluvchi yo'q (Telegram ulanmagan, sozlama o'chiq, ko'rinmaydi): bu davr uchun qayta hisoblamaymiz
      await writeLog(base);
      continue;
    }
    const n = await enqueueParentMessages(items);
    if (n > 0) {
      total += n;
      await writeLog(base);
    }
  }
  return total;
}

// ----------------------------------------------------------------------------------------------------------
// Kassa hodisalari: paid / refund / reversed
// ----------------------------------------------------------------------------------------------------------

export type FinanceEventKind = 'paid' | 'refund' | 'reversed';

/**
 * To'lov qabul qilindi / qaytarish / storno xabari (kassa tranzaksiyasidan KEYIN chaqiriladi, idempotent takrorda emas).
 * Dedupe: `fr:paid|refund|rev:<entryId>` (log) + `:<parentId>` (outbox). Storno: shu to'lovning hali ketmagan (pending)
 * `fr:paid` xabari bekor qilinadi; allaqachon ketgan bo'lsa FAQAT shu ota-onalarga `reversed` xabari.
 * `finance` prefs bu xabarlarni o'chirmaydi (faqat before/over ni). Qaytaradi: navbatga yozilgan xabarlar soni.
 */
export async function handleFinanceEvent(kind: FinanceEventKind, entryId: string): Promise<number> {
  const e = await LedgerEntry.findOne({ _id: entryId })
    .select('schoolId studentId contractId type amount receiptNo')
    .lean();
  if (!e || (e.type !== 'payment' && e.type !== 'refund')) return 0;
  if (kind === 'paid' && e.type !== 'payment') return 0;
  if (kind === 'refund' && e.type !== 'refund') return 0;
  const schoolId = String(e.schoolId);
  const studentId = String(e.studentId);

  // Storno: kutilayotgan asl xabarni bekor qilish gate'dan MUSTAQIL (sozlama o'chirilgan bo'lsa ham ketmasin)
  let sentParents: Set<string> | null = null;
  if (kind === 'reversed') sentParents = await cancelPendingOriginal(entryId, e.type);

  if (!parentTelegramManager.isRunning()) return 0;
  const key = `fr:${kind === 'paid' ? 'paid' : kind === 'refund' ? 'refund' : 'rev'}:${entryId}`;
  if (sentParents && sentParents.size === 0) return 0; // asl xabar ketmagan: ota-ona hech narsa bilmaydi
  if (await logged(key)) return 0;
  if (!(await schoolGate(schoolId, 'payment'))) return 0;

  const contract = e.contractId
    ? await Contract.findOne({ _id: e.contractId, schoolId }).select('payerLinkId').lean()
    : null;
  const { recipients } = await financeRecipients(
    schoolId,
    studentId,
    contract?.payerLinkId,
    'payment',
  );
  const target = recipients.filter((r) => !sentParents || sentParents.has(r.parentId));
  const info = (await childInfo(schoolId, [studentId])).get(studentId);
  if (!info) return 0;
  const totalDebt = await debtOf(schoolId, studentId);
  const tg = await getTelegramSettings(schoolId);
  const sendAfter = quietAwareSendAfter(clock.now(), tg.workdays);
  const cache = new VisibleCache();
  const items: ParentEnqueueItem[] = [];
  for (const r of target) {
    const kid = await cache.kid(r.parentId, r.linkId);
    if (!kid || kid.schoolId !== schoolId || !kid.settings.showFinance) continue;
    const input = {
      child: {
        fullName: info.fullName,
        className: info.className,
        schoolName: (await cache.multiSchool(r.parentId)) ? kid.schoolName : null,
      },
      amount: Math.abs(e.amount),
      receiptNo: e.receiptNo ?? null,
      totalDebt,
    };
    const text =
      kind === 'paid'
        ? paymentPaidText(r.locale, input)
        : kind === 'refund'
          ? refundText(r.locale, input)
          : paymentReversedText(r.locale, { ...input, original: e.type as 'payment' | 'refund' });
    items.push({
      parentId: r.parentId,
      kind: 'finance',
      parseMode: 'HTML',
      priority: FINANCE_PAYMENT_PRIORITY,
      sendAfter,
      text,
      dedupeKey: `${key}:${r.parentId}`,
    });
  }
  const base = {
    schoolId,
    contractId: e.contractId ?? null,
    studentId,
    kind: (kind === 'paid' ? 'paid' : kind === 'refund' ? 'refund' : 'rev') as ReminderKind,
    period: null,
    entryId,
    key,
  };
  if (!items.length) {
    await writeLog(base);
    return 0;
  }
  const n = await enqueueParentMessages(items);
  if (n > 0) await writeLog(base);
  return n;
}

/**
 * Asl to'lov/qaytarish xabarlaridan hali ketmaganlarini (pending) bekor qiladi. Qaytaradi: xabari ALLAQACHON
 * yuborilgan ota-onalar (`reversed` shularga ketadi). Bekor qilish bilan yuborish poygasi: bekor qilinmagan
 * (matchedCount 0) qator qayta o'qiladi.
 */
async function cancelPendingOriginal(
  entryId: string,
  original: 'payment' | 'refund',
): Promise<Set<string>> {
  const prefix = `fr:${original === 'payment' ? 'paid' : 'refund'}:${entryId}:`;
  const rows = await ParentTelegramOutbox.find({
    dedupeKey: { $regex: `^${prefix}` },
  })
    .select('parentId status')
    .lean();
  const sent = new Set<string>();
  for (const r of rows) {
    if (r.status === 'sent') {
      sent.add(String(r.parentId));
      continue;
    }
    if (r.status !== 'pending') continue;
    const res = await ParentTelegramOutbox.updateOne(
      { _id: r._id, status: 'pending' },
      {
        $set: {
          status: 'failed',
          lastError: 'reversed',
          cleanupAt: new Date(Date.now() + CLEANUP_MS),
        },
      },
    );
    if (res.modifiedCount === 0) {
      const now = await ParentTelegramOutbox.findById(r._id).select('status').lean();
      if (now?.status === 'sent') sent.add(String(r.parentId));
    }
  }
  return sent;
}

// ----------------------------------------------------------------------------------------------------------
// Xavfsiz o'rama (xatoni yutadi) va testlar uchun kutish
// ----------------------------------------------------------------------------------------------------------

const inflight = new Set<Promise<unknown>>();

/** Kassa javobini kutdirmaydi: hodisa fonda bajariladi, xato log qilinadi va YUTILADI */
export function fireFinanceEvent(kind: FinanceEventKind, entryId: string): void {
  const p = handleFinanceEvent(kind, String(entryId))
    .catch((err) => {
      logger.error({ err, kind, entryId: String(entryId) }, "Ota-ona to'lov xabari xatosi");
      return 0;
    })
    .finally(() => inflight.delete(p));
  inflight.add(p);
}

/** Faqat testlar uchun: fondagi hodisalar tugashini kutadi */
export async function financeEventsIdle(): Promise<void> {
  while (inflight.size) await Promise.allSettled([...inflight]);
}
