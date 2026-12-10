import { z } from 'zod';
import { Parent } from '../../models/Parent';
import { ParentLink } from '../../models/ParentLink';
import { AppError } from '../../core/errors';
import { childNotFound, listVisibleChildren, type ResolvedChild } from '../parent/parent.access';
import { isId } from '../../utils/helpers';
import { getFinanceSettings } from '../finance/finance.config';

/** Ota-ona Telegram xabar turlari (`Parent.notifyPrefs` umumiy, `ParentLink.notify` farzand bo'yicha) */
export const PREF_KEYS = [
  'attendance',
  'grades',
  'digest',
  'exams',
  'finance',
  'announcements',
] as const;
export type PrefKey = (typeof PREF_KEYS)[number];
export type PrefFlags = Record<PrefKey, boolean>;

export interface NotifyPrefsDto extends PrefFlags {
  telegramLinked: boolean;
  /** Maktab sozlamalariga ko'ra: har tur kamida bitta farzand uchun ishlaydimi (frontend yashirish uchun) */
  available: PrefFlags;
  children: ({
    linkId: string;
    fullName: string;
    className: string | null;
    schoolName: string;
    /** Shu farzand maktabida tur ishlaydimi */
    available: PrefFlags;
  } & PrefFlags)[];
}

const flag = z.boolean().optional();
const childPatch = z
  .object({
    linkId: z.string(),
    attendance: flag,
    grades: flag,
    digest: flag,
    exams: flag,
    finance: flag,
    announcements: flag,
  })
  .strict()
  .refine((c) => PREF_KEYS.some((k) => c[k] !== undefined), {
    message: 'Kamida bitta maydon kerak',
  });

export const notifyPrefsPatch = z
  .object({
    attendance: flag,
    grades: flag,
    digest: flag,
    exams: flag,
    finance: flag,
    announcements: flag,
    children: z.array(childPatch).max(50).optional(),
  })
  .strict()
  .refine((v) => PREF_KEYS.some((k) => v[k] !== undefined) || (v.children?.length ?? 0) > 0, {
    message: 'Kamida bitta maydon kerak',
  });
export type NotifyPrefsPatch = z.infer<typeof notifyPrefsPatch>;

/** Maktab sozlamasiga ko'ra qaysi tur ishlaydi (bo'lim ko'rinadi va xabar rejimi yoqilgan) */
export function availableFor(k: ResolvedChild): PrefFlags {
  const s = k.settings;
  const gradeMode = s.gradeNotify;
  return {
    attendance: s.showAttendance && s.absenceNotify.mode !== 'off',
    grades: s.showGrades && (gradeMode === 'instant' || gradeMode === 'low_instant'),
    digest:
      (gradeMode === 'digest' || gradeMode === 'low_instant') &&
      (s.showGrades ||
        (s.showConduct && s.digestIncludeConduct) ||
        (s.showAttendance && s.digestIncludeAttendance)),
    exams: s.showExams && s.examNotify,
    // Moliya moduli yoqilganligi (finance.enabled) getNotifyPrefs da qo'shimcha tekshiriladi
    finance: s.showFinance,
    // E'lonlar bo'limi ota-onaga ko'rinadigan har maktabda (parents.enabled) ishlaydi
    announcements: true,
  };
}

const anyOf = (list: PrefFlags[]): PrefFlags => ({
  attendance: list.some((a) => a.attendance),
  grades: list.some((a) => a.grades),
  digest: list.some((a) => a.digest),
  exams: list.some((a) => a.exams),
  finance: list.some((a) => a.finance),
  announcements: list.some((a) => a.announcements),
});

export async function getNotifyPrefs(parentId: string): Promise<NotifyPrefsDto> {
  const parent = await Parent.findById(parentId).select('notifyPrefs +telegram.chatId');
  if (!parent) throw AppError.unauthorized();
  const kids = await listVisibleChildren(parentId);
  const links = await ParentLink.find({ _id: { $in: kids.map((k) => k.linkId) }, parentId })
    .select('notify')
    .lean();
  const notifyOf = new Map(links.map((l) => [String(l._id), l.notify]));
  const prefs = parent.notifyPrefs;
  // finance.enabled (maktab bo'yicha): o'chiq maktabda eslatma turi ko'rinmaydi
  const financeOn = new Map<string, boolean>();
  for (const sid of new Set(kids.map((k) => k.schoolId)))
    financeOn.set(sid, (await getFinanceSettings(sid)).enabled);
  const avail = kids.map((k) => {
    const a = availableFor(k);
    return { ...a, finance: a.finance && financeOn.get(k.schoolId) === true };
  });
  return {
    telegramLinked: typeof parent.telegram?.chatId === 'number',
    attendance: prefs?.attendance !== false,
    grades: prefs?.grades !== false,
    digest: prefs?.digest !== false,
    exams: prefs?.exams !== false,
    finance: prefs?.finance !== false,
    announcements: prefs?.announcements !== false,
    available: anyOf(avail),
    children: kids.map((k, i) => {
      const n = notifyOf.get(k.linkId);
      return {
        linkId: k.linkId,
        fullName: k.fullName,
        className: k.className,
        schoolName: k.schoolName,
        attendance: n?.attendance !== false,
        grades: n?.grades !== false,
        digest: n?.digest !== false,
        exams: n?.exams !== false,
        finance: n?.finance !== false,
        announcements: n?.announcements !== false,
        available: avail[i] as PrefFlags,
      };
    }),
  };
}

/** Begona/yaroqsiz linkId hamma holatda bir xil 404 (farzand topilmadi) */
export async function setNotifyPrefs(parentId: string, patch: NotifyPrefsPatch): Promise<void> {
  if (patch.children?.length) {
    const visible = new Set((await listVisibleChildren(parentId)).map((k) => k.linkId));
    for (const c of patch.children)
      if (!isId(c.linkId) || !visible.has(c.linkId)) throw childNotFound();
  }
  const $set: Record<string, boolean> = {};
  for (const k of PREF_KEYS)
    if (patch[k] !== undefined) $set[`notifyPrefs.${k}`] = patch[k] as boolean;
  if (Object.keys($set).length) await Parent.updateOne({ _id: parentId }, { $set });
  for (const c of patch.children ?? []) {
    const cs: Record<string, boolean> = {};
    for (const k of PREF_KEYS) if (c[k] !== undefined) cs[`notify.${k}`] = c[k] as boolean;
    await ParentLink.updateOne({ _id: c.linkId, parentId }, { $set: cs });
  }
}
