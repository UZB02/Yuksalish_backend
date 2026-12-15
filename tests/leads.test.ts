import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { Lead } from '../src/models/Lead';
import { LeadActivity } from '../src/models/LeadActivity';
import { LeadTask } from '../src/models/LeadTask';
import { ParentLink } from '../src/models/ParentLink';
import { SCHOOL_PURGE_STEPS } from '../src/modules/schools/schoolPurge';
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

const PERMS = ['leads.view', 'leads.manage'];
const PHONE = '+998 90 123 45 67';
const PHONE_N = '+998901234567';

let school: Awaited<ReturnType<typeof makeSchool>>;
let other: Awaited<ReturnType<typeof makeSchool>>;
let off: Awaited<ReturnType<typeof makeSchool>>;
let root: Awaited<ReturnType<typeof makeUser>>;
let a1: Awaited<ReturnType<typeof makeUser>>;
let a2: Awaited<ReturnType<typeof makeUser>>;
let tok = '';
let tok2 = '';
let tokOther = '';
let tokOff = '';
let tokView = '';
let tokNone = '';

const newLead = (extra: Record<string, unknown> = {}, token = tok) =>
  call('post', '/leads', token, {
    childFullName: 'Ali Valiyev',
    phone: PHONE,
    source: 'call',
    ...extra,
  });
const leadId = async (extra: Record<string, unknown> = {}, token = tok) => {
  const res = await newLead(extra, token);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data.id as string;
};

beforeEach(async () => {
  school = await makeSchool('a');
  other = await makeSchool('b');
  off = await makeSchool('c');
  for (const s of [school, other, off]) await makeYear(s.id);
  root = await makeUser({ username: 'root', role: 'superadmin' });
  await settingsStore.set('school', school.id, 'leads', { enabled: true }, root.id);
  await settingsStore.set('school', other.id, 'leads', { enabled: true }, root.id);
  const admin = (username: string, schoolId: string, permissions: string[]) =>
    makeUser({ username, role: 'school_admin', schoolId, permissions });
  a1 = await admin('a1', school.id, PERMS);
  a2 = await admin('a2', school.id, PERMS);
  await admin('ao', other.id, PERMS);
  await admin('aoff', off.id, PERMS);
  await admin('aview', school.id, ['leads.view']);
  await admin('anone', school.id, ['students.view']);
  tok = (await login('a1')).token;
  tok2 = (await login('a2')).token;
  tokOther = (await login('ao')).token;
  tokOff = (await login('aoff')).token;
  tokView = (await login('aview')).token;
  tokNone = (await login('anone')).token;
});

describe('Lidlar: darvoza va ruxsatlar', () => {
  it('modul o`chiq maktabda hamma endpoint 403 (leads.* ruxsati bilan ham)', async () => {
    const id = 'a'.repeat(24);
    const calls: [Method, string][] = [
      ['get', '/leads'],
      ['post', '/leads'],
      ['get', '/leads/board'],
      ['get', '/leads/duplicates?phone=901234567'],
      ['get', `/leads/${id}`],
      ['patch', `/leads/${id}`],
      ['delete', `/leads/${id}`],
      ['patch', `/leads/${id}/stage`],
      ['get', `/leads/${id}/activities`],
      ['post', `/leads/${id}/activities`],
      ['get', `/leads/${id}/tasks`],
      ['post', `/leads/${id}/tasks`],
      ['get', '/lead-tasks/my'],
      ['post', `/lead-tasks/${id}/complete`],
    ];
    for (const [m, url] of calls) {
      const res = await call(m, url, tokOff, m === 'get' || m === 'delete' ? undefined : {});
      expect(res.status, `${m} ${url}`).toBe(403);
    }
  });

  it('tokensiz 401; leads.view yo`q 403; faqat view bilan yozish 403', async () => {
    expect((await call('get', '/leads')).status).toBe(401);
    expect((await call('get', '/leads', tokNone)).status).toBe(403);
    expect((await call('get', '/leads/board', tokNone)).status).toBe(403);
    expect((await call('get', '/leads', tokView)).status).toBe(200);
    expect((await newLead({}, tokView)).status).toBe(403);
    const id = await leadId();
    expect((await call('patch', `/leads/${id}`, tokView, { direction: 'x' })).status).toBe(403);
    expect((await call('delete', `/leads/${id}`, tokView)).status).toBe(403);
    const st = { stage: 'contacted', expectedStage: 'new' };
    expect((await call('patch', `/leads/${id}/stage`, tokView, st)).status).toBe(403);
    const due = { dueAt: '2026-12-20T10:00:00Z' };
    expect((await call('post', `/leads/${id}/tasks`, tokView, due)).status).toBe(403);
    expect((await call('get', `/leads/${id}/tasks`, tokView)).status).toBe(200);
  });

  it('o`qituvchi lidlarni ko`rmaydi', async () => {
    await makeUser({ username: 't1', role: 'teacher', schoolId: school.id });
    const t = (await login('t1')).token;
    expect((await call('get', '/leads', t)).status).toBe(403);
  });

  it('superadmin X-School-Id bilan ishlaydi, usiz 400', async () => {
    const rt = (await login('root')).token;
    expect((await call('get', '/leads', rt)).status).toBe(400);
    expect((await call('get', '/leads', rt, undefined, school.id)).status).toBe(200);
  });
});

