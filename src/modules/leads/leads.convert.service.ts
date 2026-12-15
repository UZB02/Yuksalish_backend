import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { ClassModel } from '../../models/Class';
import { AcademicYear } from '../../models/AcademicYear';
import { Lead, LEAD_OPEN_STAGES, type LeadDoc } from '../../models/Lead';
import { LeadActivity } from '../../models/LeadActivity';
import { LeadTask } from '../../models/LeadTask';
import { Parent } from '../../models/Parent';
import { ParentLink } from '../../models/ParentLink';
import { Student } from '../../models/Student';
import { clock } from '../../utils/clock';
import { fmtDate } from '../../utils/dates';
import { isId } from '../../utils/helpers';
import { normalizeUzPhone } from '../../utils/phone';
import { auditService } from '../audit/audit.service';
import { getFinanceSettings } from '../finance/finance.config';
import { assertReplicaSet } from '../finance/finance.runtime';
import { contractsService } from '../finance/contracts.service';
import { parentsAdminService } from '../parents/parents.service';
import { studentsService } from '../students/students.service';
import { syncAssessment } from './leads.exam.service';
import type { LeadCtx } from './leads.gate';
import type {
  ConvertContractBody,
  ConvertParentBody,
  ConvertStudentBody,
} from './leads.schema';
import {
  assertNotPurged,
  findLead,
  leadDetail,
} from './leads.shared';
import { bumpMaxStage } from './leads.derived';

/** Band qilish (lock) muddati: server qulasa lid shu vaqtdan keyin yana ochiladi */
const LOCK_MS = 60_000;

const idStr = (v: Types.ObjectId | null | undefined) => (v ? String(v) : null);

/** Konversiya holati: qaysi qadamlar bajarilgan */
async function stateOf(lc: LeadCtx, lead: LeadDoc) {
  const student = lead.studentId
    ? await Student.findOne({ _id: lead.studentId, schoolId: lc.schoolId })
        .select('fullName classId')
        .lean()
    : null;
  const className = student
    ? ((await ClassModel.findOne({ _id: student.classId, schoolId: lc.schoolId })
        .select('name')
        .lean())?.name ?? null)
    : null;
  return {
    student: student
      ? {
          id: String(student._id),
          fullName: student.fullName,
          classId: String(student.classId),
          className,
        }
      : null,
    parent: lead.parentId ? { parentId: idStr(lead.parentId), linkId: idStr(lead.parentLinkId) } : null,
    contract: lead.contractId ? { id: idStr(lead.contractId) } : null,
    finished: lead.stage === 'won' && !!lead.convertedAt,
    convertedAt: lead.convertedAt ?? null,
  };
}

async function result(lc: LeadCtx, id: string, created: boolean, extra: Record<string, unknown> = {}) {
  const lead = await findLead(lc, id);
  assertNotPurged(lead);
  return { created, ...extra, state: await stateOf(lc, lead), lead: await leadDetail(lc, lead) };
}

function assertConvertible(lead: LeadDoc) {
  if (lead.stage === 'lost') {
    throw AppError.conflict("Rad etilgan lidni o'quvchiga aylantirib bo'lmaydi. Avval qayta oching");
  }
  if (lead.stage === 'won' && !lead.studentId) {
    throw AppError.conflict('Lid qabul qilingan deb belgilangan, lekin oquvchisi yoq');
  }
}

function requireStudent(lead: LeadDoc) {
  if (!lead.studentId) {
    throw AppError.conflict("Avval o'quvchi qadamini bajaring");
  }
}

/** Atomik band qilish: faqat `extra` sharti bajarilsa va boshqa so'rov ushlab turmasa */
async function claim(lc: LeadCtx, lead: LeadDoc, extra: Record<string, unknown>) {
  const now = clock.now();
  const stale = new Date(now.getTime() - LOCK_MS);
  const r = await Lead.updateOne(
    {
      _id: lead._id,
      schoolId: lc.schoolId,
      isDeleted: false,
      ...extra,
      $or: [{ convertLock: null }, { convertLock: { $lt: stale } }],
    },
    { $set: { convertLock: now } },
    { timestamps: false },
  );
  return r.modifiedCount === 1;
}

