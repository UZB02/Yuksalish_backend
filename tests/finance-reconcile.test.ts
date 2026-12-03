import { Types } from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { StudentBalance } from '../src/models/StudentBalance';
import { runFinanceReconcile } from '../src/modules/finance/finance.reconcile';
import { financeRuntime, systemCtx } from '../src/modules/finance/finance.runtime';
import { ledgerService } from '../src/modules/finance/ledger.service';
import { clock } from '../src/utils/clock';
import {
  assertFinanceInvariants,
  financeWorld,
  makeActiveContract,
  useFinanceDb,
} from './helpers/finance';

useFinanceDb();
afterEach(async () => {
  vi.restoreAllMocks();
  await assertFinanceInvariants();
});

const bal = (schoolId: string, studentId: string) =>
  StudentBalance.collection.findOne({
    schoolId: new Types.ObjectId(schoolId),
    studentId: new Types.ObjectId(studentId),
  });

describe('finance-reconcile', () => {
  it('mos kesh: farq yo‘q, audit yozilmaydi', async () => {
    clock.set(() => new Date('2026-12-15T07:00:00Z'));
    const w = await financeWorld('a');
    await makeActiveContract(w.tokens.admin, w);
    const r = await runFinanceReconcile();
    expect(r).toEqual({ checked: 1, fixed: 0 });
    expect(await AuditLog.countDocuments({ action: 'finance.reconcile_mismatch' })).toBe(0);
    await assertFinanceInvariants();
  });

  it('keshni native orqali buzsa job topadi, tuzatadi va audit yozadi', async () => {
    clock.set(() => new Date('2026-12-15T07:00:00Z'));
    const w = await financeWorld('a');
    await makeActiveContract(w.tokens.admin, w, {}, undefined, 0);
    await makeActiveContract(w.tokens.admin, w, {}, undefined, 1);
    const s0 = w.students[0]!.id;
    await StudentBalance.collection.updateOne(
      { studentId: new Types.ObjectId(s0) },
      { $set: { balance: 123 } },
    );
    // jurnalsiz o'quvchining chalkash kesh yozuvi
    const ghost = new Types.ObjectId();
    await StudentBalance.collection.insertOne({
      schoolId: new Types.ObjectId(w.school.id),
      studentId: ghost,
      balance: 777,
      lastEntryId: null,
    });
    const r = await runFinanceReconcile();
    expect(r).toEqual({ checked: 3, fixed: 2 });
    expect((await bal(w.school.id, s0))?.balance).toBe(4_000_000);
    expect((await bal(w.school.id, String(ghost)))?.balance).toBe(0);
    const logs = await AuditLog.find({ action: 'finance.reconcile_mismatch' }).sort({
      createdAt: 1,
    });
    expect(logs).toHaveLength(2);
    const l0 = logs.find((l) => l.entityId === s0)!;
    expect(l0.before).toMatchObject({ balance: 123 });
    expect(l0.after).toMatchObject({ balance: 4_000_000, actorRole: 'system' });
    expect(l0.schoolId?.toString()).toBe(w.school.id);
    // ikkinchi yurish: toza
    expect(await runFinanceReconcile()).toEqual({ checked: 3, fixed: 0 });
    await assertFinanceInvariants();
  });

  it('kesh yozuvi umuman yo‘q bo‘lsa ham jurnaldan tiklanadi', async () => {
    const w = await financeWorld('a', { enabled: false });
    const s = w.students[0]!.id;
    await ledgerService.post(
      [{ studentId: s, type: 'adjustment', amount: 55_000, idempotencyKey: 'rec-1' }],
      systemCtx(w.school.id),
    );
    await StudentBalance.collection.deleteMany({});
    expect(await runFinanceReconcile()).toEqual({ checked: 1, fixed: 1 });
    expect((await bal(w.school.id, s))?.balance).toBe(55_000);
    await assertFinanceInvariants();
  });

  it('replica set yo‘q bo‘lsa o‘tkazib yuboriladi', async () => {
    vi.spyOn(financeRuntime, 'hasReplicaSet').mockResolvedValue(false);
    expect(await runFinanceReconcile()).toEqual({
      checked: 0,
      fixed: 0,
      skipped: 'no_replica_set',
    });
  });
});
