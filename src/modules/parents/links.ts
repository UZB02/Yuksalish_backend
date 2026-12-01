import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { ParentLink, type ParentLinkDoc, type ParentRelation } from '../../models/ParentLink';
import { auditService } from '../audit/audit.service';
import { invalidInviteError, type InviteContext } from './invites';

/**
 * Taklif kodi bilan bog'lashdan OLDIN tekshiruv (kod hali iste'mol qilinmagan).
 * - `blocked` link: qayta taklif bilan ham ochilmaydi (faqat admin ochadi) -> kod yaroqsiz kabi xato
 * - `active` link: 409 (kod saqlanib qoladi)
 * Mavjud `pending` link qaytariladi (kod bilan faollashtiriladi).
 */
export async function precheckInviteLink(
  parentId: Types.ObjectId,
  studentId: Types.ObjectId,
  opts: { allowActive?: boolean } = {},
): Promise<ParentLinkDoc | null> {
  const existing = await ParentLink.findOne({ parentId, studentId });
  if (!existing) return null;
  if (existing.status === 'blocked') throw invalidInviteError();
  if (existing.status === 'active' && !opts.allowActive) {
    throw AppError.conflict("Bu farzand allaqachon qo'shilgan");
  }
  return existing;
}

/** Kod iste'mol qilingandan KEYIN linkni yaratadi yoki `pending` ni faollashtiradi */
export async function applyInviteLink(opts: {
  parentId: Types.ObjectId;
  ctx: InviteContext;
  relation: ParentRelation;
  existing: ParentLinkDoc | null;
  ip?: string;
}): Promise<ParentLinkDoc> {
  const { parentId, ctx, existing } = opts;
  const { invite, student } = ctx;
  const relation = invite.relation ?? opts.relation;
  const now = new Date();

  let link: ParentLinkDoc;
  if (existing?.status === 'active') {
    // Admin allaqachon bog'lagan (parolsiz hisobni faollashtirish): bog'lanish o'zgarmaydi
    link = existing;
  } else if (existing) {
    existing.status = 'active';
    existing.relation = relation;
    existing.confirmedBy = invite.createdBy;
    existing.confirmedAt = now;
    await existing.save();
    link = existing;
  } else {
    link = await ParentLink.create({
      parentId,
      studentId: student._id,
      schoolId: student.schoolId,
      relation,
      status: 'active',
      source: 'invite_code',
      createdBy: invite.createdBy,
      confirmedBy: invite.createdBy,
      confirmedAt: now,
    });
  }

  const base = { actorType: 'parent' as const, actorId: String(parentId), ip: opts.ip };
  await auditService.log({
    ...base,
    schoolId: String(student.schoolId),
    action: 'parent.invite.use',
    entity: 'parent_invite',
    entityId: String(invite._id),
    after: { studentId: String(student._id) },
  });
  if (existing?.status !== 'active') {
    await auditService.log({
      ...base,
      schoolId: String(student.schoolId),
      action: existing ? 'parent.link.confirm' : 'parent.link.create',
      entity: 'parent_link',
      entityId: link.id,
      after: {
        parentId: String(parentId),
        studentId: String(student._id),
        relation,
        status: 'active',
        source: 'invite_code',
      },
    });
  }
  return link;
}
