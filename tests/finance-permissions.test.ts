import { Types } from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { permissionsForRole } from '../src/constants/permissions';
import { financeRouter } from '../src/modules/finance/finance.routes';
import { assertPermissionsValid } from '../src/modules/users/user-management.service';
import { clock } from '../src/utils/clock';
import { app, bearer, login, makeUser } from './helpers';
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

/** 'a|b' = a yoki b ruxsati yetadi; 'super' = faqat superadmin */
type Need = string;
/** Har endpoint uchun kerakli ruxsat (yangi endpoint qo'shilsa test yiqiladi) */
const NEED: Record<string, Need> = {
  'GET /classes': 'view|manage',
  'GET /fee-plans': 'view|manage',
  'POST /fee-plans': 'manage',
  'PATCH /fee-plans/:id': 'manage',
  'GET /contracts': 'view',
  'GET /contracts/:id': 'view',
  'GET /contracts/:id/pdf': 'view',
  'PATCH /contracts/:id/payer-doc': 'manage',
  'POST /contracts': 'manage',
  'POST /contracts/bulk/preview': 'manage',
  'POST /contracts/bulk/confirm': 'manage',
  'POST /contracts/bulk-amend/preview': 'manage',
  'POST /contracts/bulk-amend/confirm': 'manage',
  'POST /contracts/:id/activate': 'manage',
  'POST /contracts/:id/terminate': 'manage',
  'POST /contracts/:id/cancel': 'manage',
  'POST /contracts/:id/amendments': 'manage',
  'GET /contracts/:id/recalc': 'approve',
  'POST /contracts/:id/recalc/confirm': 'approve',
  'GET /discounts': 'view',
  'POST /discounts': 'super',
  'POST /discounts/:id/revoke': 'super',
  'POST /charges/run': 'manage',
  'GET /students/:id/balance': 'view',
  'GET /students/:id/ledger': 'view',
  'GET /students/search': 'cash|view',
  'GET /students/:id/months': 'view',
  'GET /debtors': 'view',
  'GET /overview': 'view',
  // F2 Kassa
  'POST /payments': 'cash',
  'POST /entries/:id/reverse': 'cash|approve',
  'POST /refunds': 'approve',
  'GET /receipts/:id.pdf': 'cash|view',
  'GET /cash-days': 'cash|reports',
  'POST /cash-days/close': 'cash|approve',
  'POST /cash-days/:id/reopen': 'approve',
  'GET /reports/daily': 'cash|reports',
  // F3.4 hisobotlar (daily xlsx faqat reports: finance-reports testida)
  'GET /reports/monthly': 'reports',
  'GET /reports/classes': 'reports',
  'GET /reports/discounts': 'reports',
  'GET /debtors/export': 'reports',
  // F3.6 boshlang'ich qoldiq
  'POST /students/:id/opening-balance': 'approve',
  'POST /opening-balances/:id/reverse': 'approve',
  'GET /opening-balances/template': 'approve',
  'POST /opening-balances/import/preview': 'approve',
  'POST /opening-balances/import/confirm': 'approve',
  'GET /opening-balances/import/:importId/errors': 'approve',
};
const allows = (need: Need, perm: string) => need.split('|').includes(perm);

const fill = (p: string) => p.replace(/:id/g, String(new Types.ObjectId()));
const send = (token: string | null, key: string, schoolId?: string) => {
  const [method, path] = key.split(' ') as [string, string];
  const r = request(app)[method.toLowerCase() as 'get' | 'post' | 'patch'](
    '/api/v1/finance' + fill(path),
  );
  if (token) r.set(bearer(token));
  if (schoolId) r.set('X-School-Id', schoolId);
  return method === 'GET' ? r : r.send({});
};

