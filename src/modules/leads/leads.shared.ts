import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { Lead, LEAD_OPEN_STAGES, type ILead, type LeadDoc } from '../../models/Lead';
import { LeadTask } from '../../models/LeadTask';
import type { LeadsSettings } from '../settings/leads.settings';
import { Student } from '../../models/Student';
import { User } from '../../models/User';
import { AcademicYear } from '../../models/AcademicYear';
import { escapeRegex, isId } from '../../utils/helpers';
import { fmtDate } from '../../utils/dates';
import { maskPhoneValue, normalizeUzPhone, parseUzPhone } from '../../utils/phone';
import { AdmissionEvent } from '../../models/AdmissionEvent';
import { AdmissionEventRegistration } from '../../models/AdmissionEventRegistration';
import type { LeadCtx } from './leads.gate';

/** Bitta lidni topadi (maktab + o'chirilmagan + ownerScope). Topilmasa 404 (boshqa maktab ham 404) */
export async function findLead(lc: LeadCtx, id: string): Promise<LeadDoc> {
  const filter: Record<string, unknown> = { _id: id, schoolId: lc.schoolId, isDeleted: false };
  if (lc.ownOnly) filter.ownerId = lc.ownOnly;
  const lead = isId(id) ? await Lead.findOne(filter) : null;
  if (!lead) throw AppError.notFound('Lid topilmadi');
  return lead;
}

/** Tozalangan (PII o'chirilgan) lidda amal bajarib bo'lmaydi: 409 */
export function assertNotPurged(lead: { piiPurgedAt?: Date | null }) {
  if (lead.piiPurgedAt) throw AppError.conflict("Ma'lumot tozalangan");
}

/** Ro'yxat/doska filtri uchun asos: maktab + o'chirilmagan + ownerScope */
export function baseFilter(lc: LeadCtx): Record<string, unknown> {
  return {
    schoolId: new Types.ObjectId(lc.schoolId),
    isDeleted: false,
    ...(lc.ownOnly ? { ownerId: new Types.ObjectId(lc.ownOnly) } : {}),
  };
}

/** Telefonni normallashtiradi yoki 400 */
export function requirePhone(raw: string, path: string): string {
  const p = parseUzPhone(raw);
  if (p.phone) return p.phone;
  const msg: Record<string, string> = {
    foreign: "Faqat O'zbekiston telefon raqami qabul qilinadi",
    multiple: 'Bitta maydonga bitta raqam yozing',
    invalid: "Telefon raqami noto'g'ri (masalan: +998 90 123 45 67)",
    empty: 'Telefon majburiy',
  };
  const message = msg[p.issue ?? 'invalid'] ?? msg.invalid!;
  throw AppError.validation(message, [{ path, message }]);
}

/** Mas'ul/ijrochi: shu maktabning faol school_admin yoki faol superadmin */
export async function assertStaffUser(schoolId: string, userId: string, path: string) {
  const u = isId(userId)
    ? await User.findOne({
        _id: userId,
        isActive: true,
        $or: [{ role: 'school_admin', schoolId }, { role: 'superadmin' }],
      })
        .select('fullName')
        .lean()
    : null;
  if (!u) {
    const message = 'Foydalanuvchi topilmadi yoki faol maktab administratori emas';
    throw AppError.validation(message, [{ path, message }]);
  }
  return u;
}

export async function assertYear(schoolId: string, yearId: string) {
  if (!isId(yearId) || !(await AcademicYear.exists({ _id: yearId, schoolId }))) {
    const message = "O'quv yili topilmadi";
    throw AppError.validation(message, [{ path: 'targetAcademicYearId', message }]);
  }
}

const tokens = (key: string) => key.split(/\s+/).filter(Boolean);

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

/** O'xshash ism: bir xil, so'z tartibi boshqa, bir ism ikkinchisining to'plami yoki kichik yozuv farqi */
export function similarNames(aKey: string, bKey: string): boolean {
  if (!aKey || !bKey) return false;
  if (aKey === bKey) return true;
  const ta = tokens(aKey);
  const tb = tokens(bKey);
  const [small, big] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  if (small.length >= 2 && small.every((t) => big.includes(t))) return true;
  if (
    ta.length === tb.length &&
    ta.every((t, i) => editDistance(t, tb[i]!) <= (t.length > 5 ? 2 : 1))
  ) {
    return true;
  }
  return (
    editDistance(aKey, bKey) <= Math.max(1, Math.floor(Math.min(aKey.length, bKey.length) * 0.15))
  );
}

/** Shu maktabda shu telefonli (phone yoki phone2) ochiq lidlar */
export async function openLeadsByPhone(schoolId: string, phone: string, excludeId?: string) {
  return Lead.find({
    schoolId,
    isDeleted: false,
    stage: { $in: LEAD_OPEN_STAGES },
    piiPurgedAt: null,
    $or: [{ phone }, { phone2: phone }],
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  })
    .sort({ createdAt: -1 })
    .limit(20);
}

