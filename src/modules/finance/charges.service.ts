import mongoose from 'mongoose';
import type { Ctx } from '../../core/context';
import { AppError } from '../../core/errors';
import { logger } from '../../core/logger';
import { Charge } from '../../models/Charge';
import { Contract, type ContractDoc } from '../../models/Contract';
import { ContractAmendment } from '../../models/ContractAmendment';
import { Discount } from '../../models/Discount';
import { PERIOD_RE } from '../../models/finance.shared';
import { School } from '../../models/School';
import { Student } from '../../models/Student';
import { isDuplicateKeyError } from '../../utils/helpers';
import { billablePeriodsOf, computeMonth } from './charges.compute';
import { auditFinance } from './finance.audit';
import { getFinanceSettings } from './finance.config';
import { currentPeriod, periodsInRange } from './finance.period';
import { financeCtx, financeRuntime, systemCtx, type FinanceCtx } from './finance.runtime';
import { isBalanceRace, ledgerService, type NewEntry } from './ledger.service';

export interface ChargeContractResult {
  /** Shu chaqiruvda hisoblangan oylar */
  charged: string[];
  /** Allaqachon hisoblangan (o'tkazib yuborilgan) oylar soni */
  existing: number;
}

export interface RunChargesResult {
  schools: number;
  contracts: number;
  charged: number;
  failed: number;
  upTo: string;
  skipped?: 'no_replica_set';
}

/** Faqat Charge {contractId, period} yoki idempotentlik kaliti unique to'qnashuvi "boshqa jarayon ulgurdi" hisoblanadi */
function isChargeRace(err: unknown): boolean {
  if (!isDuplicateKeyError(err)) return false;
  const kp = ((err as { keyPattern?: Record<string, unknown> }).keyPattern ?? {}) as Record<
    string,
    unknown
  >;
  return !!kp.idempotencyKey || (!!kp.contractId && !!kp.period);
}

/**
 * Shartnoma uchun `upToPeriod` gacha (kiritilgan) hisoblanmagan oylarni hisoblaydi (catch-up). IDEMPOTENT:
 * har oy uchun Charge {contractId, period} unique; Charge + ledger (charge, discount) bitta tranzaksiyada.
 * Maktab `by.schoolId` dan olinadi (begona maktab shartnomasi topilmaydi).
 */
export async function chargeContract(
  contractId: string,
  upToPeriod: string,
  by: FinanceCtx,
): Promise<ChargeContractResult> {
  const contract = await Contract.findOne({ _id: contractId, schoolId: by.schoolId });
  if (!contract || (contract.status !== 'active' && contract.status !== 'terminated'))
    return { charged: [], existing: 0 };
  return chargeLoaded(contract, upToPeriod, by);
}

async function chargeLoaded(
  contract: ContractDoc,
  upToPeriod: string,
  ctx: FinanceCtx,
): Promise<ChargeContractResult> {
  const schoolId = String(contract.schoolId);
  const settings = await getFinanceSettings(schoolId);

  // O'chirilgan o'quvchi shartnomasi hisoblanmaydi
  const student = await Student.findOne({ _id: contract.studentId, schoolId }).select('isDeleted');
  if (!student || student.isDeleted) {
    logger.warn({ contractId: contract.id }, "O'chirilgan o'quvchi shartnomasi hisoblanmadi");
    return { charged: [], existing: 0 };
  }

  const last =
    contract.endPeriod && contract.endPeriod < upToPeriod ? contract.endPeriod : upToPeriod;
  const candidates = billablePeriodsOf(
    contract,
    settings,
    periodsInRange(contract.startPeriod, last),
  );
  if (candidates.length === 0) return { charged: [], existing: 0 };

  const have = new Set(
    (
      await Charge.find({ schoolId, contractId: contract._id, period: { $in: candidates } })
        .select('period')
        .lean()
    ).map((c) => c.period),
  );
  const todo = candidates.filter((p) => !have.has(p));
  if (todo.length === 0) return { charged: [], existing: have.size };

  const charged: string[] = [];
  for (const period of todo) {
    for (let attempt = 0; ; attempt++) {
      try {
        const done = await mongoose.connection.transaction((session) =>
          chargeOnePeriod(contract.id, schoolId, period, settings, ctx, session),
        );
        if (done) charged.push(period);
        break;
      } catch (err) {
        // Poyga: boshqa jarayon shu oyni hisoblab ulgurdi (unique) — xato emas
        if (isChargeRace(err)) break;
        if (isBalanceRace(err) && attempt < 3) continue;
        throw err;
      }
    }
  }
  return { charged, existing: have.size };
}

