import cron from 'node-cron';
import { env } from '../config/env';
import { logger } from '../core/logger';
import { runLeadReminders } from '../modules/leads/leads.notify';
import { runMorningDigests } from '../modules/telegram/telegram.digest';
import { runDailyReports, runWeeklyReports } from '../modules/telegram/telegram.report';
import { runRatingResults } from '../modules/ratings/rating.results';
import { recalculateAll } from '../modules/ratings/ratings.service';
import { runExamSweeper } from '../modules/exam-client/exam-client.sweeper';
import { runBackupTickSafe } from '../modules/telegram/telegram.backup-job';
import { runBlockReminders, runExamReminders } from '../modules/telegram/telegram.exams';
import { runExamCandidatePurge } from '../modules/exams/sessions/candidates.service';
import { runLeadPurge } from '../modules/leads/leads.purge.service';
import { runTimetablePurge } from '../modules/timetable/timetable.purge';
import { runSchoolTrashPurge } from '../modules/schools/schools.delete';
import { runParentImageCleanup } from '../modules/parent-announcements/announcements.images.service';
import { startAnnouncementWorker } from '../modules/parent-announcements/announcements.worker';
import { startParentNotifyWorker } from '../modules/parent-notify/parent-notify.worker';
import { runParentDigests } from '../modules/parent-notify/parent-notify.digest';
import { runFinanceReminders } from '../modules/parent-notify/parent-notify.finance';
import { runCharges } from '../modules/finance/charges.service';
import { runFinanceReconcile } from '../modules/finance/finance.reconcile';
import { runTeacherActivity } from '../modules/teacher-activity/activity.job';
import { runWarningEvaluations } from '../modules/teacher-activity/activity.warnings.job';

