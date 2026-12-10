import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { ClassModel } from '../src/models/Class';
import { Parent } from '../src/models/Parent';
import { ParentAnnouncement } from '../src/models/ParentAnnouncement';
import { ParentAnnouncementReceipt } from '../src/models/ParentAnnouncementReceipt';
import { ParentLink } from '../src/models/ParentLink';
import { ParentTelegramOutbox } from '../src/models/ParentTelegramOutbox';
import { Setting } from '../src/models/Setting';
import { handleAnnouncementCallback } from '../src/modules/parent-announcements/announcements.callback';
import { MAX_ANNOUNCEMENTS_PER_DAY } from '../src/modules/parent-announcements/announcements.service';
import { processAnnouncementsOnce } from '../src/modules/parent-announcements/announcements.worker';
import { TelegramApiError } from '../src/modules/telegram/telegram.client';
import { processParentOutboxOnce } from '../src/modules/telegram/telegram.parent-outbox';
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
import { startParentBot } from './helpers/parent-telegram';
import { linkParent, makeParent, parentBearer, parentLogin, setupSchool } from './helpers/parents';
import { FakeTelegram, uninstallTelegram } from './helpers/telegram';

useTestDb();

/** Chorshanba 2026-11-18, Toshkent 12:00 */
const T0 = '2026-11-18T07:00:00Z';
/** Yakshanba 2026-11-22, Toshkent 12:00 (dam olish kuni) */
const SUNDAY = '2026-11-22T07:00:00Z';
const setNow = (iso = T0) => clock.set(() => new Date(iso));
const FAR = new Date('2027-06-01T00:00:00Z');

let fake: FakeTelegram;
beforeEach(async () => {
  setNow();
  fake = await startParentBot();
});
afterEach(() => clock.reset());
afterAll(uninstallTelegram);

let seq = 0;
const API = '/api/v1/parent-announcements';

/** Parent + (ixtiyoriy) Telegram chat + link */
async function addParent(
  student: { id: string; schoolId: unknown },
  opts: { chatId?: number; locale?: 'uz-Latn' | 'ru' | 'uz-Cyrl' } = {},
) {
  seq++;
  const phone = `+99890${String(1000000 + seq)}`;
  const p = await makeParent({ phone });
  if (opts.chatId) {
    await Parent.updateOne(
      { _id: p.id },
      {
        'telegram.chatId': opts.chatId,
        'telegram.linkedAt': new Date(),
        phoneVerifiedAt: new Date(),
      },
    );
  }
  if (opts.locale) await Parent.updateOne({ _id: p.id }, { locale: opts.locale });
  const link = await linkParent(p.id, student);
  return { p, link, phone, token: async () => (await parentLogin(phone)).token };
}

async function world() {
  const w = await setupSchool(`ann${++seq}`);
  const ann = await makeUser({
    username: `annadm${seq}`,
    role: 'school_admin',
    schoolId: w.school.id,
    permissions: ['parents.announce'],
  });
  const teacher = await makeUser({
    username: `anntch${seq}`,
    role: 'teacher',
    schoolId: w.school.id,
    permissions: ['parents.announce.class'],
  });
  await ClassModel.updateOne({ _id: w.cls.id }, { homeroomTeacherId: teacher.id });
  const cls2 = await makeClass(w.school.id, w.year.id, '6-B');
  const student2 = await makeStudent(w.school.id, cls2.id, 'Aliyev Vali');
  const adminTok = (await login(ann.username)).token;
  const teacherTok = (await login(teacher.username)).token;
  const post = (token: string, body: Record<string, unknown>) =>
    request(app).post(API).set(bearer(token)).send(body);
  return { ...w, ann, teacher, cls2, student2, adminTok, teacherTok, post };
}
type W = Awaited<ReturnType<typeof world>>;

const SCHOOL = { type: 'school' };
const body = (extra: Record<string, unknown> = {}) => ({
  title: 'Dars jadvali',
  body: 'Ertaga darslar 9:00 da boshlanadi.',
  audience: SCHOOL,
  ...extra,
});

/** E'lon yaratadi, fon ishini ishga tushiradi, id qaytaradi */
async function publish(w: W, extra: Record<string, unknown> = {}, token = w.adminTok) {
  const res = await w.post(token, body(extra));
  expect(res.status).toBe(201);
  expect(await processAnnouncementsOnce()).toBeGreaterThanOrEqual(1);
  return res.body.data.id as string;
}
const flush = () => processParentOutboxOnce(FAR);
const pGet = (token: string, path: string) =>
  request(app).get(`/api/v1/parent/announcements${path}`).set(parentBearer(token));
const pPost = (token: string, path: string) =>
  request(app).post(`/api/v1/parent/announcements${path}`).set(parentBearer(token));
const ids = (res: { body: { data: { id: string }[] } }) => res.body.data.map((x) => x.id);

