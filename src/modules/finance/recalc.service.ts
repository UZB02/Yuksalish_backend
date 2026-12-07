import mongoose, { type ClientSession } from 'mongoose';
import type { Ctx } from '../../core/context';
import { AppError } from '../../core/errors';
import { Charge } from '../../models/Charge';
import { Contract, type ContractDoc } from '../../models/Contract';
import { ContractAmendment } from '../../models/ContractAmendment';
import { Discount } from '../../models/Discount';
import { LedgerEntry, type LedgerEntryDoc } from '../../models/LedgerEntry';
import { isId } from '../../utils/helpers';
import { recalcMonth, type ComputeAmendment } from './charges.compute';
import { auditFinance } from './finance.audit';
import { getFinanceSettings } from './finance.config';
import { financeCtx, isSuperadminCtx } from './finance.runtime';
import { isBalanceRace, ledgerService, type NewEntry } from './ledger.service';

export interface RecalcRow {
  period: string;
  /** Hozir jurnalda shu shartnoma+oy bo'yicha yig'indi (charge + discount + adjustment + storno) */
  currentNet: number;
  /** Charge snapshot'i, joriy kelishuv va chegirmalar bilan hisoblangan netto */
  newNet: number;
  delta: number;
}

export interface RecalcPreview {
  contractId: string;
  rows: RecalcRow[];
  /** Nolga teng bo'lmagan farqli oylar soni */
  months: number;
  /** Farqlar yig'indisi (ishorali) */
  total: number;
  /** Σ|farq|: chegara shu bilan solishtiriladi */
  absTotal: number;
  threshold: number;
  /** Σ|farq| > twoPersonThreshold: tasdiqlashni faqat superadmin bajaradi */
  requiresSuperadmin: boolean;
}

/**
 * Hisoblangan (Charge bor) har oy uchun yangi netto va jurnaldagi yig'indi farqi. Hech narsa yozmaydi.
 * O'tgan oylar JORIY yaxlitlash/midMonthRule sozlamasi bilan emas, Charge snapshot'i bilan solishtiriladi.
 */
export async function computeRecalcRows(
  contract: ContractDoc,
  session?: ClientSession,
): Promise<RecalcRow[]> {
  const m = await computeRecalcRowsBatch([contract], session);
  return m.get(contract.id) ?? [];
}

/**
 * Ko'p shartnoma uchun bir vaqtda (N+1 siz: har kolleksiyadan bitta `$in` so'rov). Hammasi bitta maktabniki.
 * `virtual` — hali yozilmagan qo'shimcha kelishuvlar (ommaviy summa yangilash dry-run): shartnoma id si -> kelishuv.
 * Charge'i yo'q shartnoma xaritada bo'lmaydi.
 */
