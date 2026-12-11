import { Types } from 'mongoose';
import { buildMeta, skipOf } from '../../core/pagination';
import { ParentAnnouncement, type ParentAnnouncementDoc } from '../../models/ParentAnnouncement';
import {
  ParentAnnouncementReceipt,
  type IParentAnnouncementReceipt,
} from '../../models/ParentAnnouncementReceipt';
import { clock } from '../../utils/clock';
import { isId } from '../../utils/helpers';
import { childNotFound, listVisibleChildren, type ResolvedChild } from '../parent/parent.access';
import { readyImagesByAnnouncement, type ImageRef } from './announcements.images.service';
import { signedImageUrl } from './announcements.images.signed';

/**
 * Ota-ona e'lonlari. IZOLYATSIYA: har so'rovda receipt.parentId == men VA receipt.linkIds ∩ ko'rinadigan
 * farzandlar (`listVisibleChildren`, yagona qoida) bo'sh emas VA e'lon qaytarib olinmagan. Aks holda hamma
 * holatda BIR XIL 404 (`childNotFound`): begona e'lon, uzilgan link, parents.enabled o'chiq, withdrawn.
 */
type ReceiptLean = IParentAnnouncementReceipt & { _id: Types.ObjectId };

export interface VisibleAnnouncement {
  announcement: ParentAnnouncementDoc;
  receipt: ReceiptLean;
  /** Receipt'dagi, hozir ko'rinadigan farzandlar */
  kids: ResolvedChild[];
}

const expired = (a: { expiresAt: Date | null }, now: Date) =>
  !!a.expiresAt && a.expiresAt.getTime() <= now.getTime();

/** Receipt ko'rinadimi: topilmasa null (chaqiruvchi 404 qiladi) */
export async function findVisible(
  parentId: string,
  announcementId: string,
): Promise<VisibleAnnouncement | null> {
  if (!isId(announcementId)) return null;
  const receipt = await ParentAnnouncementReceipt.findOne({ announcementId, parentId }).lean();
  if (!receipt) return null;
  const visible = new Map((await listVisibleChildren(parentId)).map((k) => [k.linkId, k]));
  const kids = receipt.linkIds.flatMap((l) => visible.get(String(l)) ?? []);
  if (!kids.length) return null;
  const announcement = await ParentAnnouncement.findOne({
    _id: announcementId,
    schoolId: receipt.schoolId,
    status: { $ne: 'withdrawn' },
  });
  if (!announcement) return null;
  return { announcement, receipt: receipt as ReceiptLean, kids };
}

interface ListedRow {
  a: ParentAnnouncementDoc;
  r: ReceiptLean;
}

const excerpt = (s: string) => (s.length > 160 ? `${s.slice(0, 157)}...` : s);

function toDto(
  a: Pick<
    ParentAnnouncementDoc,
    'title' | 'body' | 'importance' | 'authorRole' | 'createdAt' | 'expiresAt' | 'audience'
  > & { _id: Types.ObjectId },
  r: Pick<ReceiptLean, 'readAt' | 'ackAt'>,
  kids: ResolvedChild[],
  now: Date,
  full: boolean,
  images: ImageRef[] = [],
  parentId = '',
) {
  const annId = String(a._id);
  const classIds = new Set((a.audience.classIds ?? []).map(String));
  return {
    id: String(a._id),
    title: a.title,
    ...(full ? { body: a.body } : { excerpt: excerpt(a.body) }),
    // Batafsilda: imzolangan URL'lar (10 daqiqa); ro'yxatda: soni va birinchi rasm eskizi
    ...(full
      ? {
          images: images.map((i) => ({
            id: i.id,
            w: i.w,
            h: i.h,
            url: signedImageUrl(parentId, annId, i.id, 'full', now),
            thumbUrl: signedImageUrl(parentId, annId, i.id, 'thumb', now),
          })),
        }
      : {
          imageCount: images.length,
          thumbUrl: images[0] ? signedImageUrl(parentId, annId, images[0].id, 'thumb', now) : null,
        }),
    importance: a.importance,
    schoolName: kids[0]?.schoolName ?? null,
    /** Kimga: butun maktab / sinf(lar) / (tanlangan) o'quvchilar; faqat shu ota-onaning farzandlari ko'rsatiladi */
    audience: {
      type: a.audience.type,
      classNames:
        a.audience.type === 'classes'
          ? [
              ...new Set(kids.filter((k) => classIds.has(k.classId)).map((k) => k.className ?? '')),
            ].filter(Boolean)
          : [],
      children: kids.map((k) => k.fullName),
    },
    author: a.authorRole === 'teacher' ? 'homeroom' : 'administration',
    createdAt: a.createdAt,
    expiresAt: a.expiresAt,
    expired: expired(a, now),
    read: !!r.readAt,
    readAt: r.readAt,
    acknowledged: !!r.ackAt,
    ackAt: r.ackAt,
  };
}

const annImages = async (v: VisibleAnnouncement) =>
  (await readyImagesByAnnouncement([String(v.announcement._id)])).get(String(v.announcement._id)) ??
  [];

