import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AdmissionEvent } from '../src/models/AdmissionEvent';
import { AdmissionEventRegistration } from '../src/models/AdmissionEventRegistration';
import { AuditLog } from '../src/models/AuditLog';
import { ExamCandidate } from '../src/models/ExamCandidate';
import { Lead } from '../src/models/Lead';
import { LeadActivity } from '../src/models/LeadActivity';
import { LeadTask } from '../src/models/LeadTask';
import { runLeadPurge } from '../src/modules/leads/leads.purge.service';
import { leadsValuesSchema } from '../src/modules/settings/leads.settings';
import { settingsStore } from '../src/modules/settings/settings.store';
import { clock } from '../src/utils/clock';
import { app, bearer, login, makeSchool, makeUser, makeYear, useTestDb } from './helpers';

useTestDb();

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';
const call = (m: Method, url: string, token?: string, body?: object, schoolId?: string) => {
  let r = request(app)[m](`/api/v1${url}`);
  if (token) r = r.set(bearer(token));
  if (schoolId) r = r.set('X-School-Id', schoolId);
  return body ? r.send(body) : r;
};

const DAY = 86_400_000;
const NOW = new Date('2026-12-15T00:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const PERMS = ['leads.view', 'leads.manage', 'leads.reports', 'leads.convert', 'finance.manage'];

let school: Awaited<ReturnType<typeof makeSchool>>;
let other: Awaited<ReturnType<typeof makeSchool>>;
let root: Awaited<ReturnType<typeof makeUser>>;
let tok = '';
let tokView = '';
let tokOther = '';
let tokRoot = '';

let n = 0;
async function mk(extra: Record<string, unknown> = {}, schoolId = school.id) {
  n += 1;
  const stage = (extra.stage as string) ?? 'new';
  const [doc] = await Lead.create([
    {
      schoolId,
      childFullName: `Bola ${n} Valiyev`,
      nameKey: `bola ${n} valiyev`,
      phone: `+99890${String(1000000 + n)}`,
      phone2: '+998931234567',
      contactName: 'Ota Ismi',
      birthDate: new Date('2018-03-12T00:00:00Z'),
      currentSchool: '12-maktab',
      sourceDetail: 'Instagram reklama',
      utm: { source: 'ig', medium: 'cpc', campaign: 'x' },
      lostNote: stage === 'lost' ? 'Narx yoqmadi' : '',
      lostReason: stage === 'lost' ? 'Narx qimmat' : null,
      source: 'call',
      targetGrade: 3,
      createdAt: ago(800),
      stageChangedAt: ago(800),
      maxStage: stage === 'lost' ? 'visit' : stage,
      ...extra,
    } as never,
  ]);
  return doc!;
}
const lost = (days: number, extra: Record<string, unknown> = {}) =>
  mk({ stage: 'lost', stageChangedAt: ago(days), ...extra });
const won = (days: number, extra: Record<string, unknown> = {}) =>
  mk({ stage: 'won', stageChangedAt: ago(days), convertedAt: ago(days), ...extra });
const fresh = (id: unknown) => Lead.findById(id).lean();

async function on(schoolId = school.id, extra: Record<string, unknown> = {}) {
  await settingsStore.set(
    'school',
    schoolId,
    'leads',
    { enabled: true, purgeEnabled: true, ...extra },
    root.id,
  );
}

beforeEach(async () => {
  clock.reset();
  school = await makeSchool('a');
  other = await makeSchool('b');
  await makeYear(school.id);
  await makeYear(other.id);
  root = await makeUser({ username: 'root', role: 'superadmin' });
  await settingsStore.set('school', school.id, 'leads', { enabled: true }, root.id);
  await settingsStore.set('school', other.id, 'leads', { enabled: true }, root.id);
  await makeUser({
    username: 'mgr',
    role: 'school_admin',
    schoolId: school.id,
    permissions: PERMS,
  });
  await makeUser({
    username: 'view',
    role: 'school_admin',
    schoolId: school.id,
    permissions: ['leads.view'],
  });
  await makeUser({
    username: 'omgr',
    role: 'school_admin',
    schoolId: other.id,
    permissions: PERMS,
  });
  tok = (await login('mgr')).token;
  tokView = (await login('view')).token;
  tokOther = (await login('omgr')).token;
  tokRoot = (await login('root')).token;
});
afterEach(() => clock.reset());

describe('L7 sozlamalar', () => {
  it('zod chegaralari', () => {
    expect(leadsValuesSchema.safeParse({ wonRetentionDays: 0 }).success).toBe(false);
    expect(leadsValuesSchema.safeParse({ wonRetentionDays: 4000 }).success).toBe(false);
    expect(leadsValuesSchema.safeParse({ staleDays: 10 }).success).toBe(false);
    expect(leadsValuesSchema.safeParse({ staleDays: 365, wonRetentionDays: 90 }).success).toBe(
      true,
    );
  });

  it('purgeEnabled ni faqat superadmin yozadi; maktab admini 403 va uni yo`qotmaydi', async () => {
    const bad = await call('put', '/settings/leads', tok, {
      scope: 'school',
      values: { purgeEnabled: true },
    });
    expect(bad.status, JSON.stringify(bad.body)).toBe(403);
    const okRes = await call('put', '/settings/leads', tok, {
      scope: 'school',
      values: { staleDays: 200, wonRetentionDays: 30 },
    });
    expect(okRes.status, JSON.stringify(okRes.body)).toBe(200);
    const su = await call('put', '/settings/leads', tokRoot, {
      scope: 'school',
      schoolId: school.id,
      values: { purgeEnabled: true, enabled: true },
    });
    expect(su.status, JSON.stringify(su.body)).toBe(200);
    await call('put', '/settings/leads', tok, { scope: 'school', values: { staleDays: 300 } });
    const stored = await settingsStore.get<Record<string, unknown>>('school', school.id, 'leads');
    expect(stored?.purgeEnabled).toBe(true);
    expect(stored?.enabled).toBe(true);
    expect(stored?.staleDays).toBe(300);
  });
});

describe('L7 tozalash jobi: chegaralar', () => {
  beforeEach(async () => on());

  it('rad etilgan: 364 kun tegilmaydi, 366 kun tozalanadi; tozalangan maydonlar va qolganlar', async () => {
    const young = await lost(364);
    const owner = await makeUser({ username: 'o1', role: 'school_admin', schoolId: school.id });
    const old = await lost(366, { ownerId: owner.id, firstContactAt: ago(790) });
    await LeadActivity.create({
      schoolId: school.id,
      leadId: old._id,
      type: 'note',
      text: 'Telefon: maxfiy',
      at: ago(500),
    });
    await LeadActivity.create({
      schoolId: school.id,
      leadId: old._id,
      type: 'stage',
      text: 'Rad etildi',
      fromStage: 'visit',
      toStage: 'lost',
      at: ago(366),
    });
    await LeadTask.create({
      schoolId: school.id,
      leadId: old._id,
      dueAt: ago(400),
      status: 'done',
      note: 'Onasiga qongiroq',
      result: 'Roziligi yoq',
    });
    const r = await runLeadPurge(NOW);
    expect(r).toMatchObject({ schools: 1, lost: 1, won: 0, stale: 0 });

    const y = await fresh(young._id);
    expect(y?.piiPurgedAt).toBeNull();
    expect(y?.phone).toBe(young.phone);
    expect(y?.childFullName).toBe(young.childFullName);

    const o = await fresh(old._id);
    expect(o?.piiPurgedAt).toEqual(NOW);
    expect(o).toMatchObject({
      phone: '',
      phone2: null,
      contactName: '',
      birthDate: null,
      currentSchool: null,
      sourceDetail: null,
      utm: null,
      lostNote: '',
      childFullName: 'Tozalangan lid',
      nameKey: 'tozalangan lid',
    });
    expect(o).toMatchObject({
      source: 'call',
      stage: 'lost',
      maxStage: 'visit',
      lostReason: 'Narx qimmat',
      targetGrade: 3,
    });
    expect(String(o?.ownerId)).toBe(owner.id);
    expect(o?.firstContactAt).toEqual(ago(790));
    expect(o?.createdAt).toEqual(old.createdAt);
    expect(o?.stageChangedAt).toEqual(old.stageChangedAt);
    const acts = await LeadActivity.find({ leadId: old._id }).lean();
    expect(acts).toHaveLength(2);
    expect(acts.every((a) => a.text === '')).toBe(true);
    expect(acts.map((a) => a.type).sort()).toEqual(['note', 'stage']);
    const tasks = await LeadTask.find({ leadId: old._id }).lean();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ note: '', result: '', status: 'done' });
  });

  it('qabul qilingan: 89 kun tegilmaydi, 91 kun tozalanadi; ism qoladi; havolalar qoladi', async () => {
    const young = await won(89);
    const ref = young._id;
    const old = await won(91, {
      studentId: ref,
      contractId: ref,
      interview: { scores: [], total: 4, comment: 'Juda yaxshi bola', by: null, at: null },
    });
    const r = await runLeadPurge(NOW);
    expect(r).toMatchObject({ lost: 0, won: 1 });
    expect((await fresh(young._id))?.piiPurgedAt).toBeNull();
    const o = await fresh(old._id);
    expect(o?.piiPurgedAt).toEqual(NOW);
    expect(o?.childFullName).toBe(old.childFullName);
    expect(o?.nameKey).toBe(old.nameKey);
    expect(o?.phone).toBe('');
    expect(o?.studentId).toEqual(ref);
    expect(o?.contractId).toEqual(ref);
    expect(o?.stage).toBe('won');
    expect(o?.interview?.comment).toBe('');
    expect(o?.interview?.total).toBe(4);
  });

  it('muddat sozlamadan: retentionDays/wonRetentionDays chegarani o`zgartiradi', async () => {
    await on(school.id, { retentionDays: 30, wonRetentionDays: 10 });
    const a = await lost(31);
    const b = await lost(29);
    const c = await won(11);
    const d = await won(9);
    await runLeadPurge(NOW);
    expect((await fresh(a._id))?.piiPurgedAt).not.toBeNull();
    expect((await fresh(b._id))?.piiPurgedAt).toBeNull();
    expect((await fresh(c._id))?.piiPurgedAt).not.toBeNull();
    expect((await fresh(d._id))?.piiPurgedAt).toBeNull();
  });

  it('ochiq lid hech qachon to`g`ridan tozalanmaydi (kelgusi vazifa bilan 3 yillik ham)', async () => {
    const open = await mk({ stage: 'new', createdAt: ago(1100), stageChangedAt: ago(1100) });
    await LeadTask.create({
      schoolId: school.id,
      leadId: open._id,
      dueAt: new Date(NOW.getTime() + 5 * DAY),
      note: 'Qongiroq',
    });
    const r = await runLeadPurge(NOW);
    expect(r).toMatchObject({ stale: 0, lost: 0, won: 0 });
    expect(await fresh(open._id)).toMatchObject({
      stage: 'new',
      phone: open.phone,
      piiPurgedAt: null,
    });
  });

  it('won convertedAt siz tegilmaydi; allaqachon tozalangan qayta tegilmaydi', async () => {
    const w = await mk({ stage: 'won', stageChangedAt: ago(500), convertedAt: null });
    const already = await lost(500, {
      piiPurgedAt: ago(10),
      phone: '',
      childFullName: 'Tozalangan lid',
    });
    const r = await runLeadPurge(NOW);
    expect(r.lost + r.won).toBe(0);
    expect((await fresh(w._id))?.phone).toBe(w.phone);
    expect((await fresh(already._id))?.piiPurgedAt).toEqual(ago(10));
  });

  it('purgeEnabled=false yoki leads.enabled=false: hech narsa', async () => {
    const a = await lost(900);
    await on(school.id, { purgeEnabled: false });
    expect(await runLeadPurge(NOW)).toMatchObject({ schools: 0, lost: 0 });
    expect((await fresh(a._id))?.phone).toBe(a.phone);
    await settingsStore.set(
      'school',
      school.id,
      'leads',
      { enabled: false, purgeEnabled: true },
      root.id,
    );
    expect(await runLeadPurge(NOW)).toMatchObject({ schools: 0, lost: 0 });
    expect((await fresh(a._id))?.phone).toBe(a.phone);
    expect(await AuditLog.countDocuments({ action: 'lead.pii_purge' })).toBe(0);
  });

  it('boshqa maktabga ta`sir yo`q (u uchun purgeEnabled o`chiq)', async () => {
    const mine = await lost(900);
    const theirs = await mk({ stage: 'lost', stageChangedAt: ago(900) }, other.id);
    await runLeadPurge(NOW);
    expect((await fresh(mine._id))?.piiPurgedAt).not.toBeNull();
    expect((await fresh(theirs._id))?.piiPurgedAt).toBeNull();
    expect((await fresh(theirs._id))?.phone).toBe(theirs.phone);
  });

  it('partiya: bir kunda <= 500 ta; ertasi kuni qolgani', async () => {
    const docs = Array.from({ length: 501 }, (_, i) => ({
      schoolId: school.id,
      childFullName: `Lid ${i}`,
      nameKey: `lid ${i}`,
      phone: `+99891${String(1000000 + i)}`,
      stage: 'lost',
      stageChangedAt: ago(500),
      lostReason: 'Boshqa',
      maxStage: 'new',
    }));
    await Lead.insertMany(docs);
    const r1 = await runLeadPurge(NOW);
    expect(r1.lost).toBe(500);
    expect(await Lead.countDocuments({ piiPurgedAt: { $ne: null } })).toBe(500);
    const r2 = await runLeadPurge(new Date(NOW.getTime() + DAY));
    expect(r2.lost).toBe(1);
    expect(await Lead.countDocuments({ piiPurgedAt: null })).toBe(0);
    expect(await AuditLog.countDocuments({ action: 'lead.pii_purge' })).toBe(2);
  });

  it('idempotent: ikkinchi yurgizish hech narsani o`zgartirmaydi; audit bitta', async () => {
    await lost(400);
    await won(100);
    await runLeadPurge(NOW);
    const snap = JSON.stringify(await Lead.find().sort({ _id: 1 }).lean());
    const actSnap = JSON.stringify(await LeadActivity.find().sort({ _id: 1 }).lean());
    const r = await runLeadPurge(new Date(NOW.getTime() + 3600_000));
    expect(r).toMatchObject({ lost: 0, won: 0, stale: 0 });
    expect(JSON.stringify(await Lead.find().sort({ _id: 1 }).lean())).toBe(snap);
    expect(JSON.stringify(await LeadActivity.find().sort({ _id: 1 }).lean())).toBe(actSnap);
    const audits = await AuditLog.find({ action: 'lead.pii_purge' }).lean();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.schoolId?.toString()).toBe(school.id);
    expect(audits[0]?.after).toMatchObject({
      purged: 2,
      lost: 1,
      won: 1,
      stale: 0,
      retentionDays: 365,
      wonRetentionDays: 90,
      staleDays: 365,
    });
  });

  it('to`xtab qolgan tozalash: lid tozalangan, matn qolgan -> keyingi yurgizishda matn tozalanadi; ochiq lid matni tegilmaydi', async () => {
    // Avvalgi yurgizish lidni tozalab, faoliyat/vazifa matnini tozalamasdan to'xtagan holat
    const half = await lost(400, { piiPurgedAt: ago(2), phone: '', contactName: '' });
    const open = await mk({ stage: 'contacted' });
    await LeadActivity.create({
      schoolId: school.id,
      leadId: half._id,
      type: 'note',
      text: 'Qolib ketgan matn',
      at: ago(500),
    });
    await LeadTask.create({
      schoolId: school.id,
      leadId: half._id,
      dueAt: ago(450),
      status: 'done',
      note: 'n',
      result: 'r',
    });
    await LeadActivity.create({
      schoolId: school.id,
      leadId: open._id,
      type: 'note',
      text: 'Ochiq lid izohi',
      at: ago(1),
    });
    await runLeadPurge(NOW);
    const ha = await LeadActivity.findOne({ leadId: half._id }).lean();
    expect(ha?.text).toBe('');
    const ht = await LeadTask.findOne({ leadId: half._id }).lean();
    expect(ht).toMatchObject({ note: '', result: '' });
    const oa = await LeadActivity.findOne({ leadId: open._id }).lean();
    expect(oa?.text).toBe('Ochiq lid izohi');
  });

  it('L5 hisobot sonlari tozalashdan keyin ham bir xil', async () => {
    await lost(400, { createdAt: new Date('2025-10-10T10:00:00+05:00') });
    await won(100, { createdAt: new Date('2025-10-12T10:00:00+05:00'), maxStage: 'won' });
    const openOne = await mk({
      stage: 'offer',
      createdAt: new Date('2025-10-14T10:00:00+05:00'),
      stageChangedAt: ago(5),
      maxStage: 'offer',
    });
    await LeadActivity.create({
      schoolId: school.id,
      leadId: openOne._id,
      type: 'system',
      text: 'yaqinda',
      at: ago(3),
    });
    const q = '/lead-reports/summary?from=2025-10-01&to=2025-10-31';
    const before = await call('get', q, tok);
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    const kpiBefore = await call('get', '/lead-reports/kpi', tok);
    expect(kpiBefore.status).toBe(200);
    await runLeadPurge(NOW);
    expect(await Lead.countDocuments({ piiPurgedAt: { $ne: null } })).toBe(2);
    const after = await call('get', q, tok);
    expect(after.body.data).toEqual(before.body.data);
    const kpiAfter = await call('get', '/lead-reports/kpi', tok);
    expect(kpiAfter.body.data).toEqual(kpiBefore.body.data);
  });

  it('ExamCandidate ga tegilmaydi', async () => {
    const cand = await ExamCandidate.create({
      schoolId: school.id,
      fullName: 'Nomzod Ali',
      nameKey: 'nomzod ali',
      parentPhone: '+998901112233',
      birthDate: new Date('2018-01-01'),
      createdBy: root.id,
    } as never);
    await lost(500, { examCandidateId: cand._id });
    await runLeadPurge(NOW);
    const c = await ExamCandidate.findById(cand._id).lean();
    expect(c?.parentPhone).toBe('+998901112233');
    expect(c?.piiPurgedAt ?? null).toBeNull();
  });
});