describe('admin: yaratish, ruxsat, maktab doirasi', () => {
  it("POST faqat 'sending' saqlaydi; fon ishi receipt va Telegramni yaratadi; audit yoziladi", async () => {
    const w = await world();
    const a = await addParent(w.student, { chatId: 501 });
    const res = await w.post(w.adminTok, body());
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      status: 'sending',
      importance: 'normal',
      title: 'Dars jadvali',
    });
    expect(await ParentAnnouncementReceipt.countDocuments()).toBe(0);
    expect(await ParentTelegramOutbox.countDocuments()).toBe(0);
    expect(await AuditLog.countDocuments({ action: 'parent_announcement.create' })).toBe(1);

    await processAnnouncementsOnce();
    const doc = await ParentAnnouncement.findById(res.body.data.id);
    expect(doc?.status).toBe('sent');
    expect(doc?.stats.recipients).toBe(1);
    expect(await ParentAnnouncementReceipt.countDocuments({ parentId: a.p.id })).toBe(1);
    const row = await ParentTelegramOutbox.findOne();
    expect(row).toMatchObject({
      kind: 'announcement',
      priority: 5,
      parseMode: 'HTML',
      chatId: 501,
    });
    expect(row?.dedupeKey).toBe(`ann:${res.body.data.id}:${a.p.id}`);
    // qayta ishlash takror receipt/xabar yaratmaydi
    await ParentAnnouncement.updateOne(
      { _id: doc?._id },
      { status: 'sending', processingAt: null },
    );
    await processAnnouncementsOnce();
    expect(await ParentAnnouncementReceipt.countDocuments()).toBe(1);
    expect(await ParentTelegramOutbox.countDocuments()).toBe(1);
  });

  it('sxema: bo‘sh/uzun sarlavha va matn, noto‘g‘ri auditoriya, o‘tgan muddat -> 400; sarlavha trim', async () => {
    const w = await world();
    for (const bad of [
      body({ title: '   ' }),
      body({ title: 'x'.repeat(121) }),
      body({ body: 'y'.repeat(2001) }),
      body({ audience: { type: 'classes', classIds: [] } }),
      body({ audience: { type: 'classes', classIds: ['zzz'] } }),
      body({ audience: { type: 'nope' } }),
      body({ importance: 'urgent' }),
      body({ expiresAt: '2026-11-01T00:00:00Z' }),
    ]) {
      expect((await w.post(w.adminTok, bad)).status).toBe(400);
    }
    const ok = await w.post(w.adminTok, body({ title: '  Salom  ' }));
    expect(ok.body.data.title).toBe('Salom');
  });

  it('ruxsatsiz rol/foydalanuvchi 403; parents.enabled o‘chiq maktabga 400', async () => {
    const w = await world();
    const noPerm = await makeUser({
      username: `noperm${++seq}`,
      role: 'school_admin',
      schoolId: w.school.id,
      permissions: ['parents.manage'],
    });
    expect((await w.post((await login(noPerm.username)).token, body())).status).toBe(403);
    const plain = await makeUser({
      username: `plain${++seq}`,
      role: 'teacher',
      schoolId: w.school.id,
    });
    expect((await w.post((await login(plain.username)).token, body())).status).toBe(403);
    expect((await request(app).post(API).send(body())).status).toBe(401);

    await Setting.updateOne(
      { scope: 'school', schoolId: w.school.id, key: 'parents' },
      { value: { enabled: false } },
    );
    const off = await w.post(w.adminTok, body());
    expect(off.status).toBe(400);
    expect(off.body.error.message).toContain('yoqilmagan');
    expect(await ParentAnnouncement.countDocuments()).toBe(0);
  });

  it('sinf rahbari: butun maktab, boshqa sinf va begona o‘quvchiga 403; o‘z sinfi/o‘quvchisiga 201', async () => {
    const w = await world();
    const bad = [
      body({ audience: SCHOOL }),
      body({ audience: { type: 'classes', classIds: [w.cls2.id] } }),
      body({ audience: { type: 'classes', classIds: [w.cls.id, w.cls2.id] } }),
      body({ audience: { type: 'students', studentIds: [w.student2.id] } }),
    ];
    for (const b of bad) expect((await w.post(w.teacherTok, b)).status).toBe(403);
    expect(await ParentAnnouncement.countDocuments()).toBe(0);
    const ok1 = await w.post(
      w.teacherTok,
      body({ audience: { type: 'classes', classIds: [w.cls.id] } }),
    );
    expect(ok1.status).toBe(201);
    expect(ok1.body.data.authorRole).toBe('teacher');
    const ok2 = await w.post(
      w.teacherTok,
      body({ audience: { type: 'students', studentIds: [w.student.id] } }),
    );
    expect(ok2.status).toBe(201);
    // rahbarligi olib tashlansa ruxsat yo'q
    await ClassModel.updateOne({ _id: w.cls.id }, { homeroomTeacherId: null });
    const gone = await w.post(
      w.teacherTok,
      body({ audience: { type: 'classes', classIds: [w.cls.id] } }),
    );
    expect(gone.status).toBe(403);
  });

  it('admin boshqa maktab sinfi/o‘quvchisiga yubora olmaydi (404); boshqa maktab e‘loni ko‘rinmaydi', async () => {
    const w = await world();
    const o = await world();
    const foreign = await w.post(
      w.adminTok,
      body({ audience: { type: 'classes', classIds: [o.cls.id] } }),
    );
    expect(foreign.status).toBe(404);
    const foreignSt = await w.post(
      w.adminTok,
      body({ audience: { type: 'students', studentIds: [o.student.id] } }),
    );
    expect(foreignSt.status).toBe(404);
    const mine = await w.post(w.adminTok, body());
    const id = mine.body.data.id as string;
    for (const [m, p] of [
      ['get', `${API}/${id}`],
      ['get', `${API}/${id}/recipients`],
      ['post', `${API}/${id}/withdraw`],
    ] as const) {
      expect((await request(app)[m](p).set(bearer(o.adminTok))).status).toBe(404);
    }
    expect((await request(app).get(API).set(bearer(o.adminTok))).body.data).toHaveLength(0);
    expect((await ParentAnnouncement.findById(id))?.status).toBe('sending');
  });

  it('sinf rahbari faqat o‘z e‘lonlarini ko‘radi va qaytaradi; admin hammasini', async () => {
    const w = await world();
    const adm = await w.post(w.adminTok, body());
    const own = await w.post(
      w.teacherTok,
      body({ audience: { type: 'classes', classIds: [w.cls.id] } }),
    );
    expect(ids(await request(app).get(API).set(bearer(w.teacherTok)))).toEqual([own.body.data.id]);
    const aList = await request(app).get(API).set(bearer(w.adminTok));
    expect(aList.body.data).toHaveLength(2);
    expect(aList.body.meta.total).toBe(2);
    const a = adm.body.data.id;
    expect((await request(app).get(`${API}/${a}`).set(bearer(w.teacherTok))).status).toBe(404);
    expect((await request(app).post(`${API}/${a}/withdraw`).set(bearer(w.teacherTok))).status).toBe(
      404,
    );
    const ownW = `${API}/${own.body.data.id}/withdraw`;
    expect((await request(app).post(ownW).set(bearer(w.teacherTok))).status).toBe(200);
    expect((await request(app).post(ownW).set(bearer(w.teacherTok))).status).toBe(409);
  });

  it('kunlik limit: maktab bo‘yicha 10 ta, 11-chisi 429; boshqa maktabga/ertasiga ta‘sir yo‘q; preview sanalmaydi', async () => {
    const w = await world();
    for (let i = 0; i < MAX_ANNOUNCEMENTS_PER_DAY; i++) {
      expect((await w.post(w.adminTok, body({ title: `E ${i}` }))).status).toBe(201);
    }
    expect((await w.post(w.adminTok, body())).status).toBe(429);
    expect((await w.post(w.adminTok, body({ preview: true }))).status).toBe(200);
    const o = await world();
    expect((await o.post(o.adminTok, body())).status).toBe(201);
    setNow('2026-11-19T07:00:00Z');
    expect((await w.post(w.adminTok, body())).status).toBe(201);
  });

  it('preview hech narsa yozmaydi va sonlarni qaytaradi', async () => {
    const w = await world();
    await addParent(w.student, { chatId: 601 });
    await addParent(w.student); // Telegramsiz
    await addParent(w.student2, { chatId: 602 });
    const res = await w.post(w.adminTok, body({ preview: true }));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      recipients: 3,
      withTelegram: 2,
      withoutTelegram: 1,
      schoolName: expect.any(String),
    });
    const cls = await w.post(
      w.adminTok,
      body({ preview: true, audience: { type: 'classes', classIds: [w.cls.id] } }),
    );
    expect(cls.body.data).toEqual({
      recipients: 2,
      withTelegram: 1,
      withoutTelegram: 1,
      schoolName: expect.any(String),
    });
    expect(await ParentAnnouncement.countDocuments()).toBe(0);
    expect(await ParentAnnouncementReceipt.countDocuments()).toBe(0);
    expect(await ParentTelegramOutbox.countDocuments()).toBe(0);
    expect(await AuditLog.countDocuments({ action: 'parent_announcement.create' })).toBe(0);
  });
});

