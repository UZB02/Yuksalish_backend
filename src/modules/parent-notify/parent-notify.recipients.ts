import { Parent, type ParentLocale } from '../../models/Parent';
import { ParentLink } from '../../models/ParentLink';
import { listVisibleChildren, type ResolvedChild } from '../parent/parent.access';

export type NotifyKind = 'attendance' | 'grades' | 'digest' | 'exams' | 'finance' | 'announcements';

export interface Recipient {
  parentId: string;
  linkId: string;
  studentId: string;
  locale: ParentLocale;
}

/**
 * Xabar oluvchilar: faol link (shu maktab), faol Telegram-ulangan ota-ona, umumiy (`Parent.notifyPrefs`) va farzand
 * bo'yicha (`ParentLink.notify`) sozlama o'chirilmagan (eski hujjatda yo'q = yoqilgan).
 * Ko'rinish qoidasi (`loadVisibleChildren`, show*) bu yerda EMAS — yuborishdan oldin `VisibleCache` bilan tekshiriladi.
 * `opts.linkIds`: faqat shu havolalar (moliya: to'lovchi havolasi). `opts.ignorePrefs`: umumiy/farzand bo'yicha
 * o'chirish (`notifyPrefs`, `notify`) HISOBGA OLINMAYDI (moliya: to'lov qabul qilindi/storno/qaytarish xabarlari).
 */
export async function loadRecipients(
  schoolId: string,
  studentIds: string[],
  kind: NotifyKind,
  opts: { linkIds?: string[]; ignorePrefs?: boolean } = {},
): Promise<Recipient[]> {
  if (!studentIds.length) return [];
  const links = await ParentLink.find({
    schoolId,
    studentId: { $in: studentIds },
    status: 'active',
    ...(opts.linkIds ? { _id: { $in: opts.linkIds } } : {}),
  })
    .select('studentId parentId notify')
    .lean();
  if (!links.length) return [];
  const parents = await Parent.find({
    _id: { $in: [...new Set(links.map((l) => String(l.parentId)))] },
    isActive: true,
    'telegram.chatId': { $ne: null },
    ...(opts.ignorePrefs ? {} : { [`notifyPrefs.${kind}`]: { $ne: false } }),
  })
    .select('locale')
    .lean();
  const parentBy = new Map(parents.map((p) => [String(p._id), p]));
  const out: Recipient[] = [];
  for (const l of links) {
    const p = parentBy.get(String(l.parentId));
    if (!p) continue;
    if (
      !opts.ignorePrefs &&
      (l.notify as Record<string, boolean | undefined> | undefined)?.[kind] === false
    )
      continue;
    out.push({
      parentId: String(l.parentId),
      linkId: String(l._id),
      studentId: String(l.studentId),
      locale: (p as { locale?: ParentLocale }).locale ?? 'uz-Latn',
    });
  }
  return out;
}

/** Ota-onaning ko'rinadigan farzandlari (yagona `loadVisibleChildren` qoidasi), bir ishga tushishda keshlanadi */
export class VisibleCache {
  private readonly m = new Map<string, Promise<ResolvedChild[]>>();
  kids(parentId: string): Promise<ResolvedChild[]> {
    let p = this.m.get(parentId);
    if (!p) {
      p = listVisibleChildren(parentId);
      this.m.set(parentId, p);
    }
    return p;
  }
  async kid(parentId: string, linkId: string): Promise<ResolvedChild | null> {
    return (await this.kids(parentId)).find((k) => k.linkId === linkId) ?? null;
  }
  /** Ota-onada >1 maktab bo'lsa xabarda maktab nomi chiqadi */
  async multiSchool(parentId: string): Promise<boolean> {
    return new Set((await this.kids(parentId)).map((k) => k.schoolId)).size > 1;
  }
}