describe('L7 eskirgan ochiq lidlar', () => {
  beforeEach(async () => on());

  it('365 kun harakatsiz -> lost "Eskirgan"; 364 kun tegilmaydi; keyin retention bilan tozalanadi', async () => {
    const stale = await mk({
      stage: 'contacted',
      createdAt: ago(600),
      stageChangedAt: ago(600),
      maxStage: 'contacted',
    });
    await LeadActivity.create({
      schoolId: school.id,
      leadId: stale._id,
      type: 'note',
      text: 'Eski izoh',
      at: ago(366),
    });
    await LeadTask.create({
      schoolId: school.id,
      leadId: stale._id,
      dueAt: ago(300),
      note: 'Kechikkan',
    });
    const edge = await mk({ stage: 'new', createdAt: ago(600), stageChangedAt: ago(600) });
    await LeadActivity.create({
      schoolId: school.id,
      leadId: edge._id,
      type: 'note',
      text: 'Yaqinda',
      at: ago(364),
    });
    const r = await runLeadPurge(NOW);
    expect(r).toMatchObject({ stale: 1, lost: 0, won: 0 });
    const s = await fresh(stale._id);
    expect(s).toMatchObject({
      stage: 'lost',
      lostReason: 'Eskirgan',
      maxStage: 'contacted',
      piiPurgedAt: null,
      phone: stale.phone,
    });
    expect(s?.stageChangedAt).toEqual(NOW);
    const st = await LeadActivity.findOne({ leadId: stale._id, type: 'stage' }).lean();
    expect(st).toMatchObject({ fromStage: 'contacted', toStage: 'lost', by: null });
    expect(st?.text).toContain('Eskirgan');
    expect((await LeadTask.findOne({ leadId: stale._id }).lean())?.status).toBe('cancelled');
    expect((await fresh(edge._id))?.stage).toBe('new');
    const audit = await AuditLog.findOne({ action: 'lead.pii_purge' }).lean();
    expect(audit?.after).toMatchObject({ stale: 1, purged: 0 });
    await runLeadPurge(new Date(NOW.getTime() + DAY));
    expect((await fresh(stale._id))?.piiPurgedAt).toBeNull();
    await runLeadPurge(new Date(NOW.getTime() + 366 * DAY));
    expect((await fresh(stale._id))?.piiPurgedAt).not.toBeNull();
  });

  it('faoliyat yo`q bo`lsa createdAt bo`yicha; yangi faoliyat bo`lsa tegilmaydi', async () => {
    const noAct = await mk({ stage: 'new', createdAt: ago(366), stageChangedAt: ago(366) });
    const withAct = await mk({ stage: 'new', createdAt: ago(900), stageChangedAt: ago(900) });
    await LeadActivity.create({
      schoolId: school.id,
      leadId: withAct._id,
      type: 'call',
      text: 'Qongiroq',
      at: ago(10),
    });
    const young = await mk({ stage: 'new', createdAt: ago(100), stageChangedAt: ago(100) });
    await runLeadPurge(NOW);
    expect((await fresh(noAct._id))?.stage).toBe('lost');
    expect((await fresh(withAct._id))?.stage).toBe('new');
    expect((await fresh(young._id))?.stage).toBe('new');
  });

  it('kelgusi ochiq vazifasi bor lid tegilmaydi; bajarilgan kelgusi vazifa to`xtatmaydi', async () => {
    const future = await mk({ stage: 'new', createdAt: ago(700), stageChangedAt: ago(700) });
    await LeadTask.create({
      schoolId: school.id,
      leadId: future._id,
      dueAt: new Date(NOW.getTime() + DAY),
    });
    const doneFuture = await mk({ stage: 'new', createdAt: ago(700), stageChangedAt: ago(700) });
    await LeadTask.create({
      schoolId: school.id,
      leadId: doneFuture._id,
      dueAt: new Date(NOW.getTime() + DAY),
      status: 'done',
    });
    await runLeadPurge(NOW);
    expect((await fresh(future._id))?.stage).toBe('new');
    expect((await fresh(doneFuture._id))?.stage).toBe('lost');
  });

  it('kelgusi tadbirga yozilgan lid tegilmaydi; o`tgan tadbirga yozilgan eskiradi', async () => {
    const mkEvent = (startsAt: Date) =>
      AdmissionEvent.create({
        schoolId: school.id,
        type: 'open_day',
        title: 'Ochiq eshik',
        startsAt,
        endsAt: new Date(startsAt.getTime() + 3600_000),
        place: 'Maktab',
        status: 'planned',
      } as never);
    const futureEv = await mkEvent(new Date(NOW.getTime() + 3 * DAY));
    const pastEv = await mkEvent(ago(400));
    const a = await mk({ stage: 'new', createdAt: ago(700), stageChangedAt: ago(700) });
    const b = await mk({ stage: 'new', createdAt: ago(700), stageChangedAt: ago(700) });
    await AdmissionEventRegistration.create({
      schoolId: school.id,
      eventId: futureEv._id,
      leadId: a._id,
      status: 'registered',
    });
    await AdmissionEventRegistration.create({
      schoolId: school.id,
      eventId: pastEv._id,
      leadId: b._id,
      status: 'registered',
    });
    await runLeadPurge(NOW);
    expect((await fresh(a._id))?.stage).toBe('new');
    expect((await fresh(b._id))?.stage).toBe('lost');
    expect(await AdmissionEventRegistration.countDocuments({ leadId: b._id })).toBe(1);
  });

  it('staleDays sozlamasi ishlaydi; o`chirilgan (isDeleted) ochiq lidga tegilmaydi', async () => {
    await on(school.id, { staleDays: 60 });
    const a = await mk({ stage: 'new', createdAt: ago(61), stageChangedAt: ago(61) });
    const del = await mk({
      stage: 'new',
      createdAt: ago(900),
      stageChangedAt: ago(900),
      isDeleted: true,
    });
    await runLeadPurge(NOW);
    expect((await fresh(a._id))?.stage).toBe('lost');
    expect((await fresh(del._id))?.stage).toBe('new');
  });
});

