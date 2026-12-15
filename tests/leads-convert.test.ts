import { Types } from 'mongoose';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { Contract } from '../src/models/Contract';
import { ExamCandidate } from '../src/models/ExamCandidate';
import { Lead } from '../src/models/Lead';
import { LeadActivity } from '../src/models/LeadActivity';
import { LeadTask } from '../src/models/LeadTask';
import { Parent } from '../src/models/Parent';
import { ParentLink } from '../src/models/ParentLink';
import { Student } from '../src/models/Student';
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
} from './helpers';
import { enableFinance, useFinanceDb } from './helpers/finance';

// Imtihon moduli: yakunlangan natija qo'lda boshqariladi (hook yo'q, lid o'qilganda tekshiriladi)
const profile = vi.hoisted(() => ({ items: [] as Record<string, unknown>[] }));
vi.mock('../src/modules/exams/results/results.profile', () => ({
  profileExamResults: async () => ({
    items: profile.items,
    summary: { count: profile.items.length, averagePercent: null, passedCount: 0 },
  }),
}));

useFinanceDb();

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';
const call = (m: Method, url: string, token: string, body?: object) => {
  const r = request(app)[m](`/api/v1${url}`).set(bearer(token));
  return body ? r.send(body) : r;
};

const PHONE = '+998901234567';
const ALL = ['leads.view', 'leads.manage', 'leads.convert', 'finance.manage'];

let school: Awaited<ReturnType<typeof makeSchool>>;
let other: Awaited<ReturnType<typeof makeSchool>>;
let year: Awaited<ReturnType<typeof makeYear>>;
let clsA: Awaited<ReturnType<typeof makeClass>>;
let clsFull: Awaited<ReturnType<typeof makeClass>>;
let otherCls: Awaited<ReturnType<typeof makeClass>>;
let tok = '';
let tokNoFin = '';
let tokNoConvert = '';
let tokOther = '';
let rootId = '';

const body = (res: request.Response) => JSON.stringify(res.body);
const newLead = async (extra: Record<string, unknown> = {}, token = tok) => {
  const res = await call('post', '/leads', token, {
    childFullName: 'Ali Valiyev',
    phone: PHONE,
    contactName: 'Vali Valiyev',
    relation: 'father',
    source: 'call',
    targetGrade: 5,
    birthDate: '2015-03-04',
    targetAcademicYearId: year.id,
    ...extra,
  });
  expect(res.status, body(res)).toBe(201);
  return res.body.data.id as string;
};
const conv = (id: string, step: string, b: object = {}, token = tok) =>
  call('post', `/leads/${id}/convert/${step}`, token, b);
const toStudent = (id: string, extra: Record<string, unknown> = {}) =>
  conv(id, 'student', { classId: clsA.id, fullName: 'Ali Valiyev', ...extra });

beforeEach(async () => {
  clock.set(() => new Date('2026-08-20T10:00:00Z'));
  const root = await makeUser({ username: 'root', role: 'superadmin' });
  rootId = root.id;
  school = await makeSchool('a');
  other = await makeSchool('b');
  year = await makeYear(school.id);
  const oyear = await makeYear(other.id);
  clsA = await makeClass(school.id, year.id, '5-A');
  clsFull = await makeClass(school.id, year.id, '5-B', [], { capacity: 1 });
  otherCls = await makeClass(other.id, oyear.id, '5-A');
  for (const s of [school, other]) {
    await settingsStore.set('school', s.id, 'leads', { enabled: true }, root.id);
  }
  await settingsStore.set('school', school.id, 'exams', { enabled: true }, root.id);
  await enableFinance(school.id);
  const adm = (username: string, schoolId: string, permissions: string[]) =>
    makeUser({ username, role: 'school_admin', schoolId, permissions });
  await adm('c1', school.id, ALL);
  await adm('c2', school.id, ['leads.view', 'leads.manage', 'leads.convert']);
  await adm('c3', school.id, ['leads.view', 'leads.manage']);
  await adm('co', other.id, ALL);
  tok = (await login('c1')).token;
  tokNoFin = (await login('c2')).token;
  tokNoConvert = (await login('c3')).token;
  tokOther = (await login('co')).token;
  profile.items = [];
});

