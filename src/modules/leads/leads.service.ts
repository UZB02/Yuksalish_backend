import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { buildMeta, skipOf } from '../../core/pagination';
import {
  Lead,
  LEAD_OPEN_STAGES,
  LEAD_STAGES,
  type LeadDoc,
  type LeadStage,
} from '../../models/Lead';
import { LeadActivity } from '../../models/LeadActivity';
import { LeadTask } from '../../models/LeadTask';
import { clock } from '../../utils/clock';
import { escapeRegex } from '../../utils/helpers';
import { maskPhoneValue } from '../../utils/phone';
import { nameKeyOf } from '../../utils/text';
import { auditService } from '../audit/audit.service';
import type { LeadCtx } from './leads.gate';
import type { BoardQuery, CreateBody, ListQuery, StageBody, UpdateBody } from './leads.schema';
import {
  assertStaffUser,
  assertYear,
  baseFilter,
  existingFamilyCount,
  findLead,
  leadSnapshot,
  openLeadsByPhone,
  recomputeNextAction,
  requirePhone,
  similarNames,
  toLeadDetailDto,
  toLeadListDto,
  userNames,
} from './leads.shared';

const BOARD_PAGE = 50;

interface FilterInput {
  stage?: LeadStage;
  source?: string;
  ownerId?: string;
  targetGrade?: number;
  targetAcademicYearId?: string;
  q?: string;
}

/** Umumiy filtr: ro'yxat va doska bir xil qoidalar bilan */
function filterOf(lc: LeadCtx, q: FilterInput): Record<string, unknown> {
  const f: Record<string, unknown> = baseFilter(lc);
  if (q.stage) f.stage = q.stage;
  if (q.source) f.source = q.source;
  if (q.ownerId) {
    // ownerScope='own' da boshqa mas'ul bo'yicha filtr natijani bo'shatadi (o'zining ownerId si bilan kesishmaydi)
    if (lc.ownOnly && q.ownerId !== lc.ownOnly) f.ownerId = new Types.ObjectId();
    else f.ownerId = new Types.ObjectId(q.ownerId);
  }
  if (q.targetGrade !== undefined) f.targetGrade = q.targetGrade;
  if (q.targetAcademicYearId) f.targetAcademicYearId = new Types.ObjectId(q.targetAcademicYearId);
  const text = q.q?.trim();
  if (text) {
    const or: Record<string, unknown>[] = [
      { nameKey: { $regex: escapeRegex(nameKeyOf(text)) } },
      { contactName: { $regex: escapeRegex(text), $options: 'i' } },
    ];
    const digits = text.replace(/\D/g, '');
    if (digits.length >= 3)
      or.push(
        { phone: { $regex: escapeRegex(digits) } },
        { phone2: { $regex: escapeRegex(digits) } },
      );
    f.$or = or;
  }
  return f;
}

async function toDupItems(lc: LeadCtx, leads: LeadDoc[], nameKey: string | null) {
  const names = await userNames(leads.map((l) => l.ownerId));
  return leads.map((l) => ({
    id: l.id as string,
    childFullName: l.childFullName,
    phone: maskPhoneValue(l.phone),
    stage: l.stage,
    ownerId: l.ownerId ? String(l.ownerId) : null,
    ownerName: l.ownerId ? (names.get(String(l.ownerId)) ?? null) : null,
    createdAt: l.createdAt,
    similarName: nameKey ? similarNames(nameKey, l.nameKey) : false,
    canOpen: !lc.ownOnly || String(l.ownerId) === lc.ownOnly,
  }));
}

