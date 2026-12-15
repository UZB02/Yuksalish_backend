import { Types } from 'mongoose';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { AdmissionEvent } from '../src/models/AdmissionEvent';
import { AdmissionEventRegistration } from '../src/models/AdmissionEventRegistration';
import { AuditLog } from '../src/models/AuditLog';
import { ExamCandidate } from '../src/models/ExamCandidate';
import { ExamSession } from '../src/models/ExamSession';
import { Lead } from '../src/models/Lead';
import { LeadActivity } from '../src/models/LeadActivity';
import { LeadTask } from '../src/models/LeadTask';
import { SCHOOL_PURGE_STEPS } from '../src/modules/schools/schoolPurge';
import { settingsStore } from '../src/modules/settings/settings.store';
import { clock } from '../src/utils/clock';
import { app, bearer, login, makeSchool, makeUser, makeYear, useTestDb } from './helpers';

useTestDb();

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';
const call = (m: Method, url: string, token: string, body?: object) => {
  const r = request(app)[m](`/api/v1${url}`).set(bearer(token));
  return body ? r.send(body) : r;
};
const body = (res: request.Response) => JSON.stringify(res.body);

const NOW = '2026-12-15T05:00:00Z'; // 10:00 Toshkent
const DAY = '2026-12-24';
const at = (hhmm: string) => `${DAY}T${hhmm}:00+05:00`;

let school: Awaited<ReturnType<typeof makeSchool>>;
let other: Awaited<ReturnType<typeof makeSchool>>;
let year: Awaited<ReturnType<typeof makeYear>>;
let rootId = '';
let adminId = '';
let tok = '';
let tokView = '';
let tokOther = '';
let phoneSeq = 0;

const newLead = async (extra: Record<string, unknown> = {}, token = tok) => {
  const n = ++phoneSeq;
  const res = await call('post', '/leads', token, {
    childFullName: `Bola Nomi${n}`,
    phone: `+99890123${String(1000 + n)}`,
    contactName: 'Ota-ona',
    relation: 'father',
    source: 'call',
    targetGrade: 5,
    force: true,
    ...extra,
  });
  expect(res.status, body(res)).toBe(201);
  return res.body.data.id as string;
};
const newEvent = async (extra: Record<string, unknown> = {}, token = tok) => {
  const res = await call('post', '/admission-events', token, {
    type: 'open_day',
    title: 'Ochiq eshiklar kuni',
    startsAt: at('10:00'),
    place: 'Katta zal',
    ...extra,
  });
  expect(res.status, body(res)).toBe(201);
  return res.body.data as { id: string; slots: { at: string }[]; registeredCount: number };
};
const reg = (eventId: string, leadIds: string[], extra: Record<string, unknown> = {}, token = tok) =>
  call('post', `/admission-events/${eventId}/registrations`, token, { leadIds, ...extra });
type RegItem = {
  id: string;
  leadId: string;
  status: string;
  taskId: string | null;
  slotAt: string | null;
  lead: Record<string, unknown>;
};
const regs = async (eventId: string, token = tok) =>
  (await call('get', `/admission-events/${eventId}/registrations`, token)).body.data
    .items as RegItem[];
const setStatus = (eventId: string, regId: string, status: string, token = tok) =>
  call('patch', `/admission-events/${eventId}/registrations/${regId}`, token, { status });
const getEvent = async (id: string) =>
  (await call('get', `/admission-events/${id}`, tok)).body.data as {
    registeredCount: number;
    status: string;
    slots: { at: string; capacity: number; registeredCount: number }[];
    attendedCount: number;
    noShowCount: number;
    examSessionId: string | null;
  };
const mkSession = (extra: Record<string, unknown> = {}, schoolId = school.id) =>
  ExamSession.create({
    schoolId,
    title: 'Kirish imtihoni',
    type: 'admission',
    academicYearId: year.id,
    scheduledStart: new Date('2027-01-10T05:00:00Z'),
    durationMin: 60,
    pinSalt: 'salt',
    createdBy: rootId,
    status: 'draft',
    ...extra,
  });

