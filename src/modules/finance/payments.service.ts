import mongoose, { type ClientSession } from 'mongoose';
import { AppError } from '../../core/errors';
import { Contract } from '../../models/Contract';
import { FinanceCounter, type CounterKind } from '../../models/FinanceCounter';
import { FiscalReceipt } from '../../models/FiscalReceipt';
import { LedgerEntry, type LedgerEntryDoc, type LedgerType } from '../../models/LedgerEntry';
import { Student } from '../../models/Student';
import { StudentBalance } from '../../models/StudentBalance';
import { clock, tashkentDate } from '../../utils/clock';
import { isDuplicateKeyError, isId } from '../../utils/helpers';
import { ensureCashDay, touchCashDay } from './cashday.service';
import { auditFinance } from './finance.audit';
import { getFinanceSettings } from './finance.config';
import { isSuperadminCtx, type FinanceCtx } from './finance.runtime';
import { isBalanceRace, ledgerService } from './ledger.service';
import { fireFinanceEvent } from '../parent-notify/parent-notify.finance';

/** Provayder orqali kelgan usullar: admin storno qila olmaydi (F5.0) */
export const ONLINE_METHODS = ['payme', 'click'] as const;

export type PayMethod = 'cash' | 'card_terminal' | 'bank';

export interface PaymentInput {
  studentId: string;
  amount: number;
  method: PayMethod;
  idempotencyKey: string;
  note?: string | null;
  confirmDuplicate?: boolean;
}

export interface RefundInput {
  studentId: string;
  amount: number;
  method: PayMethod;
  reason: string;
  idempotencyKey: string;
}

export interface CashResult {
  entry: LedgerEntryDoc;
  /** Yozuvdan keyingi qoldiq (musbat = qarz, manfiy = avans). Idempotent qaytishda joriy qoldiq */
  balance: number;
  idempotent: boolean;
}

/** Ehtimol takror oynasi (daqiqa) */
const DUPLICATE_WINDOW_MS = 10 * 60_000;

const sixDigits = (n: number) => String(n).padStart(6, '0');

async function nextSeq(
  schoolId: string,
  kind: CounterKind,
  key: string,
  session: ClientSession,
): Promise<number> {
  const c = await FinanceCounter.findOneAndUpdate(
    { schoolId, kind, key },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after', session },
  );
  return (c as NonNullable<typeof c>).seq;
}

const keyPatternOf = (e: unknown): Record<string, unknown> =>
  ((e as { keyPattern?: Record<string, unknown> }).keyPattern ?? {}) as Record<string, unknown>;

async function currentBalance(
  schoolId: string,
  studentId: string,
  session?: ClientSession,
): Promise<number> {
  const b = await StudentBalance.findOne({ schoolId, studentId }).session(session ?? null);
  return b?.balance ?? 0;
}

/** Idempotentlik: kalit boshqa mazmundagi so'rov uchun ishlatilgan bo'lsa 409 */
function assertSameCashPayload(
  ex: LedgerEntryDoc,
  want: { type: LedgerType; studentId: string; amount: number; method: PayMethod },
): void {
  const same =
    ex.type === want.type &&
    String(ex.studentId) === want.studentId &&
    ex.amount === want.amount &&
    (ex.method ?? null) === want.method;
  if (!same) throw AppError.conflict("Idempotentlik kaliti boshqa so'rov bilan ishlatilgan");
}

async function findByKey(schoolId: string, key: string, session?: ClientSession) {
  return LedgerEntry.findOne({ schoolId, idempotencyKey: key }).session(session ?? null);
}

async function loadStudent(schoolId: string, studentId: string) {
  if (!isId(studentId)) throw AppError.notFound("O'quvchi topilmadi");
  const s = await Student.findOne({ _id: studentId, schoolId, isDeleted: { $ne: true } });
  if (!s) throw AppError.notFound("O'quvchi topilmadi");
  return s;
}

/** O'quvchining faol shartnomasi (eng so'nggi o'quv yili); yo'q bo'lsa null */
async function activeContractId(schoolId: string, studentId: string) {
  const c = await Contract.findOne({ schoolId, studentId, status: 'active' }).sort({
    startDate: -1,
    createdAt: -1,
  });
  return c ? c._id : null;
}