describe('Konversiya: preview', () => {
  it('takrorlar, sinflar/sig`im, majburiy hujjatlar, ota-ona va holat', async () => {
    await makeStudent(school.id, clsA.id, 'Ali Valiyev', { birthDate: new Date('2015-03-04') });
    await makeStudent(school.id, clsFull.id, 'Boshqa Bola'); // sig'im 1/1
    await Parent.create({ phone: PHONE, fullName: 'Vali Mavjud' });
    const id = await newLead();
    const res = await call('get', `/leads/${id}/convert/preview`, tok);
    expect(res.status, body(res)).toBe(200);
    const d = res.body.data;
    expect(d.duplicates).toHaveLength(1);
    expect(d.duplicates[0]).toMatchObject({ fullName: 'Ali Valiyev', className: '5-A' });
    const full = d.classes.find((c: { name: string }) => c.name === '5-B');
    expect(full).toMatchObject({ capacity: 1, count: 1, full: true });
    expect(d.classes.find((c: { name: string }) => c.name === '5-A')).toMatchObject({
      capacity: null,
      full: false,
    });
    expect(d.missingDocuments.map((m: { key: string }) => m.key).sort()).toEqual([
      'birth_certificate',
      'medical_086',
    ]);
    expect(d.parent).toMatchObject({ exists: true, fullName: 'Vali Mavjud' });
    expect(d.state).toMatchObject({ student: null, parent: null, contract: null, finished: false });
    expect(d.financeEnabled).toBe(true);

    // hujjat olingach majburiy ro'yxatdan chiqadi
    await call('patch', `/leads/${id}/documents/birth_certificate`, tok, { status: 'received' });
    const again = await call('get', `/leads/${id}/convert/preview`, tok);
    expect(again.body.data.missingDocuments.map((m: { key: string }) => m.key)).toEqual([
      'medical_086',
    ]);
  });

  it('leads.convert siz 403; boshqa maktab lidi 404', async () => {
    const id = await newLead();
    expect((await call('get', `/leads/${id}/convert/preview`, tokNoConvert)).status).toBe(403);
    for (const step of ['student', 'parent', 'contract', 'finish']) {
      expect((await conv(id, step, {}, tokNoConvert)).status, step).toBe(403);
    }
    expect((await call('get', `/leads/${id}/convert/preview`, tokOther)).status).toBe(404);
    expect((await toStudentOther(id)).status).toBe(404);
  });
});
const toStudentOther = (id: string) =>
  conv(id, 'student', { classId: otherCls.id, fullName: 'Ali Valiyev' }, tokOther);

