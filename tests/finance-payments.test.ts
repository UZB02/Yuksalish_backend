import { randomUUID } from 'crypto';
import { Types } from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { FinanceCounter } from '../src/models/FinanceCounter';
import { LedgerEntry } from '../src/models/LedgerEntry';
import { Student } from '../src/models/Student';
import { financeRuntime } from '../src/modules/finance/finance.runtime';
import {
  assertFinanceInvariants,
  at,
  balanceOf,
  fin,
  financeWorld,
  makeActiveContract,
  makeStaff,
  payBody,
  setFinance,
  superToken,
  useFinanceDb,
} from './helpers/finance';

useFinanceDb();
afterEach(async () => {
  vi.restoreAllMocks();
  await assertFinanceInvariants();
});

const D1 = '2026-12-15T07:00:00Z'; // Toshkent 12:00, 2026-12-15
const D2 = '2026-12-16T07:00:00Z';
const ledgerCount = (schoolId: string, type?: string) =>
  LedgerEntry.collection.countDocuments({
    schoolId: new Types.ObjectId(schoolId),
    ...(type ? { type } : {}),
  });

describe('to‘lov: idempotentlik', () => {
  it('20 parallel bir xil kalit -> 1 yozuv, 1 raqam, qoldiq bir marta', async () => {
    at(D1);
    const w = await financeWorld('a');
    const sid = w.students[0]!.id;
    const body = payBody(sid, 300_000);
    const api = fin(w.tokens.admin);
    const res = await Promise.all(Array.from({ length: 20 }, () => api.post('/payments', body)));
    for (const r of res) expect([200, 201], JSON.stringify(r.body)).toContain(r.status);
    expect(res.filter((r) => r.status === 201)).toHaveLength(1);
    expect(new Set(res.map((r) => r.body.data.id)).size).toBe(1);
    expect(new Set(res.map((r) => r.body.data.receiptNo))).toEqual(new Set(['2026-000001']));
    expect(await ledgerCount(w.school.id, 'payment')).toBe(1);
    expect(await balanceOf(w.school.id, sid)).toBe(-300_000);
    const counter = await FinanceCounter.collection.findOne({ kind: 'receipt', key: '2026' });
    expect(counter?.seq).toBe(1);
    // keyingi turli kalit: 2-raqam (bo'shliq ham, takror ham yo'q)
    const next = await api.post('/payments', payBody(sid, 111_000));
    expect(next.status).toBe(201);
    expect(next.body.data.receiptNo).toBe('2026-000002');
  });

  it('takroriy so‘rov 200 va o‘sha natija, ehtimol-takror tekshiruvidan oldin', async () => {
    at(D1);
    const w = await financeWorld('a');
    const body = payBody(w.students[0]!.id, 200_000);
    const api = fin(w.tokens.admin);
    const a = await api.post('/payments', body);
    expect(a.status).toBe(201);
    expect(a.body.data.balance).toBe(-200_000);
    const b = await api.post('/payments', body); // 10 daq ichida, xuddi shu summa: lekin kalit bir xil
    expect(b.status).toBe(200);
    expect(b.body.data.id).toBe(a.body.data.id);
    expect(b.body.data.receiptNo).toBe(a.body.data.receiptNo);
    expect(await ledgerCount(w.school.id, 'payment')).toBe(1);
  });

  it('kalit boshqa payload bilan -> 409 (summa, usul, o‘quvchi)', async () => {
    at(D1);
    const w = await financeWorld('a');
    const api = fin(w.tokens.admin);
    const body = payBody(w.students[0]!.id, 200_000);
    expect((await api.post('/payments', body)).status).toBe(201);
    for (const over of [
      { amount: 200_001 },
      { method: 'bank' },
      { studentId: w.students[1]!.id },
    ]) {
      const r = await api.post('/payments', { ...body, ...over });
      expect(r.status, JSON.stringify(over)).toBe(409);
    }
    expect(await ledgerCount(w.school.id, 'payment')).toBe(1);
  });

  it('kalit boshqa maktabda band bo‘lsa to‘qnashmaydi', async () => {
    at(D1);
    const a = await financeWorld('a');
    const b = await financeWorld('b');
    const key = randomUUID();
    const ra = await fin(a.tokens.admin).post(
      '/payments',
      payBody(a.students[0]!.id, 1000, { idempotencyKey: key }),
    );
    const rb = await fin(b.tokens.admin).post(
      '/payments',
      payBody(b.students[0]!.id, 5000, { idempotencyKey: key }),
    );
    expect(ra.status).toBe(201);
    expect(rb.status).toBe(201);
    expect(rb.body.data.receiptNo).toBe('2026-000001');
  });
});