describe('Lidlar: maktablararo izolyatsiya', () => {
  it('boshqa maktab lidi hamma amalda 404 va ro`yxatda ko`rinmaydi', async () => {
    const id = await leadId();
    const due = { dueAt: '2026-12-20T10:00:00Z' };
    expect((await call('get', `/leads/${id}`, tokOther)).status).toBe(404);
    expect((await call('patch', `/leads/${id}`, tokOther, { direction: 'x' })).status).toBe(404);
    expect((await call('delete', `/leads/${id}`, tokOther)).status).toBe(404);
    const st = { stage: 'contacted', expectedStage: 'new' };
    expect((await call('patch', `/leads/${id}/stage`, tokOther, st)).status).toBe(404);
    expect((await call('get', `/leads/${id}/activities`, tokOther)).status).toBe(404);
    const note = { type: 'note', text: 'x' };
    expect((await call('post', `/leads/${id}/activities`, tokOther, note)).status).toBe(404);
    expect((await call('get', `/leads/${id}/tasks`, tokOther)).status).toBe(404);
    expect((await call('post', `/leads/${id}/tasks`, tokOther, due)).status).toBe(404);
    expect((await call('get', '/leads', tokOther)).body.data).toEqual([]);
    expect((await call('get', '/leads/board', tokOther)).body.data.total).toBe(0);
  });

  it('boshqa maktab vazifasini bajarib bo`lmaydi; tanadagi schoolId e`tiborga olinmaydi', async () => {
    const id = await leadId();
    const t = await call('post', `/leads/${id}/tasks`, tok, { dueAt: '2026-12-20T10:00:00Z' });
    expect(t.status).toBe(201);
    const res = await call('post', `/lead-tasks/${t.body.data.id}/complete`, tokOther, {
      result: 'ok',
    });
    expect(res.status).toBe(404);
    const mine = await newLead({
      childFullName: 'Vali Karimov',
      phone: '+998931112233',
      schoolId: other.id,
    });
    expect(mine.status).toBe(201);
    expect(String((await Lead.findById(mine.body.data.id))!.schoolId)).toBe(school.id);
  });

  it('mas`ul sifatida boshqa maktab admini qabul qilinmaydi', async () => {
    const ao = await makeUser({
      username: 'ao2',
      role: 'school_admin',
      schoolId: other.id,
      permissions: PERMS,
    });
    expect((await newLead({ ownerId: ao.id })).status).toBe(400);
  });
});