/**
 * Bitta oy: BARCHA o'qishlar (shartnoma, kelishuvlar, chegirmalar) tranzaksiya sessiyasi ichida; shartnoma
 * hujjati versiya sharti bilan yangilanadi. Parallel chegirma/kelishuv (versiyani oshiradi) bilan to'qnashsa
 * tranzaksiya qayta uriniladi va yangi ma'lumot bilan hisoblanadi.
 */
async function chargeOnePeriod(
  contractId: string,
  schoolId: string,
  period: string,
  settings: Awaited<ReturnType<typeof getFinanceSettings>>,
  ctx: FinanceCtx,
  session: mongoose.ClientSession,
): Promise<boolean> {
  const contract = await Contract.findOne({ _id: contractId, schoolId }).session(session);
  if (!contract || (contract.status !== 'active' && contract.status !== 'terminated')) return false;
  if (await Charge.exists({ schoolId, contractId: contract._id, period }).session(session))
    return false;

  const [amendments, discounts] = await Promise.all([
    ContractAmendment.find({ schoolId, contractId: contract._id }).session(session).lean(),
    Discount.find({ schoolId, contractId: contract._id, status: 'active' }).session(session).lean(),
  ]);
  const calc = computeMonth(contract, amendments, discounts, settings, period);
  if (!calc.billable) return false;

  // Taxminiy ikki marta hisobni to'sish: shu o'quvchi+oy uchun boshqa shartnomada netto>0 Charge bor
  if (
    await Charge.exists({
      schoolId,
      studentId: contract.studentId,
      period,
      contractId: { $ne: contract._id },
    }).session(session)
  ) {
    // Ataylab o'tkaziladi: har kuni qaytarilmasligi uchun debug darajasi
    logger.debug(
      { contractId, studentId: String(contract.studentId), period },
      "Shu o'quvchi va oy boshqa shartnomada hisoblangan: o'tkazib yuborildi",
    );
    return false;
  }

  const entries: NewEntry[] = [];
  if (calc.gross > 0)
    entries.push({
      studentId: contract.studentId,
      contractId: contract._id,
      type: 'charge',
      amount: calc.gross,
      period,
      idempotencyKey: `charge:${contract.id}:${period}`,
      note: `Oylik to'lov ${period}`,
    });
  if (calc.discount > 0)
    entries.push({
      studentId: contract.studentId,
      contractId: contract._id,
      type: 'discount',
      amount: -calc.discount,
      period,
      idempotencyKey: `discount:${contract.id}:${period}`,
      note: `Chegirma ${calc.discountPercent}% ${period}`,
    });
  const posted = await ledgerService.post(entries, ctx, session);
  await Charge.create(
    [
      {
        schoolId: contract.schoolId,
        contractId: contract._id,
        studentId: contract.studentId,
        period,
        base: calc.base,
        factor: calc.factor,
        gross: calc.gross,
        discountPercent: calc.discountPercent,
        discount: calc.discount,
        net: calc.net,
        ledgerEntryIds: posted.map((p) => p._id),
        roundingStep: settings.rounding.step,
        roundingMode: settings.rounding.mode,
        startDate: contract.startDate,
        endDate: contract.endDate,
        contractVersion: contract.version,
        createdBy: ctx.actorId,
      },
    ],
    { session },
  );
  // Versiya sharti: parallel o'zgarish bo'lsa yozuv to'qnashadi (transient) va qayta hisoblanadi
  const touched = await Contract.updateOne(
    { _id: contract._id, schoolId, version: contract.version },
    { $set: { lastChargedAt: new Date() } },
    { session },
  );
  if (touched.modifiedCount !== 1) throw AppError.conflict('Shartnoma o‘zgargan, qayta urining');
  return true;
}

