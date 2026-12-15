import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { AcademicYear } from '../../models/AcademicYear';
import { Lead, LEAD_OPEN_STAGES, type LeadFunnelStage } from '../../models/Lead';
import { LeadActivity } from '../../models/LeadActivity';
import {
  LeadImportSession,
  type LeadImportRow,
  type LeadImportStatus,
} from '../../models/LeadImportSession';
import { User } from '../../models/User';
import { clock, tashkentDate } from '../../utils/clock';
import { buildUtcDate, excelSerialToDate, fmtDate } from '../../utils/dates';
import { isId } from '../../utils/helpers';
import { parseUzPhone } from '../../utils/phone';
import { cleanText, nameKeyOf } from '../../utils/text';
import { auditService } from '../audit/audit.service';
import { assertSafeXlsx, asText, parseBirthDate, type RawCell } from '../students/students.excel';
import {
  buildLeadsErrorsFile,
  parseLeadsSheet,
  matchName,
  RELATION_NAMES,
  SOURCE_NAMES,
  STAGE_NAMES,
  LEAD_COLUMNS,
  type LeadColumnKey,
} from './leads.import.excel';
import type { LeadCtx } from './leads.gate';
import { similarNames } from './leads.shared';

const SESSION_TTL_MS = 60 * 60_000;
const INSERT_CHUNK = 200;

const PHONE_ISSUE_TEXT: Record<string, string> = {
  empty: 'Telefon kiritilmagan',
  foreign: "Chet el raqami (faqat O'zbekiston raqamlari)",
  multiple: "Bir qatorda bitta telefon bo'lishi kerak",
  invalid: "Telefon formati noto'g'ri",
};

const FORMULA_START = /^[=+\-@]/;

/** "kk.oo.yyyy", "yyyy-mm-dd", Date yoki Excel seriyasi -> "YYYY-MM-DD" (Toshkent sanasi sifatida) */
function parseDay(v: RawCell): string | null {
  let date: Date | null = null;
  if (v instanceof Date) {
    date = buildUtcDate(v.getUTCFullYear(), v.getUTCMonth() + 1, v.getUTCDate());
  } else if (typeof v === 'number') {
    const d = excelSerialToDate(v);
    date = d && buildUtcDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  } else if (typeof v === 'string') {
    const s = v.trim();
    let m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(s);
    if (m) date = buildUtcDate(Number(m[3]), Number(m[2]), Number(m[1]));
    else if ((m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s)))
      date = buildUtcDate(Number(m[1]), Number(m[2]), Number(m[3]));
  }
  return date ? fmtDate(date) : null;
}

const yearKey = (s: string) => cleanText(s).replace(/[–—]/g, '-').replace(/\s+/g, '').toLowerCase();

/** Toshkent kuni boshi (UTC+5): hisobot kogortasi to'g'ri kunga tushishi uchun */
const dayStart = (day: string) => new Date(`${day}T00:00:00+05:00`);

interface Parsed {
  row: LeadImportRow;
  phone: string | null;
}

const sessionOf = (schoolId: string, userId: string, sessionId: string) => {
  const notFound = AppError.notFound('Import sessiyasi topilmadi yoki muddati tugagan');
  if (!isId(sessionId)) throw notFound;
  return { notFound, filter: { _id: sessionId, schoolId, userId } };
};

/** Shu maktabdagi ochiq lidlar ichidan (telefon + o'xshash ism) takror topadi: telefon -> lidlar */
async function openLeadsByPhones(schoolId: string, phones: string[]) {
  const map = new Map<string, { id: string; nameKey: string }[]>();
  if (!phones.length) return map;
  const leads = await Lead.find({
    schoolId,
    isDeleted: false,
    stage: { $in: [...LEAD_OPEN_STAGES] },
    piiPurgedAt: null,
    $or: [{ phone: { $in: phones } }, { phone2: { $in: phones } }],
  })
    .select('phone phone2 nameKey')
    .lean();
  for (const l of leads) {
    for (const p of [l.phone, l.phone2]) {
      if (!p) continue;
      const arr = map.get(p) ?? [];
      arr.push({ id: String(l._id), nameKey: l.nameKey });
      map.set(p, arr);
    }
  }
  return map;
}

