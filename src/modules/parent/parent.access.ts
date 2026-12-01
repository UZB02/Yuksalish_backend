import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { ClassModel } from '../../models/Class';
import { ParentLink, type ParentRelation } from '../../models/ParentLink';
import { School } from '../../models/School';
import { Student, type StudentStatus } from '../../models/Student';
import { tashkentDate } from '../../utils/clock';
import { isId } from '../../utils/helpers';
import type { ParentsSettings } from '../settings/parents.settings';
import { settingsService } from '../settings/settings.service';

/**
 * Ota-onaga KO'RINADIGAN farzand (docs/OTA_ONA_REJA.md, 4.4, 5, 7). YAGONA qoida
 * (`loadVisibleChildren`) ro'yxat, son va `resolveChild` uchun:
 *  - link `active` va shu ota-onaniki;
 *  - o'quvchi o'chirilmagan, link.schoolId == student.schoolId (nomuvofiqlik: ko'rinmaydi);
 *  - maktab faol (`isActive`, `deletingAt` yo'q) va `parents.enabled`;
 *  - o'quvchi `active`; ketgan/bitirgan faqat `afterLeave: 'keep'` bo'lsa (u holda ma'lumot ketgan sanagacha).
 * Servislar FAQAT shu qaytargan obyekt bilan ishlaydi: so'rovdan studentId/schoolId qabul qilinmaydi.
 */
export interface ResolvedChild {
  linkId: string;
  relation: ParentRelation;
  studentId: string;
  schoolId: string;
  classId: string;
  fullName: string;
  className: string | null;
  schoolName: string;
  status: StudentStatus;
  hasPhoto: boolean;
  /** Ketgan/bitirgan o'quvchi uchun oxirgi ko'rinadigan kun (YYYY-MM-DD); faol o'quvchi: null (cheksiz) */
  dataUntil: string | null;
  settings: ParentsSettings;
}

const NOT_FOUND_MESSAGE = 'Farzand topilmadi';
/** Hamma holatda (begona link, bloklangan, o'chirilgan, maktab yopiq, sozlama o'chiq) BIR XIL xato */
export const childNotFound = () => AppError.notFound(NOT_FOUND_MESSAGE);

type SectionKey =
  | 'showGrades'
  | 'showAttendance'
  | 'showConduct'
  | 'showExams'
  | 'showRating'
  | 'showTimetable'
  | 'showHomeroom'
  | 'showPhoto';

/** Bo'lim maktab sozlamasida o'chiq bo'lsa 404 (farzand topilmagandagi bilan bir xil) */
export function requireSection(child: ResolvedChild, key: SectionKey): void {
  if (!child.settings[key]) throw childNotFound();
}

async function loadVisibleChildren(
  parentId: string,
  onlyLinkId?: string,
): Promise<ResolvedChild[]> {
  const links = await ParentLink.find({
    ...(onlyLinkId ? { _id: onlyLinkId } : {}),
    parentId,
    status: 'active',
  })
    .select('studentId schoolId relation')
    .sort({ createdAt: 1 })
    .lean();
  if (links.length === 0) return [];

  const schoolIds = [...new Set(links.map((l) => String(l.schoolId)))];
  const schools = await School.find({ _id: { $in: schoolIds }, isActive: true, deletingAt: null })
    .select('name')
    .lean();
  const schoolById = new Map(schools.map((s) => [String(s._id), s]));
  const settingsBySchool = new Map<string, ParentsSettings>();
  for (const s of schools) {
    const id = String(s._id);
    const settings = await settingsService.getEffectiveParents(id);
    if (settings.enabled) settingsBySchool.set(id, settings);
  }

  const students = await Student.find({
    _id: { $in: links.map((l) => l.studentId) },
    isDeleted: false,
  })
    .select('schoolId classId fullName status photoId updatedAt')
    .lean();
  const studentById = new Map(students.map((s) => [String(s._id), s]));
  const classes = await ClassModel.find({ _id: { $in: students.map((s) => s.classId) } })
    .select('name')
    .lean();
  const classNameById = new Map(classes.map((c) => [String(c._id), c.name]));

  const out: ResolvedChild[] = [];
  for (const l of links) {
    const settings = settingsBySchool.get(String(l.schoolId));
    const school = schoolById.get(String(l.schoolId));
    const st = studentById.get(String(l.studentId));
    if (!settings || !school || !st) continue;
    if (String(st.schoolId) !== String(l.schoolId)) continue;
    if (st.status !== 'active' && settings.afterLeave !== 'keep') continue;
    out.push({
      linkId: String(l._id),
      relation: l.relation,
      studentId: String(st._id),
      schoolId: String(l.schoolId),
      classId: String(st.classId),
      fullName: st.fullName,
      className: classNameById.get(String(st.classId)) ?? null,
      schoolName: school.name,
      status: st.status,
      hasPhoto: settings.showPhoto && !!st.photoId,
      // Ketgan sana alohida saqlanmaydi: holat o'zgargan paytdagi `updatedAt` (taxminiy)
      dataUntil: st.status === 'active' ? null : tashkentDate(st.updatedAt),
      settings,
    });
  }
  return out;
}

export const listVisibleChildren = (parentId: string) => loadVisibleChildren(parentId);

/** Ko'rinadigan farzandlar soni (ro'yxat bilan bir xil qoida) */
export async function countVisibleChildren(parentId: string): Promise<number> {
  return (await loadVisibleChildren(parentId)).length;
}

/**
 * Markaziy kirish nuqtasi: har `/parent/children/:linkId/*` so'rovi shu orqali o'tadi.
 * Topilmasa HAMMA holatda bir xil 404.
 */
export async function resolveChild(parentId: string, linkId: string): Promise<ResolvedChild> {
  if (!isId(linkId)) throw childNotFound();
  const [child] = await loadVisibleChildren(parentId, new Types.ObjectId(linkId).toString());
  if (!child) throw childNotFound();
  return child;
}
