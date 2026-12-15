import { Types, type Model } from 'mongoose';
import { AcademicYear } from '../../models/AcademicYear';
import { AttendanceRecord } from '../../models/AttendanceRecord';
import { AttendanceStatus } from '../../models/AttendanceStatus';
import { AuditLog } from '../../models/AuditLog';
import { BehaviorType } from '../../models/BehaviorType';
import { BrandingAsset } from '../../models/BrandingAsset';
import { ClassModel } from '../../models/Class';
import { CashDay } from '../../models/CashDay';
import { Charge } from '../../models/Charge';
import { BulkOperation } from '../../models/BulkOperation';
import { Contract } from '../../models/Contract';
import { ContractAmendment } from '../../models/ContractAmendment';
import { Discount } from '../../models/Discount';
import { FeePlan } from '../../models/FeePlan';
import { FinanceAccount } from '../../models/FinanceAccount';
import { FinanceCounter } from '../../models/FinanceCounter';
import { FinanceReminderLog } from '../../models/FinanceReminderLog';
import { FiscalReceipt } from '../../models/FiscalReceipt';
import { AdmissionEvent } from '../../models/AdmissionEvent';
import { AdmissionEventRegistration } from '../../models/AdmissionEventRegistration';
import { Lead } from '../../models/Lead';
import { LeadActivity } from '../../models/LeadActivity';
import { LeadTask } from '../../models/LeadTask';
import { AdmissionTarget } from '../../models/AdmissionTarget';
import { LeadSourceCost } from '../../models/LeadSourceCost';
import { LedgerEntry } from '../../models/LedgerEntry';
import { PaymentProviderConfig } from '../../models/PaymentProviderConfig';
import { ProviderTransaction } from '../../models/ProviderTransaction';
import { StudentBalance } from '../../models/StudentBalance';
import { ClassSubject } from '../../models/ClassSubject';
import { ExamAsset } from '../../models/ExamAsset';
import { ExamFile } from '../../models/ExamFile';
import { removeBytes } from '../exams/filetest/filetest.storage';
import { removeImageBytes } from '../parent-announcements/announcements.images.storage';
import { ExamAttempt } from '../../models/ExamAttempt';
import { ExamAttemptArchive } from '../../models/ExamAttemptArchive';
import { ExamEntryCode } from '../../models/ExamEntryCode';
import { ExamCandidate } from '../../models/ExamCandidate';
import { ExamImportSession } from '../../models/ExamImportSession';
import { ExamSession } from '../../models/ExamSession';
import { ExamTemplate } from '../../models/ExamTemplate';
import { ExamTopic } from '../../models/ExamTopic';
import { ImportSession } from '../../models/ImportSession';
import { LessonOverride } from '../../models/LessonOverride';
import { OpeningImportSession } from '../../models/OpeningImportSession';
import { ParentAnnouncement } from '../../models/ParentAnnouncement';
import { ParentAnnouncementImage } from '../../models/ParentAnnouncementImage';
import { ParentAnnouncementReceipt } from '../../models/ParentAnnouncementReceipt';
import { LeadImportSession } from '../../models/LeadImportSession';
import { ParentImportSession } from '../../models/ParentImportSession';
import { ParentInvite } from '../../models/ParentInvite';
import { ParentLink } from '../../models/ParentLink';
import { ParentGradeJob } from '../../models/ParentGradeJob';
import { ParentNotifyJob } from '../../models/ParentNotifyJob';
import { PasswordResetCode } from '../../models/PasswordResetCode';
import { Photo } from '../../models/Photo';
import { Question } from '../../models/Question';
import { Rating, RatingDailyRank, RatingState } from '../../models/Rating';
import { RatingResult } from '../../models/RatingResult';
import { RefreshToken } from '../../models/RefreshToken';
import { Score } from '../../models/Score';
import { Setting } from '../../models/Setting';
import { Student } from '../../models/Student';
import { Subject } from '../../models/Subject';
import { SubjectGrade } from '../../models/SubjectGrade';
import { TelegramLinkToken } from '../../models/TelegramLinkToken';
import { TelegramOutbox } from '../../models/TelegramOutbox';
import { TimetableVersion } from '../../models/TimetableVersion';
import { SchoolCalendarDay } from '../../models/SchoolCalendarDay';
import { TeacherActivityDaily } from '../../models/TeacherActivityDaily';
import { TeacherLeave } from '../../models/TeacherLeave';
import { TeacherWarning } from '../../models/TeacherWarning';
import { TeacherWarningEval } from '../../models/TeacherWarningEval';
import { User } from '../../models/User';

