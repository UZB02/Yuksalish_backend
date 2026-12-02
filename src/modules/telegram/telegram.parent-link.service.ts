import { Types } from 'mongoose';
import { logger } from '../../core/logger';
import { ClassModel } from '../../models/Class';
import { Parent, type ParentDoc } from '../../models/Parent';
import { ParentLink, type ParentLinkDoc } from '../../models/ParentLink';
import { ParentLoginToken } from '../../models/ParentLoginToken';
import { ParentRefreshToken } from '../../models/ParentRefreshToken';
import { School } from '../../models/School';
import { Student } from '../../models/Student';
import { clock } from '../../utils/clock';
import { isDuplicateKeyError } from '../../utils/helpers';
import { maskPhoneValue, parseUzPhone } from '../../utils/phone';
import { auditService } from '../audit/audit.service';
import {
  SUSPICIOUS_MIN_STUDENTS,
  SUSPICIOUS_MIN_SURNAMES,
  surnameKey,
} from '../parents/phone-report';
import { settingsService } from '../settings/settings.service';
import { escapeHtml as esc } from './telegram.format';
import { notifySchoolAdmins } from './telegram.parent-admin-notify';
import { unlinkParentChat } from './telegram.parent-outbox';
import { parentTelegramManager } from './telegram.parent-manager';

export interface PendingChild {
  fullName: string;
  className: string | null;
  schoolName: string;
}

export interface ContactLinkResult {
  ok: true;
  parentId: string;
  /** Shu ota-onaning o'z farzandlari (listVisibleChildren dan) chaqiruvchi tomonda o'qiladi */
  created: number;
  pending: PendingChild[];
  takeover: boolean;
  /** Parent shu contact bilan yangi yaratildi */
  newParent: boolean;
}
export type ContactLinkOutcome = ContactLinkResult | { ok: false; reason: 'inactive' };

/** Telefon bo'yicha `Student.parentPhone` nomzodlari uchun regex: oxirgi 9 raqam, orasida ixtiyoriy ajratuvchilar */
function phoneRegex(phone: string): RegExp {
  const digits = phone.replace(/\D/g, '').slice(-9);
  return new RegExp(digits.split('').join('\\D*'));
}

interface MatchedStudent {
  id: Types.ObjectId;
  schoolId: Types.ObjectId;
  classId: Types.ObjectId;
  fullName: string;
}

/** Faol, o'chirilmagan o'quvchilar, `parentPhone` normallashtirilgani == phone (barcha maktablarda) */
export async function findStudentsByParentPhone(phone: string): Promise<MatchedStudent[]> {
  const rows = await Student.find({
    isDeleted: false,
    status: 'active',
    parentPhone: { $regex: phoneRegex(phone) },
  })
    .select('schoolId classId fullName parentPhone')
    .lean();
  return rows
    .filter((s) => parseUzPhone(s.parentPhone).phone === phone)
    .map((s) => ({ id: s._id, schoolId: s.schoolId, classId: s.classId, fullName: s.fullName }));
}

/** P0 qoidasi (from-phone.ts bilan bir xil): bir maktabda >=5 o'quvchi yoki >=3 turli familiya */
const isSuspicious = (group: MatchedStudent[]) =>
  group.length >= 2 &&
  (group.length >= SUSPICIOUS_MIN_STUDENTS ||
    new Set(group.map((g) => surnameKey(g.fullName))).size >= SUSPICIOUS_MIN_SURNAMES);

/**
 * Takeover (qaror 6): shu raqamda parolli, lekin Telegram bilan tasdiqlanmagan hisob bo'lsa, u haqiqiy
 * egaga o'tadi. Parol allaqachon olib tashlangan; bu yerda sessiyalar bekor qilinadi va linklar qayta
 * tekshiriladi: admin / taklif kodi (va hozir parentPhone mos kelgan phone_match / import) qoladi,
 * qolgan `active` linklar `pending`ga tushadi. `blocked` / `pending` o'zgarmaydi.
 */
async function applyTakeover(parentId: Types.ObjectId, phone: string): Promise<void> {
  await ParentRefreshToken.updateMany({ parentId, revokedAt: null }, { revokedAt: new Date() });
  await ParentLoginToken.deleteMany({ parentId });
  const links = await ParentLink.find({ parentId, status: 'active' });
  if (!links.length) return;
  const students = await Student.find({ _id: { $in: links.map((l) => l.studentId) } })
    .select('parentPhone')
    .lean();
  const phoneOf = new Map(students.map((s) => [String(s._id), parseUzPhone(s.parentPhone).phone]));
  for (const l of links) {
    const keep =
      l.source === 'admin' ||
      l.source === 'invite_code' ||
      phoneOf.get(String(l.studentId)) === phone;
    if (!keep) {
      l.status = 'pending';
      l.confirmedBy = null;
      l.confirmedAt = null;
      await l.save();
    }
  }
}