describe('Lidlar: yaratish, ro`yxat, tafsilot', () => {
  it('telefon normallashadi, nameKey yoziladi, mas`ul = yaratuvchi, faoliyat yoziladi', async () => {
    const res = await newLead({ childFullName: '  Ali   Valiyev  ', phone: '90 123-45-67' });
    expect(res.status).toBe(201);
    expect(res.body.data.phone).toBe(PHONE_N);
    expect(res.body.data.stage).toBe('new');
    expect(res.body.data.ownerId).toBe(a1.id);
    expect(res.body.data.existingFamily).toBe(false);
    const doc = await Lead.findById(res.body.data.id);
    expect(doc!.nameKey).toBe('ali valiyev');
    expect(doc!.createdVia).toBe('manual');
    expect(await LeadActivity.countDocuments({ leadId: doc!._id, type: 'system' })).toBe(1);
  });

  it('noto`g`ri telefon 400; majburiy maydonlar', async () => {
    expect((await newLead({ phone: '123' })).status).toBe(400);
    expect((await newLead({ phone: '+1 202 555 0100' })).status).toBe(400);
    expect((await call('post', '/leads', tok, { phone: PHONE })).status).toBe(400);
    expect((await newLead({ targetGrade: 12 })).status).toBe(400);
  });

  it('o`quv yili boshqa maktabniki bo`lsa 400', async () => {
    const y = await makeYear(other.id, '2030-2031', false);
    expect((await newLead({ targetAcademicYearId: y.id })).status).toBe(400);
  });

  it('ro`yxatda telefon maskalangan, tafsilotda to`liq; sahifalash va filtrlar', async () => {
    const id = await leadId({ targetGrade: 1, source: 'instagram' });
    await leadId({ childFullName: 'Gulnora Karimova', phone: '+998931112233', targetGrade: 5 });
    await leadId({
      childFullName: 'Sardor Olimov',
      phone: '+998977778899',
      targetGrade: 5,
      source: 'call',
    });

    const list = await call('get', '/leads?limit=2', tok);
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(2);
    expect(list.body.meta.total).toBe(3);
    for (const l of list.body.data) {
      expect(l.phone).toMatch(/\*/);
      expect(l.phone).not.toBe(PHONE_N);
    }
    expect((await call('get', `/leads/${id}`, tok)).body.data.phone).toBe(PHONE_N);

    expect((await call('get', '/leads?targetGrade=5', tok)).body.meta.total).toBe(2);
    expect((await call('get', '/leads?source=instagram', tok)).body.meta.total).toBe(1);
    expect((await call('get', `/leads?ownerId=${a2.id}`, tok)).body.meta.total).toBe(0);
    expect((await call('get', '/leads?q=gulnora', tok)).body.meta.total).toBe(1);
    expect((await call('get', '/leads?q=9311122', tok)).body.meta.total).toBe(1);
    expect((await call('get', '/leads?stage=contacted', tok)).body.meta.total).toBe(0);
  });

  it('tahrir: maydonlar, nameKey, telefon; mas`ul o`zgarishi faoliyatga yoziladi; audit', async () => {
    const id = await leadId();
    const res = await call('patch', `/leads/${id}`, tok, {
      childFullName: 'Ali Vali',
      phone: '93 111 22 33',
      targetGrade: 3,
      ownerId: a2.id,
    });
    expect(res.status).toBe(200);
    expect(res.body.data.phone).toBe('+998931112233');
    expect(res.body.data.ownerId).toBe(a2.id);
    expect((await Lead.findById(id))!.nameKey).toBe('ali vali');
    expect(await LeadActivity.countDocuments({ leadId: id, type: 'owner' })).toBe(1);
    for (const action of ['lead.create', 'lead.update']) {
      expect(await AuditLog.countDocuments({ action, entityId: id })).toBe(1);
    }
    const clear = await call('patch', `/leads/${id}`, tok, { ownerId: null });
    expect(clear.body.data.ownerId).toBeNull();
  });

  it('mas`ul faqat faol school_admin/superadmin bo`lishi kerak', async () => {
    const id = await leadId();
    const t = await makeUser({ username: 'tt', role: 'teacher', schoolId: school.id });
    const dead = await makeUser({
      username: 'dead',
      role: 'school_admin',
      schoolId: school.id,
      permissions: PERMS,
      isActive: false,
    });
    expect((await call('patch', `/leads/${id}`, tok, { ownerId: t.id })).status).toBe(400);
    expect((await call('patch', `/leads/${id}`, tok, { ownerId: dead.id })).status).toBe(400);
    expect((await call('patch', `/leads/${id}`, tok, { ownerId: root.id })).status).toBe(200);
  });

  it('yumshoq o`chirish: 404, ro`yxatda yo`q, ochiq vazifalar bekor, audit', async () => {
    const id = await leadId();
    await call('post', `/leads/${id}/tasks`, tok, { dueAt: '2026-12-20T10:00:00Z' });
    expect((await call('delete', `/leads/${id}`, tok)).status).toBe(200);
    expect((await call('get', `/leads/${id}`, tok)).status).toBe(404);
    expect((await call('get', '/leads', tok)).body.meta.total).toBe(0);
    expect(await LeadTask.countDocuments({ leadId: id, status: 'open' })).toBe(0);
    expect((await Lead.findById(id))!.isDeleted).toBe(true);
    expect(await AuditLog.countDocuments({ action: 'lead.delete', entityId: id })).toBe(1);
  });
});

