import ExcelJS from 'exceljs';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AdmissionTarget } from '../src/models/AdmissionTarget';
import { AuditLog } from '../src/models/AuditLog';
import { Lead } from '../src/models/Lead';
import { LeadActivity } from '../src/models/LeadActivity';
import { LeadSourceCost } from '../src/models/LeadSourceCost';
import { LeadTask } from '../src/models/LeadTask';
import { ensureDerivedFields } from '../src/modules/leads/leads.derived';
import { settingsStore } from '../src/modules/settings/settings.store';
import { clock } from '../src/utils/clock';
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
} from './helpers';

useTestDb();

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';
const call = (m: Method, url: string, token?: string, body?: object, schoolId?: string) => {
  let r = request(app)[m](`/api/v1${url}`);
  if (token) r = r.set(bearer(token));
  if (schoolId) r = r.set('X-School-Id', schoolId);
  return body ? r.send(body) : r;
};

const REPORTS = ['leads.view', 'leads.manage', 'leads.reports'];
const P = { from: '2026-10-01', to: '2026-10-31' };
const Q = `from=${P.from}&to=${P.to}`;
const d = (s: string) => new Date(`${s}+05:00`);

let school: Awaited<ReturnType<typeof makeSchool>>;
let other: Awaited<ReturnType<typeof makeSchool>>;
let off: Awaited<ReturnType<typeof makeSchool>>;
let year: Awaited<ReturnType<typeof makeYear>>;
let yearOther: Awaited<ReturnType<typeof makeYear>>;
let root: Awaited<ReturnType<typeof makeUser>>;
let rep: Awaited<ReturnType<typeof makeUser>>;
let tok = '';
let tokView = '';
let tokOther = '';
let tokRoot = '';

let n = 0;
async function mk(schoolId: string, extra: Record<string, unknown> = {}) {
  n += 1;
  const stage = (extra.stage as string) ?? 'new';
  const [doc] = await Lead.create([
    {
      schoolId,
      childFullName: `Bola ${n}`,
      nameKey: `bola ${n}`,
      phone: `+99890${String(1000000 + n)}`,
      source: 'call',
      createdAt: d('2026-10-10T10:00:00'),
      maxStage: stage === 'lost' ? 'new' : stage,
      ...extra,
    } as never,
  ]);
  return doc!;
}
const summary = async (qs = Q, token = tok) => {
  const res = await call('get', `/lead-reports/summary?${qs}`, token);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data;
};

beforeEach(async () => {
  clock.reset();
  school = await makeSchool('a');
  other = await makeSchool('b');
  off = await makeSchool('c');
  year = await makeYear(school.id);
  yearOther = await makeYear(other.id);
  await makeYear(off.id);
  root = await makeUser({ username: 'root', role: 'superadmin' });
  await settingsStore.set('school', school.id, 'leads', { enabled: true }, root.id);
  await settingsStore.set('school', other.id, 'leads', { enabled: true }, root.id);
  const admin = (username: string, schoolId: string, permissions: string[]) =>
    makeUser({ username, role: 'school_admin', schoolId, permissions });
  rep = await admin('rep', school.id, REPORTS);
  await admin('view', school.id, ['leads.view']);
  await admin('orep', other.id, REPORTS);
  await admin('offrep', off.id, REPORTS);
  tok = (await login('rep')).token;
  tokView = (await login('view')).token;
  tokOther = (await login('orep')).token;
  tokRoot = (await login('root')).token;
});
afterEach(() => clock.reset());

