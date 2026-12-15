import type { Ctx } from '../../core/context';
import { AppError } from '../../core/errors';
import { buildMeta, skipOf } from '../../core/pagination';
import { ClassModel } from '../../models/Class';
import { Parent } from '../../models/Parent';
import { ParentInvite } from '../../models/ParentInvite';
import {
  ParentLink,
  type ParentLinkDoc,
  type ParentLinkSource,
  type ParentLinkStatus,
  type ParentRelation,
} from '../../models/ParentLink';
import { Student, type StudentDoc } from '../../models/Student';
import { User } from '../../models/User';
import { isDuplicateKeyError, uniq } from '../../utils/helpers';
import { auditService } from '../audit/audit.service';
import { createInvites, formatInviteCode } from './invites';

/** Maktab kesimi: boshqa maktab hujjati HAR DOIM 404 (mavjudligi oshkor bo'lmaydi) */
async function studentOf(schoolId: string, studentId: string): Promise<StudentDoc> {
  const s = await Student.findOne({ _id: studentId, schoolId, isDeleted: false });
  if (!s) throw AppError.notFound("O'quvchi topilmadi");
  return s;
}

async function linkOf(schoolId: string, linkId: string): Promise<ParentLinkDoc> {
  const l = await ParentLink.findOne({ _id: linkId, schoolId });
  if (!l) throw AppError.notFound("Bog'lanish topilmadi");
  return l;
}

/** Admin javobi: ota-ona telefoni TO'LIQ (admin uni allaqachon biladi). passwordHash, chatId yo'q */
async function toLinkDtos(links: ParentLinkDoc[]) {
  const parentIds = uniq(links.map((l) => String(l.parentId)));
  const adminIds = uniq(links.map((l) => (l.createdBy ? String(l.createdBy) : '')).filter(Boolean));
  const [parents, admins] = await Promise.all([
    Parent.find({ _id: { $in: parentIds } })
      .select('fullName phone isActive activatedAt lastLoginAt phoneVerifiedAt telegram.linkedAt')
      .lean(),
    User.find({ _id: { $in: adminIds } })
      .select('fullName')
      .lean(),
  ]);
  const pMap = new Map(parents.map((p) => [String(p._id), p]));
  const aMap = new Map(admins.map((a) => [String(a._id), a]));
  return links.map((l) => {
    const p = pMap.get(String(l.parentId));
    const a = l.createdBy ? aMap.get(String(l.createdBy)) : undefined;
    return {
      id: String(l._id),
      studentId: String(l.studentId),
      relation: l.relation,
      status: l.status,
      source: l.source,
      isPayer: l.isPayer ?? false,
      confirmedAt: l.confirmedAt ?? null,
      createdAt: l.createdAt,
      createdBy: a ? { id: String(a._id), fullName: a.fullName } : null,
      parent: p
        ? {
            id: String(p._id),
            fullName: p.fullName,
            phone: p.phone,
            isActive: p.isActive,
            activated: !!p.activatedAt,
            lastLoginAt: p.lastLoginAt ?? null,
            telegramLinked: !!p.telegram?.linkedAt,
            phoneVerifiedAt: p.phoneVerifiedAt ?? null,
          }
        : null,
    };
  });
}
const linkAudit = (l: ParentLinkDoc) => ({
  parentId: String(l.parentId),
  studentId: String(l.studentId),
  relation: l.relation,
  status: l.status,
  source: l.source,
});