describe('Lidlar: takror tekshiruvi', () => {
  it('o`xshash ochiq lid bo`lsa 409 + topilganlar; force bilan duplicateOf', async () => {
    const first = await leadId();
    const dup = await newLead({ childFullName: 'Ali  VALIYEV' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.data.duplicates[0].id).toBe(first);
    expect(dup.body.error.data.duplicates[0].similarName).toBe(true);
    expect(await Lead.countDocuments({})).toBe(1);

    const forced = await newLead({ childFullName: 'Ali Valiyev', force: true });
    expect(forced.status).toBe(201);
    expect(forced.body.data.duplicateOf).toBe(first);
  });

  it('bir oilada boshqa bola takror emas; yopiq (lost) lid takror hisoblanmaydi', async () => {
    const first = await leadId();
    expect((await newLead({ childFullName: 'Zarina Valiyeva' })).status).toBe(201);
    await call('patch', `/leads/${first}/stage`, tok, {
      stage: 'lost',
      expectedStage: 'new',
      lostReason: 'Narx qimmat',
    });
    expect((await newLead({ childFullName: 'Ali Valiyev' })).status).toBe(201);
  });

  it('boshqa maktabdagi bir xil telefon takror emas', async () => {
    await leadId();
    expect((await newLead({}, tokOther)).status).toBe(201);
  });

  it('GET /leads/duplicates: belgi va mavjud oila (o`quvchi parentPhone)', async () => {
    const id = await leadId();
    await leadId({ childFullName: 'Boshqa Bola' });
    const year = await makeYear(school.id, '2027-2028', false);
    const cls = await makeClass(school.id, year.id, '1-A');
    await makeStudent(school.id, cls.id, 'Akmal Valiyev', { parentPhone: '90 123-45-67' });
    const res = await call(
      'get',
      `/leads/duplicates?phone=${encodeURIComponent(PHONE)}&childName=Ali Valiyev`,
      tok,
    );
    expect(res.status).toBe(200);
    const items = res.body.data.items as { id: string; similarName: boolean }[];
    expect(items).toHaveLength(2);
    expect(items.find((i) => i.id === id)!.similarName).toBe(true);
    expect(items.filter((i) => i.similarName)).toHaveLength(1);
    expect(res.body.data.existingFamily).toBe(true);
    expect((await call('get', `/leads/${id}`, tok)).body.data.existingFamily).toBe(true);
    const none = await call('get', '/leads/duplicates?phone=%2B998991112233', tok);
    expect(none.body.data.items).toEqual([]);
    expect(none.body.data.existingFamily).toBe(false);
  });
});

describe('Lidlar: bosqichlar', () => {
  const stage = (id: string, body: object, token = tok) =>
    call('patch', `/leads/${id}/stage`, token, body);

  it('oddiy o`tish faoliyatga yoziladi; bosqichlarni o`tkazib yuborish mumkin', async () => {
    const id = await leadId();
    const r = await stage(id, { stage: 'offer', expectedStage: 'new' });
    expect(r.status).toBe(200);
    expect(r.body.data.stage).toBe('offer');
    const acts = await LeadActivity.find({ leadId: id, type: 'stage' });
    expect(acts).toHaveLength(1);
    expect(acts[0]!.fromStage).toBe('new');
    expect(acts[0]!.toStage).toBe('offer');
    expect(await AuditLog.countDocuments({ action: 'lead.stage', entityId: id })).toBe(1);
  });

  it('expectedStage mos kelmasa 409 va joriy bosqich qaytadi', async () => {
    const id = await leadId();
    await stage(id, { stage: 'contacted', expectedStage: 'new' });
    const r = await stage(id, { stage: 'visit', expectedStage: 'new' });
    expect(r.status).toBe(409);
    expect(r.body.error.data.currentStage).toBe('contacted');
    expect((await Lead.findById(id))!.stage).toBe('contacted');
  });

  it('won ga bu endpoint orqali o`tib bo`lmaydi (400)', async () => {
    const id = await leadId();
    expect((await stage(id, { stage: 'won', expectedStage: 'new' })).status).toBe(400);
    expect((await Lead.findById(id))!.stage).toBe('new');
    expect((await stage(id, { stage: 'won', expectedStage: 'offer' })).status).toBe(400);
  });

  it('won bo`lgan lidni ko`chirib bo`lmaydi', async () => {
    const id = await leadId();
    await Lead.updateOne({ _id: id }, { $set: { stage: 'won' } });
    const r = await stage(id, { stage: 'lost', expectedStage: 'won', lostReason: 'Boshqa' });
    expect(r.status).toBe(400);
  });

  it('lost: sababsiz 400, ro`yxatda yo`q sabab 400, to`g`ri sabab bilan 200; qayta ochish mumkin', async () => {
    const id = await leadId();
    const lost = { stage: 'lost', expectedStage: 'new' };
    expect((await stage(id, lost)).status).toBe(400);
    expect((await stage(id, { ...lost, lostReason: '   ' })).status).toBe(400);
    expect((await stage(id, { ...lost, lostReason: 'Tasodifiy' })).status).toBe(400);
    const res = await stage(id, { ...lost, lostReason: 'Narx qimmat', lostNote: 'Chegirma' });
    expect(res.status).toBe(200);
    expect(res.body.data.lostReason).toBe('Narx qimmat');
    expect(res.body.data.lostNote).toBe('Chegirma');

    const reopen = await stage(id, { stage: 'contacted', expectedStage: 'lost' });
    expect(reopen.status).toBe(200);
    expect(reopen.body.data.lostReason).toBeNull();
    const acts = await LeadActivity.find({ leadId: id, type: 'stage' }).sort({ at: 1 });
    expect(acts).toHaveLength(2);
    expect(acts[1]!.text).toContain('Qayta ochildi');
  });

  it('o`sha bosqichga o`tish 400; remindAt vazifa yaratadi va nextActionAt ni belgilaydi', async () => {
    const id = await leadId();
    expect((await stage(id, { stage: 'new', expectedStage: 'new' })).status).toBe(400);
    const r = await stage(id, {
      stage: 'lost',
      expectedStage: 'new',
      lostReason: 'Keyingi yilga',
      remindAt: '2027-08-01T09:00:00Z',
    });
    expect(r.status).toBe(200);
    expect(new Date(r.body.data.nextActionAt).toISOString()).toBe('2027-08-01T09:00:00.000Z');
    expect(await LeadTask.countDocuments({ leadId: id, status: 'open' })).toBe(1);
  });

  it('lost bo`lganda eski ochiq vazifalar bekor qilinadi', async () => {
    const id = await leadId();
    await call('post', `/leads/${id}/tasks`, tok, { dueAt: '2026-12-20T10:00:00Z' });
    await stage(id, { stage: 'lost', expectedStage: 'new', lostReason: 'Uzoq' });
    expect(await LeadTask.countDocuments({ leadId: id, status: 'open' })).toBe(0);
    expect((await Lead.findById(id))!.nextActionAt).toBeNull();
  });
});

describe('Lidlar: faoliyat', () => {
  it('qo`ng`iroq natijasi majburiy; yangi birinchi; tahrir/o`chirish yo`q', async () => {
    const id = await leadId();
    const url = `/leads/${id}/activities`;
    expect((await call('post', url, tok, { type: 'call' })).status).toBe(400);
    expect((await call('post', url, tok, { type: 'note' })).status).toBe(400);
    const wrong = { type: 'note', text: 'x', outcome: 'answered' };
    expect((await call('post', url, tok, wrong)).status).toBe(400);
    expect((await call('post', url, tok, { type: 'stage', text: 'x' })).status).toBe(400);
    const c = await call('post', url, tok, { type: 'call', outcome: 'no_answer', text: 'Yo`q' });
    expect(c.status).toBe(201);
    await call('post', url, tok, { type: 'note', text: 'Izoh' });
    await call('post', url, tok, { type: 'meeting', text: 'Maktabga keldi' });
    const list = await call('get', url, tok);
    expect(list.status).toBe(200);
    const types = list.body.data.map((a: { type: string }) => a.type);
    expect(types).toEqual(['meeting', 'note', 'call', 'system']);
    expect(list.body.data[2].outcome).toBe('no_answer');
    const one = `${url}/${c.body.data.id}`;
    expect((await call('patch', one, tok, { text: 'x' })).status).toBe(404);
    expect((await call('delete', one, tok)).status).toBe(404);
  });
});

describe('Lidlar: vazifalar va nextActionAt', () => {
  const D1 = '2026-12-20T10:00:00Z';
  const D2 = '2026-12-22T10:00:00Z';
  const D3 = '2026-12-25T10:00:00Z';
  const nextAt = async (id: string) => (await Lead.findById(id))!.nextActionAt;

  it('nextActionAt eng yaqin ochiq vazifa; har o`zgarishda qayta hisoblanadi', async () => {
    const id = await leadId();
    expect(await nextAt(id)).toBeNull();
    const t2 = await call('post', `/leads/${id}/tasks`, tok, { dueAt: D2, note: 'Ikkinchi' });
    expect(t2.status).toBe(201);
    expect((await nextAt(id))!.toISOString()).toBe('2026-12-22T10:00:00.000Z');
    const t1 = await call('post', `/leads/${id}/tasks`, tok, { dueAt: D1, note: 'Birinchi' });
    expect((await nextAt(id))!.toISOString()).toBe('2026-12-20T10:00:00.000Z');
    expect((await Lead.findById(id))!.nextActionNote).toBe('Birinchi');

    const up = await call('patch', `/leads/${id}/tasks/${t1.body.data.id}`, tok, { dueAt: D3 });
    expect(up.status).toBe(200);
    expect((await nextAt(id))!.toISOString()).toBe('2026-12-22T10:00:00.000Z');
    expect((await Lead.findById(id))!.nextActionNote).toBe('Ikkinchi');

    expect((await call('delete', `/leads/${id}/tasks/${t2.body.data.id}`, tok)).status).toBe(200);
    expect((await nextAt(id))!.toISOString()).toBe('2026-12-25T10:00:00.000Z');
    expect((await call('delete', `/leads/${id}/tasks/${t1.body.data.id}`, tok)).status).toBe(200);
    expect(await nextAt(id)).toBeNull();
    expect((await call('get', `/leads/${id}/tasks`, tok)).body.data.items).toHaveLength(2);
  });

  it('bajarish: natija majburiy, faoliyatga yoziladi, nextActionAt qayta hisoblanadi, ikki marta bajarib bo`lmaydi', async () => {
    const id = await leadId();
    const t1 = (await call('post', `/leads/${id}/tasks`, tok, { dueAt: D1, type: 'call' })).body
      .data.id;
    await call('post', `/leads/${id}/tasks`, tok, { dueAt: D2 });
    expect((await call('post', `/lead-tasks/${t1}/complete`, tok, {})).status).toBe(400);
    const done = await call('post', `/lead-tasks/${t1}/complete`, tok, {
      result: 'Gaplashdik',
      outcome: 'answered',
    });
    expect(done.status).toBe(200);
    expect(done.body.data.task.status).toBe('done');
    expect(done.body.data.next).toBeNull();
    expect((await nextAt(id))!.toISOString()).toBe('2026-12-22T10:00:00.000Z');
    const act = await LeadActivity.findOne({ leadId: id, type: 'call' });
    expect(act!.outcome).toBe('answered');
    expect(act!.text).toBe('Gaplashdik');
    const again = await call('post', `/lead-tasks/${t1}/complete`, tok, { result: 'yana' });
    expect(again.status).toBe(409);
  });

  it('bajarishda keyingi vazifa (next) yaratiladi', async () => {
    const id = await leadId();
    const t1 = (await call('post', `/leads/${id}/tasks`, tok, { dueAt: D1 })).body.data.id;
    const done = await call('post', `/lead-tasks/${t1}/complete`, tok, {
      result: 'Uchrashuv kelishildi',
      outcome: 'answered',
      next: { type: 'meeting', dueAt: D3, note: 'Maktabda', assigneeId: a2.id },
    });
    expect(done.status).toBe(200);
    expect(done.body.data.next.type).toBe('meeting');
    expect(done.body.data.next.assigneeId).toBe(a2.id);
    expect((await nextAt(id))!.toISOString()).toBe('2026-12-25T10:00:00.000Z');
    expect((await Lead.findById(id))!.nextActionNote).toBe('Maktabda');
  });

  it('ijrochi faqat faol school_admin/superadmin; tahrir faqat ochiq vazifa', async () => {
    const id = await leadId();
    const tt = await makeUser({ username: 'tt2', role: 'teacher', schoolId: school.id });
    const bad = { dueAt: D1, assigneeId: tt.id };
    expect((await call('post', `/leads/${id}/tasks`, tok, bad)).status).toBe(400);
    expect((await call('post', `/leads/${id}/tasks`, tok, { dueAt: 'ertaga' })).status).toBe(400);
    const t = (await call('post', `/leads/${id}/tasks`, tok, { dueAt: D1 })).body.data.id;
    await call('post', `/lead-tasks/${t}/complete`, tok, { result: 'ok' });
    expect((await call('patch', `/leads/${id}/tasks/${t}`, tok, { note: 'x' })).status).toBe(409);
    expect((await call('delete', `/leads/${id}/tasks/${t}`, tok)).status).toBe(409);
    const id2 = await leadId({ childFullName: 'Boshqa Bola', phone: '+998931112233' });
    expect((await call('patch', `/leads/${id2}/tasks/${t}`, tok, { note: 'x' })).status).toBe(404);
  });

  it('"Mening vazifalarim": Toshkent kunlari bo`yicha bucketlar va sonlar', async () => {
    clock.set(() => new Date('2026-12-14T07:00:00Z')); // Toshkentda 12:00, 14-dekabr
    const id = await leadId();
    const mk = (dueAt: string, assigneeId = a1.id) =>
      call('post', `/leads/${id}/tasks`, tok, { dueAt, assigneeId, note: dueAt });
    await mk('2026-12-13T10:00:00Z'); // kecha: overdue
    await mk('2026-12-14T03:00:00Z'); // bugun 08:00 (o'tgan): overdue + today
    await mk('2026-12-14T18:30:00Z'); // bugun 23:30 Toshkent: today
    await mk('2026-12-14T19:30:00Z'); // 15-dekabr 00:30 Toshkent: tomorrow
    await mk('2026-12-18T10:00:00Z'); // hafta ichida
    await mk('2026-12-25T10:00:00Z'); // hafta tashqarisida
    await mk('2026-12-14T10:00:00Z', a2.id); // boshqa xodimniki

    const notes = async (bucket?: string) => {
      const r = await call('get', `/lead-tasks/my${bucket ? `?bucket=${bucket}` : ''}`, tok);
      expect(r.status).toBe(200);
      return (r.body.data.items as { note: string }[]).map((i) => i.note);
    };
    expect(await notes('overdue')).toEqual(['2026-12-13T10:00:00Z', '2026-12-14T03:00:00Z']);
    expect(await notes('today')).toEqual(['2026-12-14T03:00:00Z', '2026-12-14T18:30:00Z']);
    expect(await notes('tomorrow')).toEqual(['2026-12-14T19:30:00Z']);
    expect(await notes('week')).toEqual([
      '2026-12-14T03:00:00Z',
      '2026-12-14T18:30:00Z',
      '2026-12-14T19:30:00Z',
      '2026-12-18T10:00:00Z',
    ]);
    expect(await notes()).toHaveLength(6);
    const all = await call('get', '/lead-tasks/my', tok);
    expect(all.body.data.counts).toEqual({ overdue: 2, today: 2, tomorrow: 1, week: 4 });
    expect(all.body.data.items[0].lead.childFullName).toBe('Ali Valiyev');
    expect(all.body.data.items[0].lead.phone).toMatch(/\*/);
    expect((await call('get', '/lead-tasks/my', tok2)).body.data.items).toHaveLength(1);
    expect((await call('get', '/lead-tasks/my?bucket=zzz', tok)).status).toBe(400);
  });
});

describe('Lidlar: ownerScope', () => {
  it('own: leads.view egasi faqat o`z lidlarini ko`radi; leads.reports hammasini', async () => {
    const mine = await leadId({}, tok);
    const theirs = await leadId({ childFullName: 'Vali Karimov', phone: '+998931112233' }, tok2);
    await makeUser({
      username: 'arep',
      role: 'school_admin',
      schoolId: school.id,
      permissions: [...PERMS, 'leads.reports'],
    });
    const tokRep = (await login('arep')).token;

    expect((await call('get', '/leads', tok)).body.meta.total).toBe(2);

    await settingsStore.set(
      'school',
      school.id,
      'leads',
      { enabled: true, ownerScope: 'own' },
      root.id,
    );
    const list = await call('get', '/leads', tok);
    expect(list.body.meta.total).toBe(1);
    expect(list.body.data[0].id).toBe(mine);
    expect((await call('get', `/leads/${theirs}`, tok)).status).toBe(404);
    expect((await call('patch', `/leads/${theirs}`, tok, { direction: 'x' })).status).toBe(404);
    const st = { stage: 'contacted', expectedStage: 'new' };
    expect((await call('patch', `/leads/${theirs}/stage`, tok, st)).status).toBe(404);
    expect((await call('get', `/leads/${theirs}/tasks`, tok)).status).toBe(404);
    expect((await call('get', '/leads/board', tok)).body.data.total).toBe(1);
    expect((await call('get', `/leads?ownerId=${a2.id}`, tok)).body.meta.total).toBe(0);

    expect((await call('get', '/leads', tokRep)).body.meta.total).toBe(2);
    expect((await call('get', `/leads/${theirs}`, tokRep)).status).toBe(200);
    const rt = (await login('root')).token;
    expect((await call('get', '/leads', rt, undefined, school.id)).body.meta.total).toBe(2);
  });
});

describe('Lidlar: kanban doskasi', () => {
  it('har bosqichdan <=50 karta, sonlar, nextActionAt tartibi (null oxirida), rad sabablari', async () => {
    const base = { schoolId: school.id, phone: PHONE_N, ownerId: a1.id };
    const mk = (name: string, extra: Record<string, unknown> = {}) => ({
      ...base,
      childFullName: name,
      nameKey: name.toLowerCase(),
      stage: 'new' as const,
      ...extra,
    });
    await Lead.insertMany(Array.from({ length: 55 }, (_, i) => mk(`Bola ${i}`)));
    const early = await Lead.create(mk('Erta', { nextActionAt: new Date('2026-12-15T10:00:00Z') }));
    const late = await Lead.create(mk('Kech', { nextActionAt: new Date('2026-12-30T10:00:00Z') }));
    await Lead.create(mk('Rad1', { stage: 'lost', lostReason: 'Narx qimmat' }));
    await Lead.create(mk('Rad2', { stage: 'lost', lostReason: 'Narx qimmat' }));
    await Lead.create(mk('Rad3', { stage: 'lost', lostReason: 'Uzoq' }));
    await Lead.updateOne(
      { _id: early._id },
      {
        $set: {
          documents: [
            { key: 'photo_3x4', status: 'received' },
            { key: 'medical_086', status: 'pending' },
          ],
        },
      },
    );
    const task = (status: 'open' | 'done' | 'cancelled', dueAt: string) =>
      LeadTask.create({
        schoolId: school.id,
        leadId: early._id,
        dueAt: new Date(dueAt),
        assigneeId: a1.id,
        status,
      });
    await task('open', '2026-12-15T10:00:00Z');
    await task('done', '2026-12-10T10:00:00Z');
    await task('cancelled', '2026-12-10T10:00:00Z');

    const res = await call('get', '/leads/board', tok);
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.stages.map((s: { stage: string }) => s.stage)).toEqual([
      'new',
      'contacted',
      'visit',
      'assessment',
      'offer',
      'won',
      'lost',
    ]);
    const col = d.stages[0];
    expect(col.count).toBe(57);
    expect(col.cards).toHaveLength(50);
    expect(col.hasMore).toBe(true);
    expect(col.cards[0].id).toBe(String(early._id));
    expect(col.cards[1].id).toBe(String(late._id));
    expect(col.cards[2].nextActionAt).toBeNull();
    expect(col.cards[0].tasks).toEqual({ open: 1, total: 2 });
    expect(col.cards[0].documents).toEqual({ received: 1, total: 5 });
    expect(col.cards[0].phone).toMatch(/\*/);
    expect(d.stages[6].count).toBe(3);
    expect(d.lostReasons).toEqual([
      { reason: 'Narx qimmat', count: 2 },
      { reason: 'Uzoq', count: 1 },
    ]);
    expect(d.total).toBe(60);
    expect((await call('get', '/leads/board?q=erta', tok)).body.data.total).toBe(1);
  });
});