beforeEach(async () => {
  clock.set(() => new Date(NOW));
  phoneSeq = 0;
  const root = await makeUser({ username: 'root', role: 'superadmin' });
  rootId = root.id;
  school = await makeSchool('a');
  other = await makeSchool('b');
  year = await makeYear(school.id);
  await makeYear(other.id);
  for (const s of [school, other]) {
    await settingsStore.set('school', s.id, 'leads', { enabled: true }, root.id);
    await settingsStore.set('school', s.id, 'exams', { enabled: true }, root.id);
  }
  const adm = await makeUser({
    username: 'e1',
    role: 'school_admin',
    schoolId: school.id,
    permissions: ['leads.view', 'leads.manage'],
  });
  adminId = adm.id;
  await makeUser({
    username: 'e2',
    role: 'school_admin',
    schoolId: school.id,
    permissions: ['leads.view'],
  });
  await makeUser({
    username: 'eo',
    role: 'school_admin',
    schoolId: other.id,
    permissions: ['leads.view', 'leads.manage'],
  });
  tok = (await login('e1')).token;
  tokView = (await login('e2')).token;
  tokOther = (await login('eo')).token;
});

describe('Tadbirlar: CRUD va ruxsat', () => {
  it('yaratish, ro`yxat filtri, tahrir; ruxsat va maktab chegarasi', async () => {
    const ev = await newEvent({ capacity: 50, targetGrades: [5, 1, 5] });
    const test = await newEvent({
      type: 'test_day',
      title: 'Test kuni',
      startsAt: at('09:00'),
      slots: [
        { at: at('09:00'), capacity: 5 },
        { at: at('11:00'), capacity: 5 },
      ],
    });
    expect(test.slots).toHaveLength(2);

    const list = await call(
      'get',
      '/admission-events?type=test_day&from=2026-12-24&to=2026-12-24',
      tokView,
    );
    expect(list.status, body(list)).toBe(200);
    expect(list.body.data.items.map((e: { id: string }) => e.id)).toEqual([test.id]);
    expect((await call('get', '/admission-events?status=cancelled', tok)).body.data.items).toHaveLength(0);
    expect((await call('get', '/admission-events?from=2026-12-25', tok)).body.data.items).toHaveLength(0);

    const p = await call('patch', `/admission-events/${ev.id}`, tok, { title: 'Yangi nom', capacity: 80 });
    expect(p.status, body(p)).toBe(200);
    expect(p.body.data).toMatchObject({ title: 'Yangi nom', capacity: 80, targetGrades: [1, 5] });

    expect(
      (await call('post', '/admission-events', tokView, { type: 'open_day', title: 'XX', startsAt: at('10:00') })).status,
    ).toBe(403);
    expect((await call('patch', `/admission-events/${ev.id}`, tokView, { title: 'YY' })).status).toBe(403);
    const bad = (extra: object) =>
      call('post', '/admission-events', tok, { type: 'open_day', title: 'XX', startsAt: at('10:00'), ...extra });
    expect((await bad({ slots: [{ at: at('10:00'), capacity: 3 }] })).status).toBe(400);
    expect(
      (await bad({ type: 'test_day', slots: [{ at: at('10:00'), capacity: 3 }, { at: at('10:00'), capacity: 3 }] })).status,
    ).toBe(400);
    expect((await bad({ endsAt: at('09:00') })).status).toBe(400);

    expect((await call('get', `/admission-events/${ev.id}`, tokOther)).status).toBe(404);
    expect((await call('patch', `/admission-events/${ev.id}`, tokOther, { title: 'Hack' })).status).toBe(404);
    expect((await call('post', `/admission-events/${ev.id}/cancel`, tokOther)).status).toBe(404);
    expect((await call('get', '/admission-events', tokOther)).body.data.items).toHaveLength(0);
    expect((await call('get', '/admission-events/not-an-id', tok)).status).toBe(400);
  });

  it('sig`im yozilganlardan kam bo`lmaydi; yozilgan slotni olib tashlab bo`lmaydi', async () => {
    const ev = await newEvent({
      type: 'trial_lesson',
      title: 'Sinov',
      capacity: 4,
      slots: [
        { at: at('10:00'), capacity: 2 },
        { at: at('12:00'), capacity: 2 },
      ],
    });
    const l1 = await newLead();
    const l2 = await newLead();
    expect((await reg(ev.id, [l1, l2], { slotAt: at('10:00') })).status).toBe(201);
    expect((await call('patch', `/admission-events/${ev.id}`, tok, { capacity: 1 })).status).toBe(409);
    const slotLow = await call('patch', `/admission-events/${ev.id}`, tok, {
      slots: [{ at: at('10:00'), capacity: 1 }, { at: at('12:00'), capacity: 2 }],
    });
    expect(slotLow.status).toBe(409);
    const drop = await call('patch', `/admission-events/${ev.id}`, tok, {
      slots: [{ at: at('12:00'), capacity: 2 }],
    });
    expect(drop.status).toBe(409);
    const ok = await call('patch', `/admission-events/${ev.id}`, tok, {
      slots: [
        { at: at('10:00'), capacity: 3 },
        { at: at('12:00'), capacity: 2 },
        { at: at('14:00'), capacity: 2 },
      ],
    });
    expect(ok.status, body(ok)).toBe(200);
    expect(ok.body.data.slots.map((s: { registeredCount: number }) => s.registeredCount)).toEqual([2, 0, 0]);
  });
});

