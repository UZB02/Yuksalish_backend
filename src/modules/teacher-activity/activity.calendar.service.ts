import { Types } from 'mongoose';
import type { Ctx } from '../../core/context';
import { AppError } from '../../core/errors';
import {
  SchoolCalendarDay,
  type CalendarKind,
  type CalendarScope,
  type SchoolCalendarDayDoc,
} from '../../models/SchoolCalendarDay';
import { TeacherLeave, type TeacherLeaveDoc } from '../../models/TeacherLeave';
import { User } from '../../models/User';
import { isId } from '../../utils/helpers';
import { auditService } from '../audit/audit.service';

export interface CalendarDto {
  id: string;
  scope: CalendarScope;
  schoolId: string | null;
  from: string;
  to: string;
  kind: CalendarKind;
  title: string;
  createdBy: string | null;
  createdAt: Date;
}
export interface LeaveDto {
  id: string;
  teacherId: string;
  teacherName: string | null;
  from: string;
  to: string;
  reason: string | null;
  createdBy: string | null;
  createdAt: Date;
}

const calSnap = (d: SchoolCalendarDayDoc) => ({
  scope: d.scope,
  from: d.from,
  to: d.to,
  kind: d.kind,
  title: d.title,
});
const leaveSnap = (d: TeacherLeaveDoc) => ({
  teacherId: String(d.teacherId),
  from: d.from,
  to: d.to,
  reason: d.reason,
});

export const toCalendarDto = (d: SchoolCalendarDayDoc): CalendarDto => ({
  id: d.id as string,
  scope: d.scope,
  schoolId: d.schoolId ? String(d.schoolId) : null,
  from: d.from,
  to: d.to,
  kind: d.kind,
  title: d.title,
  createdBy: d.createdBy ? String(d.createdBy) : null,
  createdAt: d.createdAt,
});

const overlap = (q: { from?: string; to?: string }) => ({
  ...(q.to ? { from: { $lte: q.to } } : {}),
  ...(q.from ? { to: { $gte: q.from } } : {}),
});

const isSuper = (ctx: Ctx) => ctx.actor.role === 'superadmin';

export const calendarService = {
  /** Global + (agar maktab aniq bo'lsa) shu maktab yozuvlari */
  async list(schoolId: string | undefined, q: { from?: string; to?: string }) {
    const or: Record<string, unknown>[] = [{ scope: 'global' }];
    if (schoolId) or.push({ scope: 'school', schoolId: new Types.ObjectId(schoolId) });
    const docs = await SchoolCalendarDay.find({ $or: or, ...overlap(q) }).sort({ from: 1, _id: 1 });
    return docs.map(toCalendarDto);
  },

  async create(
    ctx: Ctx,
    schoolId: string | undefined,
    input: { scope: CalendarScope; from: string; to: string; kind: CalendarKind; title: string },
  ) {
    if (input.scope === 'global' && !isSuper(ctx))
      throw AppError.forbidden('Umumiy kalendarni faqat superadmin yuritadi');
    if (input.scope === 'school' && !schoolId)
      throw AppError.validation('Maktab tanlanmagan', [
        { path: 'X-School-Id', message: 'X-School-Id sarlavhasi majburiy' },
      ]);
    const doc = await SchoolCalendarDay.create({
      scope: input.scope,
      schoolId: input.scope === 'school' ? schoolId : null,
      from: input.from,
      to: input.to,
      kind: input.kind,
      title: input.title,
      createdBy: ctx.actor.id,
    });
    await auditService.log({
      userId: ctx.actor.id,
      schoolId: doc.schoolId ? String(doc.schoolId) : (schoolId ?? null),
      action: 'teacher_activity.calendar_created',
      entity: 'school_calendar_day',
      entityId: doc.id as string,
      after: calSnap(doc),
      ip: ctx.ip,
    });
    return toCalendarDto(doc);
  },

  /** Yozuvni topadi va yozish huquqini tekshiradi: global — superadmin; maktab — faqat shu maktab */
  async load(ctx: Ctx, schoolId: string | undefined, id: string) {
    const doc = isId(id) ? await SchoolCalendarDay.findById(id) : null;
    if (!doc) throw AppError.notFound('Kalendar yozuvi topilmadi');
    if (doc.scope === 'global') {
      if (!isSuper(ctx)) throw AppError.forbidden('Umumiy kalendarni faqat superadmin yuritadi');
    } else if (!schoolId || String(doc.schoolId) !== schoolId) {
      throw AppError.notFound('Kalendar yozuvi topilmadi');
    }
    return doc;
  },

  async update(
    ctx: Ctx,
    schoolId: string | undefined,
    id: string,
    patch: { from?: string; to?: string; kind?: CalendarKind; title?: string },
  ) {
    const doc = await this.load(ctx, schoolId, id);
    const before = calSnap(doc);
    if (patch.from !== undefined) doc.from = patch.from;
    if (patch.to !== undefined) doc.to = patch.to;
    if (patch.kind !== undefined) doc.kind = patch.kind;
    if (patch.title !== undefined) doc.title = patch.title;
    if (doc.from > doc.to)
      throw AppError.validation("Sana oralig'i noto'g'ri", [
        { path: 'from', message: "from <= to bo'lishi kerak" },
      ]);
    await doc.save();
    await auditService.log({
      userId: ctx.actor.id,
      schoolId: doc.schoolId ? String(doc.schoolId) : null,
      action: 'teacher_activity.calendar_updated',
      entity: 'school_calendar_day',
      entityId: doc.id as string,
      before,
      after: calSnap(doc),
      ip: ctx.ip,
    });
    return toCalendarDto(doc);
  },

  async remove(ctx: Ctx, schoolId: string | undefined, id: string) {
    const doc = await this.load(ctx, schoolId, id);
    await doc.deleteOne();
    await auditService.log({
      userId: ctx.actor.id,
      schoolId: doc.schoolId ? String(doc.schoolId) : null,
      action: 'teacher_activity.calendar_deleted',
      entity: 'school_calendar_day',
      entityId: doc.id as string,
      before: calSnap(doc),
      ip: ctx.ip,
    });
  },
};

