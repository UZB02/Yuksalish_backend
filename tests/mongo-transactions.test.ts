import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

// Moliya jurnali tranzaksiyalarga tayanadi: test muhiti replica set ekanini tekshiradi
describe('MongoDB tranzaksiyalari (replica set)', () => {
  const schema = new mongoose.Schema({ k: String, v: Number });
  const A = mongoose.model('TxA', schema);
  const B = mongoose.model('TxB', schema);

  beforeAll(async () => {
    await mongoose.connect(inject('mongoUri'), { dbName: `test_tx_${Date.now()}` });
    // Tranzaksiya ichida kolleksiya yaratish uchun avval mavjud bo'lishi kerak
    await Promise.all([A.createCollection(), B.createCollection()]);
  });
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('ikki hujjat bitta tranzaksiyada yoziladi', async () => {
    await mongoose.connection.transaction(async (session) => {
      await A.create([{ k: 'ok', v: 1 }], { session });
      await B.create([{ k: 'ok', v: 2 }], { session });
    });
    expect(await A.countDocuments({ k: 'ok' })).toBe(1);
    expect(await B.countDocuments({ k: 'ok' })).toBe(1);
  });

  it('xato tashlansa ikkalasi ham orqaga qaytadi', async () => {
    await expect(
      mongoose.connection.transaction(async (session) => {
        await A.create([{ k: 'rb', v: 1 }], { session });
        await B.create([{ k: 'rb', v: 2 }], { session });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await A.countDocuments({ k: 'rb' })).toBe(0);
    expect(await B.countDocuments({ k: 'rb' })).toBe(0);
  });

  it('startSession().withTransaction ham ishlaydi', async () => {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await A.create([{ k: 'ws', v: 1 }], { session });
      });
    } finally {
      await session.endSession();
    }
    expect(await A.countDocuments({ k: 'ws' })).toBe(1);
  });
});
