import { Types } from 'mongoose';
import type { Ctx } from '../../core/context';
import { AppError } from '../../core/errors';
import { ClassModel } from '../../models/Class';
import { Parent } from '../../models/Parent';
import { PARENT_RELATIONS, ParentLink, type ParentRelation } from '../../models/ParentLink';
import { ParentImportSession, type ParentImportRow } from '../../models/ParentImportSession';
import { Student } from '../../models/Student';
import { isDuplicateKeyError, isId } from '../../utils/helpers';
import { parseUzPhone, isUzMobile } from '../../utils/phone';
import { classKeyOf, nameKeyOf } from '../../utils/text';
import { auditService } from '../audit/audit.service';
import { assertSafeXlsx, asText } from '../students/students.excel';
import {
  buildParentsErrorsFile,
  parseParentsSheet,
  type ParentRawRow,
} from './parents-import.excel';

const SESSION_TTL_MS = 30 * 60_000;
const MAX_CHANGED_SAMPLE = 100;

const RELATION_WORDS: Record<ParentRelation, string[]> = {
  father: ['ota', 'otasi', 'father', 'dada'],
  mother: ['ona', 'onasi', 'mother', 'oyi'],
  guardian: ['vasiy', 'vasiysi', 'guardian', 'homiy'],
  other: ['boshqa', 'other', 'qarindosh'],
};