export const parentsAdminService = {
  /** O'quvchining ota-onalari + amaldagi (ishlatilmagan) taklif kodi holati (kodning o'zi QAYTMAYDI) */
  async listForStudent(schoolId: string, studentId: string) {
    const student = await studentOf(schoolId, studentId);
    const links = await ParentLink.find({ schoolId, studentId }).sort({ createdAt: 1 });
    const invite = await ParentInvite.findOne({
      schoolId,
      studentId,
      usedAt: null,
      revokedAt: null,
      expiresAt: { $gt: new Date() },
    }).sort({ createdAt: -1 });
    return {
      student: { id: student.id as string, fullName: student.fullName },
      parents: await toLinkDtos(links),
      activeInvite: invite ? { createdAt: invite.createdAt, expiresAt: invite.expiresAt } : null,
    };
  },

  async add(
    ctx: Ctx,
    schoolId: string,
    studentId: string,
    input: { phone: string; fullName: string; relation: ParentRelation },
    /** Bog'lanish manbasi (standart 'admin'; qabul ustasi 'lead' beradi) */
    source: ParentLinkSource = 'admin',
  ) {
    const student = await studentOf(schoolId, studentId);
    // Mavjud Parent ismi o'zgarmaydi (4.4: birinchisi qoladi, ota-ona o'zi tahrirlaydi)
    let parent = await Parent.findOne({ phone: input.phone }).select('_id');
    if (!parent) {
      try {
        parent = await Parent.create({ phone: input.phone, fullName: input.fullName });
      } catch (e) {
        if (!isDuplicateKeyError(e)) throw e;
        parent = await Parent.findOne({ phone: input.phone }).select('_id');
      }
    }
    if (!parent) throw AppError.conflict("Ota-ona qo'shilmadi, qayta urinib ko'ring");

    if (await ParentLink.exists({ parentId: parent._id, studentId: student._id })) {
      throw AppError.conflict("Bu ota-ona shu o'quvchiga allaqachon bog'langan");
    }
    const now = new Date();
    let link: ParentLinkDoc;
    try {
      link = await ParentLink.create({
        parentId: parent._id,
        studentId: student._id,
        schoolId,
        relation: input.relation,
        status: 'active',
        source,
        createdBy: ctx.actor.id,
        confirmedBy: ctx.actor.id,
        confirmedAt: now,
      });
    } catch (e) {
      if (isDuplicateKeyError(e)) {
        throw AppError.conflict("Bu ota-ona shu o'quvchiga allaqachon bog'langan");
      }
      throw e;
    }
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'parent.link.create',
      entity: 'parent_link',
      entityId: link.id,
      after: linkAudit(link),
      ip: ctx.ip,
    });
    return (await toLinkDtos([link]))[0];
  },

  async updateLink(
    ctx: Ctx,
    schoolId: string,
    linkId: string,
    input: { relation?: ParentRelation; status?: Exclude<ParentLinkStatus, 'pending'> },
  ) {
    const link = await linkOf(schoolId, linkId);
    const before = linkAudit(link);
    const prevStatus = link.status;
    if (input.relation) link.relation = input.relation;
    if (input.status) {
      link.status = input.status;
      if (prevStatus === 'pending' && input.status === 'active') {
        link.confirmedBy = ctx.actor.id as unknown as typeof link.confirmedBy;
        link.confirmedAt = new Date();
      }
    }
    await link.save();
    const action =
      input.status === 'blocked' && prevStatus !== 'blocked'
        ? 'parent.link.block'
        : prevStatus === 'pending' && input.status === 'active'
          ? 'parent.link.confirm'
          : 'parent.link.update';
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action,
      entity: 'parent_link',
      entityId: link.id,
      before,
      after: linkAudit(link),
      ip: ctx.ip,
    });
    return (await toLinkDtos([link]))[0];
  },

  async removeLink(ctx: Ctx, schoolId: string, linkId: string) {
    const link = await linkOf(schoolId, linkId);
    await ParentLink.deleteOne({ _id: link._id, schoolId });
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'parent.link.delete',
      entity: 'parent_link',
      entityId: link.id,
      before: linkAudit(link),
      ip: ctx.ip,
    });
    return { deleted: true };
  },

  /** Maktab linklari: eng yangi birinchi; filtr status/source/classId; sahifalash */
  async listLinks(
    schoolId: string,
    q: {
      status?: ParentLinkStatus;
      source?: ParentLinkSource;
      classId?: string;
      page: number;
      limit: number;
    },
  ) {
    const filter: Record<string, unknown> = { schoolId };
    if (q.status) filter.status = q.status;
    if (q.source) filter.source = q.source;
    if (q.classId) {
      const ids = await Student.find({ schoolId, classId: q.classId, isDeleted: false })
        .select('_id')
        .lean();
      filter.studentId = { $in: ids.map((s) => s._id) };
    }
    const [links, total] = await Promise.all([
      ParentLink.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skipOf(q.page, q.limit))
        .limit(q.limit),
      ParentLink.countDocuments(filter),
    ]);
    const dtos = await toLinkDtos(links);
    const students = await Student.find({
      _id: { $in: uniq(links.map((l) => String(l.studentId))) },
      schoolId,
    })
      .select('fullName classId')
      .lean();
    const classes = await ClassModel.find({
      _id: { $in: uniq(students.map((s) => String(s.classId))) },
      schoolId,
    })
      .select('name')
      .lean();
    const cMap = new Map(classes.map((c) => [String(c._id), c.name]));
    const sMap = new Map(students.map((s) => [String(s._id), s]));
    const items = dtos.map((d) => {
      const s = sMap.get(d.studentId);
      return {
        ...d,
        student: s
          ? {
              id: String(s._id),
              fullName: s.fullName,
              classId: String(s.classId),
              className: cMap.get(String(s.classId)) ?? null,
            }
          : null,
      };
    });
    return { items, meta: buildMeta(q.page, q.limit, total) };
  },

  /** Bitta o'quvchiga taklif kodi. Eski ishlatilmagan kodlari bekor. Kod faqat shu javobda bir marta */
  async inviteStudent(
    ctx: Ctx,
    schoolId: string,
    studentId: string,
    input: { relation?: ParentRelation },
  ) {
    const student = await studentOf(schoolId, studentId);
    if (student.status !== 'active') {
      throw AppError.validation("O'quvchi faol emas", [
        { path: 'studentId', message: "Taklif kodi faqat faol o'quvchiga beriladi" },
      ]);
    }
    const [inv] = await createInvites(schoolId, [student.id], {
      relation: input.relation ?? null,
      createdBy: ctx.actor.id,
    });
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'parent.invite.create',
      entity: 'parent_invite',
      entityId: student.id,
      // Kod auditga YOZILMAYDI
      after: { studentId: student.id, expiresAt: inv.expiresAt, relation: input.relation ?? null },
      ip: ctx.ip,
    });
    return {
      studentId: student.id as string,
      fullName: student.fullName,
      code: formatInviteCode(inv.code),
      expiresAt: inv.expiresAt,
    };
  },

  /** Sinf bo'yicha ommaviy kodlar (chop etish uchun: ism + sinf + kod) */
  async inviteClass(
    ctx: Ctx,
    schoolId: string,
    classId: string,
    input: { relation?: ParentRelation; skipLinked: boolean },
  ) {
    const cls = await ClassModel.findOne({ _id: classId, schoolId });
    if (!cls) throw AppError.notFound('Sinf topilmadi');
    let students = await Student.find({
      schoolId,
      classId,
      isDeleted: false,
      status: 'active',
    })
      .select('fullName')
      .lean();
    // Tartib JS da (Mongo collation test/prod serverlarida bir xil bo'lmasligi mumkin)
    students.sort((a, b) => a.fullName.localeCompare(b.fullName));
    if (input.skipLinked && students.length) {
      const linked = await ParentLink.distinct('studentId', {
        schoolId,
        status: 'active',
        studentId: { $in: students.map((s) => s._id) },
      });
      const linkedSet = new Set(linked.map(String));
      students = students.filter((s) => !linkedSet.has(String(s._id)));
    }
    const created = await createInvites(
      schoolId,
      students.map((s) => String(s._id)),
      { relation: input.relation ?? null, createdBy: ctx.actor.id },
    );
    const byStudent = new Map(created.map((c) => [c.studentId, c]));
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'parent.invite.create',
      entity: 'class',
      entityId: classId,
      after: { count: created.length, skipLinked: input.skipLinked },
      ip: ctx.ip,
    });
    return {
      class: { id: cls.id as string, name: cls.name },
      count: created.length,
      items: students.map((s) => {
        const c = byStudent.get(String(s._id))!;
        return {
          studentId: String(s._id),
          fullName: s.fullName,
          className: cls.name,
          code: formatInviteCode(c.code),
          expiresAt: c.expiresAt,
        };
      }),
    };
  },
};