/** Ota-onaning bog'langan barcha maktablari (linklar bo'yicha) */
async function schoolIdsOf(parentId: Types.ObjectId): Promise<string[]> {
  const ids = await ParentLink.distinct('schoolId', { parentId });
  return ids.map(String);
}

/**
 * Contact (egasi tasdiqlagan raqam) bilan ota-onani topadi/yaratadi, chatni ulaydi, takeover va
 * `Student.parentPhone` bo'yicha bog'lashni bajaradi. `phone` — normallashtirilgan, contact.user_id ==
 * from.id tekshiruvi CHAQIRUVCHIDA o'tgan bo'lishi shart.
 */
export async function linkParentByContact(input: {
  chatId: number;
  username: string | null;
  phone: string;
}): Promise<ContactLinkOutcome> {
  const { chatId, phone } = input;
  const now = clock.now();

  let parent: ParentDoc | null = await Parent.findOne({ phone }).select('+telegram.chatId');
  let newParent = false;
  if (!parent) {
    try {
      parent = await Parent.create({ phone, fullName: 'Ota-ona' });
      newParent = true;
    } catch (e) {
      if (!isDuplicateKeyError(e)) throw e;
      parent = await Parent.findOne({ phone }).select('+telegram.chatId');
    }
  }
  if (!parent) return { ok: false, reason: 'inactive' };
  if (!parent.isActive) return { ok: false, reason: 'inactive' };

  // Bir chat — bir Parent: chat boshqa ota-onaga ulangan bo'lsa, o'sha ulanish uziladi
  const other = await Parent.findOne({
    'telegram.chatId': chatId,
    _id: { $ne: parent._id },
  }).select('_id');
  if (other) await unlinkParentChat(other._id, { actorId: null, reason: 'chat_moved' });

  const chatSet = {
    'telegram.chatId': chatId,
    'telegram.username': input.username,
    'telegram.linkedAt': now,
  };
  // Birinchi tasdiqlash (atomik): parol olib tashlanadi, tokenVersion oshadi (eski web sessiyalar chiqadi)
  let before = await Parent.findOneAndUpdate(
    { _id: parent._id, phoneVerifiedAt: null },
    {
      $set: { ...chatSet, phoneVerifiedAt: now, failedLoginCount: 0, lockUntil: null },
      $unset: { passwordHash: '' },
      $inc: { tokenVersion: 1 },
    },
    { returnDocument: 'before' },
  ).select('+passwordHash +telegram.chatId');
  const firstVerification = before !== null;
  if (!before) {
    before = await Parent.findOneAndUpdate(
      { _id: parent._id },
      { $set: chatSet },
      { returnDocument: 'before' },
    ).select('+telegram.chatId');
  }
  const takeover = firstVerification && !!before?.passwordHash;
  const oldChat = before?.telegram?.chatId ?? null;
  if (oldChat !== null && oldChat !== chatId) {
    // Eski chat uzildi: eski Telegram hisobiga xabar (navbatsiz, chat endi bog'lanmagan)
    void parentTelegramManager
      .getClient()
      ?.sendMessage(
        oldChat,
        'Raqamingiz boshqa Telegram hisobida tasdiqlandi, shuning uchun bu chat uzildi.',
      )
      .catch(() => undefined);
  }
  if (takeover) {
    await applyTakeover(parent._id, phone);
    await auditService.log({
      actorType: 'parent',
      actorId: parent.id as string,
      action: 'parent.takeover',
      entity: 'parent',
      entityId: parent.id as string,
      after: { phone: maskPhoneValue(phone), reason: 'telegram_verified' },
    });
  }

  const { created, pending, newLinks } = await linkStudentsByPhone(parent._id, phone);

  await auditService.log({
    actorType: 'parent',
    actorId: parent.id as string,
    action: 'parent.telegram_link',
    entity: 'parent',
    entityId: parent.id as string,
    after: {
      source: 'phone_match',
      linksOpened: created,
      linksPending: pending.length,
      takeover,
      chatMoved: oldChat !== null && oldChat !== chatId,
    },
  });

  // Adminlarga xabar (hech qachon asosiy amalni to'xtatmaydi)
  try {
    await notifyAdmins(parent.id as string, phone, newLinks, takeover);
  } catch (err) {
    logger.error({ err }, 'Ota-ona ulanishi haqida adminlarga xabar yuborilmadi');
  }
  return { ok: true, parentId: parent.id as string, created, pending, takeover, newParent };
}