describe('har endpoint uchun ruxsat matritsasi (route ro‘yxatidan avtomatik)', () => {
  it('NEED jadvali router bilan mos', () => {
    expect(Object.keys(NEED).sort()).toEqual([...routes].sort());
  });

  it('tokensiz 401; o‘qituvchi va ruxsatsiz admin 403', async () => {
    const w = await financeWorld('a');
    for (const key of routes) {
      expect((await send(null, key)).status, `401 ${key}`).toBe(401);
      expect((await send(w.tokens.teacher, key)).status, `teacher ${key}`).toBe(403);
      expect((await send(w.tokens.plain, key)).status, `ruxsatsiz admin ${key}`).toBe(403);
    }
  });

  it('faqat finance.view bor admin: faqat view endpointlariga o‘tadi', async () => {
    const w = await financeWorld('a');
    for (const key of routes) {
      const need = NEED[key]!;
      const res = await send(w.tokens.viewer, key);
      if (allows(need, 'view')) expect(res.status, key).not.toBe(403);
      else expect(res.status, key).toBe(403);
    }
  });

  it('manage/approve ruxsatlari bir-birining o‘rnini bosmaydi', async () => {
    const w = await financeWorld('a');
    const mk = async (name: string, permissions: string[]) => {
      await makeUser({ username: name, role: 'school_admin', schoolId: w.school.id, permissions });
      return (await login(name)).token;
    };
    const onlyManage = await mk('onlymanage', ['finance.manage']);
    const onlyApprove = await mk('onlyapprove', ['finance.approve']);
    for (const key of routes) {
      const need = NEED[key]!;
      const m = (await send(onlyManage, key)).status === 403;
      const a = (await send(onlyApprove, key)).status === 403;
      expect(m, `manage ${key}`).toBe(!allows(need, 'manage'));
      expect(a, `approve ${key}`).toBe(!allows(need, 'approve'));
    }
  });

  it('chegirma faqat superadmin: barcha finance ruxsatli maktab admini ham 403', async () => {
    clock.set(() => new Date('2026-12-15T07:00:00Z'));
    const w = await financeWorld('a');
    const c = await makeActiveContract(w.tokens.admin, w);
    const body = {
      contractId: c.id,
      percent: 10,
      periods: ['2027-01'],
      kind: 'sibling',
      reason: 'Aka-uka',
    };
    expect((await fin(w.tokens.admin).post('/discounts', body)).status).toBe(403);
    const root = await superToken();
    const d = await fin(root, w.school.id).post('/discounts', body);
    expect(d.status).toBe(201);
    expect(
      (await fin(w.tokens.admin).post(`/discounts/${d.body.data.id}/revoke`, { reason: 'bekor' }))
        .status,
    ).toBe(403);
    // maktab admini ko'ra oladi (finance.view)
    expect((await fin(w.tokens.viewer).get('/discounts')).body.data).toHaveLength(1);
    // superadmin X-School-Id siz 400
    expect((await fin(root).get('/contracts')).status).toBe(400);
  });

  it('o‘tgan oy boshlangan shartnoma faqat finance.approve bilan', async () => {
    clock.set(() => new Date('2026-12-15T07:00:00Z'));
    const w = await financeWorld('a');
    await makeUser({
      username: 'mgr2',
      role: 'school_admin',
      schoolId: w.school.id,
      permissions: ['finance.manage'],
    });
    const mt = (await login('mgr2')).token;
    const body = (startDate: string) => ({
      studentId: w.students[0]!.id,
      academicYearId: w.year.id,
      monthlyAmount: 1000,
      startDate,
    });
    expect((await fin(mt).post('/contracts', body('2026-11-01'))).status).toBe(403);
    expect((await fin(mt).post('/contracts', body('2026-12-01'))).status).toBe(201);
    expect((await fin(w.tokens.admin).post('/contracts', body('2026-11-01'))).status).toBe(201);
  });
});

describe('finance.enabled', () => {
  it('false bo‘lsa maktab foydalanuvchilariga barcha endpointlar 403; superadmin o‘qiydi, yozolmaydi', async () => {
    const w = await financeWorld('a', { enabled: false });
    const root = await superToken();
    for (const key of routes) {
      const res = await send(w.tokens.admin, key);
      expect(res.status, key).toBe(403);
      // Faqat-superadmin yo'llarda rol tekshiruvi gate'dan oldin
      if (NEED[key] !== 'super') expect(res.body.error.message).toBe("Moliya o'chirilgan");
      const sa = await send(root, key, w.school.id);
      if (key.startsWith('GET')) expect(sa.status, `superadmin ${key}`).not.toBe(403);
      else {
        expect(sa.status, `superadmin ${key}`).toBe(403);
        expect(sa.body.error.message).toBe("Moliya o'chirilgan");
      }
    }
  });
});