export const leadImportService = {
  async preview(lc: LeadCtx, file: { buffer: Buffer; originalname: string }) {
    const { ctx, schoolId, settings } = lc;
    await assertSafeXlsx(file.buffer);
    const raws = await parseLeadsSheet(file.buffer);

    const [years, staff] = await Promise.all([
      AcademicYear.find({ schoolId }).select('name').lean(),
      User.find({ role: 'school_admin', schoolId, isActive: true }).select('username').lean(),
    ]);
    const yearByKey = new Map(years.map((y) => [yearKey(y.name), String(y._id)]));
    const ownerByLogin = new Map(staff.map((u) => [u.username.toLowerCase(), String(u._id)]));
    const reasonByKey = new Map(settings.lostReasons.map((r) => [nameKeyOf(r), r]));
    const today = tashkentDate(clock.now());

    const parsed: Parsed[] = raws.map((raw) => {
      const c = raw.cells;
      const errors: string[] = [];
      const rawText = {} as Record<string, string>;
      for (const k of Object.keys(LEAD_COLUMNS) as LeadColumnKey[]) rawText[k] = asText(c[k], 300);

      const childFullName = asText(c.childName, 100);
      if (childFullName.length < 2) errors.push('Bola F.I.Sh. kiritilmagan yoki juda qisqa');
      else if (FORMULA_START.test(childFullName))
        errors.push("Bola F.I.Sh. noto'g'ri belgi bilan boshlanadi");

      const contactName = asText(c.contactName, 100);
      if (FORMULA_START.test(contactName))
        errors.push("Ota-ona ismi noto'g'ri belgi bilan boshlanadi");

      const ph = parseUzPhone(asText(c.phone, 60));
      if (!ph.phone) errors.push(PHONE_ISSUE_TEXT[ph.issue ?? 'invalid']!);

      let relation = 'other';
      const relRaw = asText(c.relation, 30);
      if (relRaw) {
        const r = matchName(RELATION_NAMES, relRaw);
        if (r) relation = r;
        else errors.push("'Kim' noto'g'ri (ona, ota yoki boshqa bo'lishi kerak)");
      }

      let birthDate: string | null = null;
      if (asText(c.birthDate, 30)) {
        const b = parseBirthDate(c.birthDate);
        if (b.error) errors.push(b.error);
        else birthDate = b.value;
      }

      let targetGrade: number | null = null;
      const gradeRaw = asText(c.targetGrade, 20);
      if (gradeRaw) {
        const n = /^\d{1,2}$/.test(gradeRaw) ? Number(gradeRaw) : NaN;
        if (Number.isInteger(n) && n >= 0 && n <= 11) targetGrade = n;
        else errors.push("Maqsad sinf 0 dan 11 gacha butun son bo'lishi kerak");
      }

      let targetAcademicYearId: string | null = null;
      const yearRaw = asText(c.year, 40);
      if (yearRaw) {
        targetAcademicYearId = yearByKey.get(yearKey(yearRaw)) ?? null;
        if (!targetAcademicYearId) errors.push(`O'quv yili topilmadi: ${yearRaw}`);
      }

      let source = 'other';
      const srcRaw = asText(c.source, 40);
      if (srcRaw) {
        const s = matchName(SOURCE_NAMES, srcRaw);
        if (s) source = s;
        else errors.push(`Manba noma'lum: ${srcRaw}`);
      }

      let stage = 'new';
      const stageRaw = asText(c.stage, 40);
      if (stageRaw) {
        const s = matchName(STAGE_NAMES, stageRaw);
        if (!s) errors.push(`Bosqich noma'lum: ${stageRaw}`);
        else if (s === 'won') {
          errors.push(
            "'Qabul qilindi' bosqichi import qilinmaydi: lidni qabul ustasi orqali aylantiring",
          );
        } else stage = s;
      }

      let lostReason: string | null = null;
      const reasonRaw = asText(c.lostReason, 80);
      if (stage === 'lost') {
        if (!reasonRaw) errors.push('Rad etilgan lid uchun sabab majburiy');
        else {
          lostReason = reasonByKey.get(nameKeyOf(reasonRaw)) ?? null;
          if (!lostReason) errors.push("Rad etish sababi sozlamalardagi ro'yxatda yo'q");
        }
      }

      let ownerId: string | null = null;
      const loginRaw = asText(c.owner, 60).toLowerCase();
      if (loginRaw) {
        ownerId = ownerByLogin.get(loginRaw) ?? null;
        if (!ownerId)
          errors.push(`Mas'ul topilmadi yoki faol maktab administratori emas: ${loginRaw}`);
      }

      let createdOn: string | null = null;
      const hasDate = c.createdOn !== null && String(c.createdOn).trim() !== '';
      if (hasDate) {
        createdOn = parseDay(c.createdOn);
        if (!createdOn) errors.push("Murojaat sanasi noto'g'ri (kk.oo.yyyy)");
        else if (createdOn > today) {
          errors.push('Murojaat sanasi kelajakda bo‘lishi mumkin emas');
          createdOn = null;
        } else if (createdOn < '2000-01-01') {
          errors.push("Murojaat sanasi noto'g'ri");
          createdOn = null;
        }
      }

      const note = asText(c.note, 500);
      return {
        phone: ph.phone,
        row: {
          row: raw.row,
          status: errors.length ? 'error' : 'new',
          errors,
          duplicateOfId: null,
          raw: rawText,
          mapped: {
            childFullName,
            nameKey: nameKeyOf(childFullName),
            phone: ph.phone,
            contactName,
            relation,
            birthDate,
            targetGrade,
            targetAcademicYearId,
            source,
            stage,
            lostReason,
            ownerId,
            createdOn,
            note,
          },
        },
      };
    });

    // Takror: bazadagi ochiq lid (telefon + o'xshash ism) va fayl ichida
    const ok = parsed.filter((p) => p.row.status !== 'error');
    const byPhone = await openLeadsByPhones(schoolId, [...new Set(ok.map((p) => p.phone!))]);
    const seen = new Map<string, string[]>();
    for (const p of ok) {
      const key = p.row.mapped.nameKey;
      const dbDup = (byPhone.get(p.phone!) ?? []).find((l) => similarNames(key, l.nameKey));
      if (dbDup) {
        p.row.status = 'duplicate';
        p.row.duplicateOfId = dbDup.id;
        continue;
      }
      const prev = seen.get(p.phone!) ?? [];
      if (prev.some((k) => similarNames(key, k))) {
        p.row.status = 'fileDuplicate';
        continue;
      }
      prev.push(key);
      seen.set(p.phone!, prev);
    }

    const rows = parsed.map((p) => p.row);
    const session = await LeadImportSession.create({
      schoolId,
      userId: ctx.actor.id,
      fileName: file.originalname.slice(0, 200),
      rows,
      expiresAt: new Date(clock.now().getTime() + SESSION_TTL_MS),
    });
    return {
      sessionId: session.id as string,
      fileName: session.fileName,
      expiresAt: session.expiresAt,
      counts: countOf(rows),
      rows: rows.map(toRowDto),
    };
  },

  async commit(lc: LeadCtx, sessionId: string, skipDuplicates: boolean) {
    const { ctx, schoolId } = lc;
    const { notFound, filter } = sessionOf(schoolId, ctx.actor.id, sessionId);
    // Bir martalik: atomik band qilish
    const session = await LeadImportSession.findOneAndUpdate(
      { ...filter, consumed: false, expiresAt: { $gt: clock.now() } },
      { $set: { consumed: true } },
      { returnDocument: 'after' },
    );
    if (!session) {
      const exists = await LeadImportSession.exists({ ...filter, expiresAt: { $gt: clock.now() } });
      if (exists) throw AppError.conflict('Bu import allaqachon bajarilgan');
      throw notFound;
    }

    const now = clock.now();
    const rows = session.rows as LeadImportRow[];
    const wanted = rows.filter(
      (r) =>
        r.status === 'new' ||
        (!skipDuplicates && (r.status === 'duplicate' || r.status === 'fileDuplicate')),
    );

    // Tasdiqlashgacha yaratilgan takrorlarni qayta tekshirish (faqat o'tkazib yuborilganda)
    let skippedLate = 0;
    let todo = wanted;
    if (skipDuplicates) {
      const phones = [...new Set(wanted.map((r) => r.mapped.phone!))];
      const byPhone = await openLeadsByPhones(schoolId, phones);
      todo = wanted.filter((r) => {
        const dup = (byPhone.get(r.mapped.phone!) ?? []).some((l) =>
          similarNames(r.mapped.nameKey, l.nameKey),
        );
        if (dup) skippedLate += 1;
        return !dup;
      });
    }

    const owners = new Set(
      (
        await User.find({
          _id: {
            $in: [...new Set(todo.map((r) => r.mapped.ownerId).filter((x): x is string => !!x))],
          },
          role: 'school_admin',
          schoolId,
          isActive: true,
        })
          .select('_id')
          .lean()
      ).map((u) => String(u._id)),
    );

    let created = 0;
    for (let i = 0; i < todo.length; i += INSERT_CHUNK) {
      const chunk = todo.slice(i, i + INSERT_CHUNK);
      const docs = chunk.map((r) => {
        const m = r.mapped;
        const open = (LEAD_OPEN_STAGES as readonly string[]).includes(m.stage);
        const createdAt = m.createdOn ? dayStart(m.createdOn) : now;
        const ownerId =
          m.ownerId && owners.has(m.ownerId)
            ? new Types.ObjectId(m.ownerId)
            : ctx.actor.role !== 'superadmin'
              ? new Types.ObjectId(ctx.actor.id)
              : null;
        return {
          _id: new Types.ObjectId(),
          schoolId,
          childFullName: m.childFullName,
          nameKey: m.nameKey,
          birthDate: m.birthDate ? new Date(`${m.birthDate}T00:00:00Z`) : null,
          targetGrade: m.targetGrade,
          targetAcademicYearId: m.targetAcademicYearId,
          contactName: m.contactName,
          phone: m.phone!,
          relation: m.relation,
          source: m.source,
          createdVia: 'import' as const,
          stage: m.stage,
          // 'new' lidda bosqich sanasi = murojaat sanasi; boshqasida import kuni (aniq sana noma'lum;
          // eski sana rad etilgan lidni darrov tozalash jobiga bermaslik uchun ham)
          stageChangedAt: m.stage === 'new' ? createdAt : now,
          lostReason: m.stage === 'lost' ? m.lostReason : null,
          ownerId,
          maxStage: (open ? m.stage : 'new') as LeadFunnelStage,
          duplicateOf: r.duplicateOfId ? new Types.ObjectId(r.duplicateOfId) : null,
          createdBy: ctx.actor.id,
          createdAt,
          updatedAt: now,
        };
      });
      const inserted = await Lead.insertMany(docs, { ordered: false, timestamps: false });
      await LeadActivity.insertMany(
        inserted.map((d, idx) => ({
          schoolId,
          leadId: d._id,
          type: 'system',
          text: chunk[idx]!.mapped.note
            ? `Excel'dan import. Izoh: ${chunk[idx]!.mapped.note}`
            : "Excel'dan import",
          by: ctx.actor.id,
          at: now,
        })),
        { ordered: false },
      );
      created += inserted.length;
    }

    const counts = countOf(rows);
    // O'tkazib yuborilgan = takrorlar (oldindan ko'rishdagi va tasdiqlashgacha paydo bo'lganlar); xato qatorlar alohida
    const skipped = rows.length - created - counts.error;
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'lead.import',
      entity: 'lead_import',
      entityId: session.id,
      after: {
        created,
        skipped,
        errors: counts.error,
        skipDuplicates,
        fileName: session.fileName,
      },
      ip: ctx.ip,
    });
    return {
      created,
      skipped,
      counts,
      errors: counts.error,
    };
  },

  async errorsFile(lc: LeadCtx, sessionId: string) {
    const { filter, notFound } = sessionOf(lc.schoolId, lc.ctx.actor.id, sessionId);
    const session = await LeadImportSession.findOne({
      ...filter,
      expiresAt: { $gt: clock.now() },
    }).lean();
    if (!session) throw notFound;
    return buildLeadsErrorsFile(session.rows as LeadImportRow[]);
  },
};

function countOf(rows: LeadImportRow[]) {
  const c: Record<LeadImportStatus | 'total', number> = {
    total: rows.length,
    new: 0,
    duplicate: 0,
    fileDuplicate: 0,
    error: 0,
  };
  for (const r of rows) c[r.status] += 1;
  return c;
}

function toRowDto(r: LeadImportRow) {
  return {
    row: r.row,
    status: r.status,
    errors: r.errors,
    duplicateOfId: r.duplicateOfId,
    mapped: r.mapped,
  };
}