describe('to‘lov: kvitansiya raqami', () => {
  it('10 parallel turli kalit -> 000001..000010 bo‘shliqsiz', async () => {
    at(D1);
    const w = await financeWorld('a');
    const api = fin(w.tokens.admin);
    const res = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        api.post('/payments', payBody(w.students[0]!.id, (i + 1) * 10_000)),
      ),
    );
    for (const r of res) expect(r.status, JSON.stringify(r.body)).toBe(201);
    const nos = res.map((r) => r.body.data.receiptNo as string).sort();
    expect(nos).toEqual(
      Array.from({ length: 10 }, (_, i) => `2026-${String(i + 1).padStart(6, '0')}`),
    );
    expect(await balanceOf(w.school.id, w.students[0]!.id)).toBe(-550_000);
  });

  it('xato bilan bekor bo‘lgan to‘lov raqam yemaydi (yopiq kassa kuni)', async () => {
    at(D1);
    const w = await financeWorld('a');
    const api = fin(w.tokens.admin);
    const sid = w.students[0]!.id;
    expect((await api.post('/payments', payBody(sid, 1000))).body.data.receiptNo).toBe(
      '2026-000001',
    );
    const close = await api.post('/cash-days/close', { countedCash: 1000 });
    expect(close.status).toBe(200);
    const before = await ledgerCount(w.school.id);
    const fail = await api.post('/payments', payBody(sid, 2000));
    expect(fail.status).toBe(409);
    expect(fail.body.error.code).toBe('CASH_DAY_CLOSED');
    expect(await ledgerCount(w.school.id)).toBe(before);
    expect((await FinanceCounter.collection.findOne({ kind: 'receipt' }))?.seq).toBe(1);
    const reopen = await api.post(`/cash-days/${close.body.data.id}/reopen`, {
      reason: 'xato yopilgan',
    });
    expect(reopen.status).toBe(200);
    expect((await api.post('/payments', payBody(sid, 2000))).body.data.receiptNo).toBe(
      '2026-000002',
    );
  });

  it('maktablar bo‘yicha alohida; yil almashganda 000001 dan (Toshkent yili)', async () => {
    at('2026-12-31T10:00:00Z');
    const a = await financeWorld('a');
    const b = await financeWorld('b');
    const pa = (n: number) => fin(a.tokens.admin).post('/payments', payBody(a.students[0]!.id, n));
    const pb = (n: number) => fin(b.tokens.admin).post('/payments', payBody(b.students[0]!.id, n));
    expect((await pa(1000)).body.data.receiptNo).toBe('2026-000001');
    expect((await pa(2000)).body.data.receiptNo).toBe('2026-000002');
    expect((await pb(1000)).body.data.receiptNo).toBe('2026-000001');
    // 2026-12-31T19:00:00Z = Toshkentda 2027-01-01 00:00
    at('2026-12-31T18:59:59Z');
    expect((await pa(3000)).body.data.receiptNo).toBe('2026-000003');
    at('2026-12-31T19:00:00Z');
    expect((await pa(4000)).body.data.receiptNo).toBe('2027-000001');
    at('2027-01-05T07:00:00Z');
    expect((await pa(5000)).body.data.receiptNo).toBe('2027-000002');
    expect((await pb(2000)).body.data.receiptNo).toBe('2027-000001');
  });
});