export async function computeRecalcRowsBatch(
  contracts: ContractDoc[],
  session?: ClientSession,
  virtual?: Map<string, ComputeAmendment>,
): Promise<Map<string, RecalcRow[]>> {
  const out = new Map<string, RecalcRow[]>();
  if (contracts.length === 0) return out;
  const schoolId = String(contracts[0]!.schoolId);
  const s = session ?? null;
  const ids = contracts.map((c) => c._id);
  const chargesAll = await Charge.find({ schoolId, contractId: { $in: ids } })
    .session(s)
    .lean();
  if (chargesAll.length === 0) return out;
  const chargesBy = new Map<string, typeof chargesAll>();
  for (const c of chargesAll) {
    const k = String(c.contractId);
    (chargesBy.get(k) ?? chargesBy.set(k, []).get(k)!).push(c);
  }
  const withCharges = contracts.filter((c) => chargesBy.has(c.id));
  const wIds = withCharges.map((c) => c._id);
  const periods = [...new Set(chargesAll.map((c) => c.period))];

  const [settings, amendmentsAll, discountsAll, base] = await Promise.all([
    getFinanceSettings(schoolId),
    ContractAmendment.find({ schoolId, contractId: { $in: wIds } })
      .session(s)
      .lean(),
    Discount.find({ schoolId, contractId: { $in: wIds }, status: 'active' })
      .session(s)
      .lean(),
    LedgerEntry.find({
      schoolId,
      contractId: { $in: wIds },
      type: { $in: ['charge', 'discount', 'adjustment'] },
      period: { $in: periods },
    })
      .session(s)
      .select('amount period contractId')
      .lean(),
  ]);
  const reversals = base.length
    ? await LedgerEntry.find({
        schoolId,
        contractId: { $in: wIds },
        type: 'reversal',
        reversesId: { $in: base.map((b) => b._id) },
      })
        .session(s)
        .select('amount period contractId')
        .lean()
    : [];

  const group = <T extends { contractId: unknown }>(rows: T[]) => {
    const m = new Map<string, T[]>();
    for (const r of rows) {
      const k = String(r.contractId);
      (m.get(k) ?? m.set(k, []).get(k)!).push(r);
    }
    return m;
  };
  const amendBy = group(amendmentsAll);
  const discBy = group(discountsAll);
  const entryBy = group([...base, ...reversals]);

  for (const contract of withCharges) {
    const charges = [...(chargesBy.get(contract.id) ?? [])].sort((a, b) =>
      a.period.localeCompare(b.period),
    );
    const sums = new Map<string, number>();
    for (const e of entryBy.get(contract.id) ?? []) {
      if (!e.period) continue;
      sums.set(e.period, (sums.get(e.period) ?? 0) + e.amount);
    }
    const v = virtual?.get(contract.id);
    const amendments = [...(amendBy.get(contract.id) ?? []), ...(v ? [v] : [])];
    const discounts = discBy.get(contract.id) ?? [];
    out.set(
      contract.id,
      charges.map((c) => {
        const newNet = recalcMonth(contract, c, amendments, discounts, settings);
        const currentNet = sums.get(c.period) ?? 0;
        return { period: c.period, currentNet, newNet, delta: newNet - currentNet };
      }),
    );
  }
  return out;
}

/** O'tgan hisoblangan oylarga ta'sir qiluvchi o'zgarish bormi (amendment/chegirma/terminate javobida) */
export async function needsRecalc(contract: ContractDoc): Promise<boolean> {
  return (await computeRecalcRows(contract)).some((r) => r.delta !== 0);
}

/** needsRecalc natijasi true bo'lsa belgi qo'yadi (eski sana saqlanadi); false bo'lsa tegmaydi. Faqat ko'rsatish uchun */
export async function markRecalcPending(
  schoolId: string,
  contractId: unknown,
  needs: boolean,
): Promise<boolean> {
  if (needs)
    await Contract.updateOne(
      { _id: contractId, schoolId, recalcPendingAt: null },
      { $set: { recalcPendingAt: new Date() } },
    );
  return needs;
}

async function loadContract(schoolId: string, id: string): Promise<ContractDoc> {
  if (!isId(id)) throw AppError.notFound('Shartnoma topilmadi');
  const c = await Contract.findOne({ _id: id, schoolId });
  if (!c) throw AppError.notFound('Shartnoma topilmadi');
  return c;
}

const sumOf = (entries: { amount: number }[]) => entries.reduce((s, e) => s + e.amount, 0);

