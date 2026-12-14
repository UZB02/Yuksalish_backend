import mongoose, { Types, type ClientSession } from 'mongoose';
import { AppError } from '../../core/errors';
import {
  LEDGER_TYPES,
  LedgerEntry,
  type ILedgerEntry,
  type LedgerEntryDoc,
  type LedgerMethod,
  type LedgerType,
} from '../../models/LedgerEntry';
import { StudentBalance } from '../../models/StudentBalance';
import { clock } from '../../utils/clock';
import { isDuplicateKeyError, isId } from '../../utils/helpers';
import { assertSignedSom } from '../../utils/money';
import { PERIOD_RE } from '../../models/finance.shared';
import type { FinanceCtx } from './finance.runtime';

type IdLike = string | Types.ObjectId;

/** Jurnalga yoziladigan yozuv (post orqali): `reversal` turi faqat reverse() orqali yaratiladi */
export interface NewEntry {
  studentId: IdLike;
  contractId?: IdLike | null;
  type: Exclude<LedgerType, 'reversal'>;
  /** Ishorali butun so'm: charge/refund > 0, discount/payment < 0, adjustment/opening_balance har ikki ishora */
  amount: number;
  period?: string | null;
  method?: LedgerMethod | null;
  receiptNo?: string | null;
  providerTxId?: string | null;
  note?: string | null;
  idempotencyKey: string;
  /** Mijoz so'rov kaliti (qayta hisob confirm) */
  requestKey?: string | null;
  /**
   * Biznes kuni (Toshkent 'YYYY-MM-DD'): kassa yozuvlarida beriladi. Berilsa `createdAt` ham clock.now()
   * bo'yicha yoziladi (testda yarim tun chegarasi); berilmasa F1 dagidek (DB vaqti).
   */
  businessDate?: string | null;
  /** Yozuv lahzasi: businessDate shu lahzadan hisoblangan bo'lishi uchun (berilmasa clock.now()) */
  at?: Date;
}

interface InternalEntry extends Omit<NewEntry, 'type'> {
  type: LedgerType;
  reversesId?: Types.ObjectId | null;
}

/** reverse() ni kengaytirish: reversal bilan BIR tranzaksiyada bajariladigan qo'shimcha ish */
export interface ReverseOptions {
  /**
   * Onlayn (payme/click) yozuvni storno qilishga ruxsat. FAQAT provayder webhook yo'li (Payme
   * CancelTransaction, F5.1) beradi; aks holda 409 (pul provayderda "o'tgan" qoladi)
   */
  allowOnline?: boolean;
  /** Storno yozuvining biznes kuni (Toshkent) */
  businessDate?: string;
  /** Storno lahzasi (businessDate shundan hisoblangan) */
  at?: Date;
  /** Tranzaksiya ichida, reversal yozilgandan keyin (CashDay yangilash). Xato tashlasa tranzaksiya bekor */
  inTransaction?: (
    reversal: LedgerEntryDoc,
    original: LedgerEntryDoc,
    session: ClientSession,
  ) => Promise<void>;
}

const bad = (path: string, message: string) => AppError.validation(message, [{ path, message }]);

function validateEntry(e: InternalEntry): void {
  assertSignedSom(e.amount, 'Jurnal summasi');
  if (e.amount === 0) throw bad('amount', '0 summali jurnal yozuvi yozilmaydi');
  if (!e.idempotencyKey || e.idempotencyKey.length > 250)
    throw bad('idempotencyKey', "Idempotentlik kaliti noto'g'ri");
  if (e.period != null && !PERIOD_RE.test(e.period)) throw bad('period', "Davr noto'g'ri");
  const sign = Math.sign(e.amount);
  const need: Partial<Record<LedgerType, number>> = {
    charge: 1,
    refund: 1,
    discount: -1,
    payment: -1,
  };
  const want = need[e.type];
  if (want !== undefined && sign !== want)
    throw bad(
      'amount',
      `"${e.type}" yozuvi summasi ${want > 0 ? 'musbat' : 'manfiy'} bo'lishi kerak`,
    );
}

/**
 * Yozuvlarni yozadi va StudentBalance ni `$inc` qiladi (BIR tranzaksiya sessiyasida).
 * Dedupe QILMAYDI: chaqiruvchi (post/reverse) javobgar.
 */
