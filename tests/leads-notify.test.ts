import { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AdmissionEvent } from '../src/models/AdmissionEvent';
import { AdmissionEventRegistration } from '../src/models/AdmissionEventRegistration';
import { Lead } from '../src/models/Lead';
import { LeadActivity } from '../src/models/LeadActivity';
import { LeadTask, type LeadTaskType } from '../src/models/LeadTask';
import { TelegramBotConfig } from '../src/models/TelegramBotConfig';
import { TelegramOutbox } from '../src/models/TelegramOutbox';
import { User } from '../src/models/User';
import { notifyNewWebLead, quietSendAfter, runLeadReminders } from '../src/modules/leads/leads.notify';
import { LEADS_DEFAULTS } from '../src/modules/settings/leads.settings';
import { settingsStore } from '../src/modules/settings/settings.store';
import { getTelegramSettings } from '../src/modules/telegram/telegram.schedule';
import { encryptToken } from '../src/modules/telegram/telegram.crypto';
import { telegramManager } from '../src/modules/telegram/telegram.manager';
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
import { FakeTelegram, uninstallTelegram, VALID_TOKEN } from './helpers/telegram';

useTestDb();

const API = '/api/v1';
// 2026-12-15 seshanba. 03:30Z = 08:30 Toshkent (xulosa vaqti)
const DIGEST = new Date('2026-12-15T03:30:00Z');
const DAY = '2026-12-15';
const PHONE = '+998901234567';

let fake: FakeTelegram;
let school: Awaited<ReturnType<typeof makeSchool>>;
let other: Awaited<ReturnType<typeof makeSchool>>;
let year: Awaited<ReturnType<typeof makeYear>>;
let rootId = '';
let e1: Awaited<ReturnType<typeof makeUser>>; // mas'ul
let e2: Awaited<ReturnType<typeof makeUser>>; // leads.reports
let o1: Awaited<ReturnType<typeof makeUser>>; // boshqa maktab xodimi
let tok1 = '';
let tokView = '';

// settingsStore.set butun qiymatni almashtiradi: sinov yordamchilari oldingisiga qo'shadi
const setLeads = async (values: object, id = school.id) => {
  const prev = (await settingsStore.get<object>('school', id, 'leads')) ?? {};
  await settingsStore.set('school', id, 'leads', { ...prev, ...values }, rootId);
};
const setTg = async (values: { notify?: object }, id = school.id) => {
  const prev = (await settingsStore.get<{ notify?: object }>('school', id, 'telegram')) ?? {};
  await settingsStore.set(
    'school',
    id,
    'telegram',
    { ...prev, ...values, notify: { ...prev.notify, ...values.notify } },
    rootId,
  );
};
const link = (id: string, chatId: number) =>
  User.updateOne({ _id: id }, { 'telegram.chatId': chatId, 'telegram.linkedAt': new Date() });
const rows = () => TelegramOutbox.find().sort({ chatId: 1, _id: 1 });
const keys = async () => (await rows()).map((r) => r.dedupeKey);
const mkLead = (extra: Record<string, unknown> = {}, schoolId = school.id) =>
  Lead.create({
    schoolId,
    childFullName: 'Ali Valiyev',
    nameKey: `ali-${new Types.ObjectId()}`,
    phone: PHONE,
    contactName: 'Vali aka',
    birthDate: new Date('2018-03-04'),
    ownerId: e1.id,
    ...extra,
  });
const mkTask = (
  leadId: string,
  dueAt: string,
  type: LeadTaskType = 'call',
  extra: Record<string, unknown> = {},
  schoolId = school.id,
  assigneeId: string = e1.id,
) => LeadTask.create({ schoolId, leadId, type, dueAt: new Date(dueAt), assigneeId, ...extra });
const call = (m: 'get' | 'post' | 'put' | 'patch', url: string, token: string, body?: object) => {
  const r = request(app)[m](`${API}${url}`).set(bearer(token));
  return body ? r.send(body) : r;
};