/** Rejalashtirilgan vazifalar (JOBS_ENABLED=false bilan o'chiriladi) */
export function startJobs(): void {
  if (!env.JOBS_ENABLED) {
    logger.info("Rejalashtirilgan vazifalar o'chirilgan (JOBS_ENABLED=false)");
    return;
  }
  // Ota-onalar davomat xabarlari: dueAt kelgan ishlarni har 15 s da (bitta jarayon taxmini)
  startParentNotifyWorker();
  // Ota-onalarga e'lonlar: 'sending' e'lonlarni receipt va Telegram navbatiga yetkazish (har 10 s)
  startAnnouncementWorker();
  // Har kuni 01:30: o'qituvchilar faolligi (oxirgi 14 kun, bugunsiz; maktablar ketma-ket, 02:00 reytingdan oldin)
  cron.schedule(
    '30 1 * * *',
    () => {
      runTeacherActivity()
        .then((r) => logger.info(r, "O'qituvchilar faolligi hisobi tugadi"))
        .catch((err) => logger.error({ err }, "O'qituvchilar faolligi hisobi xatosi"));
    },
    { timezone: 'Asia/Tashkent' },
  );
  // Har soat boshida: o'qituvchilar ogohlantirishlari haftalik baholash (maktabning kuni/vaqti kelganlar uchun)
  cron.schedule(
    '0 * * * *',
    () => {
      runWarningEvaluations()
        .then((r) => logger.info(r, "O'qituvchilar ogohlantirishlari baholandi"))
        .catch((err) => logger.error({ err }, "O'qituvchilar ogohlantirishlari xatosi"));
    },
    { timezone: 'Asia/Tashkent' },
  );
  // Har kuni 02:00 (Asia/Tashkent): barcha faol maktablar reytingini qayta hisoblash
  cron.schedule(
    '0 2 * * *',
    () => {
      recalculateAll()
        .then(() => logger.info('Kechki reyting hisobi tugadi'))
        .catch((err) => logger.error({ err }, 'Kechki reyting hisobi xatosi'));
    },
    { timezone: 'Asia/Tashkent' },
  );
  // Har kuni 04:00: moliya qoldiq keshini jurnal bilan solishtirish (farq bo'lsa tuzatadi va audit yozadi)
  cron.schedule(
    '0 4 * * *',
    () => {
      runFinanceReconcile()
        .then((r) => logger.info(r, 'Moliya sverkasi tugadi'))
        .catch((err) => logger.error({ err }, 'Moliya sverkasi xatosi'));
    },
    { timezone: 'Asia/Tashkent' },
  );
  // Har kuni 06:00: moliya yoqilgan maktablar shartnomalari uchun joriy oygacha hisoblash (catch-up, idempotent)
  cron.schedule(
    '0 6 * * *',
    () => {
      runCharges()
        .then((r) => logger.info(r, 'Moliya oylik hisobi tugadi'))
        .catch((err) => logger.error({ err }, 'Moliya oylik hisobi xatosi'));
    },
    { timezone: 'Asia/Tashkent' },
  );
  // Har kuni 03:00: 30 kundan eski almashtirilgan versiyalar va qoralamalarni o'chirish
  cron.schedule(
    '0 3 * * *',
    () => {
      void runTimetablePurge();
      runExamCandidatePurge().catch((err) => logger.error({ err }, 'Nomzod PII tozalash xatosi'));
      runLeadPurge()
        .then((r) => {
          if (r.stale || r.lost || r.won) logger.info(r, 'Lid PII tozalash tugadi');
        })
        .catch((err) => logger.error({ err }, 'Lid PII tozalash xatosi'));
    },
    { timezone: 'Asia/Tashkent' },
  );
  // Har soat (:41): e'lon rasmlari: 24 soatdan eski bog'lanmaganlar va muddati o'tganlar (fayl + hujjat)
  cron.schedule(
    '41 * * * *',
    () => {
      runParentImageCleanup()
        .then((r) => {
          if (r.pending || r.expired) logger.info(r, "E'lon rasmlari tozalandi");
        })
        .catch((err) => logger.error({ err }, "E'lon rasmlarini tozalash xatosi"));
    },
    { timezone: 'Asia/Tashkent' },
  );
  // Har soat (:17): muddati o'tgan chiqindon maktablarini butunlay o'chirish (xatoni o'zi yutadi)
  cron.schedule(
    '17 * * * *',
    () => {
      void runSchoolTrashPurge().then((n) => {
        if (n) logger.warn({ n }, "Chiqindondagi maktablar butunlay o'chirildi");
      });
    },
    { timezone: 'Asia/Tashkent' },
  );
  // Har daqiqa: morningTime shu daqiqaga to'g'ri kelgan maktablar o'qituvchilariga "Bugungi darslarim"
  cron.schedule(
    '* * * * *',
    () => {
      runMorningDigests().catch((err) => logger.error({ err }, 'Ertalabki jadval xatosi'));
      // Lidlar (qabul CRM) eslatmalari xodimlarga: xulosa, vaqtli vazifa, SLA, kutish ro'yxati; takror — dedupeKey
      runLeadReminders().catch((err) => logger.error({ err }, 'Lidlar eslatmalari xatosi'));
      // Imtihon: muddati o'tgan urinishlarni avtomatik topshirish (bitta yengil updateMany)
      runExamSweeper().catch((err) => logger.error({ err }, 'Imtihon sweeper xatosi'));
      runExamReminders().catch((err) => logger.error({ err }, 'Imtihon eslatmasi xatosi'));
      runBlockReminders().catch((err) => logger.error({ err }, 'Blok eslatmasi xatosi'));
      // Ota-onalar kunlik yakuni: digestTime kelgan maktablar (bitta jarayon taxmini; takror — pdig: dedupe)
      runParentDigests().catch((err) => logger.error({ err }, 'Ota-onalar kunlik yakuni xatosi'));
      // Ota-onalarga to'lov eslatmalari (before/over): reminders.sendTime kelgan maktablar; takror — FinanceReminderLog
      runFinanceReminders().catch((err) => logger.error({ err }, "To'lov eslatmalari xatosi"));
    },
    { timezone: 'Asia/Tashkent' },
  );
  // Har daqiqa: reyting davri yakuniy natijasini e'lon qilish (e'lon vaqti kelgan maktablar uchun)
  cron.schedule(
    '* * * * *',
    () => {
      runRatingResults().catch((err) =>
        logger.error({ err }, 'Reyting yakunini e‘lon qilish xatosi'),
      );
    },
    { timezone: 'Asia/Tashkent' },
  );
  // Har daqiqa: dailyReportTime / weeklyReportTime shu daqiqaga to'g'ri kelgan maktablar rahbariyatiga hisobot
  cron.schedule(
    '* * * * *',
    () => {
      runDailyReports().catch((err) => logger.error({ err }, 'Kunlik hisobot xatosi'));
      runWeeklyReports().catch((err) => logger.error({ err }, 'Haftalik hisobot xatosi'));
    },
    { timezone: 'Asia/Tashkent' },
  );
  // Har daqiqa: zaxira nusxasini shifrlab superadminlarga yuborish (sendTime kelganda) va ogohlantirishlar
  cron.schedule(
    '* * * * *',
    () => {
      void runBackupTickSafe();
    },
    { timezone: 'Asia/Tashkent' },
  );
  logger.info(
    'Vazifalar ishga tushdi: reyting 02:00, jadval tozalash 03:00, maktab chiqindoni har soat, moliya sverkasi 04:00 va hisobi 06:00, Telegram ertalabki jadval va hisobotlar har daqiqa (Asia/Tashkent)',
  );
}