describe('ruxsat berish qoidalari', () => {
  it('finance.* ruxsatlari faqat school_admin katalogida; o‘qituvchiga berib bo‘lmaydi', async () => {
    const fk = [
      'finance.view',
      'finance.cash',
      'finance.manage',
      'finance.approve',
      'finance.reports',
    ];
    expect(permissionsForRole('school_admin')).toEqual(expect.arrayContaining(fk));
    expect(permissionsForRole('teacher')).not.toEqual(expect.arrayContaining(['finance.view']));
    for (const k of fk) {
      expect(() => assertPermissionsValid('teacher', [k])).toThrow();
      expect(() => assertPermissionsValid('school_admin', [k])).not.toThrow();
    }
    const w = await financeWorld('a');
    const root = await superToken();
    // o'qituvchi yaratish va ruxsat berish: maktab admini ham, superadmin ham 400
    await makeUser({
      username: 'tm',
      role: 'school_admin',
      schoolId: w.school.id,
      permissions: ['teachers.manage', 'finance.view'],
    });
    const tm = (await login('tm')).token;
    const t = {
      fullName: 'Ustoz Ustozov',
      username: 'ustoz1',
      password: 'Passw0rd1',
      permissions: ['finance.view'],
    };
    expect((await request(app).post('/api/v1/teachers').set(bearer(tm)).send(t)).status).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/v1/teachers')
          .set(bearer(root))
          .set('X-School-Id', w.school.id)
          .send(t)
      ).status,
    ).toBe(400);
    const ok = await request(app)
      .post('/api/v1/teachers')
      .set(bearer(tm))
      .send({ ...t, permissions: [] });
    expect(ok.status).toBe(201);
    const put = await request(app)
      .put(`/api/v1/teachers/${ok.body.data.id}/permissions`)
      .set(bearer(tm))
      .send({ permissions: ['finance.view'] });
    expect(put.status).toBe(400);
  });

  it('maktab admini boshqa adminga moliya ruxsatini bera olmaydi (school-admins superadmin-only)', async () => {
    const w = await financeWorld('a');
    const other = await makeUser({
      username: 'other',
      role: 'school_admin',
      schoolId: w.school.id,
    });
    const put = await request(app)
      .put(`/api/v1/school-admins/${other.id}/permissions`)
      .set(bearer(w.tokens.admin))
      .send({ permissions: ['finance.view'] });
    expect(put.status).toBe(403);
    const create = await request(app)
      .post('/api/v1/school-admins')
      .set(bearer(w.tokens.admin))
      .send({
        schoolId: w.school.id,
        fullName: 'Yangi Admin',
        username: 'yangiadmin',
        password: 'Passw0rd1',
        permissions: ['finance.manage'],
      });
    expect(create.status).toBe(403);
    const root = await superToken();
    const sa = await request(app)
      .put(`/api/v1/school-admins/${other.id}/permissions`)
      .set(bearer(root))
      .send({ permissions: ['finance.view'] });
    expect(sa.status).toBe(200);
    expect(sa.body.data.permissions).toContain('finance.view');
  });
});