export const recalcService = {
  async preview(schoolId: string, contractId: string): Promise<RecalcPreview> {
    const contract = await loadContract(schoolId, contractId);
    const settings = await getFinanceSettings(schoolId);
    const rows = await computeRecalcRows(contract);
    const total = rows.reduce((s, r) => s + r.delta, 0);
    const absTotal = rows.reduce((s, r) => s + Math.abs(r.delta), 0);
    return {
      contractId,
      rows,
      months: rows.filter((r) => r.delta !== 0).length,
      total,
      absTotal,
      threshold: settings.twoPersonThreshold,
      requiresSuperadmin: absTotal > settings.twoPersonThreshold,
    };
  },

  /**
   * Qayta hisobni qo'llaydi. Hammasi BITTA tranzaksiyada: farqlar qayta hisoblanadi, expectedTotal mos
   * kelmasa 409, shartnoma versiyasi shart bilan oshiriladi (parallel confirm — hatto boshqa kalit bilan ham —
   * faqat bittasi o'tadi, qolganlari yangi holatda farqni nol ko'rib 409 oladi).
   * IDEMPOTENT: shu `idempotencyKey` takrorlansa birinchi natija (expectedTotal mos bo'lsa), mos bo'lmasa 409.
   * Σ|farq| > twoPersonThreshold bo'lsa faqat superadmin.
   */
  async confirm(
    ctx: Ctx,
    schoolId: string,
    contractId: string,
    input: { idempotencyKey: string; expectedTotal: number },
  ) {
    const contract = await loadContract(schoolId, contractId);
    const fctx = financeCtx(ctx, schoolId);
    const settings = await getFinanceSettings(schoolId);

    const replay = (prior: LedgerEntryDoc[]) => {
      if (sumOf(prior) !== input.expectedTotal)
        throw AppError.conflict("Idempotentlik kaliti boshqa so'rov bilan ishlatilgan");
      return { applied: false, idempotent: true, total: sumOf(prior), entries: prior };
    };
    const findPrior = (session?: ClientSession) =>
      LedgerEntry.find({
        schoolId,
        contractId: contract._id,
        requestKey: input.idempotencyKey,
      })
        .session(session ?? null)
        .sort({ period: 1 });

    const first = await findPrior();
    if (first.length > 0) return replay(first);

    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await mongoose.connection.transaction(async (session) => {
            const again = await findPrior(session);
            if (again.length > 0) return { prior: again };
            const c = await Contract.findOne({ _id: contract._id, schoolId }).session(session);
            if (!c) throw AppError.notFound('Shartnoma topilmadi');
            const rows = (await computeRecalcRows(c, session)).filter((r) => r.delta !== 0);
            const total = rows.reduce((s, r) => s + r.delta, 0);
            const abs = rows.reduce((s, r) => s + Math.abs(r.delta), 0);
            if (total !== input.expectedTotal) {
              throw AppError.conflict("Qayta hisob natijasi o'zgargan, qaytadan ko'rib chiqing", [
                { path: 'expectedTotal', message: `Hozirgi jami: ${total}` },
              ]);
            }
            if (abs > settings.twoPersonThreshold && !isSuperadminCtx(fctx)) {
              throw AppError.forbidden(
                `Chegaradan (${settings.twoPersonThreshold}) katta qayta hisobni faqat superadmin tasdiqlaydi`,
              );
            }
            if (rows.length === 0) {
              // Farq yo'q: eskirgan belgini jurnalga yozmasdan tozalaymiz
              if (c.recalcPendingAt)
                await Contract.updateOne(
                  { _id: c._id, schoolId },
                  { $set: { recalcPendingAt: null } },
                  { session },
                );
              return { posted: [] as LedgerEntryDoc[], total: 0, rows };
            }
            const bump = await Contract.updateOne(
              { _id: c._id, schoolId, version: c.version },
              { $inc: { version: 1 }, $set: { recalcPendingAt: null } },
              { session },
            );
            if (bump.modifiedCount !== 1)
              throw AppError.conflict('Shartnoma o‘zgargan, qayta urining');
            const entries: NewEntry[] = rows.map((r) => ({
              studentId: c.studentId,
              contractId: c._id,
              type: 'adjustment',
              amount: r.delta,
              period: r.period,
              idempotencyKey: `recalc:${c.id}:${r.period}:${c.version + 1}`,
              requestKey: input.idempotencyKey,
              note: `Qayta hisob ${r.period}: ${r.currentNet} -> ${r.newNet}`,
            }));
            const posted = await ledgerService.post(entries, fctx, session);
            return { posted, total, rows };
          });
          if ('prior' in res && res.prior) return replay(res.prior);
          const done = res as { posted: LedgerEntryDoc[]; total: number; rows: RecalcRow[] };
          if (done.posted.length > 0) {
            await auditFinance(fctx, 'finance.recalc.confirm', 'contract', contract.id, null, {
              total: done.total,
              periods: done.rows.map((r) => r.period),
            });
          }
          return {
            applied: done.posted.length > 0,
            idempotent: false,
            total: done.total,
            entries: done.posted,
          };
        } catch (err) {
          if (isBalanceRace(err) && attempt < 3) continue;
          throw err;
        }
      }
    } catch (err) {
      // Parallel xuddi shu kalit: boshqa so'rov ulgurgan bo'lishi mumkin
      if (err instanceof AppError && err.status === 409) {
        const prior = await findPrior();
        if (prior.length > 0) return replay(prior);
      }
      throw err;
    }
  },
};
