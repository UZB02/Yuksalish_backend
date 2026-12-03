import mongoose, { Types } from 'mongoose';
import { afterEach, describe, expect, it } from 'vitest';
import { Charge } from '../src/models/Charge';
import { ContractAmendment } from '../src/models/ContractAmendment';
import { LedgerEntry } from '../src/models/LedgerEntry';
import { StudentBalance } from '../src/models/StudentBalance';
import { systemCtx } from '../src/modules/finance/finance.runtime';
import { ledgerService, type NewEntry } from '../src/modules/finance/ledger.service';
import { assertFinanceInvariants, financeWorld, useFinanceDb } from './helpers/finance';

useFinanceDb();
afterEach(assertFinanceInvariants);

const entry = (studentId: string, over: Partial<NewEntry> = {}): NewEntry => ({
  studentId,
  type: 'adjustment',
  amount: 500_000,
  idempotencyKey: `k-${new Types.ObjectId()}`,
  ...over,
});

async function oneEntry(over: Partial<NewEntry> = {}) {
  const w = await financeWorld('a', { enabled: false });
  const sid = w.students[0]!.id;
  const [e] = await ledgerService.post([entry(sid, over)], systemCtx(w.school.id));
  return { w, sid, e: e!, ctx: systemCtx(w.school.id) };
}

const balanceOf = async (schoolId: string, studentId: string) =>
  (
    await StudentBalance.collection.findOne({
      schoolId: new Types.ObjectId(schoolId),
      studentId: new Types.ObjectId(studentId),
    })
  )?.balance ?? 0;

