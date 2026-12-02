import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AttendanceRecord } from '../src/models/AttendanceRecord';
import { Parent } from '../src/models/Parent';
import { ParentLink } from '../src/models/ParentLink';
import { ParentNotifyJob } from '../src/models/ParentNotifyJob';
import { ParentTelegramOutbox } from '../src/models/ParentTelegramOutbox';
import { School } from '../src/models/School';
import { Setting } from '../src/models/Setting';
import { TelegramOutbox } from '../src/models/TelegramOutbox';
import { parentEvents } from '../src/modules/parent-notify/parent-notify.events';
import { settingsService } from '../src/modules/settings/settings.service';
import { telegramManager } from '../src/modules/telegram/telegram.manager';
import { handleParentCallback } from '../src/modules/telegram/telegram.parent-settings';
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
import { DAY, notifyWorld, setNow } from './helpers/parent-notify';
import { say, startParentBot, textMsg } from './helpers/parent-telegram';
import { enableParents, linkParent, makeParent, parentBearer, parentLogin } from './helpers/parents';
import { FakeTelegram, uninstallTelegram } from './helpers/telegram';

useTestDb();

let fake: FakeTelegram;
beforeEach(async () => {
  setNow();
  await telegramManager.reload();
  fake = await startParentBot();
});
afterEach(() => {
  clock.reset();
  vi.restoreAllMocks();
});
afterAll(uninstallTelegram);

type World = Awaited<ReturnType<typeof notifyWorld>>;
const none = async (w: World) => {
  await w.flush();
  expect(fake.sent).toHaveLength(0);
  expect(await ParentTelegramOutbox.countDocuments()).toBe(0);
  expect(await TelegramOutbox.countDocuments()).toBe(0);
};

/** Hodisa vaqtida va (hodisadan keyin o'zgarsa) yuborish vaqtida tekshiriladi */
const scenarios: [string, (w: World) => Promise<unknown>][] = [
  ['link pending', (w) => ParentLink.updateOne({ _id: w.link.id }, { status: 'pending' })],
  ['link blocked', (w) => ParentLink.updateOne({ _id: w.link.id }, { status: 'blocked' })],
  [
    'maktab parents.enabled=false',
    (w) =>
      Setting.updateOne(
        { scope: 'school', schoolId: w.school.id, key: 'parents' },
        { value: { enabled: false, absenceNotify: { mode: 'immediate' } } },
      ),
  ],
  [
    'showAttendance=false',
    (w) =>
      Setting.updateOne(
        { scope: 'school', schoolId: w.school.id, key: 'parents' },
        { value: { enabled: true, showAttendance: false, absenceNotify: { mode: 'immediate' } } },
      ),
  ],
  ['Telegram ulanmagan', (w) => Parent.updateOne({ _id: w.parent.id }, { 'telegram.chatId': null })],
  ['ota-ona nofaol', (w) => Parent.updateOne({ _id: w.parent.id }, { isActive: false })],
  ['maktab nofaol', (w) => School.updateOne({ _id: w.school.id }, { isActive: false })],
  [
    'ota-ona sozlamasi o‘chiq',
    (w) => Parent.updateOne({ _id: w.parent.id }, { 'notifyPrefs.attendance': false }),
  ],
  [
    'farzand bo‘yicha o‘chiq',
    (w) => ParentLink.updateOne({ _id: w.link.id }, { 'notify.attendance': false }),
  ],
];

