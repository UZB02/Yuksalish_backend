import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import type { Ctx } from '../../core/context';
import { buildMeta, skipOf } from '../../core/pagination';
import { ClassModel } from '../../models/Class';
import { Parent } from '../../models/Parent';
import { ParentAnnouncement, type ParentAnnouncementDoc } from '../../models/ParentAnnouncement';
import { ParentAnnouncementReceipt } from '../../models/ParentAnnouncementReceipt';
import { ParentLink } from '../../models/ParentLink';
import { School } from '../../models/School';
import { Student } from '../../models/Student';
import { User } from '../../models/User';
import { clock, todayTashkent } from '../../utils/clock';
import { isId } from '../../utils/helpers';
import { auditService } from '../audit/audit.service';
import { settingsService } from '../settings/settings.service';
import { tashkentAt } from '../telegram/telegram.parent-quiet';
import {
  announceScope,
  resolveRecipients,
  validateAudience,
  type AnnounceScope,
} from './announcements.audience';
import type { CreateBody } from './announcements.schema';
import {
  bindImages,
  readyImagesByAnnouncement,
  scheduleWithdrawnImages,
  unbindImages,
  type ImageRef,
} from './announcements.images.service';
import { announcementStats } from './announcements.stats';
import { cancelAnnouncementDelivery, kickAnnouncements } from './announcements.worker';

/** Maktab bo'yicha kuniga (Toshkent sanasi) ko'pi bilan shuncha e'lon (qaytarib olinganlari ham sanaladi) */
export const MAX_ANNOUNCEMENTS_PER_DAY = 10;

const NOT_FOUND = () => AppError.notFound("E'lon topilmadi");

function ownFilter(ctx: Ctx, scope: AnnounceScope) {
  return scope.full ? {} : { authorId: ctx.actor.id };
}

async function toDto(
  a: ParentAnnouncementDoc,
  stats: Map<string, unknown>,
  names: Map<string, string>,
  images: Map<string, ImageRef[]>,
) {
  const id = a.id as string;
  return {
    id,
    title: a.title,
    body: a.body,
    importance: a.importance,
    status: a.status,
    audience: {
      type: a.audience.type,
      classes:
        a.audience.type === 'classes'
          ? a.audience.classIds.map((c) => ({ id: String(c), name: names.get(String(c)) ?? null }))
          : [],
      studentCount: a.audience.type === 'students' ? a.audience.studentIds.length : null,
    },
    authorRole: a.authorRole,
    authorName: names.get(`u:${String(a.authorId)}`) ?? null,
    expiresAt: a.expiresAt,
    withdrawnAt: a.withdrawnAt,
    createdAt: a.createdAt,
    stats: stats.get(id),
    images: images.get(id) ?? [],
  };
}

async function present(schoolId: string, list: ParentAnnouncementDoc[]) {
  const stats = await announcementStats(
    schoolId,
    list.map((a) => a.id as string),
  );
  const classIds = [...new Set(list.flatMap((a) => a.audience.classIds.map(String)))];
  const userIds = [...new Set(list.map((a) => String(a.authorId)))];
  const [classes, users, images] = await Promise.all([
    classIds.length
      ? ClassModel.find({ _id: { $in: classIds }, schoolId })
          .select('name')
          .lean()
      : [],
    User.find({ _id: { $in: userIds } })
      .select('fullName')
      .lean(),
    readyImagesByAnnouncement(list.map((a) => a.id as string)),
  ]);
  const names = new Map<string, string>([
    ...classes.map((c) => [String(c._id), c.name] as [string, string]),
    ...users.map((u) => [`u:${String(u._id)}`, u.fullName] as [string, string]),
  ]);
  return Promise.all(list.map((a) => toDto(a, stats, names, images)));
}

async function requireEnabled(schoolId: string) {
  if (!(await settingsService.getEffectiveParents(schoolId)).enabled) {
    throw AppError.validation(
      "Ota-onalar kabineti bu maktabda yoqilmagan: e'lon yuborib bo'lmaydi",
    );
  }
}