/**
 * Pul tranzaksiyasi sikli: poygalar (idempotentlik kaliti, qoldiq hujjatining birinchi yaratilishi)
 * shu yerda hal qilinadi. `run` BITTA tranzaksiya ichida bajariladi.
 */
async function runCashTx(
  ctx: FinanceCtx,
  key: string,
  want: { type: LedgerType; studentId: string; amount: number; method: PayMethod },
  run: (session: ClientSession) => Promise<LedgerEntryDoc | { existing: LedgerEntryDoc }>,
): Promise<CashResult> {
  for (let attempt = 0; ; attempt++) {
    try {
      const out = await mongoose.connection.transaction(async (session) => {
        const dup = await findByKey(ctx.schoolId, key, session);
        if (dup) return { existing: dup };
        return run(session);
      });
      if ('existing' in out) {
        assertSameCashPayload(out.existing, want);
        return {
          entry: out.existing,
          balance: await currentBalance(ctx.schoolId, want.studentId),
          idempotent: true,
        };
      }
      return {
        entry: out,
        balance: await currentBalance(ctx.schoolId, want.studentId),
        idempotent: false,
      };
    } catch (err) {
      // Poyga: boshqa so'rov shu kalitni yozib ulgurdi. Tranzaksiya bekor (raqam ham qaytdi): mavjud natija
      if (isDuplicateKeyError(err) && keyPatternOf(err).idempotencyKey) {
        const ex = await findByKey(ctx.schoolId, key);
        if (ex) {
          assertSameCashPayload(ex, want);
          return {
            entry: ex,
            balance: await currentBalance(ctx.schoolId, want.studentId),
            idempotent: true,
          };
        }
      }
      if (isBalanceRace(err) && attempt < 4) continue;
      throw err;
    }
  }
}