const teacherNames = async (schoolId: string, ids: unknown[]) => {
  const users = await User.find({
    schoolId: new Types.ObjectId(schoolId),
    role: 'teacher',
    _id: { $in: ids },
  })
    .select('fullName')
    .lean();
  return new Map(users.map((u) => [String(u._id), u.fullName]));
};

export const leavesService = {
  async list(schoolId: string, q: { teacherId?: string; from?: string; to?: string }) {
    const docs = await TeacherLeave.find({
      schoolId,
      ...(q.teacherId ? { teacherId: q.teacherId } : {}),
      ...overlap(q),
    }).sort({ from: -1, _id: 1 });
    const names = await teacherNames(
      schoolId,
      docs.map((d) => d.teacherId),
    );
    return docs.map((d) => this.dto(d, names.get(String(d.teacherId)) ?? null));
  },

  dto(d: TeacherLeaveDoc, teacherName: string | null): LeaveDto {
    return {
      id: d.id as string,
      teacherId: String(d.teacherId),
      teacherName,
      from: d.from,
      to: d.to,
      reason: d.reason ?? null,
      createdBy: d.createdBy ? String(d.createdBy) : null,
      createdAt: d.createdAt,
    };
  },

  async create(
    ctx: Ctx,
    schoolId: string,
    input: { teacherId: string; from: string; to: string; reason?: string },
  ) {
    const names = await teacherNames(schoolId, [input.teacherId]);
    if (!names.has(input.teacherId)) throw AppError.notFound("O'qituvchi topilmadi");
    const doc = await TeacherLeave.create({
      schoolId,
      teacherId: input.teacherId,
      from: input.from,
      to: input.to,
      reason: input.reason || null,
      createdBy: ctx.actor.id,
    });
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'teacher_activity.leave_created',
      entity: 'teacher_leave',
      entityId: doc.id as string,
      after: leaveSnap(doc),
      ip: ctx.ip,
    });
    return this.dto(doc, names.get(input.teacherId) ?? null);
  },

  async load(schoolId: string, id: string) {
    const doc = isId(id) ? await TeacherLeave.findOne({ _id: id, schoolId }) : null;
    if (!doc) throw AppError.notFound("Ta'til yozuvi topilmadi");
    return doc;
  },

  async update(
    ctx: Ctx,
    schoolId: string,
    id: string,
    patch: { from?: string; to?: string; reason?: string | null },
  ) {
    const doc = await this.load(schoolId, id);
    const before = leaveSnap(doc);
    if (patch.from !== undefined) doc.from = patch.from;
    if (patch.to !== undefined) doc.to = patch.to;
    if (patch.reason !== undefined) doc.reason = patch.reason || null;
    if (doc.from > doc.to)
      throw AppError.validation("Sana oralig'i noto'g'ri", [
        { path: 'from', message: "from <= to bo'lishi kerak" },
      ]);
    await doc.save();
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'teacher_activity.leave_updated',
      entity: 'teacher_leave',
      entityId: doc.id as string,
      before,
      after: leaveSnap(doc),
      ip: ctx.ip,
    });
    const names = await teacherNames(schoolId, [doc.teacherId]);
    return this.dto(doc, names.get(String(doc.teacherId)) ?? null);
  },

  async remove(ctx: Ctx, schoolId: string, id: string) {
    const doc = await this.load(schoolId, id);
    await doc.deleteOne();
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'teacher_activity.leave_deleted',
      entity: 'teacher_leave',
      entityId: doc.id as string,
      before: leaveSnap(doc),
      ip: ctx.ip,
    });
  },
};