describe('Hisobot: kogorta, voronka, maxStage', () => {
  it('davrdan oldin yaratilgan lid hisobga kirmaydi; o`tish % va rad sabablari ulushi', async () => {
    // Davrdan OLDIN yaratilib, davrda qabul qilingan: kogortaga kirmaydi
    await mk(school.id, {
      createdAt: d('2026-09-20T10:00:00'),
      stage: 'won',
      convertedAt: d('2026-10-15T10:00:00'),
    });
    await mk(school.id, { stage: 'won', convertedAt: d('2026-10-20T10:00:00') }); // 10 kunda
    await mk(school.id, { stage: 'offer' });
    await mk(school.id, { stage: 'visit' });
    await mk(school.id, { stage: 'lost', maxStage: 'assessment', lostReason: 'Narx qimmat' });
    await mk(school.id, { stage: 'lost', maxStage: 'new', lostReason: 'Narx qimmat' });
    await mk(school.id, { stage: 'lost', maxStage: 'new', lostReason: 'Boshqa' });
    await mk(school.id, { createdAt: d('2026-11-01T00:00:01') }); // davrdan keyin
    await mk(school.id, { isDeleted: true });

    const data = await summary();
    const f = data.funnel;
    expect(f).toMatchObject({ total: 6, won: 1, lost: 3, open: 2 });
    expect(f.conversionPercent).toBeCloseTo(16.7, 1);
    const reached = Object.fromEntries(f.stages.map((s: any) => [s.stage, s.reached]));
    // maxStage: won, offer, visit, assessment(lost), new, new
    expect(reached).toEqual({ new: 6, contacted: 4, visit: 4, assessment: 3, offer: 2, won: 1 });
    const prev = f.stages.map((s: any) => s.fromPrevPercent);
    expect(prev[0]).toBe(100);
    expect(prev[1]).toBeCloseTo(66.7, 1); // 4/6
    expect(prev[2]).toBe(100);
    expect(prev[3]).toBe(75);
    expect(prev[4]).toBeCloseTo(66.7, 1);
    expect(prev[5]).toBe(50);
    expect(data.lostReasons).toEqual([
      { reason: 'Narx qimmat', count: 2, sharePercent: 66.7 },
      { reason: 'Boshqa', count: 1, sharePercent: 33.3 },
    ]);
    expect(data.sources.total.avgAdmissionDays).toBe(10);
  });

  it('maxStage: lost keyin ham saqlanadi, qayta ochilganda pasaymaydi', async () => {
    const created = await call('post', '/leads', tok, {
      childFullName: 'Ali Valiyev',
      phone: '+998 90 123 45 67',
    });
    const id = created.body.data.id as string;
    expect((await Lead.findById(id))?.maxStage).toBe('new');
    const st = (stage: string, expectedStage: string, extra: object = {}) =>
      call('patch', `/leads/${id}/stage`, tok, { stage, expectedStage, ...extra });
    expect((await st('assessment', 'new')).status).toBe(200);
    expect((await Lead.findById(id))?.maxStage).toBe('assessment');
    expect((await st('lost', 'assessment', { lostReason: 'Boshqa' })).status).toBe(200);
    const l = await Lead.findById(id);
    expect(l?.stage).toBe('lost');
    expect(l?.maxStage).toBe('assessment');
    expect((await st('contacted', 'lost')).status).toBe(200);
    expect((await Lead.findById(id))?.maxStage).toBe('assessment');
    expect((await st('offer', 'contacted')).status).toBe(200);
    expect((await Lead.findById(id))?.maxStage).toBe('offer');
    expect((await st('new', 'offer')).status).toBe(200);
    expect((await Lead.findById(id))?.maxStage).toBe('offer');
  });
});