/** Telefon mavjud o'quvchi ota-onasi (`Student.parentPhone`) bilan mos keladimi: o'quvchilar soni */
export async function existingFamilyCount(schoolId: string, phone: string): Promise<number> {
  const digits = phone.replace(/\D/g, '').slice(-9);
  if (digits.length < 9) return 0;
  // parentPhone erkin matn ("90 123-45-67"): raqamlar orasida ixtiyoriy ajratgich bilan oldindan filtrlaymiz
  const rx = digits.split('').map(escapeRegex).join('[^0-9]*');
  const students = await Student.find({
    schoolId,
    isDeleted: false,
    parentPhone: { $regex: rx },
  })
    .select('parentPhone')
    .limit(50)
    .lean();
  return students.filter((s) => normalizeUzPhone(s.parentPhone) === phone).length;
}

/** Lidning eng yaqin ochiq vazifasidan nextActionAt/nextActionNote ni qayta hisoblaydi */
export async function recomputeNextAction(schoolId: string, leadId: string | Types.ObjectId) {
  const t = await LeadTask.findOne({ schoolId, leadId, status: 'open' })
    .sort({ dueAt: 1 })
    .select('dueAt note type')
    .lean();
  await Lead.updateOne(
    { _id: leadId, schoolId },
    {
      $set: {
        nextActionAt: t?.dueAt ?? null,
        nextActionNote: t ? t.note || TASK_LABEL[t.type] || '' : '',
      },
    },
    { timestamps: false },
  );
}

const TASK_LABEL: Record<string, string> = {
  call: "Qo'ng'iroq",
  meeting: 'Uchrashuv',
  trial: 'Sinov darsi',
  test: 'Test',
  documents: 'Hujjatlar',
  other: 'Vazifa',
};

export async function userNames(ids: (Types.ObjectId | string | null | undefined)[]) {
  const list = [...new Set(ids.filter(Boolean).map(String))];
  if (!list.length) return new Map<string, string>();
  const users = await User.find({ _id: { $in: list } })
    .select('fullName')
    .lean();
  return new Map(users.map((u) => [String(u._id), u.fullName]));
}

const idStr = (v: Types.ObjectId | null | undefined) => (v ? String(v) : null);

/** Ro'yxat/doska: telefon maskalangan, tafsilotsiz */
export type LeadLike = ILead & { _id: Types.ObjectId };

export function toLeadListDto(l: LeadLike, names: Map<string, string>) {
  const id = String(l._id);
  const ownerId = idStr(l.ownerId);
  return {
    id,
    childFullName: l.childFullName,
    birthDate: fmtDate(l.birthDate),
    gender: l.gender ?? null,
    targetGrade: l.targetGrade ?? null,
    targetAcademicYearId: idStr(l.targetAcademicYearId),
    direction: l.direction ?? null,
    contactName: l.contactName ?? '',
    phone: maskPhoneValue(l.phone),
    phone2: l.phone2 ? maskPhoneValue(l.phone2) : null,
    relation: l.relation,
    currentSchool: l.currentSchool ?? null,
    source: l.source,
    sourceDetail: l.sourceDetail ?? null,
    createdVia: l.createdVia,
    stage: l.stage,
    stageChangedAt: l.stageChangedAt,
    lostReason: l.lostReason ?? null,
    ownerId,
    owner: ownerId ? { id: ownerId, fullName: names.get(ownerId) ?? null } : null,
    nextActionAt: l.nextActionAt ?? null,
    nextActionNote: l.nextActionNote ?? '',
    duplicateOf: idStr(l.duplicateOf),
    convertedAt: l.convertedAt ?? null,
    waitlisted: !!l.waitlist,
    piiPurgedAt: l.piiPurgedAt ?? null,
    createdAt: l.createdAt,
  };
}

/** Bitta lid: telefon to'liq */
export function toLeadDetailDto(
  l: LeadLike,
  names: Map<string, string>,
  extra: {
    existingFamily: boolean;
    openTasks: number;
    waitlistPosition?: number | null;
    events?: LeadEventItem[];
  },
) {
  return {
    ...toLeadListDto(l, names),
    phone: l.phone,
    phone2: l.phone2 ?? null,
    lostNote: l.lostNote ?? '',
    utm: l.utm ?? null,
    examCandidateId: idStr(l.examCandidateId),
    assessment: l.assessment ?? null,
    studentId: idStr(l.studentId),
    parentId: idStr(l.parentId),
    parentLinkId: idStr(l.parentLinkId),
    contractId: idStr(l.contractId),
    documents: (l.documents ?? []).map((d) => ({
      key: d.key,
      status: d.status,
      by: idStr(d.by),
      at: d.at ?? null,
    })),
    interview: l.interview ?? null,
    waitlist: l.waitlist
      ? { ...l.waitlist, position: extra.waitlistPosition ?? null }
      : null,
    consentAt: l.consentAt ?? null,
    createdBy: idStr(l.createdBy),
    updatedAt: l.updatedAt,
    existingFamily: extra.existingFamily,
    openTasks: extra.openTasks,
    events: extra.events ?? [],
  };
}

