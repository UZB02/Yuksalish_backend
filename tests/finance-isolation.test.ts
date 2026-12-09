import { randomUUID } from 'crypto';
import { Types } from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { CashDay } from '../src/models/CashDay';
import { Charge } from '../src/models/Charge';
import { Contract } from '../src/models/Contract';
import { ContractAmendment } from '../src/models/ContractAmendment';
import { Discount } from '../src/models/Discount';
import { FeePlan } from '../src/models/FeePlan';
import { LedgerEntry } from '../src/models/LedgerEntry';
import { ParentLink } from '../src/models/ParentLink';
import { StudentBalance } from '../src/models/StudentBalance';
import { BulkOperation } from '../src/models/BulkOperation';
import { financeRouter } from '../src/modules/finance/finance.routes';
import { clock } from '../src/utils/clock';
import { app, bearer } from './helpers';
import {
  assertFinanceInvariants,
  fin,
  financeWorld,
  makeActiveContract,
  superToken,
  useFinanceDb,
} from './helpers/finance';

useFinanceDb();
afterEach(assertFinanceInvariants);

interface Layer {
  route?: { path: string; methods: Record<string, boolean> };
}
const routes = (financeRouter.stack as unknown as Layer[])
  // /network: tenant/financeGate'siz, faqat superadmin; alohida tests/finance-network.test.ts da
  .filter((l) => l.route && l.route.path !== '/network')
  .flatMap((l) => Object.keys(l.route!.methods).map((m) => `${m.toUpperCase()} ${l.route!.path}`));

async function twoSchools() {
  clock.set(() => new Date('2026-12-15T07:00:00Z'));
  const a = await financeWorld('a');
  const b = await financeWorld('b');
  const root = await superToken();
  const bc = await makeActiveContract(b.tokens.admin, b);
  const plan = await fin(b.tokens.admin).post('/fee-plans', {
    academicYearId: b.year.id,
    name: 'B tarifi',
    monthlyAmount: 700_000,
  });
  await fin(b.tokens.admin).post(`/contracts/${bc.id}/amendments`, {
    effectiveFrom: '2026-12',
    monthlyAmount: 1_200_000,
    reason: 'B kelishuvi',
  });
  const disc = await fin(root, b.school.id).post('/discounts', {
    contractId: bc.id,
    percent: 10,
    periods: ['2027-01'],
    kind: 'sibling',
    reason: 'B chegirmasi',
  });
  // B maktabida kassa yozuvi va kassa kuni (begona id'lar uchun)
  const pay = await fin(b.tokens.admin).post('/payments', {
    studentId: b.students[0]!.id,
    amount: 250_000,
    method: 'cash',
    idempotencyKey: randomUUID(),
  });
  const cashDay = await CashDay.findOne({ schoolId: b.school.id });
  const link = await ParentLink.create({
    parentId: new Types.ObjectId(),
    studentId: b.students[0]!.id,
    schoolId: b.school.id,
    source: 'admin',
  });
  return {
    a,
    b,
    root,
    ids: {
      contract: bc.id,
      plan: plan.body.data.id as string,
      discount: disc.body.data.id as string,
      student: b.students[0]!.id,
      year: b.year.id,
      cls: b.cls.id,
      link: link.id,
      entry: pay.body.data.id as string,
      cashDay: cashDay!.id as string,
    },
  };
}

const snapshotB = async (schoolId: string) => ({
  plans: await FeePlan.find({ schoolId }).lean(),
  contracts: await Contract.find({ schoolId }).lean(),
  discounts: await Discount.find({ schoolId }).lean(),
  amendments: await ContractAmendment.countDocuments({ schoolId }),
  charges: await Charge.countDocuments({ schoolId }),
  ledger: await LedgerEntry.collection.countDocuments({ schoolId: new Types.ObjectId(schoolId) }),
  cashDays: await CashDay.find({ schoolId }).lean(),
  balances: await StudentBalance.collection
    .find({ schoolId: new Types.ObjectId(schoolId) })
    .toArray(),
});