describe('birinchi aloqa va to`ldirish', () => {
  it('firstContactAt: birinchi qo`ng`iroq o`rnatadi; keyingi izoh va bosqich o`zgartirmaydi', async () => {
    const created = await call('post', '/leads', tok, {
      childFullName: 'Ali Valiyev',
      phone: '+998 90 123 45 67',
    });
    const id = created.body.data.id as string;
    expect((await Lead.findById(id))?.firstContactAt).toBeNull();
    await call('patch', `/leads/${id}/stage`, tok, { stage: 'contacted', expectedStage: 'new' });
    expect((await Lead.findById(id))?.firstContactAt).toBeNull();
    const t1 = new Date(Date.now() + 3_600_000);
    clock.set(() => t1);
    const a = await call('post', `/leads/${id}/activities`, tok, {
      type: 'call',
      text: 'Qo`ng`iroq',
      outcome: 'answered',
    });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect((await Lead.findById(id))?.firstContactAt?.getTime()).toBe(t1.getTime());
    clock.set(() => new Date(t1.getTime() + 5 * 3_600_000));
    await call('post', `/leads/${id}/activities`, tok, { type: 'note', text: 'Izoh' });
    expect((await Lead.findById(id))?.firstContactAt?.getTime()).toBe(t1.getTime());
  });

  it('xodim o`rtacha soat: firstContactAt - createdAt, aloqasizlar hisobga kirmaydi', async () => {
    await mk(school.id, { firstContactAt: d('2026-10-10T12:00:00') }); // 2 soat
    await mk(school.id, { firstContactAt: d('2026-10-10T16:30:00') }); // 6.5 soat
    await mk(school.id); // aloqa yo'q
    const data = await summary();
    const row = data.staff.find((s: any) => s.ownerId === null);
    expect(row.assigned).toBe(3);
    expect(row.avgFirstContactHours).toBe(4.3); // (2 + 6.5) / 2 = 4.25
  });

  it('eski lidni to`ldirish tarixdan va idempotent', async () => {
    const old = await mk(school.id, { stage: 'lost', lostReason: 'Boshqa' });
    await Lead.collection.updateOne(
      { _id: old._id },
      { $unset: { maxStage: '', firstContactAt: '' } },
    );
    const act = (type: string, at: string, extra: object = {}) => ({
      schoolId: old.schoolId,
      leadId: old._id,
      type,
      text: '',
      at: d(at),
      ...extra,
    });
    await LeadActivity.collection.insertMany([
      act('call', '2026-10-11T09:00:00'),
      act('call', '2026-10-10T13:00:00'),
      act('stage', '2026-10-11T10:00:00', { fromStage: 'new', toStage: 'contacted' }),
      act('stage', '2026-10-12T10:00:00', { fromStage: 'contacted', toStage: 'visit' }),
      act('stage', '2026-10-13T10:00:00', { fromStage: 'visit', toStage: 'lost' }),
    ]);
    const won = await mk(school.id, { stage: 'won', convertedAt: d('2026-10-20T10:00:00') });
    await Lead.collection.updateOne({ _id: won._id }, { $unset: { maxStage: '' } });

    const data = await summary();
    const reached = Object.fromEntries(data.funnel.stages.map((s: any) => [s.stage, s.reached]));
    expect(reached).toEqual({ new: 2, contacted: 2, visit: 2, assessment: 1, offer: 1, won: 1 });
    const o = await Lead.findById(old._id);
    expect(o?.maxStage).toBe('visit');
    expect(o?.firstContactAt?.getTime()).toBe(d('2026-10-10T13:00:00').getTime());
    expect((await Lead.findById(won._id))?.maxStage).toBe('won');

    expect(await ensureDerivedFields(school.id)).toBe(0);
    const again = await summary();
    expect(again.funnel).toEqual(data.funnel);
    expect((await Lead.findById(old._id))?.firstContactAt?.getTime()).toBe(
      d('2026-10-10T13:00:00').getTime(),
    );
  });

  it('to`ldirilmagan eski lidga yangi faoliyat tarixni buzmaydi', async () => {
    const old = await mk(school.id);
    await Lead.collection.updateOne(
      { _id: old._id },
      { $unset: { maxStage: '', firstContactAt: '' } },
    );
    await LeadActivity.collection.insertOne({
      schoolId: old.schoolId,
      leadId: old._id,
      type: 'call',
      text: '',
      at: d('2026-10-10T11:00:00'),
    });
    await call('post', `/leads/${old.id}/activities`, tok, { type: 'note', text: 'Yangi izoh' });
    expect((await Lead.findById(old._id))?.firstContactAt ?? null).toBeNull();
    await summary();
    expect((await Lead.findById(old._id))?.firstContactAt?.getTime()).toBe(
      d('2026-10-10T11:00:00').getTime(),
    );
  });
});