/**
 * MAKTABNI BUTUNLAY O'CHIRISH: o'chiriladigan kolleksiyalar ro'yxati (yagona manba).
 *
 * Qoidalar:
 *  - Har bir yozuv `scope` bo'yicha qat'iy filtrga ega: 'school' = filtr `schoolId` ni o'z ichiga oladi,
 *    'users' = filtr faqat shu maktab foydalanuvchilarining aniq `userId` ro'yxati ($in) bilan cheklanadi.
 *    Bo'sh/umumiy filtr hech qachon bajarilmaydi (`assertSafeFilter`).
 *  - Global yozuvlar (schoolId=null: fan, xulq turi, davomat holati, global sozlama, platforma brendi,
 *    Telegram bot konfiguratsiyasi) filtrga TUSHMAYDI, chunki filtr aniq schoolId'ga teng.
 *  - Tartib muhim: farzand yozuvlar -> foydalanuvchiga bog'liq yozuvlar -> foydalanuvchilar. `School`
 *    hujjati bu ro'yxatda EMAS: u eng OXIRIDA (`schools.delete.ts`) o'chiriladi.
 *  - Yangi model (schoolId yoki userId yo'li bilan) qo'shilsa, `tests/school-purge.test.ts`
 *    (registry completeness) shu ro'yxatga qo'shilmaguncha YIQILADI.
 */