describe('to‘lov: ehtimol takror', () => {
  it('10 daq ichida 409 PROBABLE_DUPLICATE (details bilan), confirmDuplicate bilan o‘tadi, 10 daqdan keyin o‘tadi', async () => {
    at(D1);
    const w = await financeWorld('a');
    const api = fin(w.tokens.admin);
    const sid = w.students[0]!.id;
    const first = await api.post('/payments', payBody(sid, 150_000));
    expect(first.status).toBe(201);

    at('2026-12-15T07:05:00Z');
    const dup = await api.post('/payments', payBody(sid, 150_000));
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('PROBABLE_DUPLICATE');
    const d = Object.fromEntries(
      (dup.body.error.details as { path: string; message: string }[]).map((x) => [
        x.path,
        x.message,
      ]),
    );
    expect(d.entryId).toBe(first.body.data.id);
    expect(d.receiptNo).toBe('2026-000001');
    expect(d.createdAt).toBe('2026-12-15T07:00:00.000Z');
    // boshqa summa yoki boshqa o'quvchi takror emas
    expect((await api.post('/payments', payBody(sid, 150_001))).status).toBe(201);
    expect((await api.post('/payments', payBody(w.students[1]!.id, 150_000))).status).toBe(201);
    // tasdiq bilan o'tadi
    const ok = await api.post('/payments', payBody(sid, 150_000, { confirmDuplicate: true }));
    expect(ok.status).toBe(201);

    // 10 daqiqadan keyin (oxirgi 150 000 lik to'lov 07:05 da edi)
    at('2026-12-15T07:15:01Z');
    expect((await api.post('/payments', payBody(sid, 150_000))).status).toBe(201);
  });

  it('storno qilingan to‘lov hisobga olinmaydi', async () => {
    at(D1);
    const w = await financeWorld('a');
    const api = fin(w.tokens.admin);
    const sid = w.students[0]!.id;
    const first = await api.post('/payments', payBody(sid, 90_000));
    expect((await api.post('/payments', payBody(sid, 90_000))).status).toBe(409);
    expect(
      (await api.post(`/entries/${first.body.data.id}/reverse`, { reason: 'xato kiritilgan' }))
        .status,
    ).toBe(200);
    at('2026-12-15T07:01:00Z');
    expect((await api.post('/payments', payBody(sid, 90_000))).status).toBe(201);
  });
});

describe('to‘lov: tekshiruvlar', () => {
  it('zod: summa/usul/kalit/izoh noto‘g‘ri -> 400', async () => {
    at(D1);
    const w = await financeWorld('a');
    const api = fin(w.tokens.admin);
    const sid = w.students[0]!.id;
    const bads: Record<string, unknown>[] = [
      { amount: 0 },
      { amount: -5 },
      { amount: 100_000_001 },
      { amount: 10.5 },
      { amount: '1000' },
      { method: 'click' },
      { method: 'payme' },
      { idempotencyKey: 'abc' },
      { idempotencyKey: undefined },
      { note: 'x'.repeat(301) },
      { studentId: 'nope' },
    ];
    for (const over of bads) {
      const r = await api.post('/payments', { ...payBody(sid, 1000), ...over });
      expect(r.status, JSON.stringify(over)).toBe(400);
    }
    expect(await ledgerCount(w.school.id)).toBe(0);
    // chegara qiymatlari o'tadi
    expect((await api.post('/payments', payBody(sid, 1))).status).toBe(201);
    expect((await api.post('/payments', payBody(sid, 100_000_000))).status).toBe(201);
  });

  it('begona/o‘chirilgan/mavjud bo‘lmagan o‘quvchi -> 404; body dagi schoolId e‘tiborsiz', async () => {
    at(D1);
    const a = await financeWorld('a');
    const b = await financeWorld('b');
    const api = fin(a.tokens.admin);
    expect((await api.post('/payments', payBody(b.students[0]!.id))).status).toBe(404);
    expect((await api.post('/payments', payBody(new Types.ObjectId().toString()))).status).toBe(
      404,
    );
    await Student.updateOne({ _id: a.students[1]!.id }, { $set: { isDeleted: true } });
    expect((await api.post('/payments', payBody(a.students[1]!.id))).status).toBe(404);
    const r = await api.post('/payments', { ...payBody(a.students[0]!.id), schoolId: b.school.id });
    expect(r.status).toBe(201);
    const e = await LedgerEntry.findById(r.body.data.id);
    expect(String(e!.schoolId)).toBe(a.school.id);
    expect(await ledgerCount(b.school.id)).toBe(0);
  });

  it('yozuv maydonlari: manfiy summa, usul, biznes kuni, kassir, shartnoma; qoldiq javobda', async () => {
    at(D1);
    const w = await financeWorld('a');
    const c = await makeActiveContract(w.tokens.admin, w, { monthlyAmount: 1_000_000 });
    const api = fin(w.tokens.admin);
    const sid = w.students[0]!.id;
    const before = await balanceOf(w.school.id, sid);
    const r = await api.post(
      '/payments',
      payBody(sid, 400_000, { method: 'bank', note: 'dekabr' }),
    );
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({
      type: 'payment',
      amount: -400_000,
      method: 'bank',
      contractId: c.id,
      businessDate: '2026-12-15',
      note: 'dekabr',
      createdBy: w.admin.id,
      actorRole: 'school_admin',
      balance: before - 400_000,
    });
    // shartnomasiz o'quvchi: contractId null
    const r2 = await api.post('/payments', payBody(w.students[1]!.id, 5000));
    expect(r2.body.data.contractId).toBeNull();
    const e = await LedgerEntry.findById(r.body.data.id);
    expect(e!.createdAt.toISOString()).toBe('2026-12-15T07:00:00.000Z');
  });

  it('audit: finance.payment.create; superadmin actorRole jurnalda va auditda', async () => {
    at(D1);
    const w = await financeWorld('a');
    const root = await superToken();
    const r = await fin(root, w.school.id).post('/payments', payBody(w.students[0]!.id, 70_000));
    expect(r.status).toBe(201);
    expect(r.body.data.actorRole).toBe('superadmin');
    const log = await AuditLog.findOne({ action: 'finance.payment.create' });
    expect(log).toBeTruthy();
    expect(String(log!.schoolId)).toBe(w.school.id);
    expect(log!.entityId).toBe(r.body.data.id);
    expect((log!.after as { actorRole: string }).actorRole).toBe('superadmin');
    // idempotent qayta urinish ikkinchi audit yozmaydi
    const again = await fin(root, w.school.id).post('/payments', {
      studentId: w.students[0]!.id,
      amount: 70_000,
      method: 'cash',
      idempotencyKey: r.body.data.idempotencyKey,
    });
    expect(again.status).toBe(200);
    expect(await AuditLog.countDocuments({ action: 'finance.payment.create' })).toBe(1);
  });
});