beforeEach(async () => {
  clock.set(() => DIGEST);
  fake = new FakeTelegram();
  fake.install();
  await telegramManager.reload();
  const root = await makeUser({ username: 'root', role: 'superadmin' });
  rootId = root.id;
  school = await makeSchool('ln1');
  other = await makeSchool('ln2');
  year = await makeYear(school.id);
  await makeYear(other.id);
  for (const s of [school, other]) {
    await setLeads({ enabled: true, slaAlert: false }, s.id);
    await setTg({ notify: { leads: true } }, s.id);
  }
  e1 = await makeUser({
    username: 'ln_e1',
    role: 'school_admin',
    schoolId: school.id,
    permissions: ['leads.view', 'leads.manage'],
  });
  e2 = await makeUser({
    username: 'ln_e2',
    role: 'school_admin',
    schoolId: school.id,
    permissions: ['leads.view', 'leads.reports'],
  });
  o1 = await makeUser({
    username: 'ln_o1',
    role: 'school_admin',
    schoolId: other.id,
    permissions: ['leads.view', 'leads.manage', 'leads.reports'],
  });
  tok1 = (await login('ln_e1')).token;
  tokView = (await login('ln_e2')).token;
  await TelegramBotConfig.create({
    key: 'platform',
    tokenEnc: encryptToken(VALID_TOKEN),
    tokenLast4: VALID_TOKEN.slice(-4),
    botUsername: 'yuksalish_test_bot',
    enabled: true,
  });
  await telegramManager.reload();
  await link(e1.id, 201);
  await link(e2.id, 202);
  await link(o1.id, 301);
});
afterAll(uninstallTelegram);

describe('quietSendAfter', () => {
  it('oraliq yarim tun orqali o`tadi; chegara quietTo da tugaydi', () => {
    // 22:00 Toshkent = 17:00Z -> ertasi kuni 08:00 = 03:00Z
    expect(quietSendAfter(new Date('2026-12-15T17:00:00Z'), '21:00', '08:00')).toEqual(
      new Date('2026-12-16T03:00:00Z'),
    );
    // 07:00 Toshkent -> shu kuni 08:00
    expect(quietSendAfter(new Date('2026-12-15T02:00:00Z'), '21:00', '08:00')).toEqual(
      new Date('2026-12-15T03:00:00Z'),
    );
    expect(quietSendAfter(new Date('2026-12-15T03:00:00Z'), '21:00', '08:00')).toBeUndefined();
    expect(quietSendAfter(new Date('2026-12-15T07:00:00Z'), '21:00', '08:00')).toBeUndefined();
    expect(quietSendAfter(new Date('2026-12-15T17:00:00Z'), '08:00', '08:00')).toBeUndefined();
  });
});

