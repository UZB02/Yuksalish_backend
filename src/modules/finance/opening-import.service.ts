import { createHash } from 'crypto';
import mongoose, { type ClientSession } from 'mongoose';
import type { Ctx } from '../../core/context';
import { AppError } from '../../core/errors';
import { BulkOperation } from '../../models/BulkOperation';
import { ClassModel } from '../../models/Class';
import { LedgerEntry } from '../../models/LedgerEntry';
import { OpeningImportSession, type OpeningImportRow } from '../../models/OpeningImportSession';
import { Student } from '../../models/Student';
import { isDuplicateKeyError, isId } from '../../utils/helpers';
import { classKeyOf, nameKeyOf } from '../../utils/text';
import { assertSafeXlsx, asText } from '../students/students.excel';
import {
  bulkResponse,
  findOperation,
  hashOf,
  isBulkKeyRace,
  replayOrConflict,
} from './bulk.shared';
import { auditFinance } from './finance.audit';
import { getFinanceSettings } from './finance.config';
import { financeCtx, isSuperadminCtx } from './finance.runtime';
import { parseAmountCell, parseOpeningSheet, buildOpeningErrorsFile } from './opening-import.excel';
import { nextOpeningVersions, openingKey, withBalanceRetry } from './opening.service';
import { ledgerService } from './ledger.service';

const SESSION_TTL_MS = 30 * 60_000;

type Candidate = OpeningImportRow & { studentId: string; signedAmount: number };

interface StudentState {
  active: boolean;
  classId: string;
  openingId: string | null;
}

const sessionOf = (schoolId: string, userId: string, importId: string) => {
  const notFound = AppError.notFound('Import sessiyasi topilmadi yoki muddati tugagan');
  if (!isId(importId)) throw notFound;
  return { notFound, filter: { _id: importId, schoolId, userId } };
};

/**
 * Preview va tasdiq UCHUN YAGONA holat hisobi: o'quvchi faolligi, sinfi va faol opening id si.
 * `previewHash` shu holatdan olinadi: preview va tasdiq orasida har qanday o'zgarish xeshni buzadi.
 */
async function stateOf(
  schoolId: string,
  cands: Candidate[],
  session?: ClientSession,
): Promise<{ states: Map<string, StudentState>; hash: string }> {
  const ids = [...new Set(cands.map((c) => c.studentId))];
  const s = session ?? null;
  const [students, openings] = ids.length
    ? await Promise.all([
        Student.find({ _id: { $in: ids }, schoolId, isDeleted: false })
          .session(s)
          .select('status classId')
          .lean(),
        LedgerEntry.find({
          schoolId,
          studentId: { $in: ids },
          type: 'opening_balance',
          reversedById: null,
        })
          .session(s)
          .select('studentId')
          .lean(),
      ])
    : [[], []];
  const stu = new Map(students.map((x) => [String(x._id), x]));
  const opn = new Map(openings.map((x) => [String(x.studentId), String(x._id)]));
  const states = new Map<string, StudentState>();
  for (const id of ids) {
    const x = stu.get(id);
    states.set(id, {
      active: !!x && x.status === 'active',
      classId: x ? String(x.classId) : '',
      openingId: opn.get(id) ?? null,
    });
  }
  const hash = hashOf({
    v: 1,
    kind: 'opening.import',
    rows: cands.map((c) => {
      const st = states.get(c.studentId) as StudentState;
      return [c.row, c.studentId, c.signedAmount, c.data.note, st.active, st.classId, st.openingId];
    }),
  });
  return { states, hash };
}

/** Holatga qarab qator statusi: faol emas -> error, faol opening bor -> exists, aks holda ok */
function applyState(c: Candidate, st: StudentState, threshold: number): void {
  c.existingEntryId = null;
  c.errors = c.errors.filter((e) => !e.startsWith("O'quvchi faol emas"));
  if (!st.active) {
    c.status = 'error';
    c.errors.push("O'quvchi faol emas (o'chirilgan, arxivlangan yoki chiqib ketgan)");
  } else if (st.openingId) {
    c.status = 'exists';
    c.existingEntryId = st.openingId;
  } else c.status = 'ok';
  c.needsSuperadmin = c.status === 'ok' && Math.abs(c.signedAmount) > threshold;
}

const isCand = (r: OpeningImportRow): r is Candidate =>
  r.studentId !== null && r.signedAmount !== null;

