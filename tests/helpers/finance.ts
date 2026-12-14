import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import request from 'supertest';
import { expect } from 'vitest';
import { beforeAll, beforeEach } from 'vitest';
import { BulkOperation } from '../../src/models/BulkOperation';
import { CashDay } from '../../src/models/CashDay';
import { Charge } from '../../src/models/Charge';
import { Contract } from '../../src/models/Contract';
import { ContractAmendment } from '../../src/models/ContractAmendment';
import { Discount } from '../../src/models/Discount';
import { FeePlan } from '../../src/models/FeePlan';
import { FinanceAccount } from '../../src/models/FinanceAccount';
import { FinanceCounter } from '../../src/models/FinanceCounter';
import { FiscalReceipt } from '../../src/models/FiscalReceipt';
import { LedgerEntry } from '../../src/models/LedgerEntry';
import { OpeningImportSession } from '../../src/models/OpeningImportSession';
import { PaymentProviderConfig } from '../../src/models/PaymentProviderConfig';
import { ProviderTransaction } from '../../src/models/ProviderTransaction';
import { Setting } from '../../src/models/Setting';
import { StudentBalance } from '../../src/models/StudentBalance';
import { clock } from '../../src/utils/clock';
import { financeRuntime } from '../../src/modules/finance/finance.runtime';
import {
  app,
  bearer,
  login,
  makeClass,
  makeSchool,
  makeStudent,
  makeUser,
  makeYear,
  useTestDb,
} from './index';

export const FIN_MODELS = [
  BulkOperation,
  CashDay,
  Charge,
  Contract,
  ContractAmendment,
  Discount,
  FeePlan,
  FinanceAccount,
  FinanceCounter,
  FiscalReceipt,
  LedgerEntry,
  OpeningImportSession,
  PaymentProviderConfig,
  ProviderTransaction,
  StudentBalance,
];

export const FIN_PERMS = [
  'finance.view',
  'finance.manage',
  'finance.approve',
  'finance.cash',
  'finance.reports',
];

/** Har test fayli uchun baza + moliya kolleksiyalari (o'zgarmaslar native tozalanadi) */
export function useFinanceDb() {
  useTestDb();
  beforeAll(async () => {
    financeRuntime.resetCache();
    await Promise.all(FIN_MODELS.map((m) => m.init()));
    await Promise.all(FIN_MODELS.map((m) => m.createCollection().catch(() => undefined)));
  });
  beforeEach(async () => {
    await Promise.all(FIN_MODELS.map((m) => m.collection.deleteMany({})));
  });
}

export const enableFinance = (schoolId: string, extra: Record<string, unknown> = {}) =>
  Setting.create({ scope: 'school', schoolId, key: 'finance', value: { enabled: true, ...extra } });

/** Maktab + yil (2026-09-01..2027-06-01) + sinf + o'quvchilar + adminlar */
export async function financeWorld(
  slug = 'a',
  opts: { enabled?: boolean; students?: number } = {},
) {
  const school = await makeSchool(slug);
  const year = await makeYear(school.id);
  const cls = await makeClass(school.id, year.id, '5-A');
  const students = [];
  for (let i = 1; i <= (opts.students ?? 2); i++)
    students.push(await makeStudent(school.id, cls.id, `Talaba ${slug} ${i}`));
  const admin = await makeUser({
    username: `fadmin_${slug}`,
    role: 'school_admin',
    schoolId: school.id,
    permissions: FIN_PERMS,
  });
  const viewer = await makeUser({
    username: `fview_${slug}`,
    role: 'school_admin',
    schoolId: school.id,
    permissions: ['finance.view'],
  });
  const plain = await makeUser({
    username: `fplain_${slug}`,
    role: 'school_admin',
    schoolId: school.id,
    permissions: ['students.view'],
  });
  const teacher = await makeUser({
    username: `ftch_${slug}`,
    role: 'teacher',
    schoolId: school.id,
  });
  if (opts.enabled !== false) await enableFinance(school.id);
  const tokens = {
    admin: (await login(admin.username)).token,
    viewer: (await login(viewer.username)).token,
    plain: (await login(plain.username)).token,
    teacher: (await login(teacher.username)).token,
  };
  return { school, year, cls, students, admin, viewer, plain, teacher, tokens };
}

export async function superToken(username = 'root') {
  await makeUser({ username, role: 'superadmin' });
  return (await login(username)).token;
}

const F = '/api/v1/finance';
/** Qisqa so'rov yordamchisi; superadmin uchun schoolId beriladi (X-School-Id) */
export function fin(token: string, schoolId?: string) {
  const h = (r: request.Test) => {
    r.set(bearer(token));
    if (schoolId) r.set('X-School-Id', schoolId);
    return r;
  };
  return {
    get: (p: string) => h(request(app).get(F + p)),
    post: (p: string, body: object = {}) => h(request(app).post(F + p)).send(body),
    patch: (p: string, body: object = {}) => h(request(app).patch(F + p)).send(body),
    put: (p: string, body: object = {}) => h(request(app).put(F + p)).send(body),
  };
}