describe('ertalabki xulosa', () => {
  it('mas`ulga bugungi va muddati o`tgan vazifalar; telefon/tug`ilgan sana yo`q; boshqalarga yo`q', async () => {
    const lead = await mkLead({ childFullName: 'Ali <b>Valiyev' });
    await mkTask(lead.id, '2026-12-15T05:00:00Z', 'meeting'); // 10:00
    await mkTask(lead.id, '2026-12-14T07:00:00Z', 'call'); // kecha, muddati o'tgan
    await mkTask(lead.id, '2026-12-16T07:00:00Z', 'call'); // ertaga: kirmaydi
    await mkTask(lead.id, '2026-12-15T06:00:00Z', 'call', { status: 'done' }); // yopilgan
    const r = await runLeadReminders(DIGEST);
    expect(r.digest).toBe(1);
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]!.chatId).toBe(201);
    expect(all[0]!.dedupeKey).toBe(`lead-digest:${e1.id}:${DAY}`);
    const t = all[0]!.text;
    expect(t).toContain('bugun 1 ta vazifa');
    expect(t).toContain('1 ta muddati o');
    expect(t).toContain('10:00 · Ali &lt;b&gt;Valiyev · Uchrashuv');
    expect(t).not.toContain('901234567');
    expect(t).not.toContain('2018');
  });

  it('takror chaqiruv bitta yozuv; vazifasi yo`q xodimga yuborilmaydi', async () => {
    const lead = await mkLead();
    await mkTask(lead.id, '2026-12-15T05:00:00Z');
    await runLeadReminders(DIGEST);
    await runLeadReminders(DIGEST);
    expect(await TelegramOutbox.countDocuments()).toBe(1);
    expect(await keys()).not.toContain(`lead-digest:${e2.id}:${DAY}`);
  });

  it('vaqt mos emas, ish kuni emas (yakshanba) yoki tinch soat', async () => {
    const lead = await mkLead();
    await mkTask(lead.id, '2026-12-15T05:00:00Z');
    expect((await runLeadReminders(new Date('2026-12-15T03:31:00Z'))).digest).toBe(0);
    expect((await runLeadReminders(new Date('2026-12-15T03:29:00Z'))).digest).toBe(0);
    await mkTask(lead.id, '2026-12-20T05:00:00Z');
    expect((await runLeadReminders(new Date('2026-12-20T03:30:00Z'))).digest).toBe(0); // yakshanba
    expect(await TelegramOutbox.countDocuments()).toBe(0);
    // digestTime tinch soat ichida: sendAfter = quietTo
    await setLeads({ digestTime: '07:00' });
    await runLeadReminders(new Date('2026-12-15T02:00:00Z'));
    const [m] = await rows();
    expect(m!.sendAfter).toEqual(new Date('2026-12-15T03:00:00Z'));
  });

  it('kalitlar o`chiq / chatId yo`q / leadNotify:false / bot yo`q', async () => {
    const lead = await mkLead();
    await mkTask(lead.id, '2026-12-15T05:00:00Z');
    await setTg({ notify: { leads: false } });
    expect((await runLeadReminders(DIGEST)).schools).toBe(1); // faqat boshqa maktab
    expect(await TelegramOutbox.countDocuments()).toBe(0);
    await setTg({ notify: { leads: true } });
    await setLeads({ enabled: false });
    await runLeadReminders(DIGEST);
    expect(await TelegramOutbox.countDocuments()).toBe(0);
    await setLeads({ enabled: true });
    await User.updateOne({ _id: e1.id }, { 'telegram.chatId': null });
    await runLeadReminders(DIGEST);
    expect(await TelegramOutbox.countDocuments()).toBe(0);
    await link(e1.id, 201);
    await User.updateOne({ _id: e1.id }, { leadNotify: false });
    await runLeadReminders(DIGEST);
    expect(await TelegramOutbox.countDocuments()).toBe(0);
    await User.updateOne({ _id: e1.id }, { leadNotify: true });
    await telegramManager.stop();
    expect((await runLeadReminders(DIGEST)).schools).toBe(0);
  });

  it('standart: Telegram notify.leads o`chiq; maktablararo izolyatsiya', async () => {
    const third = await makeSchool('ln3');
    await makeYear(third.id);
    await setLeads({ enabled: true }, third.id); // notify.leads berilmagan
    const u = await makeUser({ username: 'ln_t', role: 'school_admin', schoolId: third.id });
    await link(u.id, 401);
    const l3 = await mkLead({ ownerId: u.id }, third.id);
    await mkTask(l3.id, '2026-12-15T05:00:00Z', 'call', {}, third.id, u.id);
    const lo = await mkLead({ ownerId: o1.id }, other.id);
    await mkTask(lo.id, '2026-12-15T05:00:00Z', 'call', {}, other.id, o1.id);
    const l1 = await mkLead();
    await mkTask(l1.id, '2026-12-15T05:00:00Z');
    // boshqa maktab vazifasi shu maktab xodimiga berilgan bo'lsa ham (noto'g'ri ma'lumot) yuborilmaydi
    await mkTask(lo.id, '2026-12-15T06:00:00Z', 'call', {}, other.id, e1.id);
    await runLeadReminders(DIGEST);
    const chats = (await rows()).map((r) => r.chatId);
    expect(chats).toEqual([201, 301]);
    const e1Text = (await rows()).find((r) => r.chatId === 201)!.text;
    expect(e1Text).toContain('bugun 1 ta vazifa');
  });
});