export const openingImportService = {
  async preview(ctx: Ctx, schoolId: string, file: { buffer: Buffer; originalname: string }) {
    await assertSafeXlsx(file.buffer);
    const fileHash = createHash('sha256').update(file.buffer).digest('hex');
    const raws = await parseOpeningSheet(file.buffer);

    const classes = await ClassModel.find({ schoolId, isArchived: false }).select('name').lean();
    const classNameById = new Map(classes.map((c) => [String(c._id), c.name]));
    const classIdsByKey = new Map<string, Set<string>>();
    for (const c of classes) {
      const k = classKeyOf(c.name);
      if (!classIdsByKey.has(k)) classIdsByKey.set(k, new Set());
      classIdsByKey.get(k)!.add(String(c._id));
    }

    // 1-bosqich: hujayralarni tekshirish
    const parsed = raws.map((raw) => {
      const c = raw.cells;
      const errors: string[] = [];
      const studentCode = asText(c.studentCode, 80);
      const studentName = asText(c.studentName, 150);
      const className = asText(c.className, 50);
      const note = asText(c.note, 300);
      const debtText = asText(c.debt, 40);
      const advanceText = asText(c.advance, 40);
      if (studentCode.length > 50) errors.push('Kod 50 belgidan oshmasligi kerak');
      if (!studentCode && (!studentName || !className))
        errors.push("O'quvchi aniqlanmadi: kod yoki F.I.Sh. va sinf kiritilishi kerak");

      const debt = parseAmountCell(c.debt);
      const adv = parseAmountCell(c.advance);
      let kind: 'debt' | 'advance' | null = null;
      let amount: number | null = null;
      if (!debt.empty && 'error' in debt) errors.push(`Qarz: ${debt.error}`);
      if (!adv.empty && 'error' in adv) errors.push(`Avans: ${adv.error}`);
      if (!debt.empty && !adv.empty)
        errors.push("Qarz va avans ikkalasi kiritilgan: faqat bittasi bo'lishi kerak");
      else if (debt.empty && adv.empty) errors.push('Qarz yoki avans summasi kiritilmagan');
      else if (!debt.empty && 'value' in debt) [kind, amount] = ['debt', debt.value];
      else if (!adv.empty && 'value' in adv) [kind, amount] = ['advance', adv.value];

      const row: OpeningImportRow = {
        row: raw.row,
        status: errors.length ? 'error' : 'ok',
        data: {
          studentCode: studentCode || null,
          studentName,
          className,
          kind,
          amount,
          note: note || null,
          debtText,
          advanceText,
        },
        studentId: null,
        student: null,
        signedAmount: kind && amount ? (kind === 'debt' ? amount : -amount) : null,
        existingEntryId: null,
        needsSuperadmin: false,
        errors,
      };
      return { row, nameKey: nameKeyOf(studentName) };
    });

    // 2-bosqich: o'quvchini topish (shu maktab, o'chirilmagan; faollik keyin tekshiriladi)
    const live = parsed.filter((p) => p.row.status !== 'error');
    const codes = [
      ...new Set(live.map((p) => p.row.data.studentCode).filter((x): x is string => !!x)),
    ];
    const nameKeys = [
      ...new Set(live.filter((p) => !p.row.data.studentCode).map((p) => p.nameKey)),
    ];
    const found = live.length
      ? await Student.find({
          schoolId,
          isDeleted: false,
          $or: [{ studentCode: { $in: codes } }, { nameKey: { $in: nameKeys } }],
        })
          .select('fullName nameKey classId studentCode status')
          .lean()
      : [];
    const byCode = new Map<string, typeof found>();
    const byName = new Map<string, typeof found>();
    for (const s of found) {
      if (s.studentCode) byCode.set(s.studentCode, [...(byCode.get(s.studentCode) ?? []), s]);
      byName.set(s.nameKey, [...(byName.get(s.nameKey) ?? []), s]);
    }
    for (const p of live) {
      const d = p.row.data;
      let matches: typeof found;
      if (d.studentCode) matches = byCode.get(d.studentCode) ?? [];
      else {
        const classIds = classIdsByKey.get(classKeyOf(d.className));
        if (!classIds) {
          p.row.errors.push(`Sinf topilmadi: ${d.className}`);
          p.row.status = 'error';
          continue;
        }
        matches = (byName.get(p.nameKey) ?? []).filter((s) => classIds.has(String(s.classId)));
      }
      const active = matches.filter((s) => s.status === 'active');
      const pick = active.length > 0 ? active : matches;
      if (pick.length === 0) {
        p.row.errors.push(
          d.studentCode ? `O'quvchi topilmadi (kod: ${d.studentCode})` : "O'quvchi topilmadi",
        );
        p.row.status = 'error';
      } else if (pick.length > 1) {
        p.row.errors.push("Bir nechta mos o'quvchi topildi: kod bilan aniqlashtiring");
        p.row.status = 'error';
      } else {
        const s = pick[0]!;
        p.row.studentId = String(s._id);
        p.row.student = {
          fullName: s.fullName,
          className: classNameById.get(String(s.classId)) ?? '',
        };
      }
    }

    // 3-bosqich: fayl ichida takror (bir o'quvchi — bir qator)
    const firstRowOf = new Map<string, number>();
    for (const p of parsed) {
      if (p.row.status === 'error' || !p.row.studentId) continue;
      const first = firstRowOf.get(p.row.studentId);
      if (first !== undefined) {
        p.row.status = 'error';
        p.row.errors.push(`Faylda ${first}-qator bilan takrorlangan (bir xil o'quvchi)`);
        p.row.studentId = null; // yozilmaydi va xeshga kirmaydi (ko'rsatish uchun student qoladi)
      } else firstRowOf.set(p.row.studentId, p.row.row);
    }

    // 4-bosqich: holat (faol, mavjud opening), xesh
    const rows = parsed.map((p) => p.row);
    const cands = rows.filter(isCand);
    const settings = await getFinanceSettings(schoolId);
    const { states, hash } = await stateOf(schoolId, cands);
    for (const c of cands)
      applyState(c, states.get(c.studentId) as StudentState, settings.twoPersonThreshold);

    const prior = await BulkOperation.findOne({
      schoolId,
      kind: 'opening.import',
      'result.fileHash': fileHash,
    })
      .sort({ createdAt: -1 })
      .select('createdAt')
      .lean();

    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    const session = await OpeningImportSession.create({
      schoolId,
      userId: ctx.actor.id,
      fileName: file.originalname.slice(0, 200),
      fileHash,
      previewHash: hash,
      rows,
      expiresAt,
    });
    const okRows = cands.filter((r) => r.status === 'ok');
    const sum = (k: 'debt' | 'advance') =>
      okRows.filter((r) => r.data.kind === k).reduce((a, r) => a + (r.data.amount as number), 0);
    return {
      importId: session.id as string,
      expiresAt,
      fileName: session.fileName,
      fileHash,
      previouslyImported: prior ? prior.createdAt : null,
      previewHash: hash,
      threshold: settings.twoPersonThreshold,
      needsSuperadmin: okRows.some((r) => r.needsSuperadmin),
      summary: {
        total: rows.length,
        ok: rows.filter((r) => r.status === 'ok').length,
        exists: rows.filter((r) => r.status === 'exists').length,
        error: rows.filter((r) => r.status === 'error').length,
        debtTotal: sum('debt'),
        advanceTotal: sum('advance'),
        needsSuperadmin: okRows.filter((r) => r.needsSuperadmin).length,
      },
      rows,
    };
  },

  async confirm(
    ctx: Ctx,
    schoolId: string,
    input: { importId: string; previewHash: string; idempotencyKey: string },
  ) {
    const fctx = financeCtx(ctx, schoolId);
    const inputHash = hashOf({ kind: 'opening.import', previewHash: input.previewHash });
    const prior = await findOperation(schoolId, input.idempotencyKey);
    if (prior) return replayOrConflict(prior, 'opening.import', inputHash);

    const { notFound, filter } = sessionOf(schoolId, ctx.actor.id, input.importId);
    const sess = await OpeningImportSession.findOne(filter).lean();
    if (!sess || sess.expiresAt <= new Date()) throw notFound;
    if (sess.previewHash !== input.previewHash)
      throw AppError.conflict('previewHash mos kelmaydi: yangi preview oling', [
        { path: 'previewHash', message: 'Sessiya xeshi boshqa' },
      ]);
    const settings = await getFinanceSettings(schoolId);
    const threshold = settings.twoPersonThreshold;
    const stale = () =>
      AppError.conflict("Ro'yxat o'zgargan, qaytadan ko'rib chiqing (yangi preview oling)", [
        { path: 'previewHash', message: "Holat preview dan keyin o'zgargan" },
      ]);

    let opId: string;
    try {
      opId = await withBalanceRetry(() =>
        mongoose.connection.transaction(async (session) => {
          const [op] = await BulkOperation.create(
            [
              {
                schoolId,
                kind: 'opening.import',
                idempotencyKey: input.idempotencyKey,
                inputHash,
                result: {},
                createdBy: ctx.actor.id,
              },
            ],
            { session },
          );
          // Sessiya BIR marta ishlatiladi (parallel boshqa kalit bilan: biri yutadi)
          const taken = await OpeningImportSession.findOneAndUpdate(
            { ...filter, consumed: false, expiresAt: { $gt: new Date() } },
            { consumed: true },
            { session },
          );
          if (!taken) {
            if (await OpeningImportSession.exists({ ...filter, consumed: true }).session(session))
              throw AppError.conflict('Bu import allaqachon tasdiqlangan');
            throw notFound;
          }
          const rows = (taken.rows as OpeningImportRow[]).map((r) => ({ ...r }));
          const cands = rows.filter(isCand);
          const { states, hash } = await stateOf(schoolId, cands, session);
          if (hash !== input.previewHash) throw stale();
          for (const c of cands) applyState(c, states.get(c.studentId) as StudentState, threshold);
          const todo = cands.filter((c) => c.status === 'ok');
          if (todo.some((c) => c.needsSuperadmin) && !isSuperadminCtx(fctx))
            throw AppError.forbidden(
              `Faylda chegaradan (${threshold} so'm) katta summalar bor: tasdiqlashni faqat superadmin bajaradi`,
            );
          if (todo.length === 0)
            throw AppError.validation("Yoziladigan qator yo'q", [
              { path: 'importId', message: 'Barcha qatorlar xato yoki allaqachon mavjud' },
            ]);

          const versions = await nextOpeningVersions(
            schoolId,
            todo.map((c) => c.studentId),
            session,
          );
          const entries = await ledgerService.post(
            todo.map((c) => ({
              studentId: c.studentId,
              type: 'opening_balance' as const,
              amount: c.signedAmount,
              note: c.data.note,
              period: null,
              idempotencyKey: openingKey(c.studentId, versions.get(c.studentId) as number),
            })),
            fctx,
            session,
          );
          const debtTotal = todo
            .filter((c) => c.signedAmount > 0)
            .reduce((a, c) => a + c.signedAmount, 0);
          const advanceTotal = todo
            .filter((c) => c.signedAmount < 0)
            .reduce((a, c) => a - c.signedAmount, 0);
          op.result = {
            importId: input.importId,
            fileName: taken.fileName,
            fileHash: taken.fileHash,
            counts: {
              total: rows.length,
              created: entries.length,
              exists: cands.filter((c) => c.status === 'exists').length,
              error: rows.filter((r) => r.status === 'error').length,
            },
            debtTotal,
            advanceTotal,
            entryIds: entries.map((e) => e.id as string),
          };
          op.markModified('result');
          await op.save({ session });
          return op.id as string;
        }),
      );
    } catch (err) {
      if (isBulkKeyRace(err)) {
        const again = await findOperation(schoolId, input.idempotencyKey);
        if (again) return replayOrConflict(again, 'opening.import', inputHash);
      }
      if (isDuplicateKeyError(err))
        throw AppError.conflict(
          "Boshlang'ich qoldiq o'zgargan (parallel kiritilgan), qaytadan ko'rib chiqing",
        );
      throw err;
    }
    const op = (await BulkOperation.findOne({ _id: opId, schoolId })) as NonNullable<
      Awaited<ReturnType<typeof findOperation>>
    >;
    const r = op.result as {
      fileName: string;
      fileHash: string;
      counts: unknown;
      debtTotal: number;
      advanceTotal: number;
    };
    await auditFinance(fctx, 'finance.opening.import', 'bulk_operation', opId, null, {
      counts: r.counts,
      debtTotal: r.debtTotal,
      advanceTotal: r.advanceTotal,
      fileName: r.fileName,
      fileHash: r.fileHash,
    });
    return bulkResponse(op, false);
  },

  async errorsFile(ctx: Ctx, schoolId: string, importId: string): Promise<Buffer> {
    const { notFound, filter } = sessionOf(schoolId, ctx.actor.id, importId);
    const session = await OpeningImportSession.findOne(filter);
    if (!session) throw notFound;
    return buildOpeningErrorsFile(session.rows as OpeningImportRow[]);
  },
};