/** Faol shartnoma yaratib qaytaradi (API orqali: draft -> activate) */
export async function makeActiveContract(
  token: string,
  w: { year: { id: string }; students: { id: string }[] },
  over: Record<string, unknown> = {},
  schoolId?: string,
  idx = 0,
) {
  const api = fin(token, schoolId);
  const c = await api.post('/contracts', {
    studentId: w.students[idx]!.id,
    academicYearId: w.year.id,
    monthlyAmount: 1_000_000,
    startDate: '2026-09-01',
    ...over,
  });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  const a = await api.post(`/contracts/${c.body.data.id}/activate`);
  expect(a.status, JSON.stringify(a.body)).toBe(200);
  return a.body.data as { id: string; charged: string[]; number: string };
}

/**
 * INVARIANT: har o'quvchi uchun sum(LedgerEntry.amount) === StudentBalance.balance; har reversal juftligi
 * ikki tomonlama; hamma summa butun (kasr yo'q).
 */
export async function assertFinanceInvariants() {
  const entries = await LedgerEntry.collection.find({}).toArray();
  const sums = new Map<string, number>();
  for (const e of entries) {
    expect(Number.isSafeInteger(e.amount), `kasr summa: ${e.amount}`).toBe(true);
    expect(e.amount).not.toBe(0);
    const k = `${e.schoolId}:${e.studentId}`;
    sums.set(k, (sums.get(k) ?? 0) + e.amount);
  }
  const balances = await StudentBalance.collection.find({}).toArray();
  const seen = new Set<string>();
  for (const b of balances) {
    const k = `${b.schoolId}:${b.studentId}`;
    seen.add(k);
    expect(Number.isSafeInteger(b.balance)).toBe(true);
    expect(b.balance, `qoldiq ${k}`).toBe(sums.get(k) ?? 0);
  }
  for (const [k, sum] of sums) expect(seen.has(k) || sum === 0, `kesh yo'q: ${k}`).toBe(true);

  const byId = new Map(entries.map((e) => [String(e._id), e]));
  for (const e of entries) {
    if (e.type === 'reversal') {
      const orig = byId.get(String(e.reversesId));
      expect(orig, 'reversal asl yozuvsiz').toBeTruthy();
      expect(String(orig!.reversedById)).toBe(String(e._id));
      expect(e.amount).toBe(-orig!.amount);
      expect(orig!.type).not.toBe('reversal');
    }
    if (e.reversedById) {
      const rev = byId.get(String(e.reversedById));
      expect(rev, 'storno yozuvi yo‘q').toBeTruthy();
      expect(rev!.type).toBe('reversal');
      expect(String(rev!.reversesId)).toBe(String(e._id));
    }
  }
  const charges = await Charge.collection.find({}).toArray();
  for (const c of charges) {
    // Charge <-> jurnal mosligi: gross = charge yozuvi, discount = -discount yozuvi, ledgerEntryIds to'liq
    const linked = (c.ledgerEntryIds as unknown[]).map((id) => byId.get(String(id)));
    expect(linked.every(Boolean), 'ledgerEntryIds jurnalda yo‘q').toBe(true);
    const chargeEntries = linked.filter((e) => e!.type === 'charge');
    const discEntries = linked.filter((e) => e!.type === 'discount');
    expect(
      chargeEntries.reduce((s, e) => s + e!.amount, 0),
      `gross ${c.period}`,
    ).toBe(c.gross);
    expect(
      discEntries.reduce((s, e) => s + e!.amount, 0),
      `discount ${c.period}`,
    ).toBe(0 - c.discount);
    expect(linked).toHaveLength((c.gross > 0 ? 1 : 0) + (c.discount > 0 ? 1 : 0));
    for (const e of linked) {
      expect(String(e!.contractId)).toBe(String(c.contractId));
      expect(e!.period).toBe(c.period);
      expect(String(e!.studentId)).toBe(String(c.studentId));
    }
  }
  for (const c of charges) {
    for (const f of ['base', 'gross', 'discount', 'net'] as const)
      expect(Number.isSafeInteger(c[f])).toBe(true);
    expect(c.gross - c.discount).toBe(c.net);
  }
  void mongoose;
}

/** Maktab finance sozlamasini to'liq almashtiradi (enabled + extra) */
export const setFinance = (schoolId: string, extra: Record<string, unknown> = {}, enabled = true) =>
  Setting.updateOne(
    { scope: 'school', schoolId, key: 'finance' },
    { $set: { value: { enabled, ...extra } } },
    { upsert: true },
  );

/** Vaqtni qotiradi (UTC ISO) */
export const at = (iso: string) => clock.set(() => new Date(iso));

/** Maktab xodimi (ruxsatlar bilan) + token */
export async function makeStaff(schoolId: string, username: string, permissions: string[]) {
  const user = await makeUser({ username, role: 'school_admin', schoolId, permissions });
  return { id: user.id as string, token: (await login(username)).token };
}

/** To'lov so'rovi tanasi (har chaqiruvda yangi idempotentlik kaliti) */
export const payBody = (
  studentId: string,
  amount = 100_000,
  over: Record<string, unknown> = {},
) => ({
  studentId,
  amount,
  method: 'cash',
  idempotencyKey: randomUUID(),
  ...over,
});

/** O'quvchi qoldig'i (jurnal ishorasi: musbat = qarz, manfiy = avans) */
export const balanceOf = async (schoolId: string, studentId: string) =>
  (
    await StudentBalance.collection.findOne({
      schoolId: new mongoose.Types.ObjectId(schoolId),
      studentId: new mongoose.Types.ObjectId(studentId),
    })
  )?.balance ?? 0;