describe('vaqtli vazifa (30 daqiqa oldin)', () => {
  const NOW = new Date('2026-12-15T06:00:00Z'); // 11:00

  it('faqat meeting/trial/test, 30 daqiqa ichida, bir marta; vaqt o`zgarsa yangi', async () => {
    const lead = await mkLead();
    const soon = await mkTask(lead.id, '2026-12-15T06:20:00Z', 'trial');
    await mkTask(lead.id, '2026-12-15T06:40:00Z', 'meeting'); // hali erta
    await mkTask(lead.id, '2026-12-15T06:10:00Z', 'call'); // qo'ng'iroq: eslatma yo'q
    await mkTask(lead.id, '2026-12-15T05:50:00Z', 'test'); // o'tib ketgan
    await mkTask(lead.id, '2026-12-15T06:15:00Z', 'test', { status: 'cancelled' });
    expect((await runLeadReminders(NOW)).taskSoon).toBe(1);
    await runLeadReminders(NOW);
    await runLeadReminders(new Date('2026-12-15T06:05:00Z'));
    expect(await keys()).toEqual([`lead-task:${soon.id}:2026-12-15T06:20:00.000Z`]);
    expect((await rows())[0]!.text).toContain('Sinov darsi');
    await LeadTask.updateOne({ _id: soon.id }, { dueAt: new Date('2026-12-15T06:25:00Z') });
    await runLeadReminders(NOW);
    expect(await TelegramOutbox.countDocuments()).toBe(2);
  });

  it('notifyTaskSoon o`chiq; leadNotify:false; tinch soatda sendAfter', async () => {
    const lead = await mkLead();
    await mkTask(lead.id, '2026-12-15T06:20:00Z', 'meeting');
    await setLeads({ notifyTaskSoon: false });
    await runLeadReminders(NOW);
    expect(await TelegramOutbox.countDocuments()).toBe(0);
    await setLeads({ notifyTaskSoon: true });
    await User.updateOne({ _id: e1.id }, { leadNotify: false });
    await runLeadReminders(NOW);
    expect(await TelegramOutbox.countDocuments()).toBe(0);
    await User.updateOne({ _id: e1.id }, { leadNotify: true });
    // 21:30 Toshkent = 16:30Z, vazifa 22:00 da
    await mkTask(lead.id, '2026-12-15T17:00:00Z', 'test');
    await runLeadReminders(new Date('2026-12-15T16:40:00Z'));
    const [m] = await rows();
    expect(m!.sendAfter).toEqual(new Date('2026-12-16T03:00:00Z'));
  });
});

describe('SLA (birinchi aloqa)', () => {
  const NOW = new Date('2026-12-15T10:00:00Z');
  const ago = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
  beforeEach(() => setLeads({ slaAlert: true }));

  it('mas`ul + leads.reports; bir marta; boshqa maktab rahbariga yo`q', async () => {
    const late = await mkLead({ createdAt: ago(25) });
    await mkLead({ createdAt: ago(12), nameKey: 'x1' }); // hali muddati o'tmagan
    await mkLead({ createdAt: ago(30), stage: 'contacted', nameKey: 'x2' });
    expect((await runLeadReminders(NOW)).sla).toBe(2);
    await runLeadReminders(NOW);
    await runLeadReminders(new Date(NOW.getTime() + 60_000));
    expect((await keys()).sort()).toEqual(
      [`lead-sla:${late.id}:${e1.id}`, `lead-sla:${late.id}:${e2.id}`].sort(),
    );
    expect((await rows()).map((r) => r.chatId)).toEqual([201, 202]);
    expect((await rows())[0]!.text).not.toContain('901234567');
  });

  it('qo`ng`iroq yoki izoh bo`lsa yuborilmaydi; system faoliyati hisoblanmaydi', async () => {
    const a = await mkLead({ createdAt: ago(25), nameKey: 'a' });
    const b = await mkLead({ createdAt: ago(25), nameKey: 'b' });
    const c = await mkLead({ createdAt: ago(25), nameKey: 'c' });
    await LeadActivity.create({ schoolId: school.id, leadId: a.id, type: 'call', text: '' });
    await LeadActivity.create({ schoolId: school.id, leadId: b.id, type: 'note', text: 'x' });
    await LeadActivity.create({ schoolId: school.id, leadId: c.id, type: 'system', text: 'x' });
    await runLeadReminders(NOW);
    const k = await keys();
    expect(k.some((x) => x!.includes(a.id))).toBe(false);
    expect(k.some((x) => x!.includes(b.id))).toBe(false);
    expect(k.some((x) => x!.includes(c.id))).toBe(true);
  });

  it('slaAlert o`chiq; SLA soati sozlamadan; ownersiz lid rahbarga', async () => {
    await mkLead({ createdAt: ago(5), ownerId: null });
    await setLeads({ slaAlert: false });
    await runLeadReminders(NOW);
    expect(await TelegramOutbox.countDocuments()).toBe(0);
    await setLeads({ slaAlert: true, firstContactSlaHours: 4 });
    await runLeadReminders(NOW);
    expect((await rows()).map((r) => r.chatId)).toEqual([202]);
  });
});