describe('Lidlar: overdue filtri', () => {
  it('faqat ochiq bosqichdagi, muddati o`tgan lidlar', async () => {
    clock.set(() => new Date('2026-12-14T07:00:00Z'));
    const a = await leadId({ childFullName: 'Birinchi Bola', phone: '+998931110001' });
    const b = await leadId({ childFullName: 'Ikkinchi Bola', phone: '+998931110002' });
    await call('post', `/leads/${a}/tasks`, tok, { dueAt: '2026-12-13T10:00:00Z' });
    await call('post', `/leads/${b}/tasks`, tok, { dueAt: '2026-12-20T10:00:00Z' });
    const r = await call('get', '/leads?overdue=true', tok);
    expect(r.body.data.map((l: { id: string }) => l.id)).toEqual([a]);
  });
});

describe('Sozlama leads, Class.capacity, ParentLink, purge', () => {
  it('standart qiymatlar; maktab admini enabled ni o`zgartira olmaydi, qolganini oladi', async () => {
    const get = await call('get', '/settings/leads', tok);
    expect(get.status).toBe(200);
    const s = get.body.data.effective;
    expect(s.enabled).toBe(true);
    expect(s.publicFormEnabled).toBe(false);
    expect(s.lostReasons).toHaveLength(8);
    expect(s.retentionDays).toBe(365);
    expect(s.firstContactSlaHours).toBe(24);
    expect(s.ownerScope).toBe('all');
    expect(s.documents).toHaveLength(5);
    expect(s.interviewCriteria.map((c: { title: string }) => c.title)).toEqual([
      'Nutq',
      'Mantiq',
      "O'qish",
      'Yozish',
      'Xulq',
    ]);

    const bad = await call('put', '/settings/leads', tok, {
      scope: 'school',
      values: { enabled: false },
    });
    expect(bad.status).toBe(403);
    const okRes = await call('put', '/settings/leads', tok, {
      scope: 'school',
      values: { lostReasons: ['A', 'B'], ownerScope: 'own' },
    });
    expect(okRes.status).toBe(200);
    const after = await call('get', '/settings/leads', tok);
    expect(after.body.data.effective.enabled).toBe(true);
    expect(after.body.data.effective.lostReasons).toEqual(['A', 'B']);
    const dup = await call('put', '/settings/leads', tok, {
      scope: 'school',
      values: { lostReasons: ['A', 'a'] },
    });
    expect(dup.status).toBe(400);
    const none = await call('put', '/settings/leads', tokNone, {
      scope: 'school',
      values: { ownerScope: 'all' },
    });
    expect(none.status).toBe(403);
  });

  it('Class.capacity: standart null; yaratish/tahrirlash; eski xatti-harakat saqlanadi', async () => {
    await makeUser({
      username: 'cadm',
      role: 'school_admin',
      schoolId: school.id,
      permissions: ['classes.manage'],
    });
    const t = (await login('cadm')).token;
    const y = (await makeYear(school.id, '2031-2032', false)).id;
    const c1 = await call('post', '/classes', t, { name: '1-A', grade: 1, academicYearId: y });
    expect(c1.status).toBe(201);
    expect(c1.body.data.capacity).toBeNull();
    const c2 = await call('post', '/classes', t, {
      name: '1-B',
      grade: 1,
      academicYearId: y,
      capacity: 25,
    });
    expect(c2.body.data.capacity).toBe(25);
    const up = await call('patch', `/classes/${c1.body.data.id}`, t, { capacity: 30 });
    expect(up.body.data.capacity).toBe(30);
    const clear = await call('patch', `/classes/${c1.body.data.id}`, t, { capacity: null });
    expect(clear.body.data.capacity).toBeNull();
    const keep = await call('patch', `/classes/${c2.body.data.id}`, t, { name: '1-V' });
    expect(keep.body.data.capacity).toBe(25);
    expect((await call('patch', `/classes/${c1.body.data.id}`, t, { capacity: 0 })).status).toBe(
      400,
    );
  });

  it('ParentLink.source ga `lead` qo`shildi', async () => {
    const doc = new ParentLink({
      parentId: a1._id,
      studentId: a1._id,
      schoolId: school.id,
      source: 'lead',
    });
    await expect(doc.validate()).resolves.toBeUndefined();
  });

  it('maktabni o`chirish ro`yxatida lid kolleksiyalari bor', () => {
    const keys = SCHOOL_PURGE_STEPS.map((s) => s.key);
    for (const k of ['leads', 'leadActivities', 'leadTasks']) expect(keys).toContain(k);
    const names = SCHOOL_PURGE_STEPS.filter((s) =>
      ['leads', 'leadActivities', 'leadTasks'].includes(s.key),
    ).map((s) => s.model.modelName);
    expect(names.sort()).toEqual(['Lead', 'LeadActivity', 'LeadTask']);
    expect(keys.indexOf('leadTasks')).toBeLessThan(keys.indexOf('leads'));
  });
});
