import { Types } from 'mongoose';
import type { IAnnouncementStats } from '../../models/ParentAnnouncement';
import { ParentAnnouncementReceipt } from '../../models/ParentAnnouncementReceipt';

const empty = (): IAnnouncementStats => ({
  recipients: 0,
  tgQueued: 0,
  tgSent: 0,
  tgFailed: 0,
  noTelegram: 0,
  read: 0,
  acknowledged: 0,
});

const count = (cond: unknown) => ({ $sum: { $cond: [cond, 1, 0] } });

/** E'lonlar statistikasi (jonli agregatsiya, keshsiz). Receipt'i yo'q e'lon uchun nollar */
export async function announcementStats(
  schoolId: string,
  ids: string[],
): Promise<Map<string, IAnnouncementStats>> {
  const out = new Map<string, IAnnouncementStats>(ids.map((id) => [id, empty()]));
  if (!ids.length) return out;
  const rows = await ParentAnnouncementReceipt.aggregate<
    IAnnouncementStats & { _id: Types.ObjectId }
  >([
    {
      $match: {
        schoolId: new Types.ObjectId(schoolId),
        announcementId: { $in: ids.map((i) => new Types.ObjectId(i)) },
      },
    },
    {
      $group: {
        _id: '$announcementId',
        recipients: { $sum: 1 },
        tgQueued: count({ $eq: ['$tg', 'queued'] }),
        tgSent: count({ $eq: ['$tg', 'sent'] }),
        tgFailed: count({ $eq: ['$tg', 'failed'] }),
        noTelegram: count({ $eq: ['$tg', 'none'] }),
        read: count({ $ne: ['$readAt', null] }),
        acknowledged: count({ $ne: ['$ackAt', null] }),
      },
    },
  ]);
  for (const r of rows) {
    const { _id, ...stats } = r;
    out.set(String(_id), stats);
  }
  return out;
}