export const paymentsService = {
  /** To'lov qabul qilish (kassa) */
  async createPayment(ctx: FinanceCtx, input: PaymentInput): Promise<CashResult> {
    const want = {
      type: 'payment' as const,
      studentId: input.studentId,
      amount: -input.amount,
      method: input.method,
    };
    // 1. Idempotentlik: ehtimol-takror tekshiruvidan OLDIN
    const hit = await findByKey(ctx.schoolId, input.idempotencyKey);
    if (hit) {
      assertSameCashPayload(hit, want);
      return {
        entry: hit,
        balance: await currentBalance(ctx.schoolId, input.studentId),
        idempotent: true,
      };
    }
    // 2. O'quvchi va shartnoma
    const student = await loadStudent(ctx.schoolId, input.studentId);
    const contractId = await activeContractId(ctx.schoolId, student.id);
    const settings = await getFinanceSettings(ctx.schoolId);
    const now = clock.now();
    const date = tashkentDate(now);
    const year = date.slice(0, 4);

    // 3. Ehtimol takror (bloklamaydi: confirmDuplicate bilan o'tadi). Storno qilinganlar hisobga olinmaydi
    if (input.confirmDuplicate !== true) {
      const prev = await LedgerEntry.findOne({
        schoolId: ctx.schoolId,
        studentId: student._id,
        type: 'payment',
        amount: -input.amount,
        reversedById: null,
        createdAt: { $gt: new Date(now.getTime() - DUPLICATE_WINDOW_MS) },
      }).sort({ createdAt: -1 });
      if (prev)
        throw AppError.coded(
          'PROBABLE_DUPLICATE',
          "Shu o'quvchiga oxirgi 10 daqiqada shu summada to'lov qabul qilingan. Takror bo'lsa tasdiqlang",
          [
            { path: 'entryId', message: prev.id },
            { path: 'receiptNo', message: prev.receiptNo ?? '' },
            { path: 'createdAt', message: prev.createdAt.toISOString() },
          ],
        );
    }

    await ensureCashDay(ctx, date);
    const result = await runCashTx(ctx, input.idempotencyKey, want, async (session) => {
      // (a) raqam: tranzaksiya bekor bo'lsa u ham qaytadi (bo'shliqsiz)
      const seq = await nextSeq(ctx.schoolId, 'receipt', year, session);
      const receiptNo = `${year}-${sixDigits(seq)}`;
      // (b) jurnal (yagona yozish nuqtasi)
      const [entry] = await ledgerService.post(
        [
          {
            studentId: student._id,
            contractId,
            type: 'payment',
            amount: -input.amount,
            method: input.method,
            receiptNo,
            note: input.note || null,
            idempotencyKey: input.idempotencyKey,
            businessDate: date,
            at: now,
          },
        ],
        ctx,
        session,
      );
      const e = entry as LedgerEntryDoc;
      // (c) kassa kuni (yopiq bo'lsa 409 va hammasi bekor)
      await touchCashDay(ctx, e, date, settings.cashDayClosing, session);
      // (d) fiskal chek "ulangandek"
      if (settings.fiscal.mode === 'local') {
        const f = settings.fiscal;
        const vat = Math.round((input.amount * f.vatPercent) / (100 + f.vatPercent));
        await FiscalReceipt.create(
          [
            {
              schoolId: ctx.schoolId,
              ledgerEntryId: e._id,
              receiptNo,
              items: [
                {
                  name: "Ta'lim xizmati uchun to'lov",
                  ikpu: f.ikpu,
                  packageCode: f.packageCode,
                  qty: 1,
                  price: input.amount,
                  vatPercent: f.vatPercent,
                  vat,
                },
              ],
              total: input.amount,
              vat,
              tin: f.tin,
              status: 'local',
              createdAt: now,
            },
          ],
          { session },
        );
      }
      return e;
    });
    if (!result.idempotent)
      await auditFinance(ctx, 'finance.payment.create', 'LedgerEntry', result.entry.id, null, {
        studentId: input.studentId,
        amount: input.amount,
        method: input.method,
        receiptNo: result.entry.receiptNo,
        businessDate: date,
        confirmedDuplicate: input.confirmDuplicate === true,
      });
    // Ota-onaga Telegram xabari: tranzaksiyadan KEYIN, idempotent takrorda emas; xato to'lovga ta'sir qilmaydi
    if (!result.idempotent) fireFinanceEvent('paid', result.entry.id);
    return result;
  },

  /** Avansni qaytarish (finance.approve) */
  async createRefund(ctx: FinanceCtx, input: RefundInput): Promise<CashResult> {
    const want = {
      type: 'refund' as const,
      studentId: input.studentId,
      amount: input.amount,
      method: input.method,
    };
    const hit = await findByKey(ctx.schoolId, input.idempotencyKey);
    if (hit) {
      assertSameCashPayload(hit, want);
      return {
        entry: hit,
        balance: await currentBalance(ctx.schoolId, input.studentId),
        idempotent: true,
      };
    }
    const student = await loadStudent(ctx.schoolId, input.studentId);
    const settings = await getFinanceSettings(ctx.schoolId);
    // Refundda "boshqa odam" yo'q (yaratuvchi o'zi): katta summa faqat superadmin
    if (input.amount > settings.twoPersonThreshold && !isSuperadminCtx(ctx))
      throw AppError.forbidden(
        `Chegaradan (${settings.twoPersonThreshold}) katta qaytarishni faqat superadmin bajaradi`,
      );
    const contractId = await activeContractId(ctx.schoolId, student.id);
    const now = clock.now();
    const date = tashkentDate(now);
    const year = date.slice(0, 4);

    await ensureCashDay(ctx, date);
    const result = await runCashTx(ctx, input.idempotencyKey, want, async (session) => {
      // Qoldiq TRANZAKSIYA ichida o'qiladi; ikki parallel qaytarish bir hujjatni $inc qilib to'qnashadi
      // (WriteConflict) va ketma-ket qayta ishlanadi: avans ikki marta olinmaydi
      const bal = await currentBalance(ctx.schoolId, student.id, session);
      if (input.amount > -bal)
        throw AppError.coded(
          'REFUND_EXCEEDS_ADVANCE',
          `Qaytarish summasi avansdan katta (avans: ${Math.max(0, -bal)} so'm)`,
          [{ path: 'amount', message: String(Math.max(0, -bal)) }],
        );
      const seq = await nextSeq(ctx.schoolId, 'refund', year, session);
      const receiptNo = `Q-${year}-${sixDigits(seq)}`;
      const [entry] = await ledgerService.post(
        [
          {
            studentId: student._id,
            contractId,
            type: 'refund',
            amount: input.amount,
            method: input.method,
            receiptNo,
            note: input.reason,
            idempotencyKey: input.idempotencyKey,
            businessDate: date,
            at: now,
          },
        ],
        ctx,
        session,
      );
      const e = entry as LedgerEntryDoc;
      await touchCashDay(ctx, e, date, settings.cashDayClosing, session);
      return e;
    });
    if (!result.idempotent)
      await auditFinance(ctx, 'finance.refund.create', 'LedgerEntry', result.entry.id, null, {
        studentId: input.studentId,
        amount: input.amount,
        method: input.method,
        receiptNo: result.entry.receiptNo,
        reason: input.reason,
        businessDate: date,
      });
    if (!result.idempotent) fireFinanceEvent('refund', result.entry.id);
    return result;
  },

  /** To'lov/qaytarish storno (ruxsat qoidalari spetsifikatsiya 2-bo'lim) */
  async reverseEntry(ctx: FinanceCtx, entryId: string, reason: string): Promise<LedgerEntryDoc> {
    if (!isId(entryId)) throw AppError.notFound('Jurnal yozuvi topilmadi');
    const orig = await LedgerEntry.findOne({ _id: entryId, schoolId: ctx.schoolId });
    if (!orig) throw AppError.notFound('Jurnal yozuvi topilmadi');
    if (orig.type !== 'payment' && orig.type !== 'refund')
      throw AppError.conflict(
        "Faqat to'lov va qaytarish storno qilinadi; boshqa yozuvlar qayta hisob orqali tuzatiladi",
      );
    if (orig.reversedById) throw AppError.conflict('Bu yozuv allaqachon storno qilingan');
    // Onlayn (Payme/Click) yozuvlarni admin storno qila olmaydi: pul ota-onaga qaytmaydi, provayderda esa
    // "o'tgan" qoladi. Qaytarish faqat provayder orqali (Payme CancelTransaction -> webhook storno, F5.1)
    if (orig.method && (ONLINE_METHODS as readonly string[]).includes(orig.method))
      throw AppError.conflict(
        "Onlayn to'lov (Payme/Click) bu yerdan storno qilinmaydi: qaytarish faqat to'lov tizimi orqali",
      );

    const settings = await getFinanceSettings(ctx.schoolId);
    const now = clock.now();
    const today = tashkentDate(now);
    const abs = Math.abs(orig.amount);
    const own = !!ctx.actorId && String(orig.createdBy) === ctx.actorId;
    const hasApprove = ctx.permissions.includes('finance.approve');
    const hasCash = ctx.permissions.includes('finance.cash');
    // To'lovdan keyin storno qilinmagan qaytarish bo'lsa, to'lovni kassir o'zi storno qila olmaydi
    // (kassadan to'lov + qaytarish birga chiqib ketmasligi uchun)
    const refundAfter =
      orig.type === 'payment' &&
      !!(await LedgerEntry.exists({
        schoolId: ctx.schoolId,
        studentId: orig.studentId,
        type: 'refund',
        reversedById: null,
        createdAt: { $gt: orig.createdAt },
      }));
    if (!isSuperadminCtx(ctx)) {
      if (abs > settings.twoPersonThreshold) {
        // Ikki kishi qoidasi: boshqa odam VA finance.approve; aks holda faqat superadmin
        if (own || !hasApprove)
          throw AppError.forbidden(
            `Chegaradan (${settings.twoPersonThreshold}) katta yozuvni boshqa tasdiqlovchi yoki superadmin storno qiladi`,
          );
      } else if (!(hasCash && own && orig.businessDate === today && !refundAfter) && !hasApprove) {
        throw AppError.forbidden(
          refundAfter
            ? "Bu to'lovdan keyin qaytarish bor: storno uchun finance.approve kerak"
            : "O'z to'lovingizni faqat shu kuni storno qila olasiz; boshqasi uchun finance.approve kerak",
        );
      }
    }

    await ensureCashDay(ctx, today);
    const rev = await ledgerService.reverse(entryId, reason, ctx, {
      businessDate: today,
      at: now,
      inTransaction: (r, _o, session) =>
        touchCashDay(ctx, r, today, settings.cashDayClosing, session),
    });
    await auditFinance(
      ctx,
      'finance.entry.reverse',
      'LedgerEntry',
      orig.id,
      { type: orig.type, amount: orig.amount, receiptNo: orig.receiptNo },
      { reversalId: rev.id, reason: reason.trim(), businessDate: today },
    );
    fireFinanceEvent('reversed', orig.id);
    return rev;
  },
};