describe('izolyatsiya', () => {
  for (const [name, mutate] of scenarios) {
    it(`${name}: hodisadan oldin o‘zgarsa job ham, xabar ham yo‘q`, async () => {
      const w = await notifyWorld({ mode: 'immediate' });
      await mutate(w);
      await w.set(w.student, 'absent_unexcused');
      await none(w);
    });
    it(`${name}: job yozilgandan keyin o‘zgarsa yuborish vaqtida jim`, async () => {
      const w = await notifyWorld({ mode: 'delayed', delayMinutes: 15 });
      await w.set(w.student, 'absent_unexcused');
      expect(await ParentNotifyJob.countDocuments()).toBe(1);
      await mutate(w);
      await w.flush('2026-11-18T08:00:00Z');
      expect(fake.sent).toHaveLength(0);
      expect(await ParentTelegramOutbox.countDocuments()).toBe(0);
      expect(await TelegramOutbox.countDocuments()).toBe(0);
    });
  }

  it('boshqa bola va boshqa maktab o‘quvchisi: ota-onaga xabar yo‘q', async () => {
    const w = await notifyWorld({ mode: 'immediate' });
    // ota-ona faqat Aziz ga bog'langan; shu maktabdagi boshqa o'quvchi
    const other = await w.extraChild('Valiyev Vali');
    await ParentLink.deleteOne({ parentId: w.parent.id, studentId: other.id });
    await w.set(other, 'absent_unexcused');
    // boshqa maktab o'quvchisi (shu ota-ona bog'lanmagan)
    const s2 = await makeSchool('other-school');
    const y2 = await makeYear(s2.id);
    const c2 = await makeClass(s2.id, y2.id, '9-B');
    const foreign = await makeStudent(s2.id, c2.id, 'Boshqa Maktab');
    await enableParents(s2.id, { absenceNotify: { mode: 'immediate' } });
    await w.set(foreign, 'absent_unexcused');
    await none(w);
  });

  it('link schoolId o‘quvchi maktabiga mos bo‘lmasa (nomuvofiqlik) xabar yo‘q', async () => {
    const w = await notifyWorld({ mode: 'immediate' });
    const s2 = await makeSchool('other-2');
    await enableParents(s2.id);
    await ParentLink.updateOne({ _id: w.link.id }, { schoolId: s2.id });
    await w.set(w.student, 'absent_unexcused');
    await none(w);
  });

  it('ko‘p maktab: ota-onada ikkita maktab bo‘lsa xabarda maktab nomi, boshqa bola ismi yo‘q', async () => {
    const w = await notifyWorld({ mode: 'immediate' });
    const s2 = await makeSchool('two');
    const y2 = await makeYear(s2.id);
    const c2 = await makeClass(s2.id, y2.id, '9-B');
    const st2 = await makeStudent(s2.id, c2.id, 'Ikkinchi Maktab');
    await enableParents(s2.id);
    await linkParent(w.parent.id, st2);
    await w.set(w.student, 'absent_unexcused');
    await w.flush();
    expect(fake.sent).toHaveLength(1);
    const t = fake.sent[0]?.text as string;
    expect(t).toContain('Karimov Aziz (5-A,');
    expect(t).toContain(w.school.name);
    expect(t).not.toContain('Ikkinchi');
  });
});

describe('davomat API o‘zgarmagan', () => {
  async function api() {
    const w = await notifyWorld({ mode: 'immediate' });
    await makeUser({
      username: 'attadmin',
      role: 'school_admin',
      schoolId: w.school.id,
      permissions: ['attendance.take', 'attendance.edit', 'attendance.view'],
    });
    const { token } = await login('attadmin');
    return { w, token };
  }
  const bulk = (t: string, w: World, status: { id: string }) =>
    request(app)
      .post('/api/v1/attendance/bulk')
      .set(bearer(t))
      .send({ classId: w.cls.id, items: [{ studentId: w.student.id, statusId: status.id }] });

  it('bulk/PATCH/DELETE: javob o‘zgarmagan, job yoziladi, xabar va tuzatish ketadi', async () => {
    const { w, token } = await api();
    const r = await bulk(token, w, w.statuses.absent);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ created: 1, updated: 0, failed: [] });
    await parentEvents.idle();
    expect(await ParentNotifyJob.countDocuments()).toBe(1);
    await w.flush();
    expect(fake.sent).toHaveLength(1);

    const id = String((await AttendanceRecord.findOne())?._id);
    const p = await request(app)
      .patch(`/api/v1/attendance/${id}`)
      .set(bearer(token))
      .send({ statusId: w.statuses.present.id });
    expect(p.status).toBe(200);
    await parentEvents.idle();
    await w.flush();
    expect(fake.sent).toHaveLength(2);
    expect(fake.sent[1]?.text).toContain('Tuzatish');

    const d = await request(app).delete(`/api/v1/attendance/${id}`).set(bearer(token));
    expect(d.status).toBe(200);
    await parentEvents.idle();
  });

  it('hodisa xatosi davomatni buzmaydi', async () => {
    const { w, token } = await api();
    vi.spyOn(settingsService, 'getEffectiveParents').mockRejectedValue(new Error('boom'));
    const r = await bulk(token, w, w.statuses.absent);
    expect(r.status).toBe(200);
    expect(r.body.data.created).toBe(1);
    await parentEvents.idle();
    expect(await ParentNotifyJob.countDocuments()).toBe(0);
  });
});