describe('Konversiya: o`quvchi qadami', () => {
  it('ikki marta chaqirilsa bitta o`quvchi (idempotent), lidga darhol yoziladi', async () => {
    const id = await newLead();
    const r1 = await toStudent(id);
    expect(r1.status, body(r1)).toBe(200);
    expect(r1.body.data.created).toBe(true);
    const sid = r1.body.data.state.student.id as string;
    expect(r1.body.data.state.student).toMatchObject({ fullName: 'Ali Valiyev', className: '5-A' });
    expect((await Lead.findById(id))!.studentId?.toString()).toBe(sid);

    const r2 = await toStudent(id);
    expect(r2.status).toBe(200);
    expect(r2.body.data.created).toBe(false);
    expect(r2.body.data.state.student.id).toBe(sid);
    expect(await Student.countDocuments({ schoolId: school.id, fullName: 'Ali Valiyev' })).toBe(1);
    const st = await Student.findById(sid);
    expect(st!.parentPhone).toBe(PHONE);
    expect(st!.birthDate!.toISOString().slice(0, 10)).toBe('2015-03-04');
  });

  it('band lid (lock) 409; parallel ikki so`rovda bitta o`quvchi', async () => {
    const id = await newLead();
    await Lead.updateOne({ _id: id }, { $set: { convertLock: new Date() } });
    const busy = await toStudent(id);
    expect(busy.status, body(busy)).toBe(409);
    expect(await Student.countDocuments({ schoolId: school.id })).toBe(0);
    // eski (muddati o'tgan) lock o'tkazib yuboriladi
    // lock muddati clock (2026-08-20 10:00) bilan taqqoslanadi
    await Lead.updateOne({ _id: id }, { $set: { convertLock: new Date('2026-08-20T09:00:00Z') } });
    expect((await toStudent(id)).status).toBe(200);

    const id2 = await newLead({ phone: '+998931112233', childFullName: 'Vali Karimov' });
    const [a, b] = await Promise.all([
      toStudent(id2, { fullName: 'Vali Karimov' }),
      toStudent(id2, { fullName: 'Vali Karimov' }),
    ]);
    const codes = [a.status, b.status].sort();
    expect(codes[0]).toBe(200);
    expect([200, 409]).toContain(codes[1]);
    expect(await Student.countDocuments({ schoolId: school.id, fullName: 'Vali Karimov' })).toBe(1);
  });

  it('sinf to`la: 409 classFull (capacity, count); allowOverCapacity bilan ruxsat + audit/faoliyat', async () => {
    await makeStudent(school.id, clsFull.id, 'Mavjud Bola');
    const id = await newLead();
    const full = await conv(id, 'student', { classId: clsFull.id, fullName: 'Ali Valiyev' });
    expect(full.status).toBe(409);
    expect(full.body.error.data).toMatchObject({ code: 'classFull', capacity: 1, count: 1 });
    expect(await Student.countDocuments({ schoolId: school.id, fullName: 'Ali Valiyev' })).toBe(0);
    expect((await Lead.findById(id))!.studentId).toBeNull();

    const ok = await conv(id, 'student', {
      classId: clsFull.id,
      fullName: 'Ali Valiyev',
      allowOverCapacity: true,
    });
    expect(ok.status, body(ok)).toBe(200);
    expect(ok.body.data.overCapacity).toBe(true);
    const audit = await AuditLog.findOne({ action: 'lead.convert.student', entityId: id });
    expect(audit!.after).toMatchObject({ overCapacity: true, capacity: 1, count: 1 });
    const act = await LeadActivity.findOne({ leadId: id, text: /sig'imdan oshirildi/ });
    expect(act).toBeTruthy();
    // faol bo'lmagan o'quvchi sig'imga kirmaydi
    await Student.updateOne({ fullName: 'Mavjud Bola' }, { $set: { status: 'graduated' } });
    const id2 = await newLead({ phone: '+998931112233', childFullName: 'Yangi Bola' });
    await Student.updateOne({ fullName: 'Ali Valiyev' }, { $set: { status: 'graduated' } });
    const r = await conv(id2, 'student', { classId: clsFull.id, fullName: 'Yangi Bola' });
    expect(r.status, body(r)).toBe(200);
  });

  it('takror o`quvchi 409; mavjud o`quvchiga bog`lash; boshqa lidga bog`langan o`quvchi 409', async () => {
    const ex = await makeStudent(school.id, clsA.id, 'Ali Valiyev', {
      birthDate: new Date('2015-03-04'),
    });
    const id = await newLead();
    const dup = await toStudent(id);
    expect(dup.status, body(dup)).toBe(409);
    expect(await Student.countDocuments({ schoolId: school.id })).toBe(1);

    const link = await conv(id, 'student', { linkExistingStudentId: ex.id });
    expect(link.status, body(link)).toBe(200);
    expect(link.body.data.created).toBe(false);
    expect(link.body.data.state.student.id).toBe(ex.id);
    expect(await Student.countDocuments({ schoolId: school.id })).toBe(1);

    const id2 = await newLead({ phone: '+998931112233', childFullName: 'Ali Valiyev 2' });
    const again = await conv(id2, 'student', { linkExistingStudentId: ex.id });
    expect(again.status).toBe(409);
  });

  it('maktablararo ID lar 404 (sinf, o`quvchi); yopiq lid 409', async () => {
    const id = await newLead();
    const c = await conv(id, 'student', { classId: otherCls.id, fullName: 'Ali Valiyev' });
    expect(c.status).toBe(404);
    const foreign = await makeStudent(other.id, otherCls.id, 'Begona Bola');
    const l = await conv(id, 'student', { linkExistingStudentId: foreign.id });
    expect(l.status).toBe(404);
    expect((await conv(id, 'student', { fullName: 'Ali Valiyev' })).status).toBe(400); // classId yo'q
    expect((await Lead.findById(id))!.studentId).toBeNull();

    await call('patch', `/leads/${id}/stage`, tok, {
      stage: 'lost',
      expectedStage: 'new',
      lostReason: 'Uzoq',
    });
    expect((await toStudent(id)).status).toBe(409);
  });
});

describe('Konversiya: ota-ona qadami', () => {
  it('yangi Parent parolsiz yaratiladi, ParentLink source=lead; ikki marta idempotent', async () => {
    const id = await newLead();
    expect((await conv(id, 'parent', { relation: 'father' })).status).toBe(409); // o'quvchi yo'q
    await toStudent(id);
    const r1 = await conv(id, 'parent', { relation: 'father', isPayer: true });
    expect(r1.status, body(r1)).toBe(200);
    expect(r1.body.data.created).toBe(true);
    const p = await Parent.findOne({ phone: PHONE });
    expect(p!.fullName).toBe('Vali Valiyev');
    expect(p!.activatedAt ?? null).toBeNull();
    const link = await ParentLink.findOne({ parentId: p!._id });
    expect(link).toMatchObject({ source: 'lead', relation: 'father', isPayer: true, status: 'active' });
    const lead = await Lead.findById(id);
    expect(String(lead!.parentId)).toBe(String(p!._id));
    expect(String(lead!.parentLinkId)).toBe(String(link!._id));

    const r2 = await conv(id, 'parent', { relation: 'father' });
    expect(r2.status).toBe(200);
    expect(r2.body.data.created).toBe(false);
    expect(await Parent.countDocuments({ phone: PHONE })).toBe(1);
    expect(await ParentLink.countDocuments({})).toBe(1);
  });

  it('mavjud Parent (telefon bo`yicha) qayta yaratilmaydi; allaqachon bog`langan holat xato emas', async () => {
    const existing = await Parent.create({ phone: PHONE, fullName: 'Eski Ism' });
    const id = await newLead({ contactName: '' });
    const s = await toStudent(id);
    const sid = s.body.data.state.student.id as string;
    // ota-ona allaqachon admin orqali bog'langan (lead.parentLinkId hali yo'q)
    await ParentLink.create({
      parentId: existing._id,
      studentId: sid,
      schoolId: school.id,
      relation: 'mother',
      status: 'active',
      source: 'admin',
    });
    const r = await conv(id, 'parent', { relation: 'father' }); // contactName yo'q, lekin Parent bor
    expect(r.status, body(r)).toBe(200);
    expect(r.body.data.created).toBe(false);
    expect(await Parent.countDocuments({ phone: PHONE })).toBe(1);
    expect((await Parent.findById(existing._id))!.fullName).toBe('Eski Ism');
    const links = await ParentLink.find({ studentId: sid });
    expect(links).toHaveLength(1);
    expect(links[0]!.source).toBe('admin');
    expect(String((await Lead.findById(id))!.parentLinkId)).toBe(String(links[0]!._id));
  });

  it('yangi ota-onada ism yo`q bo`lsa 400', async () => {
    const id = await newLead({ contactName: '' });
    await toStudent(id);
    expect((await conv(id, 'parent', { relation: 'father' })).status).toBe(400);
    expect(await Parent.countDocuments({})).toBe(0);
    expect((await conv(id, 'parent', { relation: 'father', fullName: 'Vali Aka' })).status).toBe(200);
  });
});

describe('Konversiya: shartnoma qadami', () => {
  const contract = (id: string, token = tok, extra: Record<string, unknown> = {}) =>
    conv(id, 'contract', { monthlyAmount: 1_000_000, startDate: '2026-09-01', ...extra }, token);

  it('finance.manage siz 403; moliya o`chiq 403; o`quvchisiz 409', async () => {
    const id = await newLead();
    expect((await contract(id)).status).toBe(409); // o'quvchi yo'q
    await toStudent(id);
    expect((await contract(id, tokNoFin)).status).toBe(403);
    await settingsStore.set('school', school.id, 'finance', { enabled: false }, rootId);
    const off = await contract(id);
    expect(off.status, body(off)).toBe(403);
    expect(await Contract.countDocuments({})).toBe(0);
  });

  it('qoralama yaratadi; ikkinchi chaqiruv yangisini yaratmaydi', async () => {
    const id = await newLead();
    await toStudent(id);
    const r1 = await contract(id);
    expect(r1.status, body(r1)).toBe(200);
    expect(r1.body.data.created).toBe(true);
    expect(r1.body.data.contract).toMatchObject({ status: 'draft', monthlyAmount: 1_000_000 });
    const cid = r1.body.data.contract.id as string;
    expect(String((await Lead.findById(id))!.contractId)).toBe(cid);
    const c = await Contract.findById(cid);
    expect(String(c!.academicYearId)).toBe(year.id);

    const r2 = await contract(id);
    expect(r2.status).toBe(200);
    expect(r2.body.data.created).toBe(false);
    expect(r2.body.data.state.contract.id).toBe(cid);
    expect(await Contract.countDocuments({})).toBe(1);
  });

  it('boshqa maktab tarifi 404', async () => {
    const id = await newLead();
    await toStudent(id);
    const r = await contract(id, tok, { feePlanId: 'a'.repeat(24), monthlyAmount: undefined });
    expect(r.status).toBe(404);
    expect(await Contract.countDocuments({})).toBe(0);
  });
});

describe('Konversiya: yakun', () => {
  it('o`quvchisiz 409; yakunda won, vazifalar bekor; takror chaqiruv idempotent', async () => {
    const id = await newLead();
    expect((await conv(id, 'finish')).status).toBe(409);
    await call('post', `/leads/${id}/tasks`, tok, { dueAt: '2026-08-25T10:00:00Z' });
    await toStudent(id);
    const r1 = await conv(id, 'finish');
    expect(r1.status, body(r1)).toBe(200);
    expect(r1.body.data.created).toBe(true);
    expect(r1.body.data.lead).toMatchObject({ stage: 'won' });
    expect(r1.body.data.state.finished).toBe(true);
    const lead = await Lead.findById(id);
    expect(lead!.convertedAt).toBeTruthy();
    expect(lead!.nextActionAt).toBeNull();
    expect(await LeadTask.countDocuments({ leadId: id, status: 'open' })).toBe(0);
    expect(await LeadTask.countDocuments({ leadId: id, status: 'cancelled' })).toBe(1);
    expect(await AuditLog.countDocuments({ action: 'lead.convert.finish', entityId: id })).toBe(1);
    const stageActs = await LeadActivity.countDocuments({ leadId: id, toStage: 'won' });
    expect(stageActs).toBe(1);

    const r2 = await conv(id, 'finish');
    expect(r2.status).toBe(200);
    expect(r2.body.data.created).toBe(false);
    expect(await LeadActivity.countDocuments({ leadId: id, toStage: 'won' })).toBe(1);
    // won lidga student qadami qayta chaqirilsa mavjud natija
    const again = await toStudent(id);
    expect(again.status).toBe(200);
    expect(again.body.data.created).toBe(false);
  });
});

describe('Imtihon nomzodi va natija nusxasi', () => {
  const result = (extra: Record<string, unknown> = {}) => ({
    sessionId: 's1',
    title: 'Kirish',
    heldAt: new Date('2026-08-10T10:00:00Z'),
    closedAt: new Date('2026-08-10T12:00:00Z'),
    earned: 40,
    max: 50,
    percent: 80,
    passed: true,
    essayPending: 0,
    ...extra,
  });

  it('imtihon moduli o`chiq maktabda 403 tushunarli xabar bilan', async () => {
    const id = await newLead();
    const root = await makeUser({ username: 'root2', role: 'superadmin' });
    await settingsStore.set('school', school.id, 'exams', { enabled: false }, root.id);
    const r = await call('post', `/leads/${id}/exam-candidate`, tok, {});
    expect(r.status).toBe(403);
    expect(r.body.error.message).toMatch(/Imtihon moduli/);
  });

  it('lid ma`lumotidan nomzod yaratadi (ikki marta bitta), mavjud nomzodga bog`laydi, maktablararo 404', async () => {
    const id = await newLead();
    const r1 = await call('post', `/leads/${id}/exam-candidate`, tok, {});
    expect(r1.status, body(r1)).toBe(200);
    expect(r1.body.data.created).toBe(true);
    const cands = await ExamCandidate.find({ schoolId: school.id });
    expect(cands).toHaveLength(1);
    expect(cands[0]).toMatchObject({ fullName: 'Ali Valiyev', parentPhone: PHONE, targetGrade: 5 });
    expect(r1.body.data.lead.examCandidateId).toBe(String(cands[0]!._id));
    const r2 = await call('post', `/leads/${id}/exam-candidate`, tok, {});
    expect(r2.status).toBe(200);
    expect(r2.body.data.created).toBe(false);
    expect(await ExamCandidate.countDocuments({ schoolId: school.id })).toBe(1);
    // boshqa nomzod bilan qayta bog'lab bo'lmaydi
    const spare = await ExamCandidate.create({
      schoolId: school.id,
      fullName: 'Zaxira',
      createdBy: new Types.ObjectId(),
    });
    expect((await call('post', `/leads/${id}/exam-candidate`, tok, { candidateId: spare.id })).status).toBe(409);

    const id2 = await newLead({ phone: '+998931112233', childFullName: 'Boshqa Bola' });
    const linked = await call('post', `/leads/${id2}/exam-candidate`, tok, { candidateId: spare.id });
    expect(linked.status, body(linked)).toBe(200);
    expect(linked.body.data.created).toBe(false);
    expect(linked.body.data.lead.examCandidateId).toBe(spare.id);
    // shu nomzodni uchinchi lidga berib bo'lmaydi
    const id3 = await newLead({ phone: '+998932223344', childFullName: 'Uchinchi Bola' });
    expect((await call('post', `/leads/${id3}/exam-candidate`, tok, { candidateId: spare.id })).status).toBe(409);
    // boshqa maktab nomzodi
    const foreign = await ExamCandidate.create({
      schoolId: other.id,
      fullName: 'Begona',
      createdBy: new Types.ObjectId(),
    });
    expect((await call('post', `/leads/${id3}/exam-candidate`, tok, { candidateId: foreign.id })).status).toBe(404);
  });

  it('natija birinchi marta: assessment nusxasi + faoliyat + avtomatik bosqich; takror yozilmaydi', async () => {
    const id = await newLead();
    await call('post', `/leads/${id}/exam-candidate`, tok, {});
    // natija yo'q — hech narsa o'zgarmaydi
    let g = await call('get', `/leads/${id}`, tok);
    expect(g.body.data.assessment).toBeNull();
    expect(g.body.data.stage).toBe('new');
    // insho tekshirilmagan natija hali yakuniy emas
    profile.items = [result({ essayPending: 2 })];
    g = await call('get', `/leads/${id}`, tok);
    expect(g.body.data.assessment).toBeNull();

    profile.items = [result()];
    g = await call('get', `/leads/${id}`, tok);
    expect(g.body.data.assessment).toMatchObject({ score: 40, maxScore: 50, passed: true });
    expect(g.body.data.stage).toBe('assessment');
    const acts = await LeadActivity.find({ leadId: id }).sort({ at: 1 });
    expect(acts.filter((a) => a.type === 'assessment')).toHaveLength(1);
    const stageAct = acts.find((a) => a.type === 'stage');
    expect(stageAct).toMatchObject({ fromStage: 'new', toStage: 'assessment', by: null });

    // yangi natija kelsa ham nusxa o'zgarmaydi va faoliyat ko'paymaydi
    profile.items = [result({ earned: 10, percent: 20, passed: false })];
    g = await call('get', `/leads/${id}`, tok);
    expect(g.body.data.assessment.score).toBe(40);
    expect(await LeadActivity.countDocuments({ leadId: id, type: 'assessment' })).toBe(1);
  });

  it('visit/contacted dan o`tadi; offer/won/lost bosqichiga tegilmaydi (nusxa baribir yoziladi); preview ham tekshiradi', async () => {
    profile.items = [result()];
    const a = await newLead({ phone: '+998931112233', childFullName: 'A Bola' });
    await Lead.updateOne({ _id: a }, { $set: { stage: 'visit' } });
    const b = await newLead({ phone: '+998932223344', childFullName: 'B Bola' });
    await Lead.updateOne({ _id: b }, { $set: { stage: 'offer' } });
    const c = await newLead({ phone: '+998933334455', childFullName: 'C Bola' });
    await Lead.updateOne({ _id: c }, { $set: { stage: 'lost', lostReason: 'Uzoq' } });
    for (const lid of [a, b, c]) {
      const cand = await ExamCandidate.create({
        schoolId: school.id,
        fullName: `N ${lid}`,
        createdBy: new Types.ObjectId(),
      });
      await Lead.updateOne({ _id: lid }, { $set: { examCandidateId: cand._id } });
    }
    expect((await call('get', `/leads/${a}`, tok)).body.data.stage).toBe('assessment');
    // offer: preview orqali tekshiriladi
    const pv = await call('get', `/leads/${b}/convert/preview`, tok);
    expect(pv.body.data.lead.assessment).toMatchObject({ score: 40 });
    expect(pv.body.data.lead.stage).toBe('offer');
    expect((await call('get', `/leads/${c}`, tok)).body.data.stage).toBe('lost');
    expect((await call('get', `/leads/${c}`, tok)).body.data.assessment).toMatchObject({ score: 40 });
    expect(await LeadActivity.countDocuments({ leadId: b, type: 'stage' })).toBe(0);
  });
});

describe('Hujjatlar, suhbat, kutish ro`yxati', () => {
  it('hujjat holati; noto`g`ri kalit 400; board/list sonlari', async () => {
    const id = await newLead();
    const bad = await call('patch', `/leads/${id}/documents/nope`, tok, { status: 'received' });
    expect(bad.status).toBe(400);
    expect((await call('patch', `/leads/${id}/documents/photo_3x4`, tok, { status: 'zzz' })).status).toBe(400);
    expect((await call('patch', `/leads/${id}/documents/photo_3x4`, tok, { status: 'received' })).status).toBe(200);
    await call('patch', `/leads/${id}/documents/medical_086`, tok, { status: 'received' });
    const g = await call('patch', `/leads/${id}/documents/medical_086`, tok, { status: 'not_needed' });
    expect(g.status).toBe(200);
    expect(g.body.data.documents).toHaveLength(2);
    expect(g.body.data.documents.find((d: { key: string }) => d.key === 'medical_086').status).toBe(
      'not_needed',
    );
    // 5 ta hujjatdan 1 tasi "kerak emas" -> jami 4, olingan 1
    const board = await call('get', '/leads/board', tok);
    const card = board.body.data.stages
      .flatMap((s: { cards: { id: string }[] }) => s.cards)
      .find((c: { id: string }) => c.id === id);
    expect(card.documents).toEqual({ received: 1, total: 4 });
    const list = await call('get', '/leads', tok);
    expect(list.body.data[0].documents).toEqual({ received: 1, total: 4 });
    expect((await call('patch', `/leads/${id}/documents/photo_3x4`, tokNoConvert, { status: 'pending' })).status).toBe(200);
    expect((await call('patch', `/leads/${id}/documents/photo_3x4`, tokOther, { status: 'pending' })).status).toBe(404);
  });

  it('suhbat: mezonlar sozlamadan, total hisoblanadi, noto`g`ri kalit/qiymat 400', async () => {
    const id = await newLead();
    const put = (b: object, t = tok) => call('put', `/leads/${id}/interview`, t, b);
    expect((await put({ scores: [{ key: 'nope', value: 3 }], comment: '' })).status).toBe(400);
    expect((await put({ scores: [{ key: 'speech', value: 6 }], comment: '' })).status).toBe(400);
    expect((await put({ scores: [{ key: 'speech', value: 0 }], comment: '' })).status).toBe(400);
    expect(
      (await put({ scores: [{ key: 'speech', value: 3 }, { key: 'speech', value: 4 }], comment: '' })).status,
    ).toBe(400);
    expect((await put({ scores: [], comment: '' })).status).toBe(400);
    const ok = await put({
      scores: [
        { key: 'speech', value: 4 },
        { key: 'logic', value: 5 },
      ],
      comment: 'Yaxshi',
    });
    expect(ok.status, body(ok)).toBe(200);
    expect(ok.body.data.interview).toMatchObject({ total: 9, comment: 'Yaxshi' });
    expect(ok.body.data.interview.scores).toHaveLength(2);
    expect((await put({ scores: [{ key: 'speech', value: 3 }], comment: '' }, tokOther)).status).toBe(404);
  });

  it('kutish ro`yxati: navbat o`rni addedAt bo`yicha; belgi kartada; DELETE', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push(await newLead({ phone: `+99893000000${i}`, childFullName: `Navbat ${i} Bola` }));
    }
    const put = (id: string, b: object = { grade: 5, academicYearId: year.id }) =>
      call('put', `/leads/${id}/waitlist`, tok, b);
    clock.set(() => new Date('2026-08-21T10:00:00Z'));
    expect((await put(ids[1]!)).body.data.waitlist.position).toBe(1);
    clock.set(() => new Date('2026-08-22T10:00:00Z'));
    expect((await put(ids[0]!)).body.data.waitlist.position).toBe(2);
    clock.set(() => new Date('2026-08-23T10:00:00Z'));
    const third = await put(ids[2]!);
    expect(third.body.data.waitlist.position).toBe(3);
    // boshqa sinf alohida navbat
    const other6 = await put(await newLead({ phone: '+998935555555', childFullName: 'Olti Bola' }), {
      grade: 6,
      academicYearId: year.id,
    });
    expect(other6.body.data.waitlist.position).toBe(1);
    // qayta bosish o'rinni saqlaydi
    expect((await put(ids[1]!)).body.data.waitlist.position).toBe(1);
    const g = await call('get', `/leads/${ids[0]}`, tok);
    expect(g.body.data.waitlisted).toBe(true);
    expect(g.body.data.waitlist.position).toBe(2);
    const list = await call('get', '/leads', tok);
    expect(list.body.data.filter((l: { waitlisted: boolean }) => l.waitlisted)).toHaveLength(4);

    const del = await call('delete', `/leads/${ids[1]}/waitlist`, tok);
    expect(del.status).toBe(200);
    expect(del.body.data.waitlist).toBeNull();
    expect((await call('get', `/leads/${ids[0]}`, tok)).body.data.waitlist.position).toBe(1);
    expect((await call('delete', `/leads/${ids[1]}/waitlist`, tok)).status).toBe(200); // idempotent

    expect((await put(ids[0]!, { grade: 5, academicYearId: 'a'.repeat(24) })).status).toBe(400);
    expect((await put(ids[0]!, { grade: 12, academicYearId: year.id })).status).toBe(400);
    const oy = (await makeYear(other.id, '2030-2031', false)).id;
    expect((await put(ids[0]!, { grade: 5, academicYearId: oy })).status).toBe(400); // boshqa maktab yili
    expect((await call('put', `/leads/${ids[0]}/waitlist`, tokOther, { grade: 5, academicYearId: oy })).status).toBe(404);
  });
});
