import type { Types } from 'mongoose';
import { Lead, LEAD_FUNNEL_STAGES, type LeadFunnelStage, type LeadStage } from '../../models/Lead';
import { LeadActivity } from '../../models/LeadActivity';

/**
 * Hosila maydonlar (L5): `Lead.maxStage` va `Lead.firstContactAt`. Hisobotlar shulardan hisoblanadi.
 * firstContactAt LeadActivity.post('save') ilgagi bilan o'rnatiladi (models/LeadActivity.ts).
 * Yozuvlar `timestamps:false` (updatedAt o'zgarmaydi), poyga-xavfsiz (faqat kerak bo'lsa yangilaydi).
 */

export const CONTACT_TYPES = ['call', 'note', 'meeting'] as const;

export const stageRank = (s: LeadStage | null | undefined): number =>
  s && s !== 'lost' ? LEAD_FUNNEL_STAGES.indexOf(s) : -1;

/** `lost` maxStage ni o'zgartirmaydi; boshqa bosqich faqat yuqoriga ko'taradi */
export async function bumpMaxStage(
  schoolId: string | Types.ObjectId,
  leadId: string | Types.ObjectId,
  stage: LeadStage,
): Promise<void> {
  const rank = stageRank(stage);
  if (rank < 0) return;
  // Shu va undan yuqori bosqichlar: yangilash kerak emas. null (eski, to'ldirilmagan lid) ham tegilmaydi:
  // uni ensureDerivedFields to'liq tarixdan hisoblaydi (aks holda eski tarix yo'qolardi)
  const skip = [...LEAD_FUNNEL_STAGES.slice(rank), null];
  await Lead.updateOne(
    { _id: leadId, schoolId, maxStage: { $nin: skip } },
    { $set: { maxStage: LEAD_FUNNEL_STAGES[rank] } },
    { timestamps: false },
  );
}

const BATCH = 500;

/**
 * Eski lidlar uchun to'ldirish (idempotent): `maxStage` bo'sh lidlar faoliyat tarixidan hisoblanadi.
 * Yangi lidlarda maxStage yaratilganda qo'yiladi, shuning uchun to'ldirilgach `exists` tekshiruvi false
 * bo'ladi va qayta ishlamaydi. Qaytadi: to'ldirilgan lidlar soni.
 */
export async function ensureDerivedFields(schoolId: string): Promise<number> {
  if (!(await Lead.exists({ schoolId, maxStage: null }))) return 0;
  let done = 0;
  for (;;) {
    const batch = await Lead.find({ schoolId, maxStage: null })
      .select('stage firstContactAt createdAt')
      .limit(BATCH)
      .lean();
    if (!batch.length) break;
    const ids = batch.map((l) => l._id);
    const acts = await LeadActivity.find({
      schoolId,
      leadId: { $in: ids },
      type: { $in: ['stage', ...CONTACT_TYPES] },
    })
      .select('leadId type fromStage toStage at')
      .lean();
    const byLead = new Map<string, typeof acts>();
    for (const a of acts) {
      const k = String(a.leadId);
      const arr = byLead.get(k);
      if (arr) arr.push(a);
      else byLead.set(k, [a]);
    }
    const ops = batch.map((l) => {
      let max = Math.max(0, stageRank(l.stage));
      let first: Date | null = null;
      for (const a of byLead.get(String(l._id)) ?? []) {
        if (a.type === 'stage') {
          max = Math.max(max, stageRank(a.toStage), stageRank(a.fromStage));
        } else if (!first || a.at < first) {
          first = a.at;
        }
      }
      const set: Record<string, unknown> = { maxStage: LEAD_FUNNEL_STAGES[max] as LeadFunnelStage };
      if (!l.firstContactAt && first) set.firstContactAt = first;
      return { updateOne: { filter: { _id: l._id, maxStage: null }, update: { $set: set } } };
    });
    await Lead.bulkWrite(ops, { timestamps: false });
    done += batch.length;
  }
  return done;
}