describe('yetkazish: receipt va Telegram', () => {
  it('bir maktabda 2 farzand -> 1 receipt (ikkala link), 1 Telegram; Telegramsiz ota-ona ham receipt oladi', async () => {
    const w = await world();
    const a = await addParent(w.student, { chatId: 701 });
    const extra = await makeStudent(w.school.id, w.cls.id, 'Karimova Zilola');
    const l2 = await linkParent(a.p.id, extra);
    const b = await addParent(w.student2); // Telegramsiz
    await publish(w);
    const r = await ParentAnnouncementReceipt.find({ parentId: a.p.id });
    expect(r).toHaveLength(1);
    expect(r[0]?.linkIds.map(String).sort()).toEqual([a.link.id, l2.id].sort());
    expect(r[0]?.tg).toBe('queued');
    expect(await ParentTelegramOutbox.countDocuments({ parentId: a.p.id })).toBe(1);
    const rb = await ParentAnnouncementReceipt.findOne({ parentId: b.p.id });
    expect(rb?.tg).toBe('none');
    expect(await ParentTelegramOutbox.countDocuments({ parentId: b.p.id })).toBe(0);
  });

  it('o‘tkazib yuboriladi: bloklangan/pending link, nofaol ota-ona, boshqa auditoriya', async () => {
    const w = await world();
    const ok = await addParent(w.student, { chatId: 711 });
    const blocked = await addParent(w.student, { chatId: 712 });
    await ParentLink.updateOne({ _id: blocked.link.id }, { status: 'blocked' });
    const pending = await addParent(w.student, { chatId: 713 });
    await ParentLink.updateOne({ _id: pending.link.id }, { status: 'pending' });
    const inactive = await addParent(w.student, { chatId: 714 });
    await Parent.updateOne({ _id: inactive.p.id }, { isActive: false });
    const other = await addParent(w.student2, { chatId: 715 });
    const res = await w.post(
      w.adminTok,
      body({ audience: { type: 'classes', classIds: [w.cls.id] } }),
    );
    await processAnnouncementsOnce();
    const got = await ParentAnnouncementReceipt.find({ announcementId: res.body.data.id });
    expect(got.map((g) => String(g.parentId))).toEqual([ok.p.id]);
    expect(await ParentAnnouncementReceipt.countDocuments({ parentId: other.p.id })).toBe(0);
  });

  it('notifyPrefs.announcements=false: oddiy e‘lon Telegramga ketmaydi (tg none), muhim e‘lon ketadi', async () => {
    const w = await world();
    const a = await addParent(w.student, { chatId: 721 });
    const b = await addParent(w.student, { chatId: 722 });
    await Parent.updateOne({ _id: a.p.id }, { 'notifyPrefs.announcements': false });
    await ParentLink.updateOne({ _id: b.link.id }, { 'notify.announcements': false });

    const normal = await publish(w);
    for (const x of [a, b]) {
      const r = await ParentAnnouncementReceipt.findOne({
        announcementId: normal,
        parentId: x.p.id,
      });
      expect(r?.tg).toBe('none');
    }
    expect(await ParentTelegramOutbox.countDocuments()).toBe(0);

    const important = await publish(w, { importance: 'important', title: 'Muhim' });
    for (const x of [a, b]) {
      const r = await ParentAnnouncementReceipt.findOne({
        announcementId: important,
        parentId: x.p.id,
      });
      expect(r?.tg).toBe('queued');
    }
    await flush();
    expect(fake.sent.map((s) => s.chatId).sort()).toEqual([721, 722]);
    expect(fake.sent[0]?.text).toContain('MUHIM');
    // ota-ona ilovada ikkalasini ham ko'radi
    expect((await pGet(await a.token(), '')).body.data).toHaveLength(2);
  });

  it('sendAfter: oddiy -> tun + ish kunlari, muhim -> faqat tun qoidasi (dam olish kunida darhol)', async () => {
    const w = await world();
    await addParent(w.student, { chatId: 731 });
    setNow(SUNDAY);
    const n = await publish(w);
    const imp = await publish(w, { importance: 'important', title: 'Muhim' });
    const nRow = await ParentTelegramOutbox.findOne({ dedupeKey: new RegExp(`^ann:${n}:`) });
    const iRow = await ParentTelegramOutbox.findOne({ dedupeKey: new RegExp(`^ann:${imp}:`) });
    // Yakshanba 12:00 Toshkent: oddiy keyingi ish kuni (dushanba) 07:00, muhim darhol
    expect(nRow?.sendAfter.toISOString()).toBe('2026-11-23T02:00:00.000Z');
    expect(iRow?.sendAfter.toISOString()).toBe('2026-11-22T07:00:00.000Z');
    // Tunda muhim e'lon ham 07:00 gacha kutadi
    setNow('2026-11-18T19:30:00Z'); // 00:30 Toshkent (payshanba)
    const imp2 = await publish(w, { importance: 'important', title: 'Muhim 2' });
    const row2 = await ParentTelegramOutbox.findOne({ dedupeKey: new RegExp(`^ann:${imp2}:`) });
    expect(row2?.sendAfter.toISOString()).toBe('2026-11-19T02:00:00.000Z');
  });

  it('matn: HTML qochiriladi, sarlavha ota-ona tilida, tugmalar (callback ann_ack:<receiptId>)', async () => {
    const w = await world();
    const ru = await addParent(w.student, { chatId: 741, locale: 'ru' });
    await addParent(w.student, { chatId: 742, locale: 'uz-Cyrl' });
    const la = await addParent(w.student, { chatId: 743 });
    const id = await publish(w, {
      title: 'A <b>&</b> B',
      body: 'Qator 1\nQator <script>2</script>',
      importance: 'important',
      expiresAt: '2026-11-25T09:00:00Z',
    });
    await flush();
    const by = (chat: number) => fake.sent.find((s) => s.chatId === chat);
    expect(by(741)?.text).toContain('📢 ВАЖНОЕ ОБЪЯВЛЕНИЕ</b> · Maktab');
    expect(by(742)?.text).toContain('📢 МУҲИМ ЭЪЛОН');
    expect(by(743)?.text).toContain("📢 MUHIM E'LON</b>");
    const t = by(743)?.text ?? '';
    expect(t).toContain('<b>A &lt;b&gt;&amp;&lt;/b&gt; B</b>');
    expect(t).toContain('Qator 1\nQator &lt;script&gt;2&lt;/script&gt;');
    expect(t).toContain('Amal qiladi: 25.11.2026 14:00');
    expect(by(741)?.text).toContain('Действует до: 25.11.2026 14:00');
    expect(by(743)?.opts?.parseMode).toBe('HTML');
    const rcLa = await ParentAnnouncementReceipt.findOne({ announcementId: id, parentId: la.p.id });
    const rcRu = await ParentAnnouncementReceipt.findOne({ announcementId: id, parentId: ru.p.id });
    expect(by(743)?.opts?.replyMarkup?.[0]).toEqual([
      { text: '✓ Tanishdim', data: `ann_ack:${rcLa?.id}` },
    ]);
    expect(by(741)?.opts?.replyMarkup?.[0]).toEqual([
      { text: '✓ Ознакомлен(а)', data: `ann_ack:${rcRu?.id}` },
    ]);
  });

  it('yetkazilish holati: yuborilsa receipt.tg=sent, doimiy xato bo‘lsa failed; stats jonli', async () => {
    const w = await world();
    await addParent(w.student, { chatId: 751 });
    await addParent(w.student, { chatId: 752 });
    const id = await publish(w);
    fake.sendErrors.push(null, new TelegramApiError('Bad Request', { code: 400 }));
    await flush();
    const tgs = (await ParentAnnouncementReceipt.find({ announcementId: id })).map((r) => r.tg);
    expect(tgs.sort()).toEqual(['failed', 'sent']);
    const res = await request(app).get(`${API}/${id}`).set(bearer(w.adminTok));
    expect(res.body.data.stats).toMatchObject({
      recipients: 2,
      tgSent: 1,
      tgFailed: 1,
      tgQueued: 0,
      noTelegram: 0,
      read: 0,
      acknowledged: 0,
    });
  });

  it('qaytarib olish: kutilayotgan outbox bekor, receipt tg=cancelled, ota-onaga 404; yuborilganga tegilmaydi', async () => {
    const w = await world();
    const a = await addParent(w.student, { chatId: 761 });
    const first = await publish(w, { title: 'Birinchi' });
    await flush(); // birinchisi yuborildi
    const id = await publish(w, { title: 'Ikkinchi' });
    const tok = await a.token();
    expect((await pGet(tok, `/${id}`)).status).toBe(200);
    const res = await request(app).post(`${API}/${id}/withdraw`).set(bearer(w.adminTok));
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('withdrawn');
    const row = await ParentTelegramOutbox.findOne({ dedupeKey: new RegExp(`^ann:${id}:`) });
    expect(row).toMatchObject({ status: 'failed', lastError: 'withdrawn' });
    expect((await ParentAnnouncementReceipt.findOne({ announcementId: id }))?.tg).toBe('cancelled');
    const before = fake.sent.length;
    await flush();
    expect(fake.sent.length).toBe(before);
    const firstRow = await ParentTelegramOutbox.findOne({
      dedupeKey: new RegExp(`^ann:${first}:`),
    });
    expect(firstRow?.status).toBe('sent');
    expect((await pGet(tok, `/${id}`)).status).toBe(404);
    expect((await pPost(tok, `/${id}/read`)).status).toBe(404);
    expect((await pPost(tok, `/${id}/ack`)).status).toBe(404);
    expect(ids(await pGet(tok, ''))).toEqual([first]);
    expect(await AuditLog.countDocuments({ action: 'parent_announcement.withdraw' })).toBe(1);
    // fon ishi hali bajarilmagan e'lonni qaytarish: receipt/xabar yaratilmaydi
    const pend = await w.post(w.adminTok, body({ title: 'Uchinchi' }));
    await request(app).post(`${API}/${pend.body.data.id}/withdraw`).set(bearer(w.adminTok));
    await processAnnouncementsOnce();
    expect(
      await ParentAnnouncementReceipt.countDocuments({ announcementId: pend.body.data.id }),
    ).toBe(0);
  });
});