describe('kutish ro`yxati (bo`sh joy)', () => {
  const HOUR = new Date('2026-12-15T06:00:00Z'); // 11:00

  const wait = (grade: number, extra: Record<string, unknown> = {}) =>
    mkLead({
      nameKey: `w${Math.random()}`,
      waitlist: { grade, academicYearId: year.id, addedAt: new Date() },
      ...extra,
    });

  it('joy bor + navbatda lid bor: soat boshida mas`ulga, kunda bir marta', async () => {
    const cls = await makeClass(school.id, year.id, '5-A', [], { capacity: 2 });
    await makeStudent(school.id, cls.id, 'Bola Birinchi');
    await wait(5);
    await wait(5);
    await wait(6); // boshqa sinf navbati
    expect((await runLeadReminders(new Date('2026-12-15T06:05:00Z'))).seats).toBe(0);
    expect((await runLeadReminders(HOUR)).seats).toBe(1);
    await runLeadReminders(HOUR);
    await runLeadReminders(new Date('2026-12-15T07:00:00Z'));
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]!.dedupeKey).toBe(`lead-seat:${cls.id}:${e1.id}:${DAY}`);
    expect(all[0]!.text).toContain('5-A');
    expect(all[0]!.text).toContain('1 ta bo');
    expect(all[0]!.text).toContain('2 ta lid');
  });

  it('joy yo`q (to`la), navbat yo`q, waitlistAlert o`chiq — yuborilmaydi', async () => {
    const cls = await makeClass(school.id, year.id, '5-A', [], { capacity: 1 });
    await makeStudent(school.id, cls.id, 'Bola Birinchi');
    await wait(5);
    await runLeadReminders(HOUR);
    expect(await TelegramOutbox.countDocuments()).toBe(0);
    await makeStudent(school.id, cls.id, 'Chiqib ketgan', { status: 'transferred' });
    await Lead.deleteMany({});
    await makeClass(school.id, year.id, '7-A', [], { capacity: 5 }); // joy bor, navbat yo'q
    await runLeadReminders(HOUR);
    expect(await TelegramOutbox.countDocuments()).toBe(0);
    await makeClass(school.id, year.id, '8-A', [], { capacity: 5 });
    await wait(8);
    await setLeads({ waitlistAlert: false });
    await runLeadReminders(HOUR);
    expect(await TelegramOutbox.countDocuments()).toBe(0);
  });
});