async function insertAndBalance(
  entries: InternalEntry[],
  ctx: FinanceCtx,
  session: ClientSession,
): Promise<LedgerEntryDoc[]> {
  const docs = entries.map((e) => ({
    schoolId: ctx.schoolId,
    studentId: e.studentId,
    contractId: e.contractId ?? null,
    type: e.type,
    amount: e.amount,
    period: e.period ?? null,
    method: e.method ?? null,
    receiptNo: e.receiptNo ?? null,
    idempotencyKey: e.idempotencyKey,
    requestKey: e.requestKey ?? null,
    reversesId: e.reversesId ?? null,
    providerTxId: e.providerTxId ?? null,
    note: e.note ?? null,
    createdBy: ctx.actorId,
    actorType: ctx.actorType,
    actorRole: ctx.actorRole,
    ip: ctx.ip,
    businessDate: e.businessDate ?? null,
    ...(e.businessDate ? { createdAt: e.at ?? clock.now() } : {}),
  }));
  const created = await LedgerEntry.create(docs, { session, ordered: true });

  const perStudent = new Map<string, { sum: number; last: Types.ObjectId }>();
  for (const d of created) {
    const k = String(d.studentId);
    const cur = perStudent.get(k);
    perStudent.set(k, { sum: (cur?.sum ?? 0) + d.amount, last: d._id });
  }
  for (const [studentId, v] of perStudent) {
    await StudentBalance.updateOne(
      { schoolId: ctx.schoolId, studentId },
      { $inc: { balance: v.sum }, $set: { lastEntryId: v.last } },
      { upsert: true, session },
    );
  }
  return created;
}

/** Bir xil kalit boshqa mazmundagi yozuv uchun ishlatilmaganini tekshiradi (type, student, contract, amount, period, method) */
function assertSamePayload(existing: LedgerEntryDoc, e: NewEntry): void {
  const same =
    existing.type === e.type &&
    String(existing.studentId) === String(e.studentId) &&
    String(existing.contractId ?? '') === String(e.contractId ?? '') &&
    existing.amount === e.amount &&
    (existing.period ?? null) === (e.period ?? null) &&
    (existing.method ?? null) === (e.method ?? null);
  if (!same) throw AppError.conflict("Idempotentlik kaliti boshqa so'rov bilan ishlatilgan");
}

/** StudentBalance birinchi marta yaratilayotganda parallel upsert poygasi (unique {schoolId, studentId}) */
export const isBalanceRace = (err: unknown): boolean => {
  if (!isDuplicateKeyError(err)) return false;
  const kp = ((err as { keyPattern?: Record<string, unknown> }).keyPattern ?? {}) as Record<
    string,
    unknown
  >;
  return !!kp.studentId && !kp.idempotencyKey && !kp.reversesId;
};

const keyPatternOf = (e: unknown): Record<string, unknown> =>
  ((e as { keyPattern?: Record<string, unknown> }).keyPattern ?? {}) as Record<string, unknown>;