describe('to‘lov: ruxsatlar va holat', () => {
  it('o‘qituvchi, ruxsatsiz admin, finance.view, faqat approve -> 403; finance.cash o‘tadi', async () => {
    at(D1);
    const w = await financeWorld('a');
    const sid = w.students[0]!.id;
    const approver = await makeStaff(w.school.id, 'apr', ['finance.approve']);
    const cashier = await makeStaff(w.school.id, 'csh', ['finance.cash']);
    for (const t of [w.tokens.teacher, w.tokens.plain, w.tokens.viewer, approver.token]) {
      expect((await fin(t).post('/payments', payBody(sid, 1000))).status).toBe(403);
    }
    expect((await fin(cashier.token).post('/payments', payBody(sid, 1000))).status).toBe(201);
    expect(await ledgerCount(w.school.id)).toBe(1);
  });

  it('finance.enabled=false -> 403; superadmin ham yozolmaydi', async () => {
    at(D1);
    const w = await financeWorld('a', { enabled: false });
    const root = await superToken();
    const r = await fin(w.tokens.admin).post('/payments', payBody(w.students[0]!.id));
    expect(r.status).toBe(403);
    expect(r.body.error.message).toBe("Moliya o'chirilgan");
    expect(
      (await fin(root, w.school.id).post('/payments', payBody(w.students[0]!.id))).status,
    ).toBe(403);
    await setFinance(w.school.id, {}, true);
    expect((await fin(w.tokens.admin).post('/payments', payBody(w.students[0]!.id))).status).toBe(
      201,
    );
  });

  it('replica set yo‘q -> 503, hech narsa yozilmaydi', async () => {
    at(D1);
    const w = await financeWorld('a');
    vi.spyOn(financeRuntime, 'hasReplicaSet').mockResolvedValue(false);
    const api = fin(w.tokens.admin);
    const sid = w.students[0]!.id;
    expect((await api.post('/payments', payBody(sid))).status).toBe(503);
    expect((await api.post('/refunds', { ...payBody(sid), reason: 'sabab' })).status).toBe(503);
    expect(
      (await api.post(`/entries/${new Types.ObjectId()}/reverse`, { reason: 'sabab' })).status,
    ).toBe(503);
    expect((await api.post('/cash-days/close', { countedCash: 0 })).status).toBe(503);
    expect(await ledgerCount(w.school.id)).toBe(0);
  });
});