export const leadsService = {
  async list(lc: LeadCtx, q: ListQuery) {
    const filter = filterOf(lc, q);
    if (q.overdue) {
      filter.stage = q.stage ?? { $in: LEAD_OPEN_STAGES };
      if (q.stage && !(LEAD_OPEN_STAGES as readonly string[]).includes(q.stage)) {
        filter.stage = { $in: [] };
      }
      filter.nextActionAt = { $ne: null, $lt: clock.now() };
    }
    const sort: Record<string, 1 | -1> =
      q.sort === 'nextActionAt' ? { nextActionAt: 1, _id: 1 } : { createdAt: -1, _id: -1 };
    const [docs, total] = await Promise.all([
      Lead.find(filter).sort(sort).skip(skipOf(q.page, q.limit)).limit(q.limit).lean(),
      Lead.countDocuments(filter),
    ]);
    const names = await userNames(docs.map((d) => d.ownerId));
    return {
      items: docs.map((d) => toLeadListDto(d, names)),
      meta: buildMeta(q.page, q.limit, total),
    };
  },

  async get(lc: LeadCtx, id: string) {
    const lead = await findLead(lc, id);
    const [names, family, openTasks] = await Promise.all([
      userNames([lead.ownerId, lead.createdBy]),
      existingFamilyCount(lc.schoolId, lead.phone),
      LeadTask.countDocuments({ schoolId: lc.schoolId, leadId: lead._id, status: 'open' }),
    ]);
    return toLeadDetailDto(lead, names, { existingFamily: family > 0, openTasks });
  },

  /** Takror tekshiruvi: shu telefonli ochiq lidlar + o'xshash ism belgisi + mavjud oila belgisi */
  async duplicates(lc: LeadCtx, input: { phone: string; childName?: string }) {
    const phone = requirePhone(input.phone, 'phone');
    const key = input.childName ? nameKeyOf(input.childName) : null;
    const [leads, family] = await Promise.all([
      openLeadsByPhone(lc.schoolId, phone),
      existingFamilyCount(lc.schoolId, phone),
    ]);
    return {
      items: await toDupItems(lc, leads, key),
      existingFamily: family > 0,
      existingFamilyStudents: family,
    };
  },

  async create(lc: LeadCtx, input: CreateBody) {
    const { ctx, schoolId } = lc;
    const phone = requirePhone(input.phone, 'phone');
    const phone2 = input.phone2 ? requirePhone(input.phone2, 'phone2') : null;
    if (input.targetAcademicYearId) await assertYear(schoolId, input.targetAcademicYearId);

    let ownerId: string | null = input.ownerId ?? null;
    if (ownerId) await assertStaffUser(schoolId, ownerId, 'ownerId');
    else if (ctx.actor.role !== 'superadmin') ownerId = ctx.actor.id;

    const nameKey = nameKeyOf(input.childFullName);
    const open = await openLeadsByPhone(schoolId, phone);
    const similar = open.filter((l) => similarNames(nameKey, l.nameKey));
    if (similar.length && !input.force) {
      throw AppError.conflictWithData(
        "O'xshash ochiq lid bor. Mavjudini oching yoki 'baribir yaratish' ni tasdiqlang",
        { duplicates: await toDupItems(lc, open, nameKey) },
      );
    }

    const lead = await Lead.create({
      schoolId,
      childFullName: input.childFullName,
      nameKey,
      birthDate: input.birthDate ?? null,
      gender: input.gender ?? null,
      targetGrade: input.targetGrade ?? null,
      targetAcademicYearId: input.targetAcademicYearId ?? null,
      direction: input.direction ?? null,
      contactName: input.contactName,
      phone,
      phone2,
      relation: input.relation,
      currentSchool: input.currentSchool ?? null,
      source: input.source,
      sourceDetail: input.sourceDetail ?? null,
      utm: input.utm
        ? {
            source: input.utm.source ?? null,
            medium: input.utm.medium ?? null,
            campaign: input.utm.campaign ?? null,
          }
        : null,
      createdVia: 'manual',
      stage: 'new',
      stageChangedAt: clock.now(),
      ownerId,
      duplicateOf: similar[0]?._id ?? null,
      createdBy: ctx.actor.id,
    });
    await LeadActivity.create({
      schoolId,
      leadId: lead._id,
      type: 'system',
      text: similar.length ? 'Lid yaratildi (takror deb belgilangan)' : 'Lid yaratildi',
      by: ctx.actor.id,
      at: clock.now(),
    });
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'lead.create',
      entity: 'lead',
      entityId: lead.id,
      after: leadSnapshot(lead),
      ip: ctx.ip,
    });
    return leadsService.get(lc, lead.id as string);
  },

  async update(lc: LeadCtx, id: string, patch: UpdateBody) {
    const { ctx, schoolId } = lc;
    const lead = await findLead(lc, id);
    const before = leadSnapshot(lead);
    const prevOwner = lead.ownerId ? String(lead.ownerId) : null;

    if (patch.childFullName !== undefined) {
      lead.childFullName = patch.childFullName;
      lead.nameKey = nameKeyOf(patch.childFullName);
    }
    if (patch.birthDate !== undefined) lead.birthDate = patch.birthDate;
    if (patch.gender !== undefined) lead.gender = patch.gender;
    if (patch.targetGrade !== undefined) lead.targetGrade = patch.targetGrade;
    if (patch.targetAcademicYearId !== undefined) {
      if (patch.targetAcademicYearId) await assertYear(schoolId, patch.targetAcademicYearId);
      lead.targetAcademicYearId = patch.targetAcademicYearId
        ? new Types.ObjectId(patch.targetAcademicYearId)
        : null;
    }
    if (patch.direction !== undefined) lead.direction = patch.direction ?? null;
    if (patch.contactName !== undefined) lead.contactName = patch.contactName;
    if (patch.phone !== undefined) lead.phone = requirePhone(patch.phone, 'phone');
    if (patch.phone2 !== undefined) {
      lead.phone2 = patch.phone2 ? requirePhone(patch.phone2, 'phone2') : null;
    }
    if (patch.relation !== undefined) lead.relation = patch.relation;
    if (patch.currentSchool !== undefined) lead.currentSchool = patch.currentSchool ?? null;
    if (patch.source !== undefined) lead.source = patch.source;
    if (patch.sourceDetail !== undefined) lead.sourceDetail = patch.sourceDetail ?? null;

    let ownerActivity: string | null = null;
    if (patch.ownerId !== undefined && (patch.ownerId ?? null) !== prevOwner) {
      if (patch.ownerId) await assertStaffUser(schoolId, patch.ownerId, 'ownerId');
      lead.ownerId = patch.ownerId ? new Types.ObjectId(patch.ownerId) : null;
      const names = await userNames([prevOwner, patch.ownerId]);
      ownerActivity = `Mas'ul: ${prevOwner ? (names.get(prevOwner) ?? '—') : 'yo‘q'} → ${patch.ownerId ? (names.get(patch.ownerId) ?? '—') : 'yo‘q'}`;
    }

    await lead.save();
    if (ownerActivity) {
      await LeadActivity.create({
        schoolId,
        leadId: lead._id,
        type: 'owner',
        text: ownerActivity,
        by: ctx.actor.id,
        at: clock.now(),
      });
    }
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'lead.update',
      entity: 'lead',
      entityId: lead.id,
      before,
      after: leadSnapshot(lead),
      ip: ctx.ip,
    });
    // Mas'ul o'zgargach ownerScope='own' foydalanuvchi uchun lid ko'rinmay qolishi mumkin: ro'yxatni emas, DTO ni qaytaramiz
    const names = await userNames([lead.ownerId, lead.createdBy]);
    const [family, openTasks] = await Promise.all([
      existingFamilyCount(schoolId, lead.phone),
      LeadTask.countDocuments({ schoolId, leadId: lead._id, status: 'open' }),
    ]);
    return toLeadDetailDto(lead, names, { existingFamily: family > 0, openTasks });
  },

  async remove(lc: LeadCtx, id: string) {
    const { ctx, schoolId } = lc;
    const lead = await findLead(lc, id);
    const before = leadSnapshot(lead);
    lead.isDeleted = true;
    lead.nextActionAt = null;
    lead.nextActionNote = '';
    await lead.save();
    // O'chirilgan lidning ochiq vazifalari "Mening vazifalarim" da qolmasin
    await LeadTask.updateMany(
      { schoolId, leadId: lead._id, status: 'open' },
      { $set: { status: 'cancelled' } },
    );
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'lead.delete',
      entity: 'lead',
      entityId: lead.id,
      before,
      after: leadSnapshot(lead),
      ip: ctx.ip,
    });
    return { id: lead.id as string };
  },

  async changeStage(lc: LeadCtx, id: string, input: StageBody) {
    const { ctx, schoolId } = lc;
    const lead = await findLead(lc, id);
    const from = lead.stage;
    const to = input.stage;

    if (to === 'won') {
      throw AppError.validation(
        "Qabul qilindi bosqichiga faqat o'quvchiga aylantirish orqali o'tiladi",
        [{ path: 'stage', message: "'won' bosqichiga bu endpoint orqali o'tib bo'lmaydi" }],
      );
    }
    if (from !== input.expectedStage) {
      throw AppError.conflictWithData("Lid bosqichi o'zgargan. Ma'lumotni yangilang", {
        currentStage: from,
      });
    }
    if (from === 'won') {
      throw AppError.validation("O'quvchiga aylangan lidning bosqichini o'zgartirib bo'lmaydi", [
        { path: 'stage', message: 'Lid allaqachon qabul qilingan' },
      ]);
    }
    if (from === to) {
      throw AppError.validation('Lid allaqachon shu bosqichda', [
        { path: 'stage', message: "Bosqich o'zgarmadi" },
      ]);
    }

    let lostReason: string | null = null;
    if (to === 'lost') {
      lostReason = input.lostReason?.trim() || null;
      if (!lostReason) {
        throw AppError.validation('Rad etish sababi majburiy', [
          { path: 'lostReason', message: 'Sabab majburiy' },
        ]);
      }
      if (!lc.settings.lostReasons.includes(lostReason)) {
        throw AppError.validation("Sabab sozlamalardagi ro'yxatda yo'q", [
          { path: 'lostReason', message: "Sabab ro'yxatdan tanlanishi kerak" },
        ]);
      }
    }
    const now = clock.now();
    const set: Record<string, unknown> =
      to === 'lost'
        ? { stage: to, stageChangedAt: now, lostReason, lostNote: input.lostNote ?? '' }
        : { stage: to, stageChangedAt: now, lostReason: null, lostNote: '' };

    // Poyga himoyasi: faqat bosqich hamon `from` bo'lsa yangilanadi
    const res = await Lead.updateOne(
      { _id: lead._id, schoolId, isDeleted: false, stage: from },
      { $set: set },
    );
    if (res.modifiedCount === 0) {
      const fresh = await Lead.findOne({ _id: lead._id, schoolId }).select('stage').lean();
      throw AppError.conflictWithData("Lid bosqichi o'zgargan. Ma'lumotni yangilang", {
        currentStage: fresh?.stage ?? from,
      });
    }

    const text =
      to === 'lost'
        ? `Rad etildi: ${lostReason}${input.lostNote ? ` — ${input.lostNote}` : ''}`
        : from === 'lost'
          ? `Qayta ochildi${lead.lostReason ? ` (oldingi sabab: ${lead.lostReason})` : ''}`
          : '';
    await LeadActivity.create({
      schoolId,
      leadId: lead._id,
      type: 'stage',
      text,
      fromStage: from,
      toStage: to,
      by: ctx.actor.id,
      at: now,
    });

    if (to === 'lost') {
      // Rad etilgan lidda eski vazifalar yopiladi; yangi eslatma (remindAt) bo'lsa quyida qo'yiladi
      await LeadTask.updateMany(
        { schoolId, leadId: lead._id, status: 'open' },
        { $set: { status: 'cancelled' } },
      );
    }
    if (input.remindAt) {
      await LeadTask.create({
        schoolId,
        leadId: lead._id,
        type: 'call',
        dueAt: input.remindAt,
        assigneeId: lead.ownerId ?? ctx.actor.id,
        note: 'Eslatma',
        createdBy: ctx.actor.id,
      });
    }
    if (to === 'lost' || input.remindAt) await recomputeNextAction(schoolId, lead._id);

    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'lead.stage',
      entity: 'lead',
      entityId: lead.id,
      before: { stage: from, lostReason: lead.lostReason ?? null },
      after: { stage: to, lostReason },
      ip: ctx.ip,
    });
    return leadsService.get(lc, lead.id as string);
  },

  /** Kanban: har bosqichdan <=50 karta (nextActionAt bo'yicha, null oxirida) + sonlar + rad sabablari */
  async board(lc: LeadCtx, q: BoardQuery) {
    const base = filterOf(lc, q);
    const [counts, lostAgg] = await Promise.all([
      Lead.aggregate<{ _id: LeadStage; n: number }>([
        { $match: base },
        { $group: { _id: '$stage', n: { $sum: 1 } } },
      ]),
      Lead.aggregate<{ _id: string | null; n: number }>([
        { $match: { ...base, stage: 'lost' } },
        { $group: { _id: '$lostReason', n: { $sum: 1 } } },
        { $sort: { n: -1 } },
      ]),
    ]);
    const countOf = new Map(counts.map((c) => [c._id, c.n]));

    const columns = await Promise.all(
      LEAD_STAGES.map(async (stage) => {
        const withDate = await Lead.find({ ...base, stage, nextActionAt: { $ne: null } })
          .sort({ nextActionAt: 1, _id: 1 })
          .limit(BOARD_PAGE)
          .lean();
        const rest = BOARD_PAGE - withDate.length;
        const noDate =
          rest > 0
            ? await Lead.find({ ...base, stage, nextActionAt: null })
                .sort({ createdAt: -1, _id: -1 })
                .limit(rest)
                .lean()
            : [];
        return { stage, cards: [...withDate, ...noDate] };
      }),
    );

    const allCards = columns.flatMap((c) => c.cards);
    const ids = allCards.map((c) => c._id);
    const [taskAgg, names] = await Promise.all([
      ids.length
        ? LeadTask.aggregate<{ _id: { leadId: Types.ObjectId; status: string }; n: number }>([
            {
              $match: {
                schoolId: new Types.ObjectId(lc.schoolId),
                leadId: { $in: ids },
                status: { $in: ['open', 'done'] },
              },
            },
            { $group: { _id: { leadId: '$leadId', status: '$status' }, n: { $sum: 1 } } },
          ])
        : [],
      userNames(allCards.map((c) => c.ownerId)),
    ]);
    const taskOf = new Map<string, { open: number; total: number }>();
    for (const t of taskAgg) {
      const k = String(t._id.leadId);
      const cur = taskOf.get(k) ?? { open: 0, total: 0 };
      cur.total += t.n;
      if (t._id.status === 'open') cur.open += t.n;
      taskOf.set(k, cur);
    }

    return {
      stages: columns.map(({ stage, cards }) => ({
        stage,
        count: countOf.get(stage) ?? 0,
        hasMore: (countOf.get(stage) ?? 0) > cards.length,
        cards: cards.map((c) => {
          const notNeeded = new Set(
            (c.documents ?? []).filter((d) => d.status === 'not_needed').map((d) => d.key),
          );
          return {
            ...toLeadListDto(c, names),
            tasks: taskOf.get(String(c._id)) ?? { open: 0, total: 0 },
            documents: {
              received: (c.documents ?? []).filter((d) => d.status === 'received').length,
              total: lc.settings.documents.filter((d) => !notNeeded.has(d.key)).length,
            },
          };
        }),
      })),
      lostReasons: lostAgg.map((r) => ({ reason: r._id ?? '', count: r.n })),
      total: counts.reduce((s, c) => s + c.n, 0),
    };
  },
};