interface NewLink {
  link: ParentLinkDoc;
  schoolId: string;
  fullName: string;
  className: string | null;
  status: 'active' | 'pending';
}

async function linkStudentsByPhone(parentId: Types.ObjectId, phone: string) {
  const matched = await findStudentsByParentPhone(phone);
  const out = { created: 0, pending: [] as PendingChild[], newLinks: [] as NewLink[] };
  if (!matched.length) return out;

  const bySchool = new Map<string, MatchedStudent[]>();
  for (const s of matched) {
    const k = String(s.schoolId);
    bySchool.set(k, [...(bySchool.get(k) ?? []), s]);
  }
  const schools = await School.find({
    _id: { $in: [...bySchool.keys()] },
    isActive: true,
    deletingAt: null,
  })
    .select('name')
    .lean();
  const classes = await ClassModel.find({ _id: { $in: matched.map((m) => m.classId) } })
    .select('name')
    .lean();
  const classNameById = new Map(classes.map((c) => [String(c._id), c.name]));
  const now = clock.now();

  for (const school of schools) {
    const sid = String(school._id);
    const settings = await settingsService.getEffectiveParents(sid);
    if (!settings.enabled) continue;
    const group = bySchool.get(sid) ?? [];
    if (isSuspicious(group)) continue; // P0: shubhali raqam avtomatik bog'lanmaydi
    const status = settings.autoLinkByPhone ? 'active' : 'pending';
    for (const st of group) {
      const className = classNameById.get(String(st.classId)) ?? null;
      const existing = await ParentLink.findOne({ parentId, studentId: st.id });
      if (existing?.status === 'blocked') continue; // admin bloklagan: o'zgarmaydi
      if (existing) {
        if (existing.status === 'pending' && status === 'active') {
          existing.status = 'active';
          existing.confirmedAt = now;
          await existing.save();
          out.created++;
          out.newLinks.push({
            link: existing,
            schoolId: sid,
            fullName: st.fullName,
            className,
            status,
          });
        }
        continue;
      }
      try {
        const link = await ParentLink.create({
          parentId,
          studentId: st.id,
          schoolId: school._id,
          relation: 'other',
          status,
          source: 'phone_match',
          createdBy: null,
          confirmedBy: null,
          confirmedAt: status === 'active' ? now : null,
        });
        out.newLinks.push({ link, schoolId: sid, fullName: st.fullName, className, status });
        if (status === 'active') out.created++;
        else out.pending.push({ fullName: st.fullName, className, schoolName: school.name });
      } catch (e) {
        if (!isDuplicateKeyError(e)) throw e; // parallel contact: allaqachon bor
      }
    }
  }
  return out;
}

async function notifyAdmins(
  parentId: string,
  phone: string,
  newLinks: NewLink[],
  takeover: boolean,
): Promise<void> {
  const masked = esc(maskPhoneValue(phone));
  const bySchool = new Map<string, NewLink[]>();
  for (const n of newLinks) bySchool.set(n.schoolId, [...(bySchool.get(n.schoolId) ?? []), n]);
  for (const [schoolId, list] of bySchool) {
    const first = list[0] as NewLink;
    const kids = list
      .map((n) => `${esc(n.fullName)}${n.className ? ` (${esc(n.className)})` : ''}`)
      .join(', ');
    const waiting = list.some((n) => n.status === 'pending')
      ? ' Tasdiqlash kerak (ota-onalar bo‘limi).'
      : '';
    await notifySchoolAdmins(schoolId, {
      kind: 'parent_new',
      dedupeBase: `pnew:${first.link.id as string}`,
      text: `👪 Yangi ota-ona Telegram orqali ulandi: ${masked}. Farzand: ${kids}.${waiting}`,
    });
  }
  if (takeover) {
    for (const schoolId of await schoolIdsOf(new Types.ObjectId(parentId))) {
      await notifySchoolAdmins(schoolId, {
        kind: 'parent_takeover',
        dedupeBase: `ptake:${parentId}`,
        text: `⚠️ ${masked} raqami Telegram orqali tasdiqlandi: shu raqamdagi parolli hisob egasiga o‘tdi (parol o‘chirildi, sessiyalar yopildi). Ba'zi bog‘lanishlar tasdiq kutishi mumkin.`,
      });
    }
  }
}

/** Chatga ulangan, Telegram-tasdiqlangan faol ota-ona (yo'q bo'lsa null) */
export async function parentOfChat(chatId: number): Promise<ParentDoc | null> {
  return Parent.findOne({
    'telegram.chatId': chatId,
    isActive: true,
    phoneVerifiedAt: { $ne: null },
  });
}