export const ledgerService = {
  /**
   * YAGONA YOZISH NUQTASI. Barcha yozuvlar va qoldiq o'zgarishi bitta tranzaksiyada.
   * Idempotentlik: kalit (maktab ichida) takror bo'lsa mavjud yozuv qaytadi (xato emas), qoldiq o'zgarmaydi.
   * `session` berilsa chaqiruvchining tranzaksiyasida ishlaydi (Charge bilan birga atomik).
   */
  async post(
    entries: NewEntry[],
    ctx: FinanceCtx,
    session?: ClientSession,
  ): Promise<LedgerEntryDoc[]> {
    if (entries.length === 0) return [];
    for (const e of entries) {
      // `reversal` faqat reverse() orqali (asl yozuvga bog'lanib) yaratiladi
      if (
        !(LEDGER_TYPES as readonly string[]).includes(e.type) ||
        (e.type as string) === 'reversal'
      )
        throw bad('type', "Jurnal turi noto'g'ri");
      validateEntry(e);
    }
    const keys = entries.map((e) => e.idempotencyKey);
    if (new Set(keys).size !== keys.length)
      throw bad('idempotencyKey', 'Bir so‘rovda idempotentlik kalitlari takrorlanmasligi kerak');

    const findExisting = () =>
      LedgerEntry.find({ schoolId: ctx.schoolId, idempotencyKey: { $in: keys } }).session(
        session ?? null,
      );
    const byKey = new Map<string, LedgerEntryDoc>();
    for (const d of await findExisting()) byKey.set(d.idempotencyKey, d);

    for (const e of entries) {
      const ex = byKey.get(e.idempotencyKey);
      if (ex) assertSamePayload(ex, e);
    }

    const fresh = entries.filter((e) => !byKey.has(e.idempotencyKey));
    if (fresh.length > 0) {
      for (let attempt = 0; ; attempt++) {
        try {
          const inserted = session
            ? await insertAndBalance(fresh, ctx, session)
            : await mongoose.connection.transaction((s) => insertAndBalance(fresh, ctx, s));
          for (const d of inserted) byKey.set(d.idempotencyKey, d);
          break;
        } catch (err) {
          // Poyga: boshqa so'rov shu kalitni yozib ulgurdi. Tranzaksiya bekor, qoldiq bir marta o'zgargan
          if (!session && isDuplicateKeyError(err) && keyPatternOf(err).idempotencyKey) {
            byKey.clear();
            for (const d of await findExisting()) byKey.set(d.idempotencyKey, d);
            if (keys.every((k) => byKey.has(k))) {
              for (const e of entries)
                assertSamePayload(byKey.get(e.idempotencyKey) as LedgerEntryDoc, e);
              return keys.map((k) => byKey.get(k) as LedgerEntryDoc);
            }
          }
          // Qoldiq hujjati birinchi marta parallel yaratilishi: qayta uriniladi
          if (!session && isBalanceRace(err) && attempt < 3) continue;
          throw err;
        }
      }
    }
    return keys.map((k) => byKey.get(k) as LedgerEntryDoc);
  },

  /**
   * Storno: teskari ishorali `reversal` yozuvi. Ikki marta storno va stornoni storno qilish — 409.
   * Asl yozuv o'zgarmaydi; faqat `reversedById` null dan bir marta to'ldiriladi (native, filtr `{_id, reversedById:null}`).
   */
  async reverse(
    entryId: string,
    reason: string,
    ctx: FinanceCtx,
    opts: ReverseOptions = {},
  ): Promise<LedgerEntryDoc> {
    const why = (reason ?? '').trim();
    if (why.length < 3) throw bad('reason', 'Storno sababi majburiy (kamida 3 belgi)');
    if (why.length > 300) throw bad('reason', 'Sabab juda uzun');
    if (!isId(entryId)) throw AppError.notFound('Jurnal yozuvi topilmadi');
    const orig = await LedgerEntry.findOne({ _id: entryId, schoolId: ctx.schoolId });
    if (!orig) throw AppError.notFound('Jurnal yozuvi topilmadi');
    if (orig.type === 'reversal') throw AppError.conflict("Stornoni storno qilib bo'lmaydi");
    if (orig.reversedById) throw AppError.conflict('Bu yozuv allaqachon storno qilingan');
    if (!opts.allowOnline && (orig.method === 'payme' || orig.method === 'click'))
      throw AppError.conflict(
        "Onlayn to'lov (Payme/Click) bu yerdan storno qilinmaydi: qaytarish faqat to'lov tizimi orqali",
      );

    for (let attempt = 0; ; attempt++) {
      try {
        return await mongoose.connection.transaction(async (session) => {
          const [rev] = await insertAndBalance(
            [
              {
                studentId: orig.studentId,
                contractId: orig.contractId,
                type: 'reversal',
                amount: -orig.amount,
                period: orig.period,
                method: orig.method,
                idempotencyKey: `reversal:${orig.id}`,
                reversesId: orig._id,
                note: why,
                businessDate: opts.businessDate ?? null,
                at: opts.at,
              },
            ],
            ctx,
            session,
          );
          const res = await LedgerEntry.collection.updateOne(
            { _id: orig._id, schoolId: orig.schoolId, reversedById: null },
            { $set: { reversedById: (rev as LedgerEntryDoc)._id } },
            { session },
          );
          if (res.matchedCount !== 1)
            throw AppError.conflict('Bu yozuv allaqachon storno qilingan');
          if (opts.inTransaction) await opts.inTransaction(rev as LedgerEntryDoc, orig, session);
          return rev as LedgerEntryDoc;
        });
      } catch (err) {
        if (isBalanceRace(err) && attempt < 3) continue;
        // reversesId yoki `reversal:<id>` kaliti to'qnashuvi = allaqachon storno (boshqa dup key o'z xatosi bilan ketadi)
        if (
          isDuplicateKeyError(err) &&
          (keyPatternOf(err).reversesId || keyPatternOf(err).idempotencyKey)
        )
          throw AppError.conflict('Bu yozuv allaqachon storno qilingan');
        throw err;
      }
    }
  },
};

export type LedgerEntryLean = ILedgerEntry & { _id: Types.ObjectId };