function parseRelation(raw: string): ParentRelation | null {
  const t = raw
    .toLowerCase()
    .replace(/[.'’ʻʼ`]/g, '')
    .trim();
  if (!t) return null;
  for (const rel of PARENT_RELATIONS) if (RELATION_WORDS[rel].includes(t)) return rel;
  return null;
}

const PHONE_ISSUE_TEXT: Record<string, string> = {
  empty: 'Telefon kiritilmagan',
  foreign: "Chet el raqami (faqat O'zbekiston raqamlari)",
  multiple: "Bir qatorda bitta telefon bo'lishi kerak",
  invalid: "Telefon formati noto'g'ri",
};

interface StudentInfo {
  id: string;
  fullName: string;
  classId: string;
  studentCode: string | null;
  nameKey: string;
}

const sessionOf = (schoolId: string, userId: string, importId: string) => {
  const notFound = AppError.notFound('Import sessiyasi topilmadi yoki muddati tugagan');
  if (!isId(importId)) throw notFound;
  return { notFound, filter: { _id: importId, schoolId, userId } };
};

export const parentsImportService = {
  async preview(ctx: Ctx, schoolId: string, file: { buffer: Buffer; originalname: string }) {
    await assertSafeXlsx(file.buffer);
    const raws = await parseParentsSheet(file.buffer);

    // Sinflar (shu maktab, arxivlanmagan): kalit -> id lar; id -> nom
    const classes = await ClassModel.find({ schoolId, isArchived: false }).select('name').lean();
    const classNameById = new Map(classes.map((c) => [String(c._id), c.name]));
    const classIdsByKey = new Map<string, Set<string>>();
    for (const c of classes) {
      const k = classKeyOf(c.name);
      if (!classIdsByKey.has(k)) classIdsByKey.set(k, new Set());
      classIdsByKey.get(k)!.add(String(c._id));
    }

    // 1-bosqich: hujayralarni tekshirish
    type Parsed = {
      raw: ParentRawRow;
      row: ParentImportRow;
      phone: string | null;
      relation: ParentRelation | null;
      nameKey: string;
    };
    const parsed: Parsed[] = raws.map((raw) => {
      const c = raw.cells;
      const errors: string[] = [];
      const warnings: string[] = [];
      const studentCode = asText(c.studentCode, 80);
      const studentName = asText(c.studentName, 150);
      const className = asText(c.className, 50);
      const parentName = asText(c.parentName, 150);
      const phoneRaw = asText(c.phone, 60);
      const relationRaw = asText(c.relation, 30);

      if (studentCode.length > 50) errors.push('ID 50 belgidan oshmasligi kerak');
      if (!studentCode && (!studentName || !className)) {
        errors.push("O'quvchi aniqlanmadi: ID yoki F.I.O. va sinf kiritilishi kerak");
      }
      if (parentName.length < 2) errors.push('Ota-ona F.I.O. kiritilmagan yoki juda qisqa');
      else if (parentName.length > 100) errors.push('Ota-ona F.I.O. 100 belgidan oshmasligi kerak');
      else if (/^[=+\-@]/.test(parentName))
        errors.push("Ota-ona F.I.O. noto'g'ri belgi bilan boshlanadi");

      const ph = parseUzPhone(phoneRaw);
      if (!ph.phone) errors.push(PHONE_ISSUE_TEXT[ph.issue ?? 'invalid']);
      else if (!isUzMobile(ph.phone)) {
        warnings.push("Raqam mobil operator kodiga o'xshamaydi: Telegram/SMS ishlamasligi mumkin");
      }
      const relation = parseRelation(relationRaw);
      if (!relation) {
        errors.push(
          relationRaw
            ? "'Kim' noto'g'ri (ota, ona, vasiy yoki boshqa bo'lishi kerak)"
            : "'Kim' kiritilmagan",
        );
      }

      return {
        raw,
        phone: ph.phone,
        relation,
        nameKey: nameKeyOf(studentName),
        row: {
          row: raw.row,
          status: errors.length ? 'error' : 'create',
          data: {
            studentCode: studentCode || null,
            studentName,
            className,
            parentName,
            phone: ph.phone ?? phoneRaw,
            relation: relation ?? relationRaw,
          },
          studentId: null,
          student: null,
          errors,
          warnings,
        },
      };
    });

    // 2-bosqich: o'quvchilarni topish (faqat shu maktab, faol)
    const ok = parsed.filter((p) => p.row.status !== 'error');
    const codes = [
      ...new Set(ok.map((p) => p.row.data.studentCode).filter((x): x is string => !!x)),
    ];
    const nameKeys = [...new Set(ok.filter((p) => !p.row.data.studentCode).map((p) => p.nameKey))];
    const found = ok.length
      ? await Student.find({
          schoolId,
          isDeleted: false,
          status: 'active',
          $or: [{ studentCode: { $in: codes } }, { nameKey: { $in: nameKeys } }],
        })
          .select('fullName nameKey classId studentCode')
          .lean()
      : [];
    const infos: StudentInfo[] = found.map((s) => ({
      id: String(s._id),
      fullName: s.fullName,
      classId: String(s.classId),
      studentCode: s.studentCode ?? null,
      nameKey: s.nameKey,
    }));
    const byCode = new Map<string, StudentInfo[]>();
    const byName = new Map<string, StudentInfo[]>();
    for (const s of infos) {
      if (s.studentCode) byCode.set(s.studentCode, [...(byCode.get(s.studentCode) ?? []), s]);
      byName.set(s.nameKey, [...(byName.get(s.nameKey) ?? []), s]);
    }

    for (const p of ok) {
      const d = p.row.data;
      let matches: StudentInfo[];
      if (d.studentCode) matches = byCode.get(d.studentCode) ?? [];
      else {
        const classIds = classIdsByKey.get(classKeyOf(d.className));
        if (!classIds) {
          p.row.errors.push(`Sinf topilmadi: ${d.className}`);
          p.row.status = 'error';
          continue;
        }
        matches = (byName.get(p.nameKey) ?? []).filter((s) => classIds.has(s.classId));
      }
      if (matches.length === 0) {
        p.row.errors.push(
          d.studentCode ? `O'quvchi topilmadi (ID: ${d.studentCode})` : "O'quvchi topilmadi",
        );
        p.row.status = 'error';
      } else if (matches.length > 1) {
        p.row.errors.push("Bir nechta mos o'quvchi topildi: ID bilan aniqlashtiring");
        p.row.status = 'error';
      } else {
        const s = matches[0];
        p.row.studentId = s.id;
        p.row.student = { fullName: s.fullName, className: classNameById.get(s.classId) ?? '' };
      }
    }

    // 3-bosqich: fayl ichida takror, mavjud Parent va linklar
    const resolved = parsed.filter((p) => p.row.status !== 'error');
    const firstRowOf = new Map<string, number>();
    const phoneNames = new Map<string, string>();
    for (const p of resolved) {
      const key = `${p.phone}|${p.row.studentId}`;
      const first = firstRowOf.get(key);
      if (first !== undefined) {
        p.row.status = 'error';
        p.row.errors.push(`Faylda ${first}-qator bilan takrorlangan (bir xil ota-ona va o'quvchi)`);
      } else firstRowOf.set(key, p.row.row);
    }
    const live = resolved.filter((p) => p.row.status !== 'error');
    const phones = [...new Set(live.map((p) => p.phone as string))];
    const parents = phones.length
      ? await Parent.find({ phone: { $in: phones } })
          .select('phone fullName')
          .lean()
      : [];
    const parentByPhone = new Map(parents.map((x) => [x.phone, x]));
    const links = parents.length
      ? await ParentLink.find({
          schoolId,
          parentId: { $in: parents.map((x) => x._id) },
          studentId: { $in: live.map((p) => p.row.studentId as string) },
        })
          .select('parentId studentId status')
          .lean()
      : [];
    const linkOf = new Map(links.map((l) => [`${l.parentId}|${l.studentId}`, l.status]));

    const seenNewPhones = new Set<string>();
    for (const p of live) {
      const phone = p.phone as string;
      const parent = parentByPhone.get(phone);
      if (parent) {
        const st = linkOf.get(`${parent._id}|${p.row.studentId}`);
        if (st === 'blocked') {
          p.row.status = 'error';
          p.row.errors.push(
            "Bog'lanish bloklangan: import ochmaydi (Ota-onalar bo'limidan oching)",
          );
        } else if (st) {
          p.row.status = 'exists';
          if (st === 'pending') {
            p.row.warnings.push("Bog'lanish tasdiq kutmoqda (pending): o'tkazib yuboriladi");
          }
        } else {
          p.row.status = 'link';
          if (nameKeyOf(parent.fullName) !== nameKeyOf(p.row.data.parentName)) {
            p.row.warnings.push("Bu raqamda ota-ona hisobi bor: uning ismi o'zgarmaydi");
          }
        }
      } else if (seenNewPhones.has(phone)) {
        // Shu faylning oldingi qatori Parent ni yaratadi: bu qator unga link qo'shadi
        p.row.status = 'link';
        if (nameKeyOf(phoneNames.get(phone) ?? '') !== nameKeyOf(p.row.data.parentName)) {
          p.row.warnings.push(
            'Shu raqam faylda boshqa ism bilan ham bor: birinchi qatordagi ism ishlatiladi',
          );
        }
      } else {
        p.row.status = 'create';
        seenNewPhones.add(phone);
        phoneNames.set(phone, p.row.data.parentName);
      }
    }

    const rows = parsed.map((p) => p.row);
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    const session = await ParentImportSession.create({
      schoolId,
      userId: ctx.actor.id,
      fileName: file.originalname.slice(0, 200),
      rows,
      expiresAt,
    });
    const count = (s: ParentImportRow['status']) => rows.filter((r) => r.status === s).length;
    return {
      importId: session.id as string,
      expiresAt,
      summary: {
        total: rows.length,
        create: count('create'),
        link: count('link'),
        exists: count('exists'),
        error: count('error'),
        newParents: seenNewPhones.size,
        warnings: rows.filter((r) => r.warnings.length > 0).length,
      },
      rows,
    };
  },

  async confirm(ctx: Ctx, schoolId: string, importId: string) {
    const { notFound, filter } = sessionOf(schoolId, ctx.actor.id, importId);
    const session = await ParentImportSession.findOneAndUpdate(
      { ...filter, consumed: false, expiresAt: { $gt: new Date() } },
      { consumed: true },
    );
    if (!session) {
      if (await ParentImportSession.exists({ ...filter, consumed: true })) {
        throw AppError.conflict('Bu import allaqachon tasdiqlangan');
      }
      throw notFound;
    }

    try {
      const rows = session.rows as ParentImportRow[];
      const todo = rows.filter((r) => r.status === 'create' || r.status === 'link');
      const adminId = new Types.ObjectId(ctx.actor.id);

      // Holat qayta tekshiriladi: o'quvchilar hanuz faol va shu maktabda
      const students = todo.length
        ? await Student.find({
            _id: { $in: todo.map((r) => r.studentId as string) },
            schoolId,
            isDeleted: false,
            status: 'active',
          })
            .select('_id')
            .lean()
        : [];
      const activeStudents = new Set(students.map((s) => String(s._id)));
      const parentByPhone = new Map<string, Types.ObjectId>();
      const knownParents = todo.length
        ? await Parent.find({ phone: { $in: [...new Set(todo.map((r) => r.data.phone))] } })
            .select('_id phone')
            .lean()
        : [];
      for (const p of knownParents) parentByPhone.set(p.phone, p._id as Types.ObjectId);

      let created = 0;
      let linked = 0;
      let newParents = 0;
      const changed: { row: number; reason: string }[] = [];
      const skipChanged = (row: number, reason: string) => {
        if (changed.length < MAX_CHANGED_SAMPLE) changed.push({ row, reason });
      };
      let changedCount = 0;

      for (const r of todo) {
        const studentId = r.studentId as string;
        if (!activeStudents.has(studentId)) {
          changedCount++;
          skipChanged(r.row, "O'quvchi topilmadi yoki faol emas");
          continue;
        }
        const phone = r.data.phone;
        let parentId = parentByPhone.get(phone);
        let madeParent = false;
        if (!parentId) {
          // Parolsiz: faqat taklif kodi yoki Telegram bilan faollashadi (P1)
          try {
            const p = await Parent.create({ phone, fullName: r.data.parentName });
            parentId = p._id as Types.ObjectId;
            madeParent = true;
          } catch (e) {
            if (!isDuplicateKeyError(e)) throw e;
            const p = await Parent.findOne({ phone }).select('_id');
            parentId = p?._id as Types.ObjectId | undefined;
          }
          if (!parentId) {
            changedCount++;
            skipChanged(r.row, 'Ota-ona yaratilmadi');
            continue;
          }
          parentByPhone.set(phone, parentId);
          if (madeParent) newParents++;
        }

        const existing = await ParentLink.findOne({ parentId, studentId }).select('status').lean();
        if (existing) {
          changedCount++;
          skipChanged(
            r.row,
            existing.status === 'blocked' ? "Bog'lanish bloklangan" : "Bog'lanish allaqachon bor",
          );
          continue;
        }
        try {
          await ParentLink.create({
            parentId,
            studentId,
            schoolId,
            relation: r.data.relation as ParentRelation,
            status: 'active',
            source: 'import',
            createdBy: adminId,
            confirmedBy: adminId,
            confirmedAt: new Date(),
          });
        } catch (e) {
          if (!isDuplicateKeyError(e)) throw e;
          changedCount++;
          skipChanged(r.row, "Bog'lanish allaqachon bor");
          continue;
        }
        if (madeParent) created++;
        else linked++;
      }

      const result = {
        created,
        linked,
        newParents,
        skipped: rows.filter((r) => r.status === 'exists').length + changedCount,
        failed: rows.filter((r) => r.status === 'error').length,
        changed,
      };
      await auditService.log({
        userId: ctx.actor.id,
        schoolId,
        action: 'parent.link.import',
        entity: 'parent_link',
        entityId: session.id,
        after: {
          source: 'import',
          created,
          linked,
          newParents,
          skipped: result.skipped,
          failed: result.failed,
          fileName: session.fileName,
        },
        ip: ctx.ip,
      });
      return result;
    } catch (e) {
      // Kutilmagan xato: sessiya qayta ishlatilsin (qayta ishga tushirish idempotent: mavjud linklar o'tkaziladi)
      await ParentImportSession.updateOne({ _id: session._id }, { consumed: false });
      throw e;
    }
  },

  async errorsFile(ctx: Ctx, schoolId: string, importId: string): Promise<Buffer> {
    const { notFound, filter } = sessionOf(schoolId, ctx.actor.id, importId);
    const session = await ParentImportSession.findOne(filter);
    if (!session) throw notFound;
    return buildParentsErrorsFile(session.rows as ParentImportRow[]);
  },
};
