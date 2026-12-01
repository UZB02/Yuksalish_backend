import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { ClassModel } from '../../models/Class';
import { Parent } from '../../models/Parent';
import { ParentLink } from '../../models/ParentLink';
import { Student } from '../../models/Student';
import { isDuplicateKeyError } from '../../utils/helpers';
import { isUzMobile, parseUzPhone, type PhoneIssue } from '../../utils/phone';
import { auditService } from '../audit/audit.service';
import { SUSPICIOUS_MIN_STUDENTS, SUSPICIOUS_MIN_SURNAMES, surnameKey } from './phone-report';

type SkipReason = PhoneIssue | 'not_mobile' | 'suspicious' | 'already_linked';

interface PlanItem {
  studentId: string;
  fullName: string;
  className: string;
  phone: string;
}

export interface FromPhonePlan {
  counts: {
    students: number;
    withPhone: number;
    toCreate: number;
    newParents: number;
    alreadyLinked: number;
    suspicious: number;
    invalid: number;
    foreign: number;
    multiple: number;
    notMobile: number;
  };
  toCreate: PlanItem[];
  skipped: { fullName: string; className: string; reason: SkipReason; value: string }[];
}

const MAX_SAMPLE = 30;

/**
 * `Student.parentPhone` dan ota-ona hisoblari uchun REJA (bazaga YOZMAYDI). P0 qoidalari:
 * yaroqsiz/chet el/bir nechta/mobil bo'lmagan raqamlar va "shubhali" raqamlar (>=5 o'quvchi yoki >=3 turli
 * familiya) o'tkazib yuboriladi. Shubhali tekshiruvi butun maktab bo'yicha (sinf filtri faqat natijaga).
 */
export async function buildFromPhonePlan(
  schoolId: string,
  classId?: string,
): Promise<FromPhonePlan> {
  const [classes, students] = await Promise.all([
    ClassModel.find({ schoolId }).select('name').lean(),
    Student.find({
      schoolId,
      isDeleted: false,
      status: 'active',
      parentPhone: { $nin: [null, ''] },
    })
      .select('fullName classId parentPhone')
      .lean(),
  ]);
  const classNames = new Map(classes.map((c) => [String(c._id), c.name]));
  const classTotal = classId
    ? await Student.countDocuments({ schoolId, classId, isDeleted: false, status: 'active' })
    : await Student.countDocuments({ schoolId, isDeleted: false, status: 'active' });

  type Row = { id: string; fullName: string; classId: string; className: string; raw: string };
  const rows: Row[] = students.map((s) => ({
    id: String(s._id),
    fullName: s.fullName,
    classId: String(s.classId),
    className: classNames.get(String(s.classId)) ?? '',
    raw: s.parentPhone ?? '',
  }));

  const byPhone = new Map<string, Row[]>();
  const plan: FromPhonePlan = {
    counts: {
      students: classTotal,
      withPhone: 0,
      toCreate: 0,
      newParents: 0,
      alreadyLinked: 0,
      suspicious: 0,
      invalid: 0,
      foreign: 0,
      multiple: 0,
      notMobile: 0,
    },
    toCreate: [],
    skipped: [],
  };
  const inScope = (r: Row) => !classId || r.classId === classId;
  const skip = (r: Row, reason: SkipReason) => {
    if (plan.skipped.length < MAX_SAMPLE) {
      plan.skipped.push({ fullName: r.fullName, className: r.className, reason, value: r.raw });
    }
  };

  for (const r of rows) {
    const { phone, issue } = parseUzPhone(r.raw);
    if (!phone) {
      if (inScope(r)) {
        plan.counts.withPhone++;
        const key = issue === 'foreign' ? 'foreign' : issue === 'multiple' ? 'multiple' : 'invalid';
        plan.counts[key]++;
        skip(r, issue ?? 'invalid');
      }
      continue;
    }
    if (!byPhone.has(phone)) byPhone.set(phone, []);
    byPhone.get(phone)!.push(r);
  }

  // Kandidatlar (sinf doirasidagi, yaroqli, shubhasiz, mobil)
  const candidates: PlanItem[] = [];
  for (const [phone, group] of byPhone) {
    const surnames = new Set(group.map((g) => surnameKey(g.fullName)));
    const suspicious =
      group.length >= 2 &&
      (group.length >= SUSPICIOUS_MIN_STUDENTS || surnames.size >= SUSPICIOUS_MIN_SURNAMES);
    for (const r of group) {
      if (!inScope(r)) continue;
      plan.counts.withPhone++;
      if (suspicious) {
        plan.counts.suspicious++;
        skip(r, 'suspicious');
      } else if (!isUzMobile(phone)) {
        plan.counts.notMobile++;
        skip(r, 'not_mobile');
      } else {
        candidates.push({ studentId: r.id, fullName: r.fullName, className: r.className, phone });
      }
    }
  }

  // Allaqachon bog'langanlar (har qanday holatda, jumladan `blocked`: qayta yaratilmaydi)
  const phones = [...new Set(candidates.map((c) => c.phone))];
  const parents = phones.length
    ? await Parent.find({ phone: { $in: phones } })
        .select('_id phone')
        .lean()
    : [];
  const parentByPhone = new Map(parents.map((p) => [p.phone, String(p._id)]));
  const links = candidates.length
    ? await ParentLink.find({
        schoolId,
        studentId: { $in: candidates.map((c) => c.studentId) },
        parentId: { $in: parents.map((p) => p._id) },
      })
        .select('parentId studentId')
        .lean()
    : [];
  const linked = new Set(links.map((l) => `${l.parentId}:${l.studentId}`));

  for (const c of candidates) {
    const pid = parentByPhone.get(c.phone);
    if (pid && linked.has(`${pid}:${c.studentId}`)) {
      plan.counts.alreadyLinked++;
      if (plan.skipped.length < MAX_SAMPLE) {
        plan.skipped.push({
          fullName: c.fullName,
          className: c.className,
          reason: 'already_linked',
          value: c.phone,
        });
      }
    } else {
      plan.toCreate.push(c);
    }
  }
  plan.counts.toCreate = plan.toCreate.length;
  plan.counts.newParents = new Set(
    plan.toCreate.filter((c) => !parentByPhone.has(c.phone)).map((c) => c.phone),
  ).size;
  return plan;
}

