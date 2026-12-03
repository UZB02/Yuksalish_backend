import { BackupRecipient } from '../../models/BackupRecipient';
import { User } from '../../models/User';

/** Ulangan va hali faol superadminlar (BackupRecipient bilan) */
export async function eligibleRecipients() {
  const recs = await BackupRecipient.find({});
  if (!recs.length) return [];
  const users = await User.find({
    _id: { $in: recs.map((r) => r.userId) },
    role: 'superadmin',
    isActive: true,
  }).select('_id');
  const ok = new Set(users.map((u) => u._id.toString()));
  return recs.filter((r) => ok.has(r.userId.toString()));
}
