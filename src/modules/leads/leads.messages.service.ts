import type { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { AdmissionEvent } from '../../models/AdmissionEvent';
import { AdmissionEventRegistration } from '../../models/AdmissionEventRegistration';
import { LeadActivity } from '../../models/LeadActivity';
import { LeadTask } from '../../models/LeadTask';
import { School } from '../../models/School';
import { clock, tashkentDate } from '../../utils/clock';
import { LEAD_TEMPLATE_VARS, type LeadMessageTemplate } from '../settings/leads.settings';
import { dateLongUz, hhmmTashkent } from '../telegram/telegram.format';
import type { LeadCtx } from './leads.gate';
import {
  assertNotPurged,
  findLead,
} from './leads.shared';

type Vars = Record<(typeof LEAD_TEMPLATE_VARS)[number], string>;

function templateOf(lc: LeadCtx, key: string): LeadMessageTemplate {
  const t = lc.settings.messageTemplates.find((x) => x.key === key);
  if (!t) throw AppError.notFound('Xabar shabloni topilmadi');
  return t;
}

/** O'zgaruvchilarni to'ldiradi; noma'lum `{...}` o'zgarishsiz qoladi, qiymati yo'q o'zgaruvchi bo'sh satr bo'ladi */
export function renderTemplate(text: string, vars: Vars): string {
  return text.replace(/\{([a-z_]+)\}/g, (m, k: string) =>
    k in vars ? vars[k as keyof Vars] : m,
  );
}

/** Eng yaqin kelgusi vaqt: avval tadbirga yozilish (L3), bo'lmasa eng yaqin ochiq vazifa */
async function nearestWhen(schoolId: string, leadId: Types.ObjectId, now: Date) {
  const regs = await AdmissionEventRegistration.find({
    schoolId,
    leadId,
    status: 'registered',
  }).lean();
  const events = regs.length
    ? await AdmissionEvent.find({
        _id: { $in: regs.map((r) => r.eventId) },
        schoolId,
        status: 'planned',
      }).lean()
    : [];
  const evById = new Map(events.map((e) => [String(e._id), e]));
  let best: { at: Date; place: string } | null = null;
  for (const r of regs) {
    const e = evById.get(String(r.eventId));
    if (!e) continue;
    const at = r.slotAt ?? e.startsAt;
    if (at > now && (!best || at < best.at)) best = { at, place: e.place ?? '' };
  }
  if (best) return best;
  const task = await LeadTask.findOne({
    schoolId,
    leadId,
    status: 'open',
    dueAt: { $gt: now },
  })
    .sort({ dueAt: 1 })
    .select('dueAt')
    .lean();
  return task ? { at: task.dueAt, place: '' } : null;
}

export const leadMessagesService = {
  /** Shablonni lid ma'lumotlari bilan to'ldiradi; yuborilmaydi (xodim nusxalaydi yoki Telegramda ochadi) */
  async preview(lc: LeadCtx, leadId: string, key: string) {
    const lead = await findLead(lc, leadId);
    assertNotPurged(lead);
    const tpl = templateOf(lc, key);
    const now = clock.now();
    const [school, when] = await Promise.all([
      School.findById(lc.schoolId).select('name').lean(),
      nearestWhen(lc.schoolId, lead._id, now),
    ]);
    const variables: Vars = {
      bola: lead.childFullName,
      ota_ona: lead.contactName || '',
      sana: when ? dateLongUz(tashkentDate(when.at)) : '',
      vaqt: when ? hhmmTashkent(when.at) : '',
      manzil: when?.place ?? '',
      maktab: school?.name ?? '',
    };
    const used = LEAD_TEMPLATE_VARS.filter((v) => tpl.text.includes(`{${v}}`));
    return {
      template: { key: tpl.key, title: tpl.title },
      text: renderTemplate(tpl.text, variables),
      /** Matnda ishlatilgan, lekin qiymati topilmagan o'zgaruvchilar (frontend ogohlantiradi) */
      missing: used.filter((v) => !variables[v]),
      telegramUrl: /^\+998\d{9}$/.test(lead.phone) ? `https://t.me/${lead.phone}` : null,
      variables,
    };
  },

  /** "Xabar yuborildi" yozuvi faoliyat jurnaliga (qo'lda yuborilgan xabar; birinchi aloqa hisoblanadi) */
  async sent(lc: LeadCtx, leadId: string, input: { template: string; channel: 'copy' | 'telegram' }) {
    const lead = await findLead(lc, leadId);
    assertNotPurged(lead);
    const tpl = templateOf(lc, input.template);
    const a = await LeadActivity.create({
      schoolId: lc.schoolId,
      leadId: lead._id,
      type: 'note',
      text: `Xabar yuborildi: ${tpl.title} (${input.channel === 'copy' ? 'nusxalandi' : 'Telegram'})`,
      by: lc.ctx.actor.id,
      at: clock.now(),
    });
    return {
      id: a.id as string,
      type: a.type,
      text: a.text,
      by: { id: lc.ctx.actor.id, fullName: lc.ctx.actor.fullName },
      at: a.at,
    };
  },
};