describe('Yozilish, vazifa va sig`im', () => {
  it('yozish vazifa yaratadi (tur, muddat, mas`ul), faoliyat, lid events[], takror e`tiborsiz', async () => {
    const owner = await makeUser({
      username: 'own',
      role: 'school_admin',
      schoolId: school.id,
      permissions: ['leads.view'],
    });
    const withOwner = await newLead({ ownerId: owner.id });
    const noOwnerSelf = await newLead();
    const ev = await newEvent({
      type: 'trial_lesson',
      title: 'Sinov darsi',
      slots: [{ at: at('11:30'), capacity: 5 }],
    });

    const r = await reg(ev.id, [withOwner, noOwnerSelf], { slotAt: at('11:30') });
    expect(r.status, body(r)).toBe(201);
    expect(r.body.data.registered).toHaveLength(2);
    expect(r.body.data.event.registeredCount).toBe(2);
    expect(r.body.data.event.slots[0].registeredCount).toBe(2);

    const t1 = await LeadTask.findOne({ leadId: withOwner });
    expect(t1).toMatchObject({ type: 'trial', status: 'open', note: 'Sinov darsi' });
    expect(String(t1!.assigneeId)).toBe(owner.id);
    expect(t1!.dueAt.toISOString()).toBe('2026-12-24T06:30:00.000Z');
    const t2 = await LeadTask.findOne({ leadId: noOwnerSelf });
    // newLead() egasini yaratgan xodim qilib qo'yadi
    expect(String(t2!.assigneeId)).toBe(adminId);
    const lead = await Lead.findById(withOwner).lean();
    expect(lead!.nextActionAt!.toISOString()).toBe('2026-12-24T06:30:00.000Z');

    const list = await regs(ev.id);
    expect(list.map((x) => x.taskId)).toEqual(
      expect.arrayContaining([String(t1!._id), String(t2!._id)]),
    );
    expect(await LeadActivity.countDocuments({ leadId: withOwner, text: /Tadbirga yozildi/ })).toBe(1);

    const detail = await call('get', `/leads/${withOwner}`, tok);
    expect(detail.body.data.events).toEqual([
      expect.objectContaining({
        title: 'Sinov darsi',
        type: 'trial_lesson',
        status: 'registered',
        eventStatus: 'planned',
      }),
    ]);
    expect(detail.body.data.events[0].slotAt).toBe('2026-12-24T06:30:00.000Z');

    const again = await reg(ev.id, [withOwner], { slotAt: at('11:30') });
    expect(again.status).toBe(201);
    expect(again.body.data.registered).toHaveLength(0);
    expect(again.body.data.skipped).toEqual([{ leadId: withOwner, reason: 'already_registered' }]);
    expect(await LeadTask.countDocuments({ leadId: withOwner })).toBe(1);
    expect((await getEvent(ev.id)).registeredCount).toBe(2);
  });

  it('lost/won lid rad etiladi; slot xatolari; boshqa maktab lidi 404; o`tgan va bekor tadbir 409', async () => {
    const lost = await newLead();
    await Lead.updateOne({ _id: lost }, { $set: { stage: 'lost' } });
    const won = await newLead();
    await Lead.updateOne({ _id: won }, { $set: { stage: 'won' } });
    const ok = await newLead();
    const ev = await newEvent();
    expect((await reg(ev.id, [lost])).status).toBe(400);
    expect((await reg(ev.id, [won, ok])).status).toBe(400);
    expect(await AdmissionEventRegistration.countDocuments()).toBe(0);
    expect((await reg(ev.id, [ok], { slotAt: at('10:00') })).status).toBe(400);

    const sl = await newEvent({ type: 'test_day', slots: [{ at: at('10:00'), capacity: 2 }] });
    expect((await reg(sl.id, [ok])).status).toBe(400);
    expect((await reg(sl.id, [ok], { slotAt: at('10:30') })).status).toBe(400);

    const otherLead = await newLead({}, tokOther);
    expect((await reg(ev.id, [ok, otherLead])).status).toBe(404);
    expect(await AdmissionEventRegistration.countDocuments()).toBe(0);
    expect((await reg(ev.id, [new Types.ObjectId().toString()])).status).toBe(404);

    const past = await newEvent({
      startsAt: '2026-12-10T10:00:00+05:00',
      endsAt: '2026-12-10T12:00:00+05:00',
    });
    expect((await reg(past.id, [ok])).status).toBe(409);
    await call('post', `/admission-events/${ev.id}/cancel`, tok);
    expect((await reg(ev.id, [ok])).status).toBe(409);
  });

  it('PARALLEL: tadbir sig`imi — ortiqcha yozilish bo`lmaydi', async () => {
    const ev = await newEvent({ capacity: 3 });
    const leads: string[] = [];
    for (let i = 0; i < 7; i++) leads.push(await newLead());
    const res = await Promise.all(leads.map((l) => reg(ev.id, [l])));
    expect(res.filter((r) => r.status === 201)).toHaveLength(3);
    expect(res.filter((r) => r.status === 409)).toHaveLength(4);
    expect(await AdmissionEventRegistration.countDocuments({ eventId: ev.id })).toBe(3);
    expect((await getEvent(ev.id)).registeredCount).toBe(3);
    expect(await LeadTask.countDocuments()).toBe(3);
  });

  it('PARALLEL: slot sig`imi; bir lid parallel = bitta yozilish; ommaviy so`rov butunlay rad', async () => {
    const ev = await newEvent({
      type: 'trial_lesson',
      title: 'Sinov',
      slots: [
        { at: at('10:00'), capacity: 2 },
        { at: at('12:00'), capacity: 2 },
      ],
    });
    const leads: string[] = [];
    for (let i = 0; i < 5; i++) leads.push(await newLead());
    const res = await Promise.all(leads.map((l) => reg(ev.id, [l], { slotAt: at('10:00') })));
    expect(res.filter((r) => r.status === 201)).toHaveLength(2);
    expect(res.filter((r) => r.status === 409)).toHaveLength(3);
    const e = await getEvent(ev.id);
    expect(e.slots.map((s) => s.registeredCount)).toEqual([2, 0]);
    expect(e.registeredCount).toBe(2);

    expect((await reg(ev.id, [leads[2]!], { slotAt: at('12:00') })).status).toBe(201);
    const full = await reg(ev.id, [leads[3]!, leads[4]!], { slotAt: at('12:00') });
    expect(full.status).toBe(409);
    expect((await getEvent(ev.id)).slots.map((s) => s.registeredCount)).toEqual([2, 1]);

    const solo = await newEvent({ capacity: 10 });
    const same = await Promise.all([
      reg(solo.id, [leads[0]!]),
      reg(solo.id, [leads[0]!]),
      reg(solo.id, [leads[0]!]),
    ]);
    expect(same.every((r) => r.status === 201)).toBe(true);
    expect(await AdmissionEventRegistration.countDocuments({ eventId: solo.id })).toBe(1);
    expect(await LeadTask.countDocuments({ leadId: leads[0], note: 'Ochiq eshiklar kuni' })).toBe(1);
    expect((await getEvent(solo.id)).registeredCount).toBe(1);
  });

  it('yozilishni bekor qilish joyni qaytaradi va vazifani yopadi; qayta yozish tiklaydi', async () => {
    const ev = await newEvent({ capacity: 1 });
    const a = await newLead();
    const b = await newLead();
    await reg(ev.id, [a]);
    expect((await reg(ev.id, [b])).status).toBe(409);
    const [ra] = await regs(ev.id);
    const c = await setStatus(ev.id, ra!.id, 'cancelled');
    expect(c.status, body(c)).toBe(200);
    expect((await LeadTask.findOne({ leadId: a }))!.status).toBe('cancelled');
    expect((await Lead.findById(a).lean())!.nextActionAt).toBeNull();
    expect((await getEvent(ev.id)).registeredCount).toBe(0);
    expect((await setStatus(ev.id, ra!.id, 'cancelled')).status).toBe(409);
    expect((await setStatus(ev.id, ra!.id, 'attended')).status).toBe(409);

    expect((await reg(ev.id, [b])).status).toBe(201);
    expect((await reg(ev.id, [a])).status).toBe(409);
    await setStatus(ev.id, (await regs(ev.id)).find((x) => x.leadId === b)!.id, 'cancelled');
    const back = await reg(ev.id, [a]);
    expect(back.status, body(back)).toBe(201);
    expect(back.body.data.registered[0].status).toBe('registered');
    expect(await AdmissionEventRegistration.countDocuments({ eventId: ev.id, leadId: a })).toBe(1);
    expect(await LeadTask.countDocuments({ leadId: a, status: 'open' })).toBe(1);
    expect((await getEvent(ev.id)).registeredCount).toBe(1);
  });

  it('slotni ko`chirish: sig`im tekshiriladi, vazifa muddati o`zgaradi', async () => {
    const ev = await newEvent({
      type: 'interview_day',
      title: 'Suhbat',
      slots: [
        { at: at('10:00'), capacity: 1 },
        { at: at('11:00'), capacity: 1 },
      ],
    });
    const a = await newLead();
    const b = await newLead();
    await reg(ev.id, [a], { slotAt: at('10:00') });
    await reg(ev.id, [b], { slotAt: at('11:00') });
    const ra = (await regs(ev.id)).find((x) => x.leadId === a)!;
    const patchSlot = () =>
      call('patch', `/admission-events/${ev.id}/registrations/${ra.id}`, tok, { slotAt: at('11:00') });
    expect((await patchSlot()).status).toBe(409);
    await setStatus(ev.id, (await regs(ev.id)).find((x) => x.leadId === b)!.id, 'cancelled');
    const mv = await patchSlot();
    expect(mv.status, body(mv)).toBe(200);
    const e = await getEvent(ev.id);
    expect(e.slots.map((s) => s.registeredCount)).toEqual([0, 1]);
    expect(e.registeredCount).toBe(1);
    expect((await LeadTask.findOne({ leadId: a }))!.dueAt.toISOString()).toBe('2026-12-24T06:00:00.000Z');
  });
});