async function load(ctx: Ctx, schoolId: string, id: string, scope: AnnounceScope) {
  if (!isId(id)) throw NOT_FOUND();
  const a = await ParentAnnouncement.findOne({ _id: id, schoolId, ...ownFilter(ctx, scope) });
  if (!a) throw NOT_FOUND();
  return a;
}

export const announcementsService = {
  async create(ctx: Ctx, schoolId: string, body: CreateBody) {
    const scope = announceScope(ctx.actor);
    await requireEnabled(schoolId);
    const audience = await validateAudience(schoolId, ctx.actor.id, scope, {
      type: body.audience.type,
      classIds: body.audience.type === 'classes' ? body.audience.classIds : [],
      studentIds: body.audience.type === 'students' ? body.audience.studentIds : [],
    });
    if (body.preview) {
      const rec = await resolveRecipients(schoolId, audience, body.importance);
      const withTelegram = rec.filter((r) => r.tgWanted).length;
      // Telegram ko'rinishi uchun maktab nomi (sinf rahbari /schools/:id ni o'qiy olmaydi)
      const school = await School.findById(schoolId).select('name').lean();
      return {
        preview: true as const,
        data: {
          recipients: rec.length,
          withTelegram,
          withoutTelegram: rec.length - withTelegram,
          schoolName: school?.name ?? null,
        },
      };
    }
    const now = clock.now();
    if (body.expiresAt && body.expiresAt.getTime() <= now.getTime()) {
      throw AppError.validation("Amal qilish muddati kelajakda bo'lishi kerak", [
        { path: 'expiresAt', message: "Muddat o'tib ketgan" },
      ]);
    }
    const dayStart = tashkentAt(todayTashkent(), 0);
    const today = await ParentAnnouncement.countDocuments({
      schoolId,
      createdAt: { $gte: dayStart },
    });
    if (today >= MAX_ANNOUNCEMENTS_PER_DAY) {
      throw AppError.rateLimited(
        `Bir kunda ko'pi bilan ${MAX_ANNOUNCEMENTS_PER_DAY} ta e'lon yuborish mumkin`,
      );
    }
    // Rasmlar e'londan OLDIN atomik bog'lanadi (parallel ikki e'lon bir rasmni ololmaydi); e'lon yaratilmasa qaytariladi
    const announcementId = new Types.ObjectId();
    const imageIds = body.imageIds ?? [];
    await bindImages(schoolId, ctx.actor.id, announcementId, imageIds, now);
    let doc: ParentAnnouncementDoc;
    try {
      doc = await ParentAnnouncement.create({
        _id: announcementId,
        schoolId,
        authorId: ctx.actor.id,
        authorRole: ctx.actor.role,
        audience,
        title: body.title,
        body: body.body,
        importance: body.importance,
        expiresAt: body.expiresAt ?? null,
        status: 'sending',
        // Kunlik limit Toshkent kuni bo'yicha: vaqt manbai yagona (clock)
        createdAt: now,
      });
    } catch (e) {
      await unbindImages(announcementId);
      throw e;
    }
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'parent_announcement.create',
      entity: 'parent_announcement',
      entityId: doc.id as string,
      after: {
        title: doc.title,
        importance: doc.importance,
        audience: audience.type,
        classCount: audience.classIds.length,
        studentCount: audience.studentIds.length,
        expiresAt: doc.expiresAt,
        imageCount: imageIds.length,
      },
      ip: ctx.ip,
    });
    kickAnnouncements();
    return { preview: false as const, data: (await present(schoolId, [doc]))[0] };
  },

  async list(ctx: Ctx, schoolId: string, q: { status?: string; page: number; limit: number }) {
    const scope = announceScope(ctx.actor);
    const filter: Record<string, unknown> = {
      schoolId,
      ...ownFilter(ctx, scope),
      ...(q.status ? { status: q.status } : {}),
    };
    const [items, total] = await Promise.all([
      ParentAnnouncement.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skipOf(q.page, q.limit))
        .limit(q.limit),
      ParentAnnouncement.countDocuments(filter),
    ]);
    return { items: await present(schoolId, items), meta: buildMeta(q.page, q.limit, total) };
  },

  async get(ctx: Ctx, schoolId: string, id: string) {
    const scope = announceScope(ctx.actor);
    const a = await load(ctx, schoolId, id, scope);
    return (await present(schoolId, [a]))[0];
  },

  /** Oluvchilar: ota-ona ismi, farzandlari (ism, sinf), Telegram holati, o'qigan/tanishgan vaqt. Telefon/chatId YO'Q */
  async recipients(
    ctx: Ctx,
    schoolId: string,
    id: string,
    q: { filter: 'all' | 'unread' | 'unacknowledged'; page: number; limit: number },
  ) {
    const scope = announceScope(ctx.actor);
    const a = await load(ctx, schoolId, id, scope);
    const filter = {
      announcementId: a._id,
      schoolId,
      ...(q.filter === 'unread' ? { readAt: null } : {}),
      ...(q.filter === 'unacknowledged' ? { ackAt: null } : {}),
    };
    const [rows, total] = await Promise.all([
      ParentAnnouncementReceipt.find(filter)
        .sort({ _id: 1 })
        .skip(skipOf(q.page, q.limit))
        .limit(q.limit)
        .lean(),
      ParentAnnouncementReceipt.countDocuments(filter),
    ]);
    const parents = await Parent.find({ _id: { $in: rows.map((r) => r.parentId) } })
      .select('fullName')
      .lean();
    const links = await ParentLink.find({
      _id: { $in: rows.flatMap((r) => r.linkIds) },
      schoolId,
    })
      .select('studentId')
      .lean();
    const students = await Student.find({ _id: { $in: links.map((l) => l.studentId) }, schoolId })
      .select('fullName classId')
      .lean();
    const classes = await ClassModel.find({
      _id: { $in: students.map((s) => s.classId) },
      schoolId,
    })
      .select('name')
      .lean();
    const parentName = new Map(parents.map((p) => [String(p._id), p.fullName]));
    const className = new Map(classes.map((c) => [String(c._id), c.name]));
    const studentByLink = new Map(
      links.map((l) => [
        String(l._id),
        students.find((s) => String(s._id) === String(l.studentId)),
      ]),
    );
    const items = rows.map((r) => ({
      parentName: parentName.get(String(r.parentId)) ?? null,
      children: r.linkIds.flatMap((lid) => {
        const s = studentByLink.get(String(lid));
        return s
          ? [{ fullName: s.fullName, className: className.get(String(s.classId)) ?? null }]
          : [];
      }),
      tg: r.tg,
      readAt: r.readAt,
      ackAt: r.ackAt,
    }));
    return { items, meta: buildMeta(q.page, q.limit, total) };
  },

  async withdraw(ctx: Ctx, schoolId: string, id: string) {
    const scope = announceScope(ctx.actor);
    const a = await load(ctx, schoolId, id, scope);
    const res = await ParentAnnouncement.updateOne(
      { _id: a._id, schoolId, status: { $in: ['sending', 'sent'] } },
      { $set: { status: 'withdrawn', withdrawnAt: clock.now(), withdrawnBy: ctx.actor.id } },
    );
    if (!res.modifiedCount) throw AppError.conflict("E'lon allaqachon qaytarib olingan");
    await cancelAnnouncementDelivery(a.id as string);
    await scheduleWithdrawnImages(a._id);
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'parent_announcement.withdraw',
      entity: 'parent_announcement',
      entityId: a.id as string,
      before: { status: a.status },
      after: { status: 'withdrawn' },
      ip: ctx.ip,
    });
    const fresh = await ParentAnnouncement.findById(a._id);
    return (await present(schoolId, [fresh as ParentAnnouncementDoc]))[0];
  },
};