describe('L7 purge-preview', () => {
  it('sonlar; purgeEnabled o`chiq bo`lsa ham hisoblaydi; hech narsa o`zgarmaydi', async () => {
    await lost(400);
    await lost(10);
    await won(100);
    await won(10);
    await mk({ stage: 'new', createdAt: ago(500), stageChangedAt: ago(500) });
    clock.set(() => NOW);
    const res = await call('get', '/leads/purge-preview', tok);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ enabled: false, stale: 1, lost: 1, won: 1, total: 3 });
    expect(await Lead.countDocuments({ piiPurgedAt: { $ne: null } })).toBe(0);
    await on();
    const on2 = await call('get', '/leads/purge-preview', tok);
    expect(on2.body.data.enabled).toBe(true);
  });

  it('ruxsat: view 403; boshqa maktab o`z sonini ko`radi; superadmin maktab bilan', async () => {
    await lost(400);
    clock.set(() => NOW);
    expect((await call('get', '/leads/purge-preview', tokView)).status).toBe(403);
    expect((await call('get', '/leads/purge-preview', tokOther)).body.data.total).toBe(0);
    const su = await call('get', '/leads/purge-preview', tokRoot, undefined, school.id);
    expect(su.status).toBe(200);
    expect(su.body.data.lost).toBe(1);
  });
});

