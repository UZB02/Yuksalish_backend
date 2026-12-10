import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { ClassModel } from '../../models/Class';
import { Parent, type ParentLocale } from '../../models/Parent';
import { ParentLink } from '../../models/ParentLink';
import { Student } from '../../models/Student';
import type { AuthUser } from '../../types/express';
import { VisibleCache } from '../parent-notify/parent-notify.recipients';

export interface AudienceInput {
  type: 'school' | 'classes' | 'students';
  classIds: string[];
  studentIds: string[];
}

export interface AnnounceScope {
  /** true: butun maktab/sinflar/o'quvchilar (`parents.announce`, superadmin). false: faqat o'z sinflari (rahbar) */
  full: boolean;
}

/** Ruxsat doirasi. Hech biri bo'lmasa 403 */
export function announceScope(actor: AuthUser): AnnounceScope {
  if (actor.role === 'superadmin') return { full: true };
  if (actor.role === 'school_admin' && actor.permissions.includes('parents.announce')) {
    return { full: true };
  }
  if (actor.role === 'teacher' && actor.permissions.includes('parents.announce.class')) {
    return { full: false };
  }
  throw AppError.forbidden();
}

const uniq = (ids: string[]) => [...new Set(ids.map((s) => s.toLowerCase()))];

/**
 * Auditoriya tekshiruvi. Admin: boshqa maktab sinfi/o'quvchisi 404. Sinf rahbari: faqat o'zi rahbar bo'lgan
 * (arxivlanmagan) sinflar; boshqasi (hamda butun maktab) 403, mavjudligi oshkor qilinmaydi.
 * Normallashtirilgan (takrorsiz) auditoriyani qaytaradi.
 */
export async function validateAudience(
  schoolId: string,
  teacherId: string,
  scope: AnnounceScope,
  a: AudienceInput,
): Promise<AudienceInput> {
  const classIds = uniq(a.classIds);
  const studentIds = uniq(a.studentIds);
  if (a.type === 'school') {
    if (!scope.full) throw AppError.forbidden();
    return { type: 'school', classIds: [], studentIds: [] };
  }
  if (!scope.full) {
    const own = await ClassModel.find({ schoolId, homeroomTeacherId: teacherId, isArchived: false })
      .select('_id')
      .lean();
    const ownSet = new Set(own.map((c) => String(c._id)));
    if (a.type === 'classes') {
      if (!classIds.every((id) => ownSet.has(id))) throw AppError.forbidden();
    } else {
      const n = await Student.countDocuments({
        _id: { $in: studentIds },
        schoolId,
        isDeleted: false,
        classId: { $in: [...ownSet] },
      });
      if (n !== studentIds.length) throw AppError.forbidden();
    }
  } else if (a.type === 'classes') {
    const n = await ClassModel.countDocuments({ _id: { $in: classIds }, schoolId });
    if (n !== classIds.length) throw AppError.notFound('Sinf topilmadi');
  } else {
    const n = await Student.countDocuments({
      _id: { $in: studentIds },
      schoolId,
      isDeleted: false,
    });
    if (n !== studentIds.length) throw AppError.notFound("O'quvchi topilmadi");
  }
  return a.type === 'classes'
    ? { type: 'classes', classIds, studentIds: [] }
    : { type: 'students', classIds: [], studentIds };
}

/** Auditoriyadagi FAOL o'quvchilar (maktab doirasida) */
export async function audienceStudentIds(
  schoolId: string,
  a: { type: string; classIds: unknown[]; studentIds: unknown[] },
): Promise<string[]> {
  const filter: Record<string, unknown> = { schoolId, status: 'active', isDeleted: false };
  if (a.type === 'classes') filter.classId = { $in: a.classIds };
  else if (a.type === 'students') filter._id = { $in: a.studentIds };
  const rows = await Student.find(filter).select('_id').lean();
  return rows.map((r) => String(r._id));
}

export interface AnnouncementRecipient {
  parentId: string;
  /** Ko'rinadigan (yagona qoida) va auditoriyadagi linklar */
  linkIds: string[];
  locale: ParentLocale;
  /** Telegram ulangan (chatId bor) */
  hasChat: boolean;
  /** Telegramga yuborilishi kerak (chat bor VA sozlama ruxsat beradi yoki muhim e'lon) */
  tgWanted: boolean;
}

/**
 * Qabul qiluvchilar: faol linklar + faol ota-ona; har ota-ona uchun `VisibleCache` (yagona ko'rinish qoidasi:
 * maktab yoqilgan/faol, o'quvchi faol) — ko'rinmaydigan link o'tkaziladi. Telegramsiz ota-ona ham receipt oladi
 * (ilovada ko'radi). Oddiy e'lon: `Parent.notifyPrefs.announcements` yoki barcha farzand linklarida
 * `notify.announcements` o'chirilgan bo'lsa Telegramga ketmaydi; MUHIM e'lon sozlamani hisobga olmaydi.
 */
export async function resolveRecipients(
  schoolId: string,
  a: { type: string; classIds: unknown[]; studentIds: unknown[] },
  importance: 'normal' | 'important',
  cache: VisibleCache = new VisibleCache(),
): Promise<AnnouncementRecipient[]> {
  const studentIds = await audienceStudentIds(schoolId, a);
  if (!studentIds.length) return [];
  const links = await ParentLink.find({
    schoolId,
    studentId: { $in: studentIds.map((s) => new Types.ObjectId(s)) },
    status: 'active',
  })
    .select('parentId notify')
    .lean();
  if (!links.length) return [];
  const byParent = new Map<string, typeof links>();
  for (const l of links) {
    const k = String(l.parentId);
    byParent.set(k, [...(byParent.get(k) ?? []), l]);
  }
  const parents = await Parent.find({ _id: { $in: [...byParent.keys()] }, isActive: true })
    .select('locale notifyPrefs +telegram.chatId')
    .lean();
  const out: AnnouncementRecipient[] = [];
  const CONC = 20;
  for (let i = 0; i < parents.length; i += CONC) {
    const part = await Promise.all(
      parents.slice(i, i + CONC).map(async (p): Promise<AnnouncementRecipient | null> => {
        const pid = String(p._id);
        const mine = byParent.get(pid) ?? [];
        const visible = new Set((await cache.kids(pid)).map((k) => k.linkId));
        const seen = mine.filter((l) => visible.has(String(l._id)));
        if (!seen.length) return null;
        const hasChat = typeof p.telegram?.chatId === 'number';
        const prefOn =
          p.notifyPrefs?.announcements !== false &&
          seen.some((l) => l.notify?.announcements !== false);
        return {
          parentId: pid,
          linkIds: seen.map((l) => String(l._id)),
          locale: p.locale ?? 'uz-Latn',
          hasChat,
          tgWanted: hasChat && (importance === 'important' || prefOn),
        };
      }),
    );
    for (const r of part) if (r) out.push(r);
  }
  return out;
}