describe('manbalar, xarajat va narxlar', () => {
  it('xarajat davr oylari bo`yicha; narxlar; xarajatsiz manba null', async () => {
    await mk(school.id, {
      source: 'instagram',
      stage: 'won',
      convertedAt: d('2026-10-12T10:00:00'),
    });
    await mk(school.id, { source: 'instagram' });
    await mk(school.id, { source: 'instagram' });
    await mk(school.id, { source: 'instagram', stage: 'lost', lostReason: 'Boshqa' });
    await mk(school.id, { source: 'walk_in' });
    for (const [period, amount] of [
      ['2026-09', 999_999], // davrdan tashqari
      ['2026-10', 400_000],
    ] as const) {
      const r = await call('put', '/lead-source-costs', tok, {
        source: 'instagram',
        period,
        amount,
        note: 'Reklama',
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    }
    const data = await summary();
    const ig = data.sources.rows.find((s: any) => s.source === 'instagram');
    expect(ig).toMatchObject({
      leads: 4,
      won: 1,
      conversionPercent: 25,
      cost: 400_000,
      costPerLead: 100_000,
      costPerStudent: 400_000,
    });
    const walk = data.sources.rows.find((s: any) => s.source === 'walk_in');
    expect(walk).toMatchObject({
      leads: 1,
      won: 0,
      cost: null,
      costPerLead: null,
      costPerStudent: null,
    });
    expect(data.sources.total).toMatchObject({
      cost: 400_000,
      costPerLead: 80_000,
      costPerStudent: 400_000,
    });
    // Qabul bo'lmasa o'quvchi narxi null
    await call('put', '/lead-source-costs', tok, {
      source: 'walk_in',
      period: '2026-10',
      amount: 50_000,
    });
    const d2 = await summary();
    expect(d2.sources.rows.find((s: any) => s.source === 'walk_in')).toMatchObject({
      cost: 50_000,
      costPerLead: 50_000,
      costPerStudent: null,
    });
    const d3 = await summary(`${Q}&source=walk_in`);
    expect(d3.funnel.total).toBe(1);
    expect(d3.sources.rows).toHaveLength(1);
  });

  it('xarajat CRUD: upsert, ro`yxat, o`chirish, validatsiya, audit', async () => {
    const put = (b: object, t = tok) => call('put', '/lead-source-costs', t, b);
    const a = await put({ source: 'call', period: '2026-10', amount: 100000, note: 'x' });
    expect(a.status).toBe(200);
    const b = await put({ source: 'call', period: '2026-10', amount: 150000 });
    expect(b.body.data.id).toBe(a.body.data.id);
    expect(await LeadSourceCost.countDocuments({ schoolId: school.id })).toBe(1);
    for (const bad of [
      { source: 'call', period: '2026-13', amount: 1 },
      { source: 'call', period: '2026-10', amount: 1.5 },
      { source: 'call', period: '2026-10', amount: -1 },
      { source: 'nope', period: '2026-10', amount: 1 },
    ])
      expect((await put(bad)).status).toBe(400);
    const list = await call('get', `/lead-source-costs?${Q}`, tok);
    expect(list.body.data).toEqual([
      { id: a.body.data.id, source: 'call', period: '2026-10', amount: 150000, note: '' },
    ]);
    expect((await call('delete', `/lead-source-costs/${a.body.data.id}`, tok)).status).toBe(200);
    expect(await LeadSourceCost.countDocuments({ schoolId: school.id })).toBe(0);
    expect((await call('delete', `/lead-source-costs/${a.body.data.id}`, tok)).status).toBe(404);
    const actions = (await AuditLog.find({ schoolId: school.id }).lean()).map((x) => x.action);
    expect(actions).toEqual(expect.arrayContaining(['lead.cost.upsert', 'lead.cost.delete']));
  });
});

describe('qabul rejasi va talab', () => {
  it('reja/fakt, shartnoma, ochiq, kutish ro`yxati, bo`sh joy, bajarilish %', async () => {
    const put = await call(
      'put',
      '/admission-targets',
      tokRoot,
      {
        academicYearId: year.id,
        items: [
          { grade: 1, targetCount: 4 },
          { grade: 5, targetCount: 10 },
        ],
      },
      school.id,
    );
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const y = { targetAcademicYearId: year.id, targetGrade: 1 };
    await mk(school.id, { ...y, stage: 'won', convertedAt: d('2026-10-20T10:00:00') });
    await mk(school.id, { ...y, stage: 'won', convertedAt: d('2026-10-20T10:00:00') });
    await mk(school.id, { ...y, stage: 'offer' });
    await mk(school.id, { ...y, stage: 'new', direction: 'IT' });
    await mk(school.id, {
      ...y,
      stage: 'visit',
      direction: 'IT',
      waitlist: { grade: 1, academicYearId: year.id, addedAt: new Date() },
    });
    await mk(school.id, { ...y, stage: 'lost', lostReason: 'Boshqa' });
    await mk(school.id, { targetAcademicYearId: yearOther.id, targetGrade: 1, stage: 'won' });
    const c1 = await makeClass(school.id, year.id, '1-A', [], { capacity: 5 });
    await makeStudent(school.id, c1.id, 'S1');
    await makeStudent(school.id, c1.id, 'S2');
    await makeClass(school.id, year.id, '1-B');

    const data = await summary();
    const g1 = data.plan.rows.find((r: any) => r.grade === 1);
    expect(g1).toMatchObject({
      target: 4,
      admitted: 2,
      contract: 1,
      open: 2,
      waitlist: 1,
      fulfilmentPercent: 50,
      seats: { classes: 2, capacity: 5, students: 2, free: 3, unlimited: true },
    });
    const g5 = data.plan.rows.find((r: any) => r.grade === 5);
    expect(g5).toMatchObject({ target: 10, admitted: 0, fulfilmentPercent: 0, seats: null });
    expect(data.plan.rows).toHaveLength(12);
    expect(data.plan.total).toMatchObject({ target: 14, admitted: 2, contract: 1, open: 2 });
    expect(data.plan.academicYear).toEqual({ id: year.id, name: '2026-2027' });
    // Talab: ochiq lidlar (offer ham ochiq)
    expect(data.demand).toEqual([
      { grade: 1, direction: 'IT', count: 2 },
      { grade: 1, direction: null, count: 1 },
    ]);
  });

  it('PUT faqat superadmin; GET maktab xodimi; boshqa maktab yili 404; tekshiruv', async () => {
    const body = { academicYearId: year.id, items: [{ grade: 3, targetCount: 25 }] };
    expect((await call('put', '/admission-targets', tok, body)).status).toBe(403);
    expect((await call('put', '/admission-targets', tokView, body)).status).toBe(403);
    expect((await call('put', '/admission-targets', tokRoot, body)).status).toBe(400); // X-School-Id yo'q
    expect((await call('put', '/admission-targets', tokRoot, body, school.id)).status).toBe(200);
    await call(
      'put',
      '/admission-targets',
      tokRoot,
      { ...body, items: [{ grade: 3, targetCount: 30 }] },
      school.id,
    );
    expect(await AdmissionTarget.countDocuments({ schoolId: school.id })).toBe(1);
    const g = await call('get', `/admission-targets?academicYearId=${year.id}`, tokView);
    expect(g.status).toBe(200);
    expect(g.body.data.items[3]).toEqual({ grade: 3, targetCount: 30 });
    expect(g.body.data.items).toHaveLength(12);
    const x = await call(
      'put',
      '/admission-targets',
      tokRoot,
      { academicYearId: yearOther.id, items: [{ grade: 1, targetCount: 1 }] },
      school.id,
    );
    expect(x.status).toBe(404);
    expect(
      (await call('get', `/admission-targets?academicYearId=${yearOther.id}`, tok)).status,
    ).toBe(404);
    const bad = [
      [{ grade: 12, targetCount: 1 }],
      [{ grade: 1, targetCount: 10001 }],
      [{ grade: 1, targetCount: -1 }],
      [{ grade: 1, targetCount: 1.5 }],
      [
        { grade: 1, targetCount: 1 },
        { grade: 1, targetCount: 2 },
      ],
      [],
    ];
    for (const items of bad) {
      const r = await call(
        'put',
        '/admission-targets',
        tokRoot,
        { academicYearId: year.id, items },
        school.id,
      );
      expect(r.status).toBe(400);
    }
    expect(
      await AuditLog.countDocuments({ schoolId: school.id, action: 'lead.target.update' }),
    ).toBe(2);
  });
});

describe('xodimlar, KPI', () => {
  it('muddati o`tgan ochiq vazifalar, birinchi aloqa va konversiya xodim bo`yicha', async () => {
    await mk(school.id, {
      ownerId: rep.id,
      stage: 'won',
      convertedAt: d('2026-10-20T10:00:00'),
      firstContactAt: d('2026-10-10T11:00:00'),
    });
    const l2 = await mk(school.id, { ownerId: rep.id });
    const mkTask = (dueAt: Date, status: 'open' | 'done' = 'open') =>
      LeadTask.create({ schoolId: school.id, leadId: l2.id, assigneeId: rep.id, dueAt, status });
    await mkTask(new Date(Date.now() - 86_400_000));
    await mkTask(new Date(Date.now() - 3_600_000));
    await mkTask(new Date(Date.now() - 3_600_000), 'done');
    await mkTask(new Date(Date.now() + 86_400_000));
    const data = await summary();
    const row = data.staff.find((s: any) => s.ownerId === rep.id);
    expect(row).toMatchObject({
      fullName: expect.any(String),
      assigned: 2,
      avgFirstContactHours: 1,
      overdueTasks: 2,
      won: 1,
      conversionPercent: 50,
    });
    const filtered = await summary(`${Q}&ownerId=${rep.id}`);
    expect(filtered.funnel.total).toBe(2);
  });

  it('KPI: 30 kunlik kogorta; ownerScope=own da faqat o`z lidlari', async () => {
    const now = new Date();
    const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
    const viewer = await makeUser({
      username: 'v2',
      role: 'school_admin',
      schoolId: school.id,
      permissions: ['leads.view'],
    });
    await mk(school.id, {
      createdAt: ago(5),
      stage: 'won',
      convertedAt: ago(1),
      ownerId: viewer.id,
      firstContactAt: new Date(ago(5).getTime() + 2 * 3_600_000),
    });
    await mk(school.id, {
      createdAt: ago(6),
      ownerId: rep.id,
      firstContactAt: new Date(ago(6).getTime() + 4 * 3_600_000),
    });
    await mk(school.id, { createdAt: ago(7) });
    await mk(school.id, { createdAt: ago(40), stage: 'won' }); // 30 kundan eski
    const all = await call('get', '/lead-reports/kpi', tokView);
    expect(all.status).toBe(200);
    expect(all.body.data).toMatchObject({
      days: 30,
      leads: 3,
      won: 1,
      conversionPercent: 33.3,
      avgFirstContactHours: 3,
      contactedCount: 2,
    });
    await settingsStore.set(
      'school',
      school.id,
      'leads',
      { enabled: true, ownerScope: 'own' },
      root.id,
    );
    const v2 = (await login('v2')).token;
    const own = await call('get', '/lead-reports/kpi', v2);
    expect(own.body.data).toMatchObject({
      leads: 1,
      won: 1,
      conversionPercent: 100,
      avgFirstContactHours: 2,
    });
    const full = await call('get', '/lead-reports/kpi', tok);
    expect(full.body.data.leads).toBe(3);
  });
});

describe('ruxsatlar, darvoza, izolyatsiya, davr', () => {
  it('leads.reports kerak; view bilan 403; tokensiz 401; modul o`chiq maktabda 403', async () => {
    for (const url of [
      '/lead-reports/summary',
      '/lead-reports/export.xlsx',
      '/lead-source-costs',
    ]) {
      expect((await call('get', url)).status, url).toBe(401);
      expect((await call('get', url, tokView)).status, url).toBe(403);
      expect((await call('get', url, tok)).status, url).toBe(200);
    }
    const put = await call('put', '/lead-source-costs', tokView, {
      source: 'call',
      period: '2026-10',
      amount: 1,
    });
    expect(put.status).toBe(403);
    expect((await call('get', '/lead-reports/kpi', tokView)).status).toBe(200);
    const offTok = (await login('offrep')).token;
    for (const url of [
      '/lead-reports/summary',
      '/lead-reports/kpi',
      '/lead-source-costs',
      '/admission-targets',
    ]) {
      expect((await call('get', url, offTok)).status, url).toBe(403);
    }
  });

  it('tarmoq hisoboti faqat superadmin; maktab xodimiga 403; tokensiz 401', async () => {
    expect((await call('get', '/lead-reports/network')).status).toBe(401);
    expect((await call('get', '/lead-reports/network', tok)).status).toBe(403);
    expect((await call('get', '/lead-reports/network', tokView)).status).toBe(403);
    expect((await call('get', `/lead-reports/network?${Q}`, tokRoot)).status).toBe(200);
  });

  it('maktablararo izolyatsiya: boshqa maktab lidlari, xarajati va rejasi ko`rinmaydi', async () => {
    await mk(school.id, { source: 'call' });
    await mk(other.id, { source: 'call' });
    await mk(other.id, { source: 'call' });
    await call('put', '/lead-source-costs', tokOther, {
      source: 'call',
      period: '2026-10',
      amount: 777,
    });
    await AdmissionTarget.create({
      schoolId: other.id,
      academicYearId: yearOther.id,
      grade: 1,
      targetCount: 99,
    });
    const mine = await summary();
    expect(mine.funnel.total).toBe(1);
    expect(mine.sources.total.cost).toBeNull();
    expect(mine.plan.total.target).toBe(0);
    const theirs = await summary(Q, tokOther);
    expect(theirs.funnel.total).toBe(2);
    expect(theirs.sources.total.cost).toBe(777);
    expect(theirs.plan.total.target).toBe(99);
    const c = await LeadSourceCost.findOne({ schoolId: other.id });
    expect((await call('delete', `/lead-source-costs/${c!.id}`, tok)).status).toBe(404);
    expect(await LeadSourceCost.countDocuments({ schoolId: other.id })).toBe(1);
    const foreignYear = await call(
      'get',
      `/lead-reports/summary?${Q}&academicYearId=${yearOther.id}`,
      tok,
    );
    expect(foreignYear.status).toBe(404);
    const x = await summary(`${Q}&ownerId=${rep.id}`, tokOther);
    expect(x.funnel.total).toBe(0);
  });

  it('davr > 2 yil 400, from > to 400, noto`g`ri sana 400; ~2 yil ruxsat', async () => {
    const get = (qs: string) => call('get', `/lead-reports/summary?${qs}`, tok);
    expect((await get('from=2024-01-01&to=2026-10-31')).status).toBe(400);
    expect((await get('from=2024-10-31&to=2026-11-01')).status).toBe(400);
    expect((await get('from=2026-10-31&to=2026-10-01')).status).toBe(400);
    expect((await get('from=2026-10-aa&to=2026-10-01')).status).toBe(400);
    expect((await get('from=2024-11-01&to=2026-10-31')).status).toBe(200);
    expect((await get('')).status).toBe(200);
    const net = await call('get', '/lead-reports/network?from=2020-01-01&to=2026-10-31', tokRoot);
    expect(net.status).toBe(400);
  });
});

describe('Excel eksport', () => {
  it('varaqlar, content-type, shaxsiy ma`lumot yo`q, audit', async () => {
    const lead = await mk(school.id, {
      childFullName: 'Maxfiy Bola',
      stage: 'lost',
      lostReason: 'Boshqa',
      contactName: 'Maxfiy Ota',
    });
    await mk(school.id, { source: 'instagram' });
    const res = await call('get', `/lead-reports/export.xlsx?${Q}`, tok)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml.sheet');
    expect(res.headers['content-disposition']).toContain('.xlsx');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body as never);
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      'Reja',
      'Voronka',
      'Manbalar',
      'Xodimlar',
      'Rad sabablari',
    ]);
    let text = '';
    wb.eachSheet((ws) => ws.eachRow((r) => r.eachCell((c) => (text += `${c.value} `))));
    expect(text).not.toContain('+998');
    expect(text).not.toContain('Maxfiy');
    expect(text).not.toContain(lead.phone);
    expect(text).toContain('Instagram');
    expect(
      await AuditLog.countDocuments({ schoolId: school.id, action: 'lead.report.export' }),
    ).toBe(1);
  });
});