export interface PurgeCtx {
  schoolId: Types.ObjectId;
  /** Shu maktabning superadmin bo'lmagan foydalanuvchilari (o'chirish boshida aniqlanadi) */
  userIds: Types.ObjectId[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyModel = Model<any>;

export interface PurgeStep {
  key: string;
  /** Preview/hisobot uchun o'zbekcha nom */
  label: string;
  model: AnyModel;
  scope: 'school' | 'users';
  filter: (ctx: PurgeCtx) => Record<string, unknown>;
  /** O'chirishdan OLDIN bajariladi (masalan diskdagi baytlarni o'chirish); filtr xavfsizligi tekshirilgan */
  beforeDelete?: (filter: Record<string, unknown>) => Promise<void>;
  /**
   * O'zgarmas model (moliya jurnali va h.k.): mongoose hook'lari deleteMany ni rad etadi, shuning uchun
   * o'chirish FAQAT shu yerda, native `collection.deleteMany` orqali bajariladi (filtr xavfsizligi baribir tekshirilgan)
   */
  native?: boolean;
}

const bySchool = (
  key: string,
  label: string,
  model: AnyModel,
  extra: Record<string, unknown> = {},
): PurgeStep => ({
  key,
  label,
  model,
  scope: 'school',
  filter: (c) => ({ ...extra, schoolId: c.schoolId }),
});

/** O'zgarmas model: maktab bo'yicha native o'chirish */
const bySchoolNative = (key: string, label: string, model: AnyModel): PurgeStep => ({
  ...bySchool(key, label, model),
  native: true,
});

const byUsers = (key: string, label: string, model: AnyModel): PurgeStep => ({
  key,
  label,
  model,
  scope: 'users',
  filter: (c) => ({ userId: { $in: c.userIds } }),
});

/** O'chirish tartibi (yuqoridan pastga) */
export const SCHOOL_PURGE_STEPS: PurgeStep[] = [
  // Imtihon moduli
  bySchool('questions', 'Imtihon savollari', Question),
  bySchool('examTopics', 'Imtihon mavzulari', ExamTopic),
  bySchool('examAssets', 'Imtihon rasmlari', ExamAsset),
  {
    ...bySchool('examFiles', 'Imtihon test fayllari (yozuv va diskdagi baytlar)', ExamFile),
    // Baytlar diskda: yozuvlar o'chishidan oldin fayllar o'chiriladi
    beforeDelete: async (filter) => {
      const docs = await ExamFile.find(filter).select('storageName').lean();
      for (const d of docs) await removeBytes(d.storageName);
    },
  },
  bySchool('examImportSessions', 'Imtihon import sessiyalari', ExamImportSession),
  bySchool('examAttempts', 'Imtihon urinishlari (javoblar, hodisalar)', ExamAttempt),
  bySchool(
    'examAttemptArchives',
    'Qayta boshlatilgan imtihon urinishlari arxivi',
    ExamAttemptArchive,
  ),
  bySchool('examEntryCodes', 'Imtihon shaxsiy kirish kodlari', ExamEntryCode),
  bySchool('examSessions', 'Imtihon sessiyalari (PIN, savollar nusxasi)', ExamSession),
  bySchool('examTemplates', 'Imtihon shablonlari', ExamTemplate),
  bySchool('examCandidates', 'Imtihon nomzodlari', ExamCandidate),
  // Baholash va davomat
  bySchool('subjectGrades', 'Fan baholari', SubjectGrade),
  bySchool('scores', 'Xulq baholari', Score),
  bySchool('attendanceRecords', 'Davomat yozuvlari', AttendanceRecord),
  // Dars jadvali va fan kurslari
  bySchool('lessonOverrides', "Bir martalik dars o'zgarishlari", LessonOverride),
  bySchool('timetableVersions', 'Dars jadvali versiyalari', TimetableVersion),
  bySchool('classSubjects', "Sinf-fan-o'qituvchi kurslari", ClassSubject),
  // O'qituvchilar faolligi (global kalendar yozuvlarida schoolId null: ularga tegilmaydi)
  bySchool('teacherActivityDaily', "O'qituvchilar kunlik faolligi", TeacherActivityDaily),
  bySchool('teacherLeaves', "O'qituvchi ta'tillari", TeacherLeave),
  bySchool('teacherWarnings', "O'qituvchilar ogohlantirishlari", TeacherWarning),
  bySchool('teacherWarningEvals', 'Haftalik baholash belgilari', TeacherWarningEval),
  bySchool('schoolCalendarDays', "Maktab kalendari (ta'til/bayram)", SchoolCalendarDay),
  // Reyting
  bySchool('ratingResults', 'Reyting natijalari arxivi', RatingResult),
  bySchool('ratingDailyRanks', "Reyting kunlik o'rinlari", RatingDailyRank),
  bySchool('ratings', 'Reyting snapshotlari', Rating),
  bySchool('ratingStates', 'Reyting holati', RatingState),
  // Ota-ona kabineti: linklar va taklif kodlari maktabga tegishli. Parent (global hisob) o'chirilmaydi:
  // u boshqa maktablardagi farzandlarga ham bog'langan bo'lishi mumkin
  bySchool('parentInvites', 'Ota-ona taklif kodlari', ParentInvite),
  bySchool('parentLinks', "Ota-ona <-> o'quvchi bog'lanishlari", ParentLink),
  bySchool(
    'parentAnnouncementReceipts',
    "Ota-onalarga e'lon yetkazilishlari",
    ParentAnnouncementReceipt,
  ),
  bySchool('parentAnnouncements', "Ota-onalarga e'lonlar", ParentAnnouncement),
  {
    ...bySchool(
      'parentAnnouncementImages',
      "Ota-onalarga e'lon rasmlari (yozuv va diskdagi baytlar)",
      ParentAnnouncementImage,
    ),
    // Baytlar diskda: yozuvlar o'chishidan oldin fayllar o'chiriladi
    beforeDelete: async (filter) => {
      const docs = await ParentAnnouncementImage.find(filter)
        .select('storageName thumbName')
        .lean();
      for (const d of docs) await removeImageBytes(d);
    },
  },
  bySchool('parentNotifyJobs', 'Ota-ona davomat xabari ishlari', ParentNotifyJob),
  bySchool('parentGradeJobs', 'Ota-ona baho xabari ishlari', ParentGradeJob),
  // Moliya (farzand yozuvlar -> ota yozuvlar). O'zgarmas modellar (jurnal, hisoblash, kelishuv) native o'chiriladi
  // Onlayn to'lov (F5): provayder tranzaksiyalari jurnal yozuvlariga havola qiladi -> jurnaldan oldin
  bySchool(
    'financeProviderTransactions',
    'Moliya: onlayn to‘lov tranzaksiyalari',
    ProviderTransaction,
  ),
  bySchoolNative('financeCharges', 'Moliya: oylik hisoblashlar', Charge),
  bySchoolNative('financeLedger', 'Moliya: jurnal yozuvlari', LedgerEntry),
  bySchool('financeBalances', "Moliya: o'quvchi qoldiqlari (kesh)", StudentBalance),
  bySchool('financeDiscounts', 'Moliya: chegirmalar', Discount),
  bySchoolNative(
    'financeAmendments',
    "Moliya: shartnoma qo'shimcha kelishuvlari",
    ContractAmendment,
  ),
  bySchool('financeReminderLogs', 'Moliya: ota-ona xabarlari dedupe jurnali', FinanceReminderLog),
  bySchool('financeContracts', 'Moliya: shartnomalar', Contract),
  bySchool('financeFeePlans', 'Moliya: tariflar', FeePlan),
  bySchool('financeCounters', 'Moliya: raqam hisoblagichlari', FinanceCounter),
  bySchool('financeBulkOperations', 'Moliya: ommaviy operatsiyalar', BulkOperation),
  bySchool('financeCashDays', 'Moliya: kassa kunlari', CashDay),
  bySchoolNative('financeFiscalReceipts', 'Moliya: fiskal cheklar', FiscalReceipt),
  bySchool(
    'financeProviderConfigs',
    'Moliya: to‘lov provayderi sozlamalari',
    PaymentProviderConfig,
  ),
  // Hisob raqamlari o'zgarmas (immutableCollection) -> native o'chiriladi
  bySchoolNative('financeAccounts', 'Moliya: onlayn to‘lov hisob raqamlari', FinanceAccount),
  // Lidlar (qabul CRM): farzand yozuvlar -> lid
  bySchool(
    'admissionEventRegistrations',
    'Qabul tadbirlariga yozilishlar',
    AdmissionEventRegistration,
  ),
  bySchool('admissionEvents', 'Qabul tadbirlari', AdmissionEvent),
  bySchool('admissionTargets', "Qabul rejasi (sinf bo'yicha)", AdmissionTarget),
  bySchool('leadSourceCosts', 'Lid manbalari xarajati', LeadSourceCost),
  bySchool('leadTasks', 'Lid vazifalari', LeadTask),
  bySchool('leadActivities', 'Lid faoliyat jurnali', LeadActivity),
  bySchool('leads', 'Lidlar (qabul)', Lead),
  // Fayllar va import
  bySchool('photos', "Rasmlar (o'quvchi/o'qituvchi)", Photo),
  bySchool('importSessions', 'Import sessiyalari', ImportSession),
  bySchool('leadImportSessions', 'Lid import sessiyalari', LeadImportSession),
  bySchool('parentImportSessions', 'Ota-onalar import sessiyalari', ParentImportSession),
  bySchool('openingImportSessions', "Boshlang'ich qoldiq import sessiyalari", OpeningImportSession),
  // Akademik tuzilma
  bySchool('students', "O'quvchilar", Student),
  bySchool('classes', 'Sinflar', ClassModel),
  bySchool('academicYears', "O'quv yillari", AcademicYear),
  // Maktabga xos ma'lumotnomalar (global, schoolId=null yozuvlarga TEGMAYDI)
  bySchool('subjects', 'Maktab fanlari', Subject),
  bySchool('behaviorTypes', 'Maktab xulq turlari', BehaviorType),
  bySchool('attendanceStatuses', 'Maktab davomat holatlari', AttendanceStatus),
  // Sozlamalar va brend
  bySchool('settings', 'Maktab sozlamalari (override)', Setting, { scope: 'school' }),
  bySchool('brandingAssets', 'Maktab logosi/brendi', BrandingAsset, { ownerType: 'school' }),
  // Audit: maktabning o'z yozuvlari. Global `school.delete*` yozuvlari schoolId=null, shuning uchun saqlanadi
  bySchool('auditLogs', 'Audit yozuvlari', AuditLog),
  // Foydalanuvchiga bog'liq (schoolId yo'q): foydalanuvchilar O'CHIRILMASDAN OLDIN
  byUsers('refreshTokens', 'Sessiyalar (refresh tokenlar)', RefreshToken),
  byUsers('passwordResetCodes', 'Parol tiklash kodlari', PasswordResetCode),
  byUsers('telegramLinkTokens', 'Telegram ulash tokenlari', TelegramLinkToken),
  byUsers('telegramOutbox', 'Telegram xabarlar navbati', TelegramOutbox),
  // Foydalanuvchilar (maktab adminlari va o'qituvchilar). Superadmin HECH QACHON o'chirilmaydi
  bySchool('users', "Foydalanuvchilar (maktab adminlari va o'qituvchilar)", User, {
    role: { $ne: 'superadmin' },
  }),
];

/**
 * Parallel jarayon (reyting hisobi, xabar yuborish) tufayli qayta paydo bo'lishi mumkin bo'lgan yozuvlar:
 * maktab hujjati o'chirilgach oxirida yana bir marta tozalanadi.
 */
export const SWEEP_KEYS = [
  'ratingDailyRanks',
  'ratings',
  'ratingStates',
  'telegramOutbox',
  'parentNotifyJobs',
  'refreshTokens',
] as const;

/**
 * Ro'yxatga kirmaydigan modellar (sababi bilan). `School` ro'yxatda emas: u eng oxirida alohida o'chiriladi.
 * TelegramBotConfig: platforma darajasida yagona hujjat, maktabga bog'lanmagan.
 */
export const PURGE_EXEMPT: Record<string, string> = {
  TeacherActivityRun:
    "Tungi faollik hisobi jurnali (platforma darajasida, maktabga bog'lanmagan; faqat maktab id satrlari xato matnida)",
  School: "O'chirish ketma-ketligining eng OXIRGI qadami (schools.delete.ts)",
  TelegramBotConfig: "Platforma darajasida yagona hujjat (maktabga bog'lanmagan)",
  BackupSettings: "Zaxira botining platforma sozlamasi (maktabga bog'lanmagan)",
  BackupRecipient:
    "Zaxira boti oluvchilari: faqat superadminlar (maktabga bog'lanmagan, purge superadminni o'chirmaydi)",
  BackupLinkToken: "Zaxira botiga ulash kodlari: faqat superadminlar; TTL bilan o'zi o'chadi",
  BackupDelivery: 'Zaxira yuborish tarixi (platforma darajasida); TTL 180 kun',
  Parent:
    "Global ota-ona hisobi (maktabga bog'lanmagan): boshqa maktablardagi farzandlarga ham bog'langan bo'lishi mumkin. Maktabga tegishli ParentLink/ParentInvite o'chiriladi",
  ParentRefreshToken:
    "Ota-ona sessiyalari (parentId bo'yicha, maktabga bog'lanmagan); TTL bilan o'zi o'chadi",
  ParentTelegramOutbox:
    "Ota-onalar boti navbati (parentId bo'yicha, maktabga bog'lanmagan); TTL bilan o'zi o'chadi",
  ParentLoginToken:
    "Ota-ona /kirish tokenlari (parentId bo'yicha, maktabga bog'lanmagan); 10 daqiqada TTL bilan o'chadi",
  ExamJoinGuard:
    "Imtihonga kirishdagi noto'g'ri urinishlar hisoblagichi: maktabga bog'lanmagan (kod/IP kaliti), TTL bilan o'zi o'chadi",
};

/** Filtr aniq shu maktabga (yoki aniq foydalanuvchi id'lariga) bog'langanini tekshiradi. Aks holda XATO */
export function assertSafeFilter(
  step: PurgeStep,
  filter: Record<string, unknown>,
  ctx: PurgeCtx,
): void {
  const fail = (why: string) =>
    new Error(`Xavfsiz bo'lmagan o'chirish filtri (${step.key}): ${why}`);
  if (!filter || Object.keys(filter).length === 0) throw fail("bo'sh filtr");
  if (step.scope === 'school') {
    const sid = filter.schoolId;
    if (!(sid instanceof Types.ObjectId) || !sid.equals(ctx.schoolId)) throw fail("schoolId yo'q");
    return;
  }
  const ids = (filter.userId as { $in?: unknown } | undefined)?.$in;
  if (!Array.isArray(ids) || ids.length === 0) throw fail("userId ro'yxati bo'sh");
  const allowed = new Set(ctx.userIds.map(String));
  if (!ids.every((i) => allowed.has(String(i)))) throw fail('begona userId');
}

function safeFilter(step: PurgeStep, ctx: PurgeCtx): Record<string, unknown> | null {
  // Foydalanuvchisiz 'users' bosqichi hech narsa o'chirmaydi (bo'sh $in ro'yxat bilan so'rov yubormaymiz)
  if (step.scope === 'users' && ctx.userIds.length === 0) return null;
  const filter = step.filter(ctx);
  assertSafeFilter(step, filter, ctx);
  return filter;
}

export async function countStep(step: PurgeStep, ctx: PurgeCtx): Promise<number> {
  const f = safeFilter(step, ctx);
  return f ? step.model.countDocuments(f) : 0;
}

export async function purgeStep(step: PurgeStep, ctx: PurgeCtx): Promise<number> {
  const f = safeFilter(step, ctx);
  if (!f) return 0;
  if (step.beforeDelete) await step.beforeDelete(f);
  if (step.native) {
    const r = await step.model.collection.deleteMany(f);
    return r.deletedCount ?? 0;
  }
  const res = await step.model.deleteMany(f);
  return res.deletedCount ?? 0;
}