export const parentAnnouncementsService = {
  async list(
    parentId: string,
    q: { filter: 'all' | 'unread' | 'important'; page: number; limit: number },
  ) {
    const now = clock.now();
    const visible = await listVisibleChildren(parentId);
    if (!visible.length) return { items: [], meta: buildMeta(q.page, q.limit, 0) };
    const byLink = new Map(visible.map((k) => [k.linkId, k]));
    const rows = await ParentAnnouncementReceipt.aggregate<ListedRow & { total?: number }>([
      {
        $match: {
          parentId: new Types.ObjectId(parentId),
          linkIds: { $in: visible.map((k) => new Types.ObjectId(k.linkId)) },
          ...(q.filter === 'unread' ? { readAt: null } : {}),
        },
      },
      {
        $lookup: {
          from: ParentAnnouncement.collection.name,
          localField: 'announcementId',
          foreignField: '_id',
          as: 'a',
        },
      },
      { $unwind: '$a' },
      {
        $match: {
          'a.status': { $ne: 'withdrawn' },
          ...(q.filter === 'important' ? { 'a.importance': 'important' } : {}),
          ...(q.filter === 'unread'
            ? { $or: [{ 'a.expiresAt': null }, { 'a.expiresAt': { $gt: now } }] }
            : {}),
        },
      },
      { $sort: { 'a.createdAt': -1, _id: -1 } },
      {
        $facet: {
          items: [{ $skip: skipOf(q.page, q.limit) }, { $limit: q.limit }],
          total: [{ $count: 'n' }],
        },
      },
    ]);
    const facet = rows[0] as unknown as {
      items: (ReceiptLean & { a: ParentAnnouncementDoc })[];
      total: { n: number }[];
    };
    const imgs = await readyImagesByAnnouncement(facet.items.map((row) => String(row.a._id)));
    const items = facet.items.map((row) => {
      const kids = row.linkIds.flatMap((l) => byLink.get(String(l)) ?? []);
      return toDto(row.a, row, kids, now, false, imgs.get(String(row.a._id)) ?? [], parentId);
    });
    return { items, meta: buildMeta(q.page, q.limit, facet.total[0]?.n ?? 0) };
  },

  /** O'qilmaganlar soni: muddati o'tganlar kirmaydi */
  async unreadCount(parentId: string): Promise<number> {
    const now = clock.now();
    const visible = await listVisibleChildren(parentId);
    if (!visible.length) return 0;
    const rows = await ParentAnnouncementReceipt.aggregate<{ n: number }>([
      {
        $match: {
          parentId: new Types.ObjectId(parentId),
          readAt: null,
          linkIds: { $in: visible.map((k) => new Types.ObjectId(k.linkId)) },
        },
      },
      {
        $lookup: {
          from: ParentAnnouncement.collection.name,
          localField: 'announcementId',
          foreignField: '_id',
          as: 'a',
        },
      },
      { $unwind: '$a' },
      {
        $match: {
          'a.status': { $ne: 'withdrawn' },
          $or: [{ 'a.expiresAt': null }, { 'a.expiresAt': { $gt: now } }],
        },
      },
      { $count: 'n' },
    ]);
    return rows[0]?.n ?? 0;
  },

  async get(parentId: string, id: string) {
    const v = await findVisible(parentId, id);
    if (!v) throw childNotFound();
    return toDto(
      v.announcement,
      v.receipt,
      v.kids,
      clock.now(),
      true,
      await annImages(v),
      parentId,
    );
  },

  /** O'qildi (idempotent: birinchi vaqt saqlanadi) */
  async markRead(parentId: string, id: string) {
    const v = await findVisible(parentId, id);
    if (!v) throw childNotFound();
    const now = clock.now();
    const res = await ParentAnnouncementReceipt.updateOne(
      { _id: v.receipt._id, readAt: null },
      { $set: { readAt: now } },
    );
    const receipt = res.modifiedCount ? { ...v.receipt, readAt: now } : v.receipt;
    return toDto(v.announcement, receipt, v.kids, now, true, await annImages(v), parentId);
  },

  /** Tanishdim (o'qilmagan bo'lsa o'qilgan ham deb belgilanadi; idempotent) */
  async acknowledge(parentId: string, id: string) {
    const v = await findVisible(parentId, id);
    if (!v) throw childNotFound();
    return toDto(
      v.announcement,
      await ackReceipt(v.receipt),
      v.kids,
      clock.now(),
      true,
      await annImages(v),
      parentId,
    );
  },
};

/** ackAt (va readAt) ni bir marta qo'yadi; joriy holatni qaytaradi */
export async function ackReceipt(receipt: ReceiptLean): Promise<ReceiptLean> {
  const now = clock.now();
  const out = { ...receipt };
  if (!receipt.ackAt) {
    const res = await ParentAnnouncementReceipt.updateOne(
      { _id: receipt._id, ackAt: null },
      { $set: { ackAt: now } },
    );
    if (res.modifiedCount) out.ackAt = now;
    else {
      const cur = await ParentAnnouncementReceipt.findById(receipt._id).lean();
      out.ackAt = cur?.ackAt ?? now;
    }
  }
  if (!receipt.readAt) {
    await ParentAnnouncementReceipt.updateOne(
      { _id: receipt._id, readAt: null },
      { $set: { readAt: now } },
    );
    out.readAt = now;
  }
  return out;
}