describe('ota-ona API: izolyatsiya (begona holatlarda bir xil 404)', () => {
  it('begona ota-ona, boshqa maktab, uzilgan link, parents.enabled o‘chiq, withdrawn -> 404', async () => {
    const w = await world();
    const o = await world();
    const mine = await addParent(w.student, { chatId: 801 });
    const stranger = await addParent(w.student2, { chatId: 802 }); // shu maktab, boshqa sinf
    const foreign = await addParent(o.student, { chatId: 803 });
    const id = await publish(w, { audience: { type: 'classes', classIds: [w.cls.id] } });
    const tok = await mine.token();
    expect((await pGet(tok, `/${id}`)).status).toBe(200);
    for (const x of [stranger, foreign]) {
      const t = await x.token();
      for (const r of [
        await pGet(t, `/${id}`),
        await pPost(t, `/${id}/read`),
        await pPost(t, `/${id}/ack`),
      ]) {
        expect(r.status).toBe(404);
        expect(r.body.error.message).toBe('Farzand topilmadi');
      }
      expect((await pGet(t, '')).body.data).toHaveLength(0);
      expect((await pGet(t, '/unread-count')).body.data.count).toBe(0);
    }
    expect((await ParentAnnouncementReceipt.findOne({ parentId: mine.p.id }))?.readAt).toBeNull();
    expect((await pGet(tok, '/zzz')).status).toBe(400);
    expect((await pGet(tok, '/000000000000000000000000')).status).toBe(404);
    expect((await request(app).get('/api/v1/parent/announcements')).status).toBe(401);

    // uzilgan link
    await ParentLink.updateOne({ _id: mine.link.id }, { status: 'blocked' });
    expect((await pGet(tok, `/${id}`)).status).toBe(404);
    expect((await pGet(tok, '')).body.data).toHaveLength(0);
    await ParentLink.updateOne({ _id: mine.link.id }, { status: 'active' });
    expect((await pGet(tok, `/${id}`)).status).toBe(200);
    // parents.enabled o'chiq
    const key = { scope: 'school' as const, schoolId: w.school.id, key: 'parents' };
    await Setting.updateOne(key, { value: { enabled: false } });
    expect((await pGet(tok, `/${id}`)).status).toBe(404);
    expect((await pGet(tok, '/unread-count')).body.data.count).toBe(0);
    await Setting.updateOne(key, { value: { enabled: true } });
    expect((await pGet(tok, `/${id}`)).status).toBe(200);
    // ota-ona nofaol: token ishlamaydi
    await Parent.updateOne({ _id: mine.p.id }, { isActive: false });
    expect((await pGet(tok, `/${id}`)).status).toBe(401);
  });

  it('ko‘p maktabli ota-ona: har e‘lon o‘z maktabi nomi bilan; uzilgan farzandning e‘loni ko‘rinmaydi', async () => {
    const w = await world();
    const o = await world();
    const a = await addParent(w.student, { chatId: 811 });
    const link2 = await linkParent(a.p.id, o.student);
    const id1 = await publish(w, { title: 'Birinchi maktab' });
    const id2 = await publish(o, { title: 'Ikkinchi maktab' }, o.adminTok);
    const tok = await a.token();
    const list = (await pGet(tok, '')).body.data as { schoolName: string }[];
    expect(list.map((x) => x.schoolName).sort()).toEqual(
      [`Maktab ${w.school.slug}`, `Maktab ${o.school.slug}`].sort(),
    );
    await ParentLink.updateOne({ _id: link2.id }, { status: 'blocked' });
    expect(ids(await pGet(tok, ''))).toEqual([id1]);
    expect((await pGet(tok, `/${id2}`)).status).toBe(404);
  });

  it('javob shakli: schoolName, kimga, muallif roli; maxfiy maydon yo‘q; o‘qildi/tanishdim idempotent', async () => {
    const w = await world();
    const a = await addParent(w.student, { chatId: 821 });
    const id = await publish(w, { audience: { type: 'classes', classIds: [w.cls.id] } });
    const tid = await publish(
      w,
      { audience: { type: 'classes', classIds: [w.cls.id] }, title: 'Rahbardan' },
      w.teacherTok,
    );
    const tok = await a.token();
    const d = (await pGet(tok, `/${id}`)).body.data;
    expect(d).toMatchObject({
      id,
      body: 'Ertaga darslar 9:00 da boshlanadi.',
      importance: 'normal',
      schoolName: `Maktab ${w.school.slug}`,
      author: 'administration',
      expired: false,
      read: false,
      acknowledged: false,
      audience: { type: 'classes', classNames: ['5-A'], children: ['Karimov Aziz'] },
    });
    const text = JSON.stringify(d);
    for (const k of ['schoolId', 'authorId', 'parentId', 'linkIds', 'studentId', 'stats']) {
      expect(text).not.toContain(k);
    }
    expect((await pGet(tok, `/${tid}`)).body.data.author).toBe('homeroom');
    expect((await pGet(tok, '/unread-count')).body.data.count).toBe(2);

    const r1 = await pPost(tok, `/${id}/read`);
    expect(r1.body.data.read).toBe(true);
    setNow('2026-11-18T08:00:00Z');
    expect((await pPost(tok, `/${id}/read`)).body.data.readAt).toBe(r1.body.data.readAt);
    expect((await pGet(tok, '/unread-count')).body.data.count).toBe(1);
    const k = await pPost(tok, `/${tid}/ack`);
    expect(k.body.data).toMatchObject({ read: true, acknowledged: true });
    expect((await pGet(tok, '/unread-count')).body.data.count).toBe(0);
  });

  it('filtrlar, sahifalash; muddati o‘tgan e‘lon ro‘yxatda qoladi (expired), o‘qilmaganlar soniga kirmaydi', async () => {
    const w = await world();
    const a = await addParent(w.student, { chatId: 831 });
    const e1 = await publish(w, { title: 'Muddatli', expiresAt: '2026-11-19T07:00:00Z' });
    setNow('2026-11-18T07:01:00Z');
    const e2 = await publish(w, { title: 'Muhim', importance: 'important' });
    setNow('2026-11-18T07:02:00Z');
    const e3 = await publish(w, { title: 'Oddiy' });
    const tok = await a.token();
    expect((await pGet(tok, '/unread-count')).body.data.count).toBe(3);
    setNow('2026-11-20T07:00:00Z');
    expect((await pGet(tok, '/unread-count')).body.data.count).toBe(2);
    const all = await pGet(tok, '');
    expect(ids(all)).toEqual([e3, e2, e1]);
    expect(all.body.data.find((x: { id: string }) => x.id === e1).expired).toBe(true);
    expect(all.body.data[0].excerpt).toBeTruthy();
    expect(all.body.data[0].body).toBeUndefined();
    expect(ids(await pGet(tok, '?filter=important'))).toEqual([e2]);
    expect(ids(await pGet(tok, '?filter=unread'))).toEqual([e3, e2]);
    await pPost(tok, `/${e3}/read`);
    expect(ids(await pGet(tok, '?filter=unread'))).toEqual([e2]);
    const pg = (await pGet(tok, '?limit=2&page=2')).body;
    expect(pg.data).toHaveLength(1);
    expect(pg.meta).toMatchObject({ total: 3, page: 2, limit: 2, totalPages: 2 });
    expect((await pGet(tok, '?filter=bad')).status).toBe(400);
  });
});