describe('storno', () => {
  const setup = async () => {
    at(D1);
    const w = await financeWorld('a');
    const c1 = await makeStaff(w.school.id, 'c1', ['finance.cash']);
    const c2 = await makeStaff(w.school.id, 'c2', ['finance.cash']);
    const apr = await makeStaff(w.school.id, 'apr', ['finance.approve']);
    const apr2 = await makeStaff(w.school.id, 'apr2', ['finance.approve']);
    const both = await makeStaff(w.school.id, 'both', ['finance.cash', 'finance.approve']);
    const sid = w.students[0]!.id;
    const pay = async (token: string, amount = 100_000) => {
      const r = await fin(token).post(
        '/payments',
        payBody(sid, amount, { confirmDuplicate: true }),
      );
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.data as { id: string };
    };
    const rev = (token: string, id: string, schoolId?: string) =>
      fin(token, schoolId).post(`/entries/${id}/reverse`, { reason: 'xato kiritilgan' });
    return { w, c1, c2, apr, apr2, both, sid, pay, rev };
  };

  it('o‘z to‘lovi, shu kun -> finance.cash yetadi; qoldiq tiklanadi, biznes kuni va audit', async () => {
    const { w, c1, sid, pay, rev } = await setup();
    const p = await pay(c1.token, 120_000);
    expect(await balanceOf(w.school.id, sid)).toBe(-120_000);
    const r = await rev(c1.token, p.id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      type: 'reversal',
      amount: 120_000,
      method: 'cash',
      reversesId: p.id,
      businessDate: '2026-12-15',
      createdBy: c1.id,
    });
    expect(await balanceOf(w.school.id, sid)).toBe(0);
    const orig = await LedgerEntry.collection.findOne({ _id: new Types.ObjectId(p.id) });
    expect(String(orig!.reversedById)).toBe(r.body.data.id);
    const log = await AuditLog.findOne({ action: 'finance.entry.reverse' });
    expect(log!.entityId).toBe(p.id);
  });

  it('o‘z to‘lovi, kecha -> cash 403, approve ok; boshqaniki -> cash 403', async () => {
    const { c1, c2, apr, pay, rev } = await setup();
    const p = await pay(c1.token);
    const q = await pay(c1.token, 55_000);
    at(D2);
    expect((await rev(c1.token, p.id)).status).toBe(403);
    expect((await rev(apr.token, p.id)).status).toBe(200);
    // shu kun, lekin boshqa kassirniki
    at('2026-12-16T08:00:00Z');
    const other = await pay(c1.token, 77_000);
    expect((await rev(c2.token, other.id)).status).toBe(403);
    expect((await rev(c1.token, q.id)).status).toBe(403); // kechagi
    expect((await rev(apr.token, other.id)).status).toBe(200); // boshqaniki, approve
  });

  it('chegara: > threshold yaratuvchining o‘zi (approve bilan ham) 403, boshqa approve ok, superadmin ok; = threshold oddiy qoida', async () => {
    const { w, c1, both, apr, pay, rev } = await setup();
    // 1) cash-only, o'z, shu kun, lekin chegaradan katta -> 403
    const big1 = await pay(c1.token, 1_500_000);
    expect((await rev(c1.token, big1.id)).status).toBe(403);
    // 2) cash+approve, o'zining katta to'lovi -> 403; boshqa approve -> ok
    const big2 = await pay(both.token, 2_000_000);
    expect((await rev(both.token, big2.id)).status).toBe(403);
    expect((await rev(apr.token, big2.id)).status).toBe(200);
    // 3) superadmin har doim
    const root = await superToken();
    const r = await rev(root, big1.id, w.school.id);
    expect(r.status).toBe(200);
    expect(r.body.data.actorRole).toBe('superadmin');
    const log = await AuditLog.findOne({ action: 'finance.entry.reverse', entityId: big1.id });
    expect((log!.after as { actorRole: string }).actorRole).toBe('superadmin');
    // 4) aniq chegaraga teng (1 000 000): o'z, shu kun -> cash yetadi
    const eq = await pay(c1.token, 1_000_000);
    expect((await rev(c1.token, eq.id)).status).toBe(200);
    // 5) chegaradan 1 so'm ko'p: yetmaydi
    const over = await pay(c1.token, 1_000_001);
    expect((await rev(c1.token, over.id)).status).toBe(403);
  });

  it('charge/adjustment storno -> 409; ikki marta -> 409; stornoni storno -> 409; yo‘q/begona id -> 404', async () => {
    const { w, both, pay, rev } = await setup();
    await makeActiveContract(w.tokens.admin, w);
    const charge = await LedgerEntry.findOne({ schoolId: w.school.id, type: 'charge' });
    expect(charge).toBeTruthy();
    const c = await rev(both.token, charge!.id);
    expect(c.status).toBe(409);
    expect(c.body.error.message).toMatch(/qayta hisob/);
    const p = await pay(both.token);
    const first = await rev(both.token, p.id);
    expect(first.status).toBe(200);
    expect((await rev(both.token, p.id)).status).toBe(409);
    expect((await rev(both.token, first.body.data.id)).status).toBe(409);
    expect((await rev(both.token, new Types.ObjectId().toString())).status).toBe(404);
    // parallel ikki storno: bittasi o'tadi
    const p2 = await pay(both.token, 33_000);
    const two = await Promise.all([rev(both.token, p2.id), rev(both.token, p2.id)]);
    expect(two.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(await LedgerEntry.collection.countDocuments({ type: 'reversal' })).toBe(2);
  });

  it('sabab majburiy (3..300)', async () => {
    const { both, pay } = await setup();
    const p = await pay(both.token);
    const api = fin(both.token);
    expect((await api.post(`/entries/${p.id}/reverse`, {})).status).toBe(400);
    expect((await api.post(`/entries/${p.id}/reverse`, { reason: 'ab' })).status).toBe(400);
    expect((await api.post(`/entries/${p.id}/reverse`, { reason: 'x'.repeat(301) })).status).toBe(
      400,
    );
  });
});