describe('notifyNewWebLead', () => {
  it('mas`ulga; mas`ulsiz bo`lsa rahbarga; takror emas; kalit o`chiq bo`lsa yo`q', async () => {
    const a = await mkLead({ createdVia: 'web_form', targetGrade: 3 });
    expect(await notifyNewWebLead(a.id, DIGEST)).toBe(1);
    expect(await notifyNewWebLead(a.id, DIGEST)).toBe(0);
    const b = await mkLead({ ownerId: null, nameKey: 'nb' });
    expect(await notifyNewWebLead(b.id, DIGEST)).toBe(1);
    expect((await rows()).map((r) => r.chatId)).toEqual([201, 202]);
    expect((await rows())[0]!.text).toContain('3-sinf');
    await setTg({ notify: { leads: false } });
    const c = await mkLead({ nameKey: 'nc' });
    expect(await notifyNewWebLead(c.id, DIGEST)).toBe(0);
  });
});

describe('xabar shablonlari', () => {
  it('preview: eng yaqin tadbirdan sana/vaqt/manzil, telegramUrl; tadbir yo`q bo`lsa vazifadan', async () => {
    const lead = await mkLead();
    const t = (await call('get', `/leads/${lead.id}/message-preview?template=test_day`, tok1));
    expect(t.status).toBe(200);
    expect(t.body.data.telegramUrl).toBe(`https://t.me/${PHONE}`);
    expect(t.body.data.missing).toEqual(expect.arrayContaining(['sana', 'vaqt', 'manzil']));
    // vazifadan
    await mkTask(lead.id, '2026-12-24T07:30:00Z', 'test'); // 12:30
    const r2 = await call('get', `/leads/${lead.id}/message-preview?template=test_day`, tok1);
    expect(r2.body.data.variables.vaqt).toBe('12:30');
    expect(r2.body.data.variables.sana).toContain('24-dekabr');
    // tadbirga yozilish ustun (yaqinroq kelgusi)
    const ev = await AdmissionEvent.create({
      schoolId: school.id,
      type: 'test_day',
      title: 'Test',
      startsAt: new Date('2026-12-20T05:00:00Z'),
      place: 'Katta zal',
      createdBy: e1.id,
    });
    await AdmissionEventRegistration.create({
      schoolId: school.id,
      eventId: ev.id,
      leadId: lead.id,
      status: 'registered',
    });
    const r3 = await call('get', `/leads/${lead.id}/message-preview?template=test_day`, tok1);
    const d = r3.body.data;
    expect(d.variables).toMatchObject({
      bola: 'Ali Valiyev',
      ota_ona: 'Vali aka',
      vaqt: '10:00',
      manzil: 'Katta zal',
      maktab: 'Maktab ln1',
    });
    expect(d.variables.sana).toContain('20-dekabr');
    expect(d.text).toContain('Ali Valiyev');
    expect(d.text).toContain('Katta zal');
    expect(d.text).not.toMatch(/\{[a-z_]+\}/);
    expect(d.missing).toEqual([]);
  });

  it('noma`lum shablon 404, template yo`q 400, ruxsatsiz 403, boshqa maktab lidi 404', async () => {
    const lead = await mkLead();
    const base = `/leads/${lead.id}/message-preview`;
    expect((await call('get', `${base}?template=nope`, tok1)).status).toBe(404);
    expect((await call('get', base, tok1)).status).toBe(400);
    expect((await call('get', `${base}?template=test_day`, tokView)).status).toBe(403);
    const lo = await mkLead({ nameKey: 'zz' }, other.id);
    expect(
      (await call('get', `/leads/${lo.id}/message-preview?template=test_day`, tok1)).status,
    ).toBe(404);
    expect(
      (await call('post', `/leads/${lo.id}/message-sent`, tok1, { template: 'test_day', channel: 'copy' }))
        .status,
    ).toBe(404);
  });

  it('message-sent: faoliyat yoziladi; noto`g`ri kanal/shablon rad etiladi', async () => {
    const lead = await mkLead();
    const ok = await call('post', `/leads/${lead.id}/message-sent`, tok1, {
      template: 'documents_reminder',
      channel: 'telegram',
    });
    expect(ok.status).toBe(200);
    const acts = await LeadActivity.find({ leadId: lead.id });
    expect(acts).toHaveLength(1);
    expect(acts[0]!.type).toBe('note');
    expect(acts[0]!.text).toContain('Xabar yuborildi: Hujjatlar eslatmasi');
    expect(String(acts[0]!.by)).toBe(e1.id);
    expect(
      (await call('post', `/leads/${lead.id}/message-sent`, tok1, { template: 'x', channel: 'copy' }))
        .status,
    ).toBe(404);
    expect(
      (await call('post', `/leads/${lead.id}/message-sent`, tok1, { template: 'test_day', channel: 'sms' }))
        .status,
    ).toBe(400);
    expect(
      (await call('post', `/leads/${lead.id}/message-sent`, tokView, { template: 'test_day', channel: 'copy' }))
        .status,
    ).toBe(403);
  });
});