describe('Superadmin tarmoq hisoboti', () => {
  it('maktablar bo`yicha qatorlar, o`chiq modul, jami qator', async () => {
    await call(
      'put',
      '/admission-targets',
      tokRoot,
      { academicYearId: year.id, items: [{ grade: 1, targetCount: 10 }] },
      school.id,
    );
    await mk(school.id, {
      targetAcademicYearId: year.id,
      targetGrade: 1,
      stage: 'won',
      convertedAt: d('2026-10-20T10:00:00'),
      source: 'instagram',
    });
    await mk(school.id);
    await mk(other.id);
    await call('put', '/lead-source-costs', tok, {
      source: 'instagram',
      period: '2026-10',
      amount: 200000,
    });
    const res = await call('get', `/lead-reports/network?${Q}`, tokRoot);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const { schools, total } = res.body.data;
    const a = schools.find((s: any) => s.schoolId === school.id);
    expect(a).toMatchObject({
      leadsEnabled: true,
      leads: 2,
      won: 1,
      conversionPercent: 50,
      targetTotal: 10,
      admittedTotal: 1,
      fulfilmentPercent: 10,
      cost: 200000,
      costPerStudent: 200000,
    });
    const b = schools.find((s: any) => s.schoolId === other.id);
    expect(b).toMatchObject({
      leadsEnabled: true,
      leads: 1,
      won: 0,
      cost: null,
      costPerStudent: null,
      targetTotal: 0,
      fulfilmentPercent: null,
    });
    const c = schools.find((s: any) => s.schoolId === off.id);
    expect(c).toMatchObject({ leadsEnabled: false, leads: null, won: null });
    expect(total).toMatchObject({
      leads: 3,
      won: 1,
      targetTotal: 10,
      admittedTotal: 1,
      cost: 200000,
      costPerStudent: 200000,
    });
    // X-School-Id berilsa ham tarmoq natijasi o'zgarmaydi
    const res2 = await call('get', `/lead-reports/network?${Q}`, tokRoot, undefined, other.id);
    expect(res2.body.data.schools).toHaveLength(schools.length);
  });
});