describe('Keldi / kelmadi', () => {
  it('"keldi": new/contacted -> visit, vazifa done; offer o`zgarmaydi; kelmadi va tuzatish', async () => {
    const ev = await newEvent();
    const lNew = await newLead();
    const lContacted = await newLead();
    await Lead.updateOne({ _id: lContacted }, { $set: { stage: 'contacted' } });
    const lOffer = await newLead();
    await Lead.updateOne({ _id: lOffer }, { $set: { stage: 'offer' } });
    const lAbsent = await newLead();
    await reg(ev.id, [lNew, lContacted, lOffer, lAbsent]);
    const all = await regs(ev.id);
    const idOf = (l: string) => all.find((x) => x.leadId === l)!.id;

    for (const l of [lNew, lContacted, lOffer]) {
      const r = await setStatus(ev.id, idOf(l), 'attended');
      expect(r.status, body(r)).toBe(200);
      expect(r.body.data.status).toBe('attended');
    }
    expect((await Lead.findById(lNew).lean())!.stage).toBe('visit');
    expect((await Lead.findById(lContacted).lean())!.stage).toBe('visit');
    expect((await Lead.findById(lOffer).lean())!.stage).toBe('offer');
    expect(await LeadActivity.findOne({ leadId: lNew, type: 'stage' }).lean()).toMatchObject({
      fromStage: 'new',
      toStage: 'visit',
    });
    expect(await LeadActivity.countDocuments({ leadId: lOffer, type: 'stage' })).toBe(0);
    expect(await AuditLog.countDocuments({ action: 'lead.stage', entityId: lNew })).toBe(1);
    const t = await LeadTask.findOne({ leadId: lNew });
    expect(t).toMatchObject({ status: 'done' });
    expect(t!.result).toContain('Keldi');
    expect((await Lead.findById(lNew).lean())!.nextActionAt).toBeNull();

    await setStatus(ev.id, idOf(lNew), 'attended');
    expect(await LeadActivity.countDocuments({ leadId: lNew, type: 'stage' })).toBe(1);

    expect((await setStatus(ev.id, idOf(lAbsent), 'no_show')).status).toBe(200);
    expect((await LeadTask.findOne({ leadId: lAbsent }))!.result).toContain('Kelmadi');
    expect((await Lead.findById(lAbsent).lean())!.stage).toBe('new');

    expect(await getEvent(ev.id)).toMatchObject({ registeredCount: 4, attendedCount: 3, noShowCount: 1 });
    expect((await setStatus(ev.id, idOf(lAbsent), 'attended')).status).toBe(200);
    expect((await Lead.findById(lAbsent).lean())!.stage).toBe('visit');
  });

  it('walk-in: yangi lid (open_day) darhol keldi; takror 409 -> force; sig`im to`lsa lid yaratilmaydi', async () => {
    const ev = await newEvent({ capacity: 2 });
    const w = {
      childFullName: 'Kelgan Bola',
      phone: '+998901119999',
      contactName: 'Ota',
      relation: 'father',
      targetGrade: 3,
    };
    const walk = (b: object, token = tok) => call('post', `/admission-events/${ev.id}/walk-in`, token, b);
    const r = await walk(w);
    expect(r.status, body(r)).toBe(201);
    expect(r.body.data.lead).toMatchObject({ source: 'open_day', stage: 'visit', childFullName: 'Kelgan Bola' });
    expect(r.body.data.registration.status).toBe('attended');
    expect(r.body.data.event).toMatchObject({ registeredCount: 1, attendedCount: 1 });
    expect(await LeadTask.countDocuments({ leadId: r.body.data.lead.id })).toBe(0);

    const dup = await walk(w);
    expect(dup.status).toBe(409);
    expect(body(dup)).toContain('duplicates');
    expect(await Lead.countDocuments({ source: 'open_day' })).toBe(1);
    expect((await getEvent(ev.id)).registeredCount).toBe(1);

    const forced = await walk({ ...w, force: true });
    expect(forced.status, body(forced)).toBe(201);
    expect(forced.body.data.lead.duplicateOf).toBeTruthy();
    expect((await getEvent(ev.id)).registeredCount).toBe(2);

    const full = await walk({ ...w, phone: '+998902223333', childFullName: 'Yana Bola' });
    expect(full.status).toBe(409);
    expect(await Lead.countDocuments({ childFullName: 'Yana Bola' })).toBe(0);
    expect((await walk(w, tokView)).status).toBe(403);
    expect((await walk(w, tokOther)).status).toBe(404);
  });

  it('ro`yxatda telefon maskalangan, lid tafsilotida to`liq', async () => {
    const ev = await newEvent();
    const l = await newLead({ phone: '+998901234567' });
    await reg(ev.id, [l]);
    const list = await regs(ev.id, tokView);
    expect(JSON.stringify(list)).not.toContain('+998901234567');
    expect((await call('get', `/leads/${l}`, tok)).body.data.phone).toBe('+998901234567');
  });
});