describe('Telegram callback: Tanishdim', () => {
  async function setup() {
    const w = await world();
    const a = await addParent(w.student, { chatId: 901 });
    const b = await addParent(w.student, { chatId: 902 });
    const id = await publish(w);
    const ra = await ParentAnnouncementReceipt.findOne({ announcementId: id, parentId: a.p.id });
    const rb = await ParentAnnouncementReceipt.findOne({ announcementId: id, parentId: b.p.id });
    return { w, a, b, id, ra, rb };
  }
  const cb = (chatId: number, receiptId: unknown) =>
    handleAnnouncementCallback({ chatId, chatType: 'private', data: `ann_ack:${receiptId}` });

  it('egasi bosganda ackAt+readAt qo‘yiladi, tugma "Tanishildi · HH:MM" ga almashadi; takror bosish idempotent', async () => {
    const { ra } = await setup();
    const r = await cb(901, ra?.id);
    expect(r?.answer).toBeTruthy();
    expect(r?.editKeyboard?.[0]?.[0]).toEqual({ text: '✓ Tanishildi · 12:00', data: 'ann_done' });
    const doc = await ParentAnnouncementReceipt.findById(ra?.id);
    expect(doc?.ackAt?.toISOString()).toBe('2026-11-18T07:00:00.000Z');
    expect(doc?.readAt).toBeTruthy();
    setNow('2026-11-18T08:00:00Z');
    await cb(901, ra?.id);
    const again = await ParentAnnouncementReceipt.findById(ra?.id);
    expect(again?.ackAt?.toISOString()).toBe('2026-11-18T07:00:00.000Z');
  });

  it('begona chatId, yaroqsiz id, qaytarilgan e‘lon, uzilgan link: faqat answer, ack yo‘q', async () => {
    const { w, a, ra, rb, id } = await setup();
    expect((await cb(902, ra?.id))?.editKeyboard).toBeUndefined(); // boshqa ota-onaning chati
    expect((await cb(999999, ra?.id))?.editKeyboard).toBeUndefined(); // umuman begona chat
    expect((await cb(901, 'zzz'))?.editKeyboard).toBeUndefined();
    expect((await cb(901, '000000000000000000000000'))?.editKeyboard).toBeUndefined();
    expect((await ParentAnnouncementReceipt.findById(ra?.id))?.ackAt).toBeNull();
    expect((await ParentAnnouncementReceipt.findById(rb?.id))?.ackAt).toBeNull();
    // guruh chati / boshqa prefiks
    const grp = { chatId: 901, chatType: 'group', data: `ann_ack:${ra?.id}` };
    expect(await handleAnnouncementCallback(grp)).toBeNull();
    const other = { chatId: 901, chatType: 'private', data: 'pn:a' };
    expect(await handleAnnouncementCallback(other)).toBeNull();
    // uzilgan link
    await ParentLink.updateOne({ _id: a.link.id }, { status: 'blocked' });
    expect((await cb(901, ra?.id))?.editKeyboard).toBeUndefined();
    await ParentLink.updateOne({ _id: a.link.id }, { status: 'active' });
    // qaytarilgan e'lon
    await request(app).post(`${API}/${id}/withdraw`).set(bearer(w.adminTok));
    expect((await cb(901, ra?.id))?.editKeyboard).toBeUndefined();
    expect((await ParentAnnouncementReceipt.findById(ra?.id))?.ackAt).toBeNull();
  });

  it('chat uzilgan (chatId yo‘q) ota-ona ack qila olmaydi', async () => {
    const { a, ra } = await setup();
    await Parent.updateOne({ _id: a.p.id }, { 'telegram.chatId': null });
    expect((await cb(901, ra?.id))?.editKeyboard).toBeUndefined();
    expect((await ParentAnnouncementReceipt.findById(ra?.id))?.ackAt).toBeNull();
  });
});