describe('xabar sozlamalari', () => {
  async function me(chatId = 333) {
    const w = await notifyWorld({ mode: 'immediate' }, 111);
    const p = await makeParent({ phone: '+998935550000' });
    await Parent.updateOne(
      { _id: p.id },
      { 'telegram.chatId': chatId, phoneVerifiedAt: new Date() },
    );
    const link = await linkParent(p.id, w.student);
    const { token } = await parentLogin('+998935550000');
    return { w, p, link, token };
  }

  it('GET/PATCH /parent/notify-prefs; begona linkId 404; qat’iy sxema; autentifikatsiya', async () => {
    const { w, p, link, token } = await me();
    expect((await request(app).get('/api/v1/parent/notify-prefs')).status).toBe(401);
    const g = await request(app).get('/api/v1/parent/notify-prefs').set(parentBearer(token));
    expect(g.body.data).toMatchObject({ telegramLinked: true, attendance: true });
    expect(g.body.data.children).toEqual([
      expect.objectContaining({ linkId: link.id, attendance: true, fullName: 'Karimov Aziz' }),
    ]);
    expect(JSON.stringify(g.body)).not.toContain('333'); // chatId chiqmaydi

    const pr = await request(app)
      .patch('/api/v1/parent/notify-prefs')
      .set(parentBearer(token))
      .send({ attendance: false, children: [{ linkId: link.id, attendance: false }] });
    expect(pr.status).toBe(200);
    expect(pr.body.data).toMatchObject({ attendance: false });
    expect(pr.body.data.children[0].attendance).toBe(false);
    expect((await Parent.findById(p.id))?.notifyPrefs?.attendance).toBe(false);

    // begona ota-onaning linki
    const foreign = await ParentLink.findOne({ parentId: w.parent.id });
    const bad = await request(app)
      .patch('/api/v1/parent/notify-prefs')
      .set(parentBearer(token))
      .send({ children: [{ linkId: foreign?.id, attendance: false }] });
    expect(bad.status).toBe(404);
    expect((await ParentLink.findById(foreign?.id))?.notify?.attendance).toBe(true);
    for (const body of [{}, { foo: 1 }, { attendance: 'yes' }]) {
      const r = await request(app)
        .patch('/api/v1/parent/notify-prefs')
        .set(parentBearer(token))
        .send(body);
      expect(r.status).toBe(400);
    }
  });

  it('o‘chirilgan ota-onaga xabar ketmaydi, boshqasiga ketadi', async () => {
    const { w, p } = await me();
    await Parent.updateOne({ _id: p.id }, { 'notifyPrefs.attendance': false });
    await w.set(w.student, 'absent_unexcused');
    await w.flush();
    expect(fake.sent.map((s) => s.chatId)).toEqual([111]);
  });

  it('botda /sozlamalar va inline tugmalar; chat egasi serverda aniqlanadi', async () => {
    const { p, link } = await me(333);
    const r = await say(textMsg(333, '/sozlamalar'));
    // ishlaydigan turlar (davomat, kunlik yakun, imtihon): umumiy 3 qator + farzand uchun 3 qator
    expect(typeof r === 'object' && r?.keyboard?.length).toBe(6);
    expect((r as { text: string }).text).toContain('Davomat xabarlari');

    const a = await handleParentCallback({ chatId: 333, chatType: 'private', data: 'pn:a' });
    expect(a?.edit?.text).toContain('o‘chirilgan');
    expect((await Parent.findById(p.id))?.notifyPrefs?.attendance).toBe(false);
    const c = await handleParentCallback({
      chatId: 333,
      chatType: 'private',
      data: `pn:c:${link.id}`,
    });
    expect(c?.answer).toBe('Saqlandi');
    expect((await ParentLink.findById(link.id))?.notify?.attendance).toBe(false);

    // begona link: o'zgarmaydi; ulanmagan chat; guruh chati
    const other = await ParentLink.findOne({ parentId: { $ne: p.id } });
    const bad = await handleParentCallback({
      chatId: 333,
      chatType: 'private',
      data: `pn:c:${other?.id}`,
    });
    expect(bad?.answer).toBe('Farzand topilmadi');
    expect((await ParentLink.findById(other?.id))?.notify?.attendance).toBe(true);
    expect(
      (await handleParentCallback({ chatId: 999, chatType: 'private', data: 'pn:a' }))?.answer,
    ).toBe('Chat ulanmagan');
    expect(await handleParentCallback({ chatId: 333, chatType: 'group', data: 'pn:a' })).toBeNull();
    expect(typeof (await say(textMsg(999, '/sozlamalar')))).toBe('string');
    void DAY;
  });
});