describe('finance sozlamasi', () => {
  it('maktab admini yozolmaydi (403), o‘qiy oladi; superadmin yozadi va validatsiya ishlaydi', async () => {
    const w = await financeWorld('a', { enabled: false });
    const root = await superToken();
    const put = (token: string, values: object, scope = 'school') =>
      request(app)
        .put('/api/v1/settings/finance')
        .set(bearer(token))
        .send({ scope, schoolId: w.school.id, values });
    expect((await put(w.tokens.admin, { enabled: true })).status).toBe(403);
    expect((await put(w.tokens.plain, { enabled: true })).status).toBe(403);
    const get = await request(app).get('/api/v1/settings/finance').set(bearer(w.tokens.admin));
    expect(get.status).toBe(200);
    expect(get.body.data.effective).toMatchObject({
      enabled: false,
      dueDay: 10,
      billableMonths: [9, 10, 11, 12, 1, 2, 3, 4, 5],
      twoPersonThreshold: 1_000_000,
      rounding: { step: 100, mode: 'floor' },
      midMonthRule: {
        arriveCutoffDay: 15,
        arriveMode: 'half',
        leaveCutoffDay: 15,
        leaveMode: 'half',
      },
    });
    for (const bad of [
      { billableMonths: [13] },
      { billableMonths: [] },
      { billableMonths: [9, 9] },
      { dueDay: 29 },
      { rounding: { step: 7 } },
      { rounding: { mode: 'up' } },
      { midMonthRule: { arriveCutoffDay: 0 } },
      { midMonthRule: { leaveMode: 'zero' } },
      { twoPersonThreshold: 1.5 },
      { twoPersonThreshold: -1 },
    ]) {
      expect((await put(root, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    // ichma-ich obyekt: faqat bitta kalit berilsa, qolganlari standart bilan to'ldiriladi
    const ok = await put(root, {
      enabled: true,
      rounding: { mode: 'ceil' },
      midMonthRule: { arriveMode: 'prorata' },
    });
    expect(ok.status).toBe(200);
    expect(ok.body.data.effective.rounding).toEqual({ step: 100, mode: 'ceil' });
    expect(ok.body.data.effective.midMonthRule).toEqual({
      arriveCutoffDay: 15,
      arriveMode: 'prorata',
      leaveCutoffDay: 15,
      leaveMode: 'half',
    });
    // endi moliya yoqilgan
    expect((await fin(w.tokens.admin).get('/contracts')).status).toBe(200);
    expect(
      await AuditLog.countDocuments({
        action: 'settings.update',
        userId: (await login('root')).res.body.data.user.id,
      }),
    ).toBe(1);
  });

  it('global qamrovda enabled:true rad etiladi (400), enabled:false va boshqa kalitlar ruxsat', async () => {
    const w = await financeWorld('a', { enabled: false });
    const root = await superToken();
    const putGlobal = (values: object) =>
      request(app)
        .put('/api/v1/settings/finance')
        .set(bearer(root))
        .send({ scope: 'global', values });
    const bad = await putGlobal({ enabled: true, dueDay: 5 });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('values.enabled');
    const ok = await putGlobal({ enabled: false, dueDay: 5 });
    expect(ok.status).toBe(200);
    expect(ok.body.data.global).toMatchObject({ enabled: false, dueDay: 5 });
    // maktab hali o'chiq
    expect((await fin(w.tokens.admin).get('/contracts')).status).toBe(403);
  });
});

describe('audit', () => {
  it('superadmin yozuvi auditda actorRole:superadmin, maktab admini yozuvi school_admin', async () => {
    clock.set(() => new Date('2026-12-15T07:00:00Z'));
    const w = await financeWorld('a');
    const c = await makeActiveContract(w.tokens.admin, w);
    const root = await superToken();
    const d = await fin(root, w.school.id).post('/discounts', {
      contractId: c.id,
      percent: 10,
      periods: ['2027-01'],
      kind: 'sibling',
      reason: 'Aka-uka',
    });
    expect(d.status).toBe(201);
    const sa = await AuditLog.findOne({ action: 'finance.discount.create' });
    expect(sa?.schoolId?.toString()).toBe(w.school.id);
    expect((sa?.after as { actorRole: string }).actorRole).toBe('superadmin');
    const plan = await fin(w.tokens.admin).post('/fee-plans', {
      academicYearId: w.year.id,
      name: 'Tarif',
      monthlyAmount: 100_000,
    });
    expect(plan.status).toBe(201);
    const sc = await AuditLog.findOne({ action: 'finance.fee_plan.create' });
    expect((sc?.after as { actorRole: string }).actorRole).toBe('school_admin');
    expect(sc?.userId?.toString()).toBe(w.admin.id);
    for (const action of ['finance.contract.create', 'finance.contract.activate']) {
      expect(await AuditLog.countDocuments({ action }), action).toBe(1);
    }
  });
});