describe('admin: statistika va oluvchilar', () => {
  it('stats o‘qish/tanishish bilan yangilanadi; recipients telefon/chatId qaytarmaydi, filtrlanadi', async () => {
    const w = await world();
    const a = await addParent(w.student, { chatId: 951 });
    const b = await addParent(w.student2);
    await addParent(w.student);
    const id = await publish(w);
    await pPost(await a.token(), `/${id}/read`);
    await pPost(await b.token(), `/${id}/ack`);
    const g = await request(app).get(`${API}/${id}`).set(bearer(w.adminTok));
    expect(g.body.data.stats).toEqual({
      recipients: 3,
      tgQueued: 1,
      tgSent: 0,
      tgFailed: 0,
      noTelegram: 2,
      read: 2,
      acknowledged: 1,
    });
    const rec = await request(app).get(`${API}/${id}/recipients`).set(bearer(w.adminTok));
    expect(rec.body.data).toHaveLength(3);
    const text = JSON.stringify(rec.body);
    expect(text).not.toContain(a.phone);
    expect(text).not.toContain('951');
    expect(text).not.toContain('chatId');
    expect(text).not.toContain('phone');
    const row = rec.body.data.find((r: { tg: string }) => r.tg === 'queued');
    expect(row).toMatchObject({
      parentName: a.p.fullName,
      children: [{ fullName: 'Karimov Aziz', className: '5-A' }],
    });
    expect(row.readAt).toBeTruthy();
    expect(row.ackAt).toBeNull();
    const unread = await request(app)
      .get(`${API}/${id}/recipients?filter=unread`)
      .set(bearer(w.adminTok));
    expect(unread.body.data).toHaveLength(1);
    const unack = await request(app)
      .get(`${API}/${id}/recipients?filter=unacknowledged&limit=1`)
      .set(bearer(w.adminTok));
    expect(unack.body.meta).toMatchObject({ total: 2, limit: 1, totalPages: 2 });
    expect((await request(app).get(`${API}/zzz`).set(bearer(w.adminTok))).status).toBe(400);
  });

  it('boshqa maktab foydalanuvchisi (ruxsatli) e‘lonni ko‘rmaydi', async () => {
    const w = await world();
    const s2 = await makeSchool(`x${++seq}`);
    await makeYear(s2.id);
    const u = await makeUser({
      username: `xo${++seq}`,
      role: 'school_admin',
      schoolId: s2.id,
      permissions: ['parents.announce'],
    });
    const tok = (await login(u.username)).token;
    const r = await w.post(w.adminTok, body());
    const res = await request(app).get(`${API}/${r.body.data.id}`).set(bearer(tok));
    expect(res.status).toBe(404);
  });
});