describe('Tadbirni bekor qilish va yakunlash', () => {
  it('bekor: yozilishlar cancelled, vazifalar bekor, faoliyat; kelganlar saqlanadi; ikkinchi marta 409', async () => {
    const ev = await newEvent({ capacity: 10 });
    const a = await newLead();
    const b = await newLead();
    const c = await newLead();
    await reg(ev.id, [a, b, c]);
    await setStatus(ev.id, (await regs(ev.id)).find((x) => x.leadId === c)!.id, 'attended');

    const r = await call('post', `/admission-events/${ev.id}/cancel`, tok);
    expect(r.status, body(r)).toBe(200);
    expect(r.body.data.cancelledRegistrations).toBe(2);
    expect(r.body.data.event.status).toBe('cancelled');
    expect(r.body.data.event.registeredCount).toBe(1);
    expect((await regs(ev.id)).map((x) => x.status).sort()).toEqual(['attended', 'cancelled', 'cancelled']);
    expect(await LeadTask.countDocuments({ leadId: { $in: [a, b] }, status: 'cancelled' })).toBe(2);
    expect((await Lead.findById(a).lean())!.nextActionAt).toBeNull();
    expect(await LeadActivity.countDocuments({ leadId: a, text: /Tadbir bekor qilindi/ })).toBe(1);
    expect((await call('post', `/admission-events/${ev.id}/cancel`, tok)).status).toBe(409);
    expect((await call('patch', `/admission-events/${ev.id}`, tok, { title: 'Yangi' })).status).toBe(409);
    expect((await reg(ev.id, [a])).status).toBe(409);
  });

  it('yakun: boshlangach "yozilgan"lar kelmadi, kelganlar saqlanadi', async () => {
    const ev = await newEvent({ startsAt: '2026-12-15T09:00:00+05:00' });
    const a = await newLead();
    const b = await newLead();
    await reg(ev.id, [a, b]);
    await setStatus(ev.id, (await regs(ev.id)).find((x) => x.leadId === a)!.id, 'attended');
    const r = await call('post', `/admission-events/${ev.id}/done`, tok);
    expect(r.status, body(r)).toBe(200);
    expect(r.body.data.noShowMarked).toBe(1);
    expect(r.body.data.event).toMatchObject({ status: 'done', attendedCount: 1, noShowCount: 1 });
    const t = await LeadTask.findOne({ leadId: b });
    expect(t).toMatchObject({ status: 'done' });
    expect(t!.result).toContain('Kelmadi');
    expect((await call('post', `/admission-events/${ev.id}/done`, tok)).status).toBe(409);
    expect((await reg(ev.id, [a])).status).toBe(409);
  });

  it('kelajakdagi tadbirni yakunlab bo`lmaydi (409)', async () => {
    const ev = await newEvent();
    expect((await call('post', `/admission-events/${ev.id}/done`, tok)).status).toBe(409);
  });

  it('lid o`chirilsa yoki rad etilsa yozilish bekor, joy qaytadi', async () => {
    const ev = await newEvent({ capacity: 2 });
    const a = await newLead();
    const b = await newLead();
    await reg(ev.id, [a, b]);
    expect((await call('delete', `/leads/${a}`, tok)).status).toBe(200);
    const st = await call('patch', `/leads/${b}/stage`, tok, {
      stage: 'lost',
      expectedStage: 'new',
      lostReason: 'Boshqa',
    });
    expect(st.status, body(st)).toBe(200);
    expect((await getEvent(ev.id)).registeredCount).toBe(0);
    expect(await AdmissionEventRegistration.countDocuments({ status: 'cancelled' })).toBe(2);
  });
});