/** Audit uchun: PII siz (telefon maskalangan, tug'ilgan sana yo'q) */
export const leadSnapshot = (l: LeadLike) => ({
  childFullName: l.childFullName,
  phone: maskPhoneValue(l.phone),
  targetGrade: l.targetGrade ?? null,
  targetAcademicYearId: idStr(l.targetAcademicYearId),
  source: l.source,
  stage: l.stage,
  lostReason: l.lostReason ?? null,
  ownerId: idStr(l.ownerId),
  duplicateOf: idStr(l.duplicateOf),
  isDeleted: l.isDeleted,
});

/** Kartalar uchun hujjatlar xulosasi: olingan / jami (kerak emas deb belgilanganlar jamidan chiqariladi) */
export function documentsSummary(
  l: { documents?: ILead['documents'] },
  settings: LeadsSettings,
): { received: number; total: number } {
  const docs = l.documents ?? [];
  const notNeeded = new Set(docs.filter((d) => d.status === 'not_needed').map((d) => d.key));
  const keys = new Set(settings.documents.map((d) => d.key));
  return {
    received: docs.filter((d) => d.status === 'received' && keys.has(d.key)).length,
    total: settings.documents.filter((d) => !notNeeded.has(d.key)).length,
  };
}

/** Navbat o'rni (1 dan): shu sinf+yil, ochiq lidlar, addedAt bo'yicha (teng bo'lsa _id) */
export async function waitlistPosition(schoolId: string, l: LeadDoc): Promise<number | null> {
  const w = l.waitlist;
  if (!w || !LEAD_OPEN_STAGES.includes(l.stage as (typeof LEAD_OPEN_STAGES)[number])) return null;
  const ahead = await Lead.countDocuments({
    schoolId,
    isDeleted: false,
    stage: { $in: LEAD_OPEN_STAGES },
    'waitlist.grade': w.grade,
    'waitlist.academicYearId': w.academicYearId ?? null,
    $or: [{ 'waitlist.addedAt': { $lt: w.addedAt } }, { 'waitlist.addedAt': w.addedAt, _id: { $lt: l._id } }],
  });
  return ahead + 1;
}

export interface LeadEventItem {
  registrationId: string;
  eventId: string;
  title: string;
  type: string;
  startsAt: Date;
  place: string;
  slotAt: Date | null;
  status: string;
  eventStatus: string;
}

/** Lid tafsilotidagi `events[]`: yaqin va o'tgan yozilishlar (so'nggi 50) */
export async function leadEventsOf(schoolId: string, leadId: Types.ObjectId): Promise<LeadEventItem[]> {
  const regs = await AdmissionEventRegistration.find({ schoolId, leadId }).limit(100).lean();
  if (!regs.length) return [];
  const evs = await AdmissionEvent.find({
    schoolId,
    _id: { $in: regs.map((r) => r.eventId) },
  })
    .select('title type startsAt place status')
    .lean();
  const evOf = new Map(evs.map((e) => [String(e._id), e]));
  return regs
    .filter((r) => evOf.has(String(r.eventId)))
    .map((r) => {
      const e = evOf.get(String(r.eventId))!;
      return {
        registrationId: String(r._id),
        eventId: String(e._id),
        title: e.title,
        type: e.type,
        startsAt: e.startsAt,
        place: e.place,
        slotAt: r.slotAt ?? null,
        status: r.status,
        eventStatus: e.status,
      };
    })
    .sort((a, b) => b.startsAt.getTime() - a.startsAt.getTime())
    .slice(0, 50);
}

/** Bitta lid tafsiloti (GET, PATCH va qadam javoblari uchun yagona shakl) */
export async function leadDetail(lc: LeadCtx, lead: LeadDoc) {
  const [names, family, openTasks, position, events] = await Promise.all([
    userNames([lead.ownerId, lead.createdBy]),
    existingFamilyCount(lc.schoolId, lead.phone),
    LeadTask.countDocuments({ schoolId: lc.schoolId, leadId: lead._id, status: 'open' }),
    waitlistPosition(lc.schoolId, lead),
    leadEventsOf(lc.schoolId, lead._id),
  ]);
  return toLeadDetailDto(lead, names, {
    existingFamily: family > 0,
    openTasks,
    waitlistPosition: position,
    events,
  });
}