describe('sozlamalar va profil', () => {
  it('standartlar: 4 ta shablon, vaqtlar; yozish va tekshiruv', async () => {
    const g = await call('get', '/settings/leads', tok1);
    const eff = g.body.data.effective;
    expect(eff).toMatchObject({
      digestTime: '08:30',
      quietFrom: '21:00',
      quietTo: '08:00',
      notifyTaskSoon: true,
      waitlistAlert: true,
    });
    expect(LEADS_DEFAULTS.slaAlert).toBe(true);
    expect(eff.messageTemplates.map((x: { title: string }) => x.title)).toEqual([
      'Test kuni',
      'Sinov darsi',
      'Shartnoma kuni',
      'Hujjatlar eslatmasi',
    ]);
    const put = (values: object) => call('put', '/settings/leads', tok1, { scope: 'school', values });
    expect((await put({ digestTime: '9:00' })).status).toBe(400);
    expect((await put({ quietFrom: '24:00' })).status).toBe(400);
    expect((await put({ messageTemplates: [{ key: 'a', title: 'A', text: '' }] })).status).toBe(400);
    expect(
      (await put({ messageTemplates: [{ key: 'a', title: 'A', text: 'x'.repeat(1001) }] })).status,
    ).toBe(400);
    const dup = await put({
      messageTemplates: [
        { key: 'a', title: 'A', text: 'x' },
        { key: 'a', title: 'B', text: 'y' },
      ],
    });
    expect(dup.status).toBe(400);
    const good = await put({
      digestTime: '09:15',
      messageTemplates: [{ key: 'a', title: 'A', text: 'Salom {bola}' }],
    });
    expect(good.status).toBe(200);
    const g2 = await call('get', '/settings/leads', tok1);
    expect(g2.body.data.effective.digestTime).toBe('09:15');
    expect(g2.body.data.effective.messageTemplates).toHaveLength(1);
    expect((await put({ enabled: false })).status).toBe(403); // enabled faqat superadmin
  });

  it('Telegram notify: leads standart o`chiq, mavjud kalitlar yo`qolmaydi', async () => {
    // eski saqlangan ko'rinish: leads kaliti yo'q
    await settingsStore.set('school', other.id, 'telegram', { notify: { dailyReport: false } }, rootId);
    const n = (await getTelegramSettings(other.id)).notify;
    expect(n.leads).toBe(false);
    expect(n.dailyReport).toBe(false);
    expect(n.morningSchedule).toBe(true);
    expect(n.teacherActivity).toBe(true);
  });

  it('leadNotify: standart true, /auth/me orqali o`zgaradi', async () => {
    const me = await call('get', '/auth/me', tok1);
    expect(me.body.data.leadNotify).toBe(true);
    const r = await call('patch', '/auth/me', tok1, { leadNotify: false });
    expect(r.status).toBe(200);
    expect(r.body.data.leadNotify).toBe(false);
    expect((await User.findById(e1.id))!.leadNotify).toBe(false);
    expect((await call('patch', '/auth/me', tok1, { leadNotify: 'ha' })).status).toBe(400);
    // eski hujjat (maydonsiz) yoqilgan hisoblanadi
    await User.collection.updateOne({ _id: e1._id }, { $unset: { leadNotify: '' } });
    expect((await call('get', '/auth/me', tok1)).body.data.leadNotify).toBe(true);
  });
});