describe('ikki maktab izolyatsiyasi', () => {
  it('har /finance endpoint boshqa maktab id‘lari bilan 404 (superadmin va maktab admini)', async () => {
    const { a, b, root, ids } = await twoSchools();
    const before = await snapshotB(b.school.id);
    const period = { effectiveFrom: '2026-12', monthlyAmount: 5, reason: 'begona kelishuv' };

    const confirmX = { previewHash: 'a'.repeat(64), idempotencyKey: 'iso-key-00000001' };
    const bulkCreate = { academicYearId: a.year.id, feePlanId: ids.plan, classIds: [a.cls.id] };
    const bulkAmend = { feePlanId: ids.plan, ...period };

    // [metod yo'l, so'rov yo'li, body, faqat superadmin?]
    const matrix: [string, string, object, boolean][] = [
      [
        'POST /fee-plans',
        '/fee-plans',
        { academicYearId: ids.year, name: 'x', monthlyAmount: 100 },
        false,
      ],
      ['PATCH /fee-plans/:id', `/fee-plans/${ids.plan}`, { name: 'buzildi' }, false],
      [
        'POST /contracts',
        '/contracts',
        {
          studentId: ids.student,
          academicYearId: a.year.id,
          monthlyAmount: 1000,
          startDate: '2026-12-01',
        },
        false,
      ],
      // F3.5 ommaviy amallar: begona tarif/yil/sinf (qo'shimcha holatlar pastda)
      ['POST /contracts/bulk/preview', '/contracts/bulk/preview', bulkCreate, false],
      [
        'POST /contracts/bulk/confirm',
        '/contracts/bulk/confirm',
        { ...bulkCreate, ...confirmX },
        false,
      ],
      ['POST /contracts/bulk-amend/preview', '/contracts/bulk-amend/preview', bulkAmend, false],
      [
        'POST /contracts/bulk-amend/confirm',
        '/contracts/bulk-amend/confirm',
        { ...bulkAmend, ...confirmX },
        false,
      ],
      ['GET /contracts/:id', `/contracts/${ids.contract}`, {}, false],
      ['GET /contracts/:id/pdf', `/contracts/${ids.contract}/pdf`, {}, false],
      [
        'PATCH /contracts/:id/payer-doc',
        `/contracts/${ids.contract}/payer-doc`,
        { pinfl: '12345678901234' },
        false,
      ],
      ['POST /contracts/:id/activate', `/contracts/${ids.contract}/activate`, {}, false],
      [
        'POST /contracts/:id/terminate',
        `/contracts/${ids.contract}/terminate`,
        { reason: 'begona shartnoma' },
        false,
      ],
      [
        'POST /contracts/:id/cancel',
        `/contracts/${ids.contract}/cancel`,
        { reason: 'begona shartnoma' },
        false,
      ],
      ['POST /contracts/:id/amendments', `/contracts/${ids.contract}/amendments`, period, false],
      ['GET /contracts/:id/recalc', `/contracts/${ids.contract}/recalc`, {}, false],
      [
        'POST /contracts/:id/recalc/confirm',
        `/contracts/${ids.contract}/recalc/confirm`,
        { idempotencyKey: 'isolation-key-1', expectedTotal: 0 },
        false,
      ],
      [
        'POST /discounts',
        '/discounts',
        {
          contractId: ids.contract,
          percent: 10,
          periods: ['2027-01'],
          kind: 'sibling',
          reason: 'begona',
        },
        true,
      ],
      [
        'POST /discounts/:id/revoke',
        `/discounts/${ids.discount}/revoke`,
        { reason: 'begona' },
        true,
      ],
      [
        'POST /payments',
        '/payments',
        { studentId: ids.student, amount: 1000, method: 'cash', idempotencyKey: randomUUID() },
        false,
      ],
      ['POST /entries/:id/reverse', `/entries/${ids.entry}/reverse`, { reason: 'begona' }, false],
      [
        'POST /refunds',
        '/refunds',
        {
          studentId: ids.student,
          amount: 1000,
          method: 'cash',
          reason: 'begona',
          idempotencyKey: randomUUID(),
        },
        false,
      ],
      ['GET /receipts/:id.pdf', `/receipts/${ids.entry}.pdf`, {}, false],
      [
        'POST /cash-days/:id/reopen',
        `/cash-days/${ids.cashDay}/reopen`,
        { reason: 'begona' },
        false,
      ],
      ['GET /students/:id/balance', `/students/${ids.student}/balance`, {}, false],
      ['GET /students/:id/ledger', `/students/${ids.student}/ledger`, {}, false],
      ['GET /students/:id/months', `/students/${ids.student}/months`, {}, false],
      [
        'POST /students/:id/opening-balance',
        `/students/${ids.student}/opening-balance`,
        { kind: 'debt', amount: 1000, idempotencyKey: randomUUID() },
        false,
      ],
      [
        'POST /opening-balances/:id/reverse',
        `/opening-balances/${ids.entry}/reverse`,
        { reason: 'begona' },
        false,
      ],
    ];
    // Ro'yxatsiz: id/begona hujjat olmaydigan endpointlar (alohida testlarda tekshiriladi)
    const noForeignId = [
      'GET /classes', // faqat o'z maktabi: pastdagi alohida test
      'GET /fee-plans',
      'GET /contracts',
      'GET /discounts',
      'POST /charges/run',
      'GET /cash-days',
      'POST /cash-days/close',
      'GET /reports/daily',
      'GET /students/search',
      'GET /debtors', // boshqa maktab o'quvchisi finance-debtors testida
      'GET /overview', // begona o'quv yili finance-debtors testida (404)
      // F3.4 hisobotlar: izolyatsiya va ruxsat finance-reports testida
      'GET /reports/monthly',
      'GET /reports/classes',
      'GET /reports/discounts',
      'GET /debtors/export',
      // F3.6 import: sessiya/foydalanuvchi/maktab bo'yicha 404 finance-opening testida
      'GET /opening-balances/template',
      'POST /opening-balances/import/preview',
      'POST /opening-balances/import/confirm',
      'GET /opening-balances/import/:importId/errors',
    ];
    const covered = [...matrix.map((m) => m[0]), ...noForeignId].sort();
    // Yangi endpoint qo'shilsa shu test yiqiladi va matritsaga qo'shishni talab qiladi
    expect(covered).toEqual([...routes].sort());

    const call = (
      token: string,
      schoolId: string | undefined,
      key: string,
      path: string,
      body: object,
    ) => {
      const method = key.split(' ')[0]!;
      const api = fin(token, schoolId);
      if (method === 'GET') return api.get(path);
      if (method === 'PATCH') return api.patch(path, body);
      return api.post(path, body);
    };
    for (const [key, path, body, superOnly] of matrix) {
      const asRoot = await call(root, a.school.id, key, path, body);
      expect(asRoot.status, `superadmin ${key}: ${JSON.stringify(asRoot.body)}`).toBe(404);
      const asAdmin = await call(a.tokens.admin, undefined, key, path, body);
      expect(asAdmin.status, `admin ${key}`).toBe(superOnly ? 403 : 404);
    }
    // Body'dagi sinf/to'lovchi/tarif id'lari ham begona
    const api = fin(a.tokens.admin);
    // F3.5: begona o'quv yili va begona sinf bilan ham 404; hech narsa yozilmaydi
    const own = await api.post('/fee-plans', {
      academicYearId: a.year.id,
      name: 'own',
      monthlyAmount: 100,
    });
    for (const [path, body] of [
      [
        '/contracts/bulk/preview',
        { academicYearId: ids.year, feePlanId: own.body.data.id, classIds: [a.cls.id] },
      ],
      [
        '/contracts/bulk/preview',
        { academicYearId: a.year.id, feePlanId: own.body.data.id, classIds: [ids.cls] },
      ],
      [
        '/contracts/bulk/confirm',
        {
          academicYearId: ids.year,
          feePlanId: own.body.data.id,
          classIds: [a.cls.id],
          ...confirmX,
        },
      ],
      [
        '/contracts/bulk/confirm',
        {
          academicYearId: a.year.id,
          feePlanId: own.body.data.id,
          classIds: [ids.cls],
          ...confirmX,
        },
      ],
      [
        '/contracts/bulk-amend/preview',
        { feePlanId: own.body.data.id, ...period, classIds: [ids.cls] },
      ],
      [
        '/contracts/bulk-amend/confirm',
        { feePlanId: own.body.data.id, ...period, classIds: [ids.cls], ...confirmX },
      ],
    ] as [string, object][]) {
      const r = await api.post(path, body);
      expect(r.status, `${path} ${JSON.stringify(body)} -> ${JSON.stringify(r.body)}`).toBe(404);
    }
    expect(await BulkOperation.countDocuments()).toBe(0);
    const contractBody = {
      studentId: a.students[0]!.id,
      academicYearId: a.year.id,
      monthlyAmount: 1000,
      startDate: '2026-12-01',
    };
    expect(
      (await api.post('/contracts', { ...contractBody, academicYearId: ids.year })).status,
    ).toBe(404);
    expect((await api.post('/contracts', { ...contractBody, feePlanId: ids.plan })).status).toBe(
      404,
    );
    expect((await api.post('/contracts', { ...contractBody, payerLinkId: ids.link })).status).toBe(
      404,
    );
    expect(
      (
        await api.post('/fee-plans', {
          academicYearId: a.year.id,
          name: 'x',
          monthlyAmount: 100,
          classIds: [ids.cls],
        })
      ).status,
    ).toBe(404);

    // B ma'lumoti o'zgarmagan
    expect(await snapshotB(b.school.id)).toEqual(before);
  });

  it('ro‘yxatlar faqat o‘z maktabini qaytaradi; begona id bilan filtr bo‘sh', async () => {
    const { a, b, root, ids } = await twoSchools();
    await makeActiveContract(a.tokens.admin, a);
    const api = fin(a.tokens.admin);
    const contracts = await api.get('/contracts');
    expect(contracts.body.data).toHaveLength(1);
    expect(contracts.body.data[0].studentId).toBe(a.students[0]!.id);
    expect((await api.get(`/contracts?studentId=${ids.student}`)).body.data).toHaveLength(0);
    expect((await api.get('/discounts')).body.data).toHaveLength(0);
    expect((await api.get(`/discounts?contractId=${ids.contract}`)).body.data).toHaveLength(0);
    expect((await api.get('/fee-plans')).body.data).toHaveLength(0);
    // /classes: faqat o'z maktabi sinflari; begona o'quv yili bilan bo'sh
    const cls = (await api.get('/classes')).body.data as { id: string }[];
    expect(cls.map((c) => c.id)).toEqual([a.cls.id]);
    expect((await api.get(`/classes?academicYearId=${ids.year}`)).body.data).toHaveLength(0);
    // B admini o'zinikini ko'radi
    expect((await fin(b.tokens.admin).get('/discounts')).body.data).toHaveLength(1);
    expect((await fin(b.tokens.admin).get('/fee-plans')).body.data).toHaveLength(1);
    // superadmin: X-School-Id bo'yicha
    expect((await fin(root, b.school.id).get('/contracts')).body.data).toHaveLength(1);
    expect((await fin(root, a.school.id).get('/contracts')).body.data).toHaveLength(1);
  });

  it('maktab admini X-School-Id sarlavhasini e‘tiborsiz qoldiradi', async () => {
    const { a, b, ids } = await twoSchools();
    const res = await request(app)
      .get(`/api/v1/finance/contracts/${ids.contract}`)
      .set(bearer(a.tokens.admin))
      .set('X-School-Id', b.school.id);
    expect(res.status).toBe(404);
    const list = await request(app)
      .get('/api/v1/finance/contracts')
      .set(bearer(a.tokens.admin))
      .set('X-School-Id', b.school.id);
    expect(list.body.data).toHaveLength(0);
  });

  it('body‘dagi schoolId e‘tiborsiz: yozuv har doim tenant maktabiga', async () => {
    const { a, b, ids } = await twoSchools();
    const api = fin(a.tokens.admin);
    const plan = await api.post('/fee-plans', {
      academicYearId: a.year.id,
      name: 'A tarifi',
      monthlyAmount: 500_000,
      schoolId: b.school.id,
    });
    expect(plan.status).toBe(201);
    expect((await FeePlan.findById(plan.body.data.id))?.schoolId.toString()).toBe(a.school.id);
    const c = await api.post('/contracts', {
      studentId: a.students[0]!.id,
      academicYearId: a.year.id,
      monthlyAmount: 1000,
      startDate: '2026-12-01',
      schoolId: b.school.id,
    });
    expect(c.status).toBe(201);
    expect((await Contract.findById(c.body.data.id))?.schoolId.toString()).toBe(a.school.id);
    // PATCH da ham: schoolId yozilmaydi
    await api.patch(`/fee-plans/${plan.body.data.id}`, { name: 'Yangi', schoolId: b.school.id });
    expect((await FeePlan.findById(plan.body.data.id))?.schoolId.toString()).toBe(a.school.id);
    void ids;
  });

  it('POST /charges/run faqat o‘z maktabini hisoblaydi', async () => {
    clock.set(() => new Date('2026-12-15T07:00:00Z'));
    const a = await financeWorld('a');
    const b = await financeWorld('b');
    for (const w of [a, b])
      await Contract.create({
        schoolId: w.school.id,
        studentId: w.students[0]!.id,
        academicYearId: w.year.id,
        number: '2026-0001',
        monthlyAmount: 1_000_000,
        startDate: '2026-09-01',
        startPeriod: '2026-09',
        status: 'active',
      });
    const res = await fin(a.tokens.admin).post('/charges/run', {});
    expect(res.body.data.charged).toBe(4);
    expect(await Charge.countDocuments({ schoolId: b.school.id })).toBe(0);
    expect(await Charge.countDocuments({ schoolId: a.school.id })).toBe(4);
  });
});