const release = (lead: LeadDoc) =>
  Lead.updateOne({ _id: lead._id }, { $set: { convertLock: null } }, { timestamps: false });

const busy = () => AppError.conflict("Lid hozir boshqa so'rov tomonidan band. Qayta urinib ko'ring");

/** Sinfdagi faol o'quvchilar soni (faqat status:'active', o'chirilmagan) */
const activeCount = (schoolId: string, classId: Types.ObjectId | string) =>
  Student.countDocuments({ schoolId, classId, status: 'active', isDeleted: false });

async function activity(lc: LeadCtx, leadId: Types.ObjectId, text: string) {
  await LeadActivity.create({
    schoolId: lc.schoolId,
    leadId,
    type: 'system',
    text,
    by: lc.ctx.actor.id,
    at: clock.now(),
  });
}

export const leadConvertService = {
  /** Qabul qilish oynasi uchun: takrorlar, sinflar va sig'im, hujjatlar, ota-ona, holat */
  async preview(lc: LeadCtx, id: string) {
    const { schoolId } = lc;
    const lead = await findLead(lc, id);
    assertNotPurged(lead);
    await syncAssessment(lc, lead);

    const classFilter: Record<string, unknown> = { schoolId, isArchived: false };
    if (lead.targetAcademicYearId) {
      classFilter.academicYearId = lead.targetAcademicYearId;
    } else {
      const years = await AcademicYear.find({ schoolId, isActive: true }).select('_id').lean();
      classFilter.academicYearId = { $in: years.map((y) => y._id) };
    }
    if (lead.targetGrade !== null && lead.targetGrade !== undefined) {
      classFilter.grade = lead.targetGrade;
    }

    const [dups, classes, parent, finance] = await Promise.all([
      Student.find({
        schoolId,
        isDeleted: false,
        nameKey: lead.nameKey,
        birthDate: lead.birthDate ?? null,
        ...(lead.studentId ? { _id: { $ne: lead.studentId } } : {}),
      })
        .select('fullName birthDate classId status')
        .limit(10)
        .lean(),
      ClassModel.find(classFilter).sort({ grade: 1, name: 1 }).limit(100).lean(),
      Parent.findOne({ phone: normalizeUzPhone(lead.phone) ?? lead.phone })
        .select('fullName')
        .lean(),
      getFinanceSettings(schoolId),
    ]);

    const counts = classes.length
      ? await Student.aggregate<{ _id: Types.ObjectId; n: number }>([
          {
            $match: {
              schoolId: new Types.ObjectId(schoolId),
              classId: { $in: classes.map((c) => c._id) },
              status: 'active',
              isDeleted: false,
            },
          },
          { $group: { _id: '$classId', n: { $sum: 1 } } },
        ])
      : [];
    const countOf = new Map(counts.map((c) => [String(c._id), c.n]));

    const dupClassIds = [...new Set(dups.map((d) => String(d.classId)))];
    const dupClasses = dupClassIds.length
      ? await ClassModel.find({ _id: { $in: dupClassIds }, schoolId }).select('name').lean()
      : [];
    const dupClassName = new Map(dupClasses.map((c) => [String(c._id), c.name]));
    const taken = dups.length
      ? await Lead.find({
          schoolId,
          isDeleted: false,
          _id: { $ne: lead._id },
          studentId: { $in: dups.map((d) => d._id) },
        })
          .select('studentId')
          .lean()
      : [];
    const takenSet = new Set(taken.map((t) => String(t.studentId)));

    const docs = lead.documents ?? [];
    const missingDocuments = lc.settings.documents
      .filter((d) => d.required)
      .filter((d) => {
        const s = docs.find((x) => x.key === d.key)?.status ?? 'pending';
        return s === 'pending';
      })
      .map((d) => ({ key: d.key, title: d.title }));

    const fresh = await findLead(lc, id);
    return {
      lead: {
        id: fresh.id as string,
        childFullName: fresh.childFullName,
        birthDate: fmtDate(fresh.birthDate),
        gender: fresh.gender ?? null,
        stage: fresh.stage,
        targetGrade: fresh.targetGrade ?? null,
        targetAcademicYearId: idStr(fresh.targetAcademicYearId),
        assessment: fresh.assessment ?? null,
      },
      state: await stateOf(lc, fresh),
      duplicates: dups.map((d) => ({
        id: String(d._id),
        fullName: d.fullName,
        birthDate: fmtDate(d.birthDate),
        classId: String(d.classId),
        className: dupClassName.get(String(d.classId)) ?? null,
        status: d.status,
        linkedToOtherLead: takenSet.has(String(d._id)),
      })),
      classes: classes.map((c) => {
        const count = countOf.get(String(c._id)) ?? 0;
        return {
          id: String(c._id),
          name: c.name,
          grade: c.grade,
          academicYearId: String(c.academicYearId),
          capacity: c.capacity ?? null,
          count,
          full: c.capacity != null && count >= c.capacity,
        };
      }),
      missingDocuments,
      parent: parent
        ? { exists: true, id: String(parent._id), fullName: parent.fullName }
        : { exists: false, id: null, fullName: null },
      financeEnabled: finance.enabled,
    };
  },

  /** 1-qadam: o'quvchi yaratish yoki mavjudiga bog'lash */
  async student(lc: LeadCtx, id: string, input: ConvertStudentBody) {
    const { ctx, schoolId } = lc;
    const lead = await findLead(lc, id);
    assertNotPurged(lead);
    if (lead.studentId) return result(lc, id, false);
    assertConvertible(lead);

    let existing: Awaited<ReturnType<typeof Student.findOne>> = null;
    let cls: Awaited<ReturnType<typeof ClassModel.findOne>> = null;
    let overCapacity: { capacity: number; count: number } | null = null;

    if (input.linkExistingStudentId) {
      existing = isId(input.linkExistingStudentId)
        ? await Student.findOne({ _id: input.linkExistingStudentId, schoolId, isDeleted: false })
        : null;
      if (!existing) throw AppError.notFound("O'quvchi topilmadi");
      if (await Lead.exists({ schoolId, studentId: existing._id, isDeleted: false })) {
        throw AppError.conflict("Bu o'quvchi boshqa lidga bog'langan");
      }
    } else {
      cls = isId(input.classId)
        ? await ClassModel.findOne({ _id: input.classId, schoolId })
        : null;
      if (!cls) throw AppError.notFound('Sinf topilmadi');
      if (cls.isArchived) {
        throw AppError.validation('Sinf arxivlangan', [
          { path: 'classId', message: 'Arxivlangan sinfga qabul qilib bolmaydi' },
        ]);
      }
      if (cls.capacity != null) {
        const count = await activeCount(schoolId, cls._id);
        if (count >= cls.capacity) {
          if (!input.allowOverCapacity) {
            throw AppError.conflictWithData("Sinf to'lgan", {
              code: 'classFull',
              capacity: cls.capacity,
              count,
            });
          }
          overCapacity = { capacity: cls.capacity, count };
        }
      }
    }

    if (!(await claim(lc, lead, { studentId: null }))) {
      const fresh = await findLead(lc, id);
      if (fresh.studentId) return result(lc, id, false);
      throw busy();
    }
    try {
      let studentId: string;
      let linked = false;
      if (existing) {
        studentId = existing.id as string;
        linked = true;
      } else {
        const created = await studentsService.create(ctx, schoolId, {
          fullName: input.fullName as string,
          classId: String(cls!._id),
          studentCode: input.studentCode ?? null,
          birthDate: input.birthDate ?? lead.birthDate ?? null,
          gender: input.gender ?? lead.gender ?? null,
          parentPhone: lead.phone,
        });
        studentId = (created as { id: string }).id;
      }
      // Darhol lidga yoziladi (keyingi qadamlar va qayta ochish shu belgiga tayanadi)
      await Lead.updateOne(
        { _id: lead._id, schoolId, studentId: null },
        { $set: { studentId, convertLock: null } },
        { timestamps: false },
      );
      const note = overCapacity
        ? ` (sig'imdan oshirildi: ${overCapacity.count}/${overCapacity.capacity})`
        : '';
      await activity(
        lc,
        lead._id,
        linked
          ? `Mavjud o'quvchiga bog'landi: ${existing!.fullName}`
          : `O'quvchi yaratildi: ${input.fullName} — ${cls!.name}${note}`,
      );
      await auditService.log({
        userId: ctx.actor.id,
        schoolId,
        action: 'lead.convert.student',
        entity: 'lead',
        entityId: lead.id,
        after: {
          studentId,
          linked,
          classId: cls ? String(cls._id) : String(existing!.classId),
          ...(overCapacity ? { overCapacity: true, ...overCapacity } : {}),
        },
        ip: ctx.ip,
      });
      return await result(lc, id, !linked, { overCapacity: !!overCapacity });
    } finally {
      await release(lead);
    }
  },

  /** 2-qadam: ota-ona (telefon bo'yicha topiladi yoki parolsiz yaratiladi) + ParentLink(source:'lead') */
  async parent(lc: LeadCtx, id: string, input: ConvertParentBody) {
    const { ctx, schoolId } = lc;
    const lead = await findLead(lc, id);
    assertNotPurged(lead);
    if (lead.parentLinkId) return result(lc, id, false);
    assertConvertible(lead);
    requireStudent(lead);

    const phone = normalizeUzPhone(lead.phone) ?? lead.phone;
    const parent = await Parent.findOne({ phone }).select('_id fullName').lean();
    const fullName = (input.fullName ?? lead.contactName ?? '').trim();
    if (!parent && fullName.length < 2) {
      throw AppError.validation("Ota-ona F.I.Sh. kiritilishi kerak", [
        { path: 'fullName', message: 'F.I.Sh. majburiy' },
      ]);
    }

    if (!(await claim(lc, lead, { studentId: { $ne: null }, parentLinkId: null }))) {
      const fresh = await findLead(lc, id);
      if (fresh.parentLinkId) return result(lc, id, false);
      throw busy();
    }
    try {
      const studentId = String(lead.studentId);
      let created = false;
      let link = parent
        ? await ParentLink.findOne({ parentId: parent._id, studentId, schoolId })
        : null;
      if (!link) {
        try {
          const dto = await parentsAdminService.add(
            ctx,
            schoolId,
            studentId,
            { phone, fullName: parent?.fullName ?? fullName, relation: input.relation },
            'lead',
          );
          link = await ParentLink.findOne({ _id: dto.id, schoolId });
          created = true;
        } catch (e) {
          // "Allaqachon bog'langan" (parallel/qayta urinish) xato emas: mavjud havola olinadi
          const p = await Parent.findOne({ phone }).select('_id').lean();
          const existingLink = p
            ? await ParentLink.findOne({ parentId: p._id, studentId, schoolId })
            : null;
          if (!existingLink) throw e;
          link = existingLink;
        }
      }
      if (!link) throw AppError.conflict("Ota-ona qo'shilmadi, qayta urinib ko'ring");
      if (input.isPayer && !link.isPayer) {
        await ParentLink.updateOne({ _id: link._id, schoolId }, { $set: { isPayer: true } });
      }
      await Lead.updateOne(
        { _id: lead._id, schoolId, parentLinkId: null },
        { $set: { parentId: link.parentId, parentLinkId: link._id } },
        { timestamps: false },
      );
      await activity(
        lc,
        lead._id,
        created ? "Ota-ona qo'shildi va o'quvchiga bog'landi" : "Ota-ona o'quvchiga bog'langan",
      );
      await auditService.log({
        userId: ctx.actor.id,
        schoolId,
        action: 'lead.convert.parent',
        entity: 'lead',
        entityId: lead.id,
        after: { parentId: String(link.parentId), linkId: link.id, created, isPayer: !!input.isPayer },
        ip: ctx.ip,
      });
      return await result(lc, id, created);
    } finally {
      await release(lead);
    }
  },

  /** 3-qadam (ixtiyoriy): shartnoma qoralamasi. Ruxsat (finance.manage) va moliya yoqilganligi routerda/bu yerda */
  async contract(lc: LeadCtx, id: string, input: ConvertContractBody) {
    const { ctx, schoolId } = lc;
    const lead = await findLead(lc, id);
    assertNotPurged(lead);
    if (lead.contractId) return result(lc, id, false);
    assertConvertible(lead);
    requireStudent(lead);

    if (!(await getFinanceSettings(schoolId)).enabled) {
      throw AppError.forbidden("Moliya o'chirilgan");
    }
    await assertReplicaSet();

    const student = await Student.findOne({ _id: lead.studentId, schoolId, isDeleted: false })
      .select('classId')
      .lean();
    if (!student) throw AppError.notFound("O'quvchi topilmadi");
    const cls = await ClassModel.findOne({ _id: student.classId, schoolId })
      .select('academicYearId')
      .lean();
    const academicYearId = String(cls?.academicYearId ?? lead.targetAcademicYearId ?? '');
    if (!academicYearId) {
      throw AppError.validation("O'quv yili aniqlanmadi", [
        { path: 'startDate', message: "Lidda o'quv yili yo'q" },
      ]);
    }

    if (!(await claim(lc, lead, { studentId: { $ne: null }, contractId: null }))) {
      const fresh = await findLead(lc, id);
      if (fresh.contractId) return result(lc, id, false);
      throw busy();
    }
    try {
      const { contract } = await contractsService.create(ctx, schoolId, {
        studentId: String(lead.studentId),
        academicYearId,
        feePlanId: input.feePlanId ?? null,
        monthlyAmount: input.monthlyAmount,
        startDate: input.startDate,
        endDate: input.endDate ?? null,
        payerLinkId: input.payerLinkId ?? null,
      });
      await Lead.updateOne(
        { _id: lead._id, schoolId, contractId: null },
        { $set: { contractId: contract._id } },
        { timestamps: false },
      );
      await activity(lc, lead._id, `Shartnoma qoralamasi yaratildi (${contract.number})`);
      await auditService.log({
        userId: ctx.actor.id,
        schoolId,
        action: 'lead.convert.contract',
        entity: 'lead',
        entityId: lead.id,
        after: { contractId: contract.id, number: contract.number },
        ip: ctx.ip,
      });
      return await result(lc, id, true, {
        contract: {
          id: contract.id as string,
          number: contract.number,
          status: contract.status,
          monthlyAmount: contract.monthlyAmount,
        },
      });
    } finally {
      await release(lead);
    }
  },

  /** Yakun: 'won', convertedAt, ochiq vazifalar bekor */
  async finish(lc: LeadCtx, id: string) {
    const { ctx, schoolId } = lc;
    const lead = await findLead(lc, id);
    assertNotPurged(lead);
    if (lead.stage === 'won' && lead.convertedAt) return result(lc, id, false);
    assertConvertible(lead);
    requireStudent(lead);

    const now = clock.now();
    const from = lead.stage;
    const upd = await Lead.updateOne(
      {
        _id: lead._id,
        schoolId,
        isDeleted: false,
        stage: { $in: LEAD_OPEN_STAGES },
        studentId: { $ne: null },
      },
      {
        $set: {
          stage: 'won',
          stageChangedAt: now,
          convertedAt: now,
          lostReason: null,
          lostNote: '',
          nextActionAt: null,
          nextActionNote: '',
          convertLock: null,
        },
      },
      { timestamps: false },
    );
    if (upd.modifiedCount === 0) {
      const fresh = await findLead(lc, id);
      if (fresh.stage === 'won' && fresh.convertedAt) return result(lc, id, false);
      throw AppError.conflict("Lid holati o'zgargan. Ma'lumotni yangilang");
    }
    await bumpMaxStage(schoolId, lead._id, 'won');
    await LeadTask.updateMany(
      { schoolId, leadId: lead._id, status: 'open' },
      { $set: { status: 'cancelled' } },
    );
    await LeadActivity.create({
      schoolId,
      leadId: lead._id,
      type: 'stage',
      text: "O'quvchiga aylantirildi",
      fromStage: from,
      toStage: 'won',
      by: ctx.actor.id,
      at: now,
    });
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'lead.convert.finish',
      entity: 'lead',
      entityId: lead.id,
      before: { stage: from },
      after: { stage: 'won', studentId: String(lead.studentId) },
      ip: ctx.ip,
    });
    return result(lc, id, true);
  },
};