describe('Imtihonga qo`shish', () => {
  const link = (eventId: string, sessionId: string | null, token = tok) =>
    call('post', `/admission-events/${eventId}/exam-session`, token, { examSessionId: sessionId });
  const push = (eventId: string, extra: object = {}, token = tok) =>
    call('post', `/admission-events/${eventId}/push-to-exam`, token, extra);
  const testDay = () =>
    newEvent({ type: 'test_day', title: 'Test kuni', slots: [{ at: at('10:00'), capacity: 10 }] });

  it('faqat test kuni; faqat admission; yopiq/bekor holat; boshqa maktab sessiyasi 404', async () => {
    const open = await newEvent();
    const s = await mkSession();
    expect((await link(open.id, String(s._id))).status).toBe(400);
    expect((await push(open.id)).status).toBe(400);

    const ev = await testDay();
    const quiz = await mkSession({ type: 'quiz' });
    expect((await link(ev.id, String(quiz._id))).status).toBe(400);
    for (const status of ['closed', 'cancelled', 'pending_approval']) {
      const x = await mkSession({ status });
      const lr = await link(ev.id, String(x._id));
      expect(lr.status, status).toBe(409);
      expect(body(lr)).toMatch(/mtihon/);
    }
    const foreign = await mkSession({}, other.id);
    expect((await link(ev.id, String(foreign._id))).status).toBe(404);
    expect((await link(ev.id, new Types.ObjectId().toString())).status).toBe(404);
    expect((await push(ev.id)).status).toBe(409);

    const ok = await link(ev.id, String(s._id));
    expect(ok.status, body(ok)).toBe(200);
    expect(ok.body.data.examSessionId).toBe(String(s._id));
    expect((await link(ev.id, null)).body.data.examSessionId).toBeNull();
    expect((await link(ev.id, String(s._id), tokView)).status).toBe(403);
    expect((await link(ev.id, String(s._id), tokOther)).status).toBe(404);
  });

  it('nomzodsiz lidga nomzod yaratiladi; ikkinchi marta o`tkazib yuboriladi; yopilgan sessiya 409', async () => {
    const ev = await testDay();
    const s = await mkSession();
    await link(ev.id, String(s._id));
    const a = await newLead();
    const b = await newLead();
    const lost = await newLead();
    await reg(ev.id, [a, b, lost], { slotAt: at('10:00') });
    await Lead.updateOne({ _id: lost }, { $set: { stage: 'lost' } });
    const cand = await ExamCandidate.create({
      schoolId: school.id,
      fullName: 'Bola Nomi2',
      parentPhone: '+998901231002',
      createdBy: adminId,
    });
    await Lead.updateOne({ _id: b }, { $set: { examCandidateId: cand._id } });

    const r = await push(ev.id);
    expect(r.status, body(r)).toBe(200);
    expect(r.body.data).toMatchObject({ added: 2, skipped: 0, total: 2, candidatesCreated: 1 });
    expect(r.body.data.skippedLeads).toHaveLength(1);
    expect(r.body.data.errors).toEqual([]);
    expect(await ExamCandidate.countDocuments({ schoolId: school.id })).toBe(2);
    expect((await Lead.findById(a).lean())!.examCandidateId).toBeTruthy();
    expect((await ExamSession.findById(s._id).lean())!.participants).toHaveLength(2);

    const again = await push(ev.id);
    expect(again.status, body(again)).toBe(200);
    expect(again.body.data).toMatchObject({ added: 0, skipped: 2, candidatesCreated: 0 });
    expect((await ExamSession.findById(s._id).lean())!.participants).toHaveLength(2);

    expect((await push(ev.id, { attendedOnly: true })).body.data).toMatchObject({ added: 0, skipped: 0 });

    await ExamSession.updateOne({ _id: s._id }, { $set: { status: 'closed' } });
    const closed = await push(ev.id);
    expect(closed.status).toBe(409);
    expect(body(closed)).toMatch(/yopilgan/);
    expect((await push(ev.id, {}, tokView)).status).toBe(403);
    expect((await push(ev.id, {}, tokOther)).status).toBe(404);
  });
});

describe('Maktabni o`chirish ro`yxati', () => {
  it('tadbir kolleksiyalari ro`yxatda', () => {
    const keys = SCHOOL_PURGE_STEPS.map((s) => s.key);
    for (const k of ['admissionEvents', 'admissionEventRegistrations']) expect(keys).toContain(k);
    const names = SCHOOL_PURGE_STEPS.filter((s) =>
      ['admissionEvents', 'admissionEventRegistrations'].includes(s.key),
    ).map((s) => s.model.modelName);
    expect(names.sort()).toEqual([AdmissionEvent.modelName, 'AdmissionEventRegistration']);
  });
});