export const chargesService = {
  /**
   * Hisoblashni ishga tushiradi: `period` gacha (standart: joriy oy) catch-up. `schoolId` berilmasa —
   * barcha faol va `finance.enabled` maktablar. Replica set yo'q bo'lsa o'tkazib yuboriladi (log).
   */
  async runCharges(schoolId?: string, period?: string, by?: Ctx): Promise<RunChargesResult> {
    const upTo = period ?? currentPeriod();
    if (!PERIOD_RE.test(upTo)) throw AppError.validation("Davr noto'g'ri");
    const result: RunChargesResult = { schools: 0, contracts: 0, charged: 0, failed: 0, upTo };

    if (!(await financeRuntime.hasReplicaSet())) {
      logger.warn('Moliya hisoblash o‘tkazib yuborildi: MongoDB replica set yo‘q');
      return { ...result, skipped: 'no_replica_set' };
    }

    const schools = await School.find(
      schoolId ? { _id: schoolId } : { isActive: true, deletingAt: null },
    )
      .select('_id isActive deletingAt')
      .lean();

    for (const school of schools) {
      if (!school.isActive || school.deletingAt) continue;
      const sid = String(school._id);
      const settings = await getFinanceSettings(sid);
      if (!settings.enabled) continue; // moliya o'chirilgan maktab o'tkaziladi
      result.schools++;
      const fctx = by ? financeCtx(by, sid) : systemCtx(sid);

      // Har shartnoma uchun mavjud Charge soni va oxirgi oyi (bitta aggregatsiya): to'liq hisoblanganlar o'tkaziladi
      const stats = new Map<string, Set<string>>();
      for (const g of await Charge.aggregate<{ _id: unknown; periods: string[] }>([
        { $match: { schoolId: school._id } },
        { $group: { _id: '$contractId', periods: { $push: '$period' } } },
      ])) {
        stats.set(String(g._id), new Set(g.periods));
      }

      const contracts = await Contract.find({
        schoolId: sid,
        startPeriod: { $lte: upTo },
        status: { $in: ['active', 'terminated'] },
      });
      let charged = 0;
      let failed = 0;
      let processed = 0;
      for (const c of contracts) {
        const lastP = c.endPeriod && c.endPeriod < upTo ? c.endPeriod : upTo;
        const expected = billablePeriodsOf(c, settings, periodsInRange(c.startPeriod, lastP));
        if (expected.length === 0) continue;
        // Kutilgan oylar RO'YXATI Charge'lar ro'yxati bilan solishtiriladi: yetishmagan oy bo'lsa qayta ishlanadi
        const have = stats.get(c.id);
        if (have && expected.every((p) => have.has(p))) continue;
        processed++;
        result.contracts++;
        try {
          const r = await chargeLoaded(c, upTo, fctx);
          charged += r.charged.length;
        } catch (err) {
          failed++;
          logger.error({ err, contractId: c.id }, 'Shartnoma hisoblash xatosi');
        }
      }
      result.charged += charged;
      result.failed += failed;
      if (charged > 0 || failed > 0 || by) {
        await auditFinance(fctx, 'finance.charges.run', 'finance', null, null, {
          upTo,
          contracts: processed,
          charged,
          failed,
        });
      }
    }
    return result;
  },
};

export const runCharges = chargesService.runCharges;