describe('qaytarish (refund)', () => {
  const setup = async () => {
    at(D1);
    const w = await financeWorld('a');
    const sid = w.students[0]!.id;
    const api = fin(w.tokens.admin);
    const advance = async (n: number) =>
      expect(
        (await api.post('/payments', payBody(sid, n, { confirmDuplicate: true }))).status,
      ).toBe(201);
    const refund = (amount: number, over: Record<string, unknown> = {}, token = w.tokens.admin) =>
      fin(token).post('/refunds', { ...payBody(sid, amount), reason: 'ortiqcha to‘lov', ...over });
    return { w, sid, api, advance, refund };
  };

  it('avansdan katta -> 409 REFUND_EXCEEDS_ADVANCE; avans/qarz yo‘q -> 409; ichida -> 201, Q- raqam', async () => {
    const { w, sid, advance, refund } = await setup();
    const none = await refund(1000);
    expect(none.status).toBe(409);
    expect(none.body.error.code).toBe('REFUND_EXCEEDS_ADVANCE');
    await advance(500_000);
    const big = await refund(500_001);
    expect(big.status).toBe(409);
    expect(big.body.error.code).toBe('REFUND_EXCEEDS_ADVANCE');
    const ok = await refund(200_000);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data).toMatchObject({
      type: 'refund',
      amount: 200_000,
      receiptNo: 'Q-2026-000001',
      balance: -300_000,
      businessDate: '2026-12-15',
      method: 'cash',
    });
    expect(await balanceOf(w.school.id, sid)).toBe(-300_000);
    expect((await refund(100_000)).body.data.receiptNo).toBe('Q-2026-000002');
    // qarzdor o'quvchi (qoldiq > 0): avans yo'q
    await makeActiveContract(w.tokens.admin, w, { monthlyAmount: 5_000_000 }, undefined, 1);
    const debtor = await fin(w.tokens.admin).post('/refunds', {
      ...payBody(w.students[1]!.id, 1000),
      reason: 'sabab',
    });
    expect(debtor.status).toBe(409);
    expect(debtor.body.error.code).toBe('REFUND_EXCEEDS_ADVANCE');
    const log = await AuditLog.findOne({ action: 'finance.refund.create' });
    expect(log).toBeTruthy();
  });

  it('parallel 2 refund avansni ikki marta ololmaydi (tranzaksiya seriyalaydi)', async () => {
    const { w, sid, advance, refund } = await setup();
    await advance(500_000);
    const res = await Promise.all([refund(300_000), refund(300_000)]);
    expect(res.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(res.find((r) => r.status === 409)!.body.error.code).toBe('REFUND_EXCEEDS_ADVANCE');
    expect(await balanceOf(w.school.id, sid)).toBe(-200_000);
    expect(await ledgerCount(w.school.id, 'refund')).toBe(1);
    // 6 parallel 100k: avans 200k -> aynan 2 tasi
    const many = await Promise.all(Array.from({ length: 6 }, () => refund(100_000)));
    expect(many.filter((r) => r.status === 201)).toHaveLength(2);
    expect(many.filter((r) => r.status === 409)).toHaveLength(4);
    expect(await balanceOf(w.school.id, sid)).toBe(0);
  });

  it('idempotentlik (200, bir xil raqam), boshqa payload 409', async () => {
    const { advance, refund } = await setup();
    await advance(400_000);
    const body = { idempotencyKey: randomUUID() };
    const a = await refund(100_000, body);
    expect(a.status).toBe(201);
    const b = await refund(100_000, body);
    expect(b.status).toBe(200);
    expect(b.body.data.id).toBe(a.body.data.id);
    expect(b.body.data.receiptNo).toBe('Q-2026-000001');
    expect((await refund(150_000, body)).status).toBe(409);
    const par = { idempotencyKey: randomUUID() };
    const res = await Promise.all(Array.from({ length: 5 }, () => refund(10_000, par)));
    expect(res.filter((r) => r.status === 201)).toHaveLength(1);
    expect(res.filter((r) => r.status === 200)).toHaveLength(4);
  });

  it('chegara: > threshold faqat superadmin; finance.cash bilan 403; qaytarishni storno qilish', async () => {
    const { w, sid, advance, refund } = await setup();
    await advance(2_000_000);
    const cashier = await makeStaff(w.school.id, 'c1', ['finance.cash']);
    expect((await refund(100_000, {}, cashier.token)).status).toBe(403);
    expect((await refund(1_000_001)).status).toBe(403);
    const ok1 = await refund(1_000_000); // = chegara: oddiy qoida
    expect(ok1.status).toBe(201);
    const root = await superToken();
    const big = await fin(root, w.school.id).post('/refunds', {
      ...payBody(sid, 1_000_000),
      amount: 1_000_000,
      reason: 'katta qaytarish',
    });
    expect(big.status, JSON.stringify(big.body)).toBe(201);
    expect(big.body.data.actorRole).toBe('superadmin');
    // storno: refund qaytadi (avans tiklanadi)
    const before = await balanceOf(w.school.id, sid);
    const rev = await fin(w.tokens.admin).post(`/entries/${ok1.body.data.id}/reverse`, {
      reason: 'xato qaytarish',
    });
    expect(rev.status, JSON.stringify(rev.body)).toBe(200);
    expect(rev.body.data.amount).toBe(-1_000_000);
    expect(await balanceOf(w.school.id, sid)).toBe(before - 1_000_000);
  });

  it('zod: summa/sabab/usul; begona o‘quvchi 404; click/payme usuli rad', async () => {
    const { w, advance, refund } = await setup();
    await advance(100_000);
    for (const over of [
      { reason: 'ab' },
      { reason: undefined },
      { method: 'payme' },
      { idempotencyKey: 'x' },
    ])
      expect((await refund(1000, over)).status, JSON.stringify(over)).toBe(400);
    expect((await refund(0)).status).toBe(400);
    expect((await refund(100_000_001)).status).toBe(400);
    const b = await financeWorld('b');
    expect(
      (
        await fin(w.tokens.admin).post('/refunds', {
          ...payBody(b.students[0]!.id, 1000),
          reason: 'sabab',
        })
      ).status,
    ).toBe(404);
  });
});