export const fromPhoneService = {
  async assertClass(schoolId: string, classId?: string) {
    if (classId && !(await ClassModel.exists({ _id: classId, schoolId }))) {
      throw AppError.notFound('Sinf topilmadi');
    }
  },

  async preview(schoolId: string, classId?: string) {
    await this.assertClass(schoolId, classId);
    const plan = await buildFromPhonePlan(schoolId, classId);
    return {
      counts: plan.counts,
      samples: plan.toCreate.slice(0, MAX_SAMPLE),
      skipped: plan.skipped,
    };
  },

  /**
   * Reja qayta hisoblanadi (preview dan keyin ma'lumot o'zgargan bo'lishi mumkin). `expected` mos kelmasa 409.
   * Idempotent: ikkinchi chaqiruvda yaratiladigan link qolmagan bo'lsa `created: 0` (xato emas).
   */
  async confirm(
    actor: { id: string; ip?: string },
    schoolId: string,
    input: { classId?: string; expected: number },
  ) {
    await this.assertClass(schoolId, input.classId);
    const plan = await buildFromPhonePlan(schoolId, input.classId);
    if (plan.toCreate.length === 0) return { created: 0, newParents: 0, skipped: 0 };
    if (plan.toCreate.length !== input.expected) {
      throw AppError.conflict("Ma'lumot o'zgargan. Ro'yxatni qayta ko'rib chiqing (preview)");
    }

    const now = new Date();
    const adminId = new Types.ObjectId(actor.id);
    const parentIds = new Map<string, Types.ObjectId>();
    let newParents = 0;
    for (const phone of new Set(plan.toCreate.map((c) => c.phone))) {
      let p = await Parent.findOne({ phone }).select('_id');
      if (!p) {
        try {
          p = await Parent.create({ phone, fullName: 'Ota-ona' });
          newParents++;
        } catch (e) {
          if (!isDuplicateKeyError(e)) throw e;
          p = await Parent.findOne({ phone }).select('_id');
        }
      }
      if (p) parentIds.set(phone, p._id as Types.ObjectId);
    }

    let created = 0;
    for (const c of plan.toCreate) {
      const parentId = parentIds.get(c.phone);
      if (!parentId) continue;
      try {
        await ParentLink.create({
          parentId,
          studentId: c.studentId,
          schoolId,
          relation: 'other',
          status: 'active',
          source: 'phone_match',
          createdBy: adminId,
          confirmedBy: adminId,
          confirmedAt: now,
        });
        created++;
      } catch (e) {
        if (!isDuplicateKeyError(e)) throw e; // parallel confirm: allaqachon bor
      }
    }
    await auditService.log({
      userId: actor.id,
      schoolId,
      action: 'parent.link.bulk_create',
      entity: 'parent_link',
      after: { source: 'phone_match', classId: input.classId ?? null, created, newParents },
      ip: actor.ip,
    });
    return { created, newParents, skipped: plan.toCreate.length - created };
  },
};