describe('L7 qo`lda tozalash', () => {
  it('noto`g`ri ism 400; ruxsatsiz 403; boshqa maktab 404', async () => {
    const l = await mk({ stage: 'lost', stageChangedAt: ago(5) });
    const bad = await call('post', `/leads/${l.id}/purge`, tok, { confirmName: 'Boshqa Ism' });
    expect(bad.status).toBe(400);
    expect((await fresh(l._id))?.piiPurgedAt).toBeNull();
    const asView = await call('post', `/leads/${l.id}/purge`, tokView, {
      confirmName: l.childFullName,
    });
    expect(asView.status).toBe(403);
    const asOther = await call('post', `/leads/${l.id}/purge`, tokOther, {
      confirmName: l.childFullName,
    });
    expect(asOther.status).toBe(404);
    expect((await call('post', `/leads/${l.id}/purge`, tok, {})).status).toBe(400);
    expect((await fresh(l._id))?.piiPurgedAt).toBeNull();
  });

  it('ochiq lid avval lost "Ota-ona so`rovi", keyin ism ham tozalanadi; audit', async () => {
    const l = await mk({
      stage: 'visit',
      maxStage: 'visit',
      nameKey: 'ali valiyev',
      childFullName: 'Ali Valiyev',
    });
    await LeadTask.create({
      schoolId: school.id,
      leadId: l._id,
      dueAt: new Date(Date.now() + DAY),
      note: 'Maxfiy',
    });
    await LeadActivity.create({
      schoolId: school.id,
      leadId: l._id,
      type: 'note',
      text: 'Maxfiy matn',
      at: new Date(),
    });
    const res = await call('post', `/leads/${l.id}/purge`, tok, {
      confirmName: '  ali   VALIYEV ',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({
      stage: 'lost',
      lostReason: "Ota-ona so'rovi",
      childFullName: 'Tozalangan lid',
      phone: '',
    });
    expect(res.body.data.piiPurgedAt).toBeTruthy();
    const d = await fresh(l._id);
    expect(d).toMatchObject({ maxStage: 'visit', phone: '', phone2: null });
    expect(d?.piiPurgedAt).toBeInstanceOf(Date);
    expect(await LeadTask.findOne({ leadId: l._id }).lean()).toMatchObject({
      status: 'cancelled',
      note: '',
    });
    const acts = await LeadActivity.find({ leadId: l._id }).lean();
    expect(acts.length).toBe(2);
    expect(acts.every((a) => a.text === '')).toBe(true);
    expect(await AuditLog.countDocuments({ action: 'lead.pii_purge', entityId: l.id })).toBe(1);
    const again = await call('post', `/leads/${l.id}/purge`, tok, {
      confirmName: 'Tozalangan lid',
    });
    expect(again.status).toBe(409);
  });

  it('qabul qilingan lid ham so`rov bo`yicha tozalanadi (ism ham), won qoladi', async () => {
    const l = await won(5, { nameKey: 'vali aliyev', childFullName: 'Vali Aliyev' });
    const res = await call('post', `/leads/${l.id}/purge`, tok, { confirmName: 'Vali Aliyev' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ stage: 'won', childFullName: 'Tozalangan lid' });
  });
});

describe('L7 tozalangan lid: cheklovlar', () => {
  it('amallar 409; o`qish ishlaydi; piiPurgedAt DTO da; takror qidiruvda qatnashmaydi', async () => {
    const l = await mk({
      stage: 'lost',
      stageChangedAt: ago(5),
      phone: '+998901112233',
      nameKey: 'zafar karimov',
      childFullName: 'Zafar Karimov',
    });
    const res = await call('post', `/leads/${l.id}/purge`, tok, { confirmName: 'Zafar Karimov' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const id = l.id;
    const tryCalls: [Method, string, object?][] = [
      ['patch', `/leads/${id}`, { contactName: 'X' }],
      ['patch', `/leads/${id}/stage`, { stage: 'new', expectedStage: 'lost' }],
      ['post', `/leads/${id}/activities`, { type: 'note', text: 'yangi izoh' }],
      [
        'post',
        `/leads/${id}/tasks`,
        { type: 'call', dueAt: new Date(Date.now() + DAY).toISOString() },
      ],
      ['get', `/leads/${id}/message-preview?template=test_day`],
      ['post', `/leads/${id}/message-sent`, { template: 'test_day', channel: 'copy' }],
      ['get', `/leads/${id}/convert/preview`],
      ['post', `/leads/${id}/convert/student`, { classId: id, fullName: 'Zafar Karimov' }],
      ['post', `/leads/${id}/convert/parent`, { relation: 'mother' }],
      ['post', `/leads/${id}/convert/contract`, { startDate: '2026-09-01', monthlyAmount: 1000 }],
      ['post', `/leads/${id}/convert/finish`, {}],
    ];
    for (const [m, url, body] of tryCalls) {
      const r = await call(m, url, tok, body);
      // validatsiya (400) emas, aynan 409 bo'lishi kerak: tozalangan lid tekshiruvi birinchi
      expect(r.status, `${m} ${url} ${JSON.stringify(r.body)}`).toBe(409);
      expect(JSON.stringify(r.body)).toContain('tozalangan');
    }
    const ev = await AdmissionEvent.create({
      schoolId: school.id,
      type: 'open_day',
      title: 'T',
      startsAt: new Date(Date.now() + 5 * DAY),
      endsAt: new Date(Date.now() + 5 * DAY + 3600_000),
      place: 'M',
      status: 'planned',
    } as never);
    const reg = await call('post', `/admission-events/${ev.id}/registrations`, tok, {
      leadIds: [id],
    });
    expect(reg.status, JSON.stringify(reg.body)).toBe(409);
    const get = await call('get', `/leads/${id}`, tok);
    expect(get.status).toBe(200);
    expect(get.body.data.piiPurgedAt).toBeTruthy();
    const list = await call('get', '/leads?stage=lost', tok);
    expect(list.body.data[0].piiPurgedAt).toBeTruthy();
    // ochiq holatga qaytarilgan bo'lsa ham (sun'iy) takror qidiruvda qatnashmaydi
    await Lead.updateOne({ _id: l._id }, { $set: { stage: 'new', phone: '+998901112233' } });
    const dup = await call(
      'get',
      '/leads/duplicates?phone=%2B998901112233&childName=Zafar%20Karimov',
      tok,
    );
    expect(dup.status, JSON.stringify(dup.body)).toBe(200);
    expect(dup.body.data.items).toHaveLength(0);
  });
});