describe('storno: to‘lovdan keyin qaytarish bor (1-band)', () => {
  it('cash (o‘z/shu kun) 403, boshqa approve ok; storno qilingan qaytarish to‘sqinlik qilmaydi', async () => {
    at(D1);
    const w = await financeWorld('a');
    const sid = w.students[0]!.id;
    const cashier = await makeStaff(w.school.id, 'c1', ['finance.cash']);
    const apr = await makeStaff(w.school.id, 'apr', ['finance.approve']);
    const p = await fin(cashier.token).post('/payments', payBody(sid, 1_000_000));
    expect(p.status).toBe(201);
    at('2026-12-15T08:00:00Z');
    const rf = await fin(w.tokens.admin).post('/refunds', {
      ...payBody(sid, 1_000_000),
      reason: 'ortiqcha to‘lov',
    });
    expect(rf.status, JSON.stringify(rf.body)).toBe(201);
    const rev = (t: string) =>
      fin(t).post(`/entries/${p.body.data.id}/reverse`, { reason: 'xato kiritilgan' });
    expect((await rev(cashier.token)).status).toBe(403);
    // refund storno qilinsa, cash yana yetadi
    expect(
      (
        await fin(w.tokens.admin).post(`/entries/${rf.body.data.id}/reverse`, {
          reason: 'xato qaytarish',
        })
      ).status,
    ).toBe(200);
    expect((await rev(cashier.token)).status).toBe(200);
  });

  it('refund bor: boshqa approve storno qila oladi', async () => {
    at(D1);
    const w = await financeWorld('a');
    const sid = w.students[0]!.id;
    const cashier = await makeStaff(w.school.id, 'c1', ['finance.cash']);
    const apr = await makeStaff(w.school.id, 'apr', ['finance.approve']);
    const p = await fin(cashier.token).post('/payments', payBody(sid, 600_000));
    await fin(w.tokens.admin).post('/refunds', {
      ...payBody(sid, 100_000),
      reason: 'ortiqcha to‘lov',
    });
    const r = await fin(apr.token).post(`/entries/${p.body.data.id}/reverse`, {
      reason: 'xato kiritilgan',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });
});

describe('businessDate va createdAt bir lahzadan (3-band)', () => {
  const flipOnCreate = () => {
    const orig = LedgerEntry.create.bind(LedgerEntry) as (...a: unknown[]) => unknown;
    vi.spyOn(LedgerEntry, 'create').mockImplementation(((...a: unknown[]) => {
      at('2026-12-15T19:00:00.100Z'); // insertdan oldin yarim tun o'tdi
      return orig(...a);
    }) as never);
  };

  it('to‘lov va refund', async () => {
    at('2026-12-15T18:59:59.900Z');
    const w = await financeWorld('a');
    const sid = w.students[0]!.id;
    const api = fin(w.tokens.admin);
    flipOnCreate();
    const p = await api.post('/payments', payBody(sid, 50_000));
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    expect(p.body.data.businessDate).toBe('2026-12-15');
    expect(p.body.data.createdAt).toBe('2026-12-15T18:59:59.900Z');
    vi.restoreAllMocks();
    at('2026-12-15T18:59:59.900Z');
    flipOnCreate();
    const rf = await api.post('/refunds', { ...payBody(sid, 10_000), reason: 'ortiqcha to‘lov' });
    expect(rf.status, JSON.stringify(rf.body)).toBe(201);
    expect(rf.body.data.businessDate).toBe('2026-12-15');
    expect(rf.body.data.createdAt).toBe('2026-12-15T18:59:59.900Z');
  });

  it('storno', async () => {
    at('2026-12-15T18:59:59.900Z');
    const w = await financeWorld('a');
    const api = fin(w.tokens.admin);
    const p = await api.post('/payments', payBody(w.students[0]!.id, 50_000));
    flipOnCreate();
    const r = await api.post(`/entries/${p.body.data.id}/reverse`, { reason: 'xato kiritilgan' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.businessDate).toBe('2026-12-15');
    expect(r.body.data.createdAt).toBe('2026-12-15T18:59:59.900Z');
  });
});