describe('LedgerEntry o‘zgarmasligi: har mongoose yozish usuli rad etiladi', () => {
  it('update/replace/delete usullarining hammasi xato beradi va yozuv o‘zgarmaydi', async () => {
    const { e, w } = await oneEntry();
    const id = e._id;
    const attempts: [string, () => PromiseLike<unknown>][] = [
      ['updateOne', () => LedgerEntry.updateOne({ _id: id }, { $set: { note: 'x' } })],
      ['updateMany', () => LedgerEntry.updateMany({}, { $set: { note: 'x' } })],
      [
        'findOneAndUpdate',
        () => LedgerEntry.findOneAndUpdate({ _id: id }, { $set: { amount: 1 } }),
      ],
      ['findByIdAndUpdate', () => LedgerEntry.findByIdAndUpdate(id, { $set: { amount: 1 } })],
      ['findOneAndReplace', () => LedgerEntry.findOneAndReplace({ _id: id }, { amount: 1 })],
      ['replaceOne', () => LedgerEntry.replaceOne({ _id: id }, { amount: 1 })],
      ['deleteOne (query)', () => LedgerEntry.deleteOne({ _id: id })],
      ['deleteMany', () => LedgerEntry.deleteMany({})],
      ['findOneAndDelete', () => LedgerEntry.findOneAndDelete({ _id: id })],
      ['findByIdAndDelete', () => LedgerEntry.findByIdAndDelete(id)],
      [
        'bulkWrite updateOne',
        () =>
          LedgerEntry.bulkWrite([
            { updateOne: { filter: { _id: id }, update: { $set: { note: 'x' } } } },
          ]),
      ],
      [
        'bulkWrite updateMany',
        () =>
          LedgerEntry.bulkWrite([{ updateMany: { filter: {}, update: { $set: { note: 'x' } } } }]),
      ],
      [
        'bulkWrite deleteOne',
        () => LedgerEntry.bulkWrite([{ deleteOne: { filter: { _id: id } } }]),
      ],
      ['bulkWrite deleteMany', () => LedgerEntry.bulkWrite([{ deleteMany: { filter: {} } }])],
      [
        'bulkWrite replaceOne',
        () =>
          LedgerEntry.bulkWrite([
            { replaceOne: { filter: { _id: id }, replacement: { amount: 1 } as never } },
          ]),
      ],
      [
        'mavjud hujjat save()',
        async () => {
          const d = await LedgerEntry.findById(id);
          d!.note = 'o‘zgardi';
          d!.amount = 1;
          return d!.save();
        },
      ],
      ['mavjud hujjat deleteOne()', async () => (await LedgerEntry.findById(id))!.deleteOne()],
      [
        'mavjud hujjat updateOne()',
        async () => (await LedgerEntry.findById(id))!.updateOne({ $set: { note: 'x' } }),
      ],
    ];
    for (const [name, run] of attempts) {
      await expect(Promise.resolve(run()), name).rejects.toThrow(/o'zgarmas/);
    }
    const raw = await LedgerEntry.collection.findOne({ _id: id });
    expect(raw?.amount).toBe(500_000);
    expect(raw?.note).toBeNull();
    expect(await LedgerEntry.collection.countDocuments({})).toBe(1);
    expect(await balanceOf(w.school.id, w.students[0]!.id)).toBe(500_000);
  });

  it('bulkWrite insertOne ruxsat etiladi (faqat qo‘shish)', async () => {
    const w = await financeWorld('a', { enabled: false });
    await LedgerEntry.bulkWrite([
      {
        insertOne: {
          document: {
            schoolId: w.school.id,
            studentId: w.students[0]!.id,
            type: 'adjustment',
            amount: 100,
            idempotencyKey: 'bulk-1',
          },
        },
      },
    ]);
    expect(await LedgerEntry.collection.countDocuments({})).toBe(1);
    // test tozalash: native
    await LedgerEntry.collection.deleteMany({});
  });

  it('Charge va ContractAmendment ham o‘zgarmas', async () => {
    const w = await financeWorld('a', { enabled: false });
    const base = {
      schoolId: w.school.id,
      contractId: new Types.ObjectId(),
      studentId: w.students[0]!.id,
    };
    const charge = await Charge.create({
      ...base,
      period: '2026-09',
      base: 1000,
      factor: { num: 0, den: 1 },
      gross: 0,
      discountPercent: 0,
      discount: 0,
      net: 0,
    });
    const am = await ContractAmendment.create({
      schoolId: w.school.id,
      contractId: base.contractId,
      number: 1,
      effectiveFrom: '2026-10',
      monthlyAmount: 900,
      reason: 'sinov',
    });
    for (const [M, doc] of [
      [Charge, charge],
      [ContractAmendment, am],
    ] as const) {
      const m = M as unknown as typeof Charge;
      const id = doc._id;
      await expect(m.updateOne({ _id: id }, { $set: { period: '2026-10' } })).rejects.toThrow(
        /o'zgarmas/,
      );
      await expect(
        m.findOneAndUpdate({ _id: id }, { $set: { period: '2026-10' } }),
      ).rejects.toThrow(/o'zgarmas/);
      await expect(m.deleteOne({ _id: id })).rejects.toThrow(/o'zgarmas/);
      await expect(m.deleteMany({})).rejects.toThrow(/o'zgarmas/);
      await expect(m.replaceOne({ _id: id }, {})).rejects.toThrow(/o'zgarmas/);
      await expect(m.bulkWrite([{ deleteOne: { filter: { _id: id } } }])).rejects.toThrow(
        /o'zgarmas/,
      );
      const d = await m.findById(id);
      d!.set('period', '2026-11');
      await expect(d!.save()).rejects.toThrow(/o'zgarmas/);
      await expect((await m.findById(id))!.deleteOne()).rejects.toThrow(/o'zgarmas/);
    }
    expect((await Charge.findById(charge._id))?.period).toBe('2026-09');
    expect((await ContractAmendment.findById(am._id))?.monthlyAmount).toBe(900);
  });
});

describe('Pul validatsiyasi', () => {
  it('kasr, NaN, 0, noto‘g‘ri ishora, juda katta summa rad etiladi', async () => {
    const w = await financeWorld('a', { enabled: false });
    const sid = w.students[0]!.id;
    const ctx = systemCtx(w.school.id);
    for (const bad of [12.5, NaN, Infinity, 0, 1e13, '5' as unknown as number]) {
      await expect(ledgerService.post([entry(sid, { amount: bad })], ctx)).rejects.toThrow();
    }
    await expect(
      ledgerService.post([entry(sid, { type: 'charge', amount: -5 })], ctx),
    ).rejects.toThrow();
    await expect(
      ledgerService.post([entry(sid, { type: 'payment', amount: 5 })], ctx),
    ).rejects.toThrow();
    await expect(
      ledgerService.post([entry(sid, { type: 'discount', amount: 5 })], ctx),
    ).rejects.toThrow();
    // reversal turini post orqali yozib bo'lmaydi (faqat reverse())
    await expect(
      ledgerService.post([entry(sid, { type: 'reversal' as never, amount: 5 })], ctx),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      ledgerService.post([entry(sid, { type: 'nomalum' as never, amount: 5 })], ctx),
    ).rejects.toMatchObject({ status: 400 });
    expect(await LedgerEntry.collection.countDocuments({ type: 'reversal' })).toBe(0);
    // mongoose validatsiyasi: kasr summa model darajasida ham rad etiladi
    await expect(
      LedgerEntry.create({
        schoolId: w.school.id,
        studentId: sid,
        type: 'adjustment',
        amount: 10.5,
        idempotencyKey: 'kasr',
      }),
    ).rejects.toThrow();
    expect(await LedgerEntry.collection.countDocuments({})).toBe(0);
  });
});

describe('Storno qoidalari', () => {
  it('storno: teskari ishora, qoldiq nolga qaytadi, asl yozuvga reversedById', async () => {
    const { e, w, sid, ctx } = await oneEntry({
      type: 'payment',
      amount: -300_000,
      method: 'cash',
    });
    expect(await balanceOf(w.school.id, sid)).toBe(-300_000);
    const rev = await ledgerService.reverse(e.id, "Xato kiritilgan to'lov", ctx);
    expect(rev.type).toBe('reversal');
    expect(rev.amount).toBe(300_000);
    expect(String(rev.reversesId)).toBe(e.id);
    expect(rev.note).toBe("Xato kiritilgan to'lov");
    const orig = await LedgerEntry.collection.findOne({ _id: e._id });
    expect(String(orig!.reversedById)).toBe(rev.id);
    expect(orig!.amount).toBe(-300_000); // asl yozuv o'zgarmagan
    expect(await balanceOf(w.school.id, sid)).toBe(0);
  });

  it('ikki marta storno → 409; stornoni storno → 409; sabab majburiy', async () => {
    const { e, ctx } = await oneEntry();
    await expect(ledgerService.reverse(e.id, '', ctx)).rejects.toMatchObject({ status: 400 });
    await expect(ledgerService.reverse(e.id, 'ab', ctx)).rejects.toMatchObject({ status: 400 });
    const rev = await ledgerService.reverse(e.id, 'birinchi storno', ctx);
    await expect(ledgerService.reverse(e.id, 'ikkinchi storno', ctx)).rejects.toMatchObject({
      status: 409,
    });
    await expect(ledgerService.reverse(rev.id, 'stornoni storno', ctx)).rejects.toMatchObject({
      status: 409,
    });
    expect(await LedgerEntry.collection.countDocuments({ type: 'reversal' })).toBe(1);
  });

  it('parallel storno: faqat bittasi o‘tadi, qoldiq bir marta o‘zgaradi', async () => {
    const { e, w, sid, ctx } = await oneEntry({ amount: 777_000 });
    const res = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) => ledgerService.reverse(e.id, `parallel ${i}`, ctx)),
    );
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of res.filter((x) => x.status === 'rejected'))
      expect((r as PromiseRejectedResult).reason.status).toBe(409);
    expect(await balanceOf(w.school.id, sid)).toBe(0);
  });

  it('begona maktab yozuvini storno qilib bo‘lmaydi (404)', async () => {
    const { e } = await oneEntry();
    const b = await financeWorld('b', { enabled: false });
    await expect(
      ledgerService.reverse(e.id, 'begona maktab', systemCtx(b.school.id)),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe('Idempotentlik va tranzaksiya', () => {
  it('Promise.all 20 ta bir xil kalit → 1 yozuv, qoldiq bir marta o‘zgaradi', async () => {
    const w = await financeWorld('a', { enabled: false });
    const sid = w.students[0]!.id;
    const ctx = systemCtx(w.school.id);
    const e = entry(sid, { amount: 250_000, idempotencyKey: 'bir-xil-kalit' });
    const results = await Promise.all(
      Array.from({ length: 20 }, () => ledgerService.post([e], ctx)),
    );
    expect(new Set(results.map((r) => r[0]!.id)).size).toBe(1);
    expect(await LedgerEntry.collection.countDocuments({})).toBe(1);
    expect(await balanceOf(w.school.id, sid)).toBe(250_000);
  });

  it('takror chaqiruv xato emas, mavjud yozuvni qaytaradi; boshqa maktab kaliti alohida', async () => {
    const w = await financeWorld('a', { enabled: false });
    const b = await financeWorld('b', { enabled: false });
    const e = entry(w.students[0]!.id, { idempotencyKey: 'umumiy-kalit' });
    const [first] = await ledgerService.post([e], systemCtx(w.school.id));
    const [again] = await ledgerService.post([e], systemCtx(w.school.id));
    expect(again!.id).toBe(first!.id);
    const [other] = await ledgerService.post(
      [{ ...e, studentId: b.students[0]!.id }],
      systemCtx(b.school.id),
    );
    expect(other!.id).not.toBe(first!.id);
    expect(await LedgerEntry.collection.countDocuments({})).toBe(2);
  });

  it('tranzaksiya ichida xato → hech narsa yozilmaydi (yozuv ham, qoldiq ham)', async () => {
    const w = await financeWorld('a', { enabled: false });
    const ctx = systemCtx(w.school.id);
    const good = entry(w.students[0]!.id, { amount: 100 });
    const broken = entry('bu-id-emas', { amount: 200 });
    await expect(ledgerService.post([good, broken], ctx)).rejects.toThrow();
    expect(await LedgerEntry.collection.countDocuments({})).toBe(0);
    expect(await StudentBalance.collection.countDocuments({})).toBe(0);
  });

  it('chaqiruvchi sessiyasida xato → orqaga qaytadi', async () => {
    const w = await financeWorld('a', { enabled: false });
    const ctx = systemCtx(w.school.id);
    await expect(
      mongoose.connection.transaction(async (session) => {
        await ledgerService.post([entry(w.students[0]!.id, { amount: 900 })], ctx, session);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await LedgerEntry.collection.countDocuments({})).toBe(0);
    expect(await StudentBalance.collection.countDocuments({})).toBe(0);
  });

  it('bir nechta yozuv va ikki o‘quvchi: qoldiqlar to‘g‘ri yig‘iladi', async () => {
    const w = await financeWorld('a', { enabled: false });
    const [s1, s2] = [w.students[0]!.id, w.students[1]!.id];
    const ctx = systemCtx(w.school.id);
    await ledgerService.post(
      [
        entry(s1, { type: 'charge', amount: 1_000_000 }),
        entry(s1, { type: 'discount', amount: -100_000 }),
        entry(s2, { type: 'opening_balance', amount: -50_000 }),
      ],
      ctx,
    );
    await ledgerService.post(
      [entry(s1, { type: 'payment', amount: -400_000, method: 'cash' })],
      ctx,
    );
    expect(await balanceOf(w.school.id, s1)).toBe(500_000);
    expect(await balanceOf(w.school.id, s2)).toBe(-50_000);
  });
});

describe('Idempotentlik: kalit boshqa mazmun bilan ishlatilsa 409', () => {
  it('type, student, contract, amount, period, method farqi 409; bir xil mazmun mavjudni qaytaradi', async () => {
    const w = await financeWorld('a', { enabled: false });
    const ctx = systemCtx(w.school.id);
    const sid = w.students[0]!.id;
    const base = entry(sid, {
      idempotencyKey: 'payload-kalit',
      amount: 100,
      period: '2026-10',
      method: 'cash',
    });
    const [first] = await ledgerService.post([base], ctx);
    expect((await ledgerService.post([base], ctx))[0]!.id).toBe(first!.id);
    const diffs: Partial<NewEntry>[] = [
      { amount: 101 },
      { type: 'opening_balance' },
      { studentId: w.students[1]!.id },
      { contractId: new Types.ObjectId() },
      { period: '2026-11' },
      { method: 'bank' },
    ];
    for (const d of diffs) {
      await expect(
        ledgerService.post([{ ...base, ...d }], ctx),
        JSON.stringify(d),
      ).rejects.toMatchObject({
        status: 409,
        message: "Idempotentlik kaliti boshqa so'rov bilan ishlatilgan",
      });
    }
    expect(await LedgerEntry.collection.countDocuments({})).toBe(1);
  });

  it('yangi o‘quvchi uchun parallel turli kalitli yozuvlar: qoldiq hujjati poygasi xato bermaydi', async () => {
    const w = await financeWorld('a', { enabled: false });
    const ctx = systemCtx(w.school.id);
    const sid = w.students[0]!.id;
    const res = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        ledgerService.post([entry(sid, { amount: 10, idempotencyKey: `race-${i}` })], ctx),
      ),
    );
    expect(res).toHaveLength(15);
    expect(await balanceOf(w.school.id, sid)).toBe(150);
    expect(await StudentBalance.collection.countDocuments({})).toBe(1);
  });
});
