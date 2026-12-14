import type { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { TeacherActivityDaily } from '../src/models/TeacherActivityDaily';
import { TeacherWarning } from '../src/models/TeacherWarning';
import { TeacherWarningEval } from '../src/models/TeacherWarningEval';
import { TelegramBotConfig } from '../src/models/TelegramBotConfig';
import { TelegramOutbox } from '../src/models/TelegramOutbox';
import { User } from '../src/models/User';
import { settingsStore } from '../src/modules/settings/settings.store';
import { runWarningEvaluations } from '../src/modules/teacher-activity/activity.warnings.job';
import { evaluateWeek } from '../src/modules/teacher-activity/activity.warnings.service';
import { getTelegramSettings } from '../src/modules/telegram/telegram.schedule';
import { encryptToken } from '../src/modules/telegram/telegram.crypto';
import { telegramManager } from '../src/modules/telegram/telegram.manager';
import { clock } from '../src/utils/clock';
import { app, bearer, login, makeSchool, makeUser, useTestDb } from './helpers';
import { FakeTelegram, uninstallTelegram, VALID_TOKEN } from './helpers/telegram';

useTestDb();

type Doc = { id: string; _id: Types.ObjectId };
// 2026-10-14 chorshanba, 12:00 Toshkent. O'tgan hafta: 2026-10-05 .. 2026-10-11
const NOW = new Date('2026-10-14T07:00:00Z');
const NIGHT = new Date('2026-10-14T18:30:00Z'); // 23:30 Toshkent
const W0 = '2026-10-05';
const W_1 = '2026-09-28';
const W_2 = '2026-09-21';
const W_3 = '2026-09-14';

let fake: FakeTelegram;
let school: Doc, school2: Doc;
let t1: Doc, t2: Doc, t3: Doc, outsider: Doc;
let admin: Doc, noPerm: Doc, root: Doc;
let tokAdmin: string,
  tokNoPerm: string,
  tokT1: string,
  tokT2: string,
  tokRoot: string,
  tokAdmin2: string;

const put = (key: string, values: object | null, schoolId = school.id) =>
  settingsStore.set('school', schoolId, key, values as Record<string, unknown>, root.id);
const enable = (extra: object = {}, schoolId = school.id) =>
  put('teacherActivity', { enabled: true, ...extra }, schoolId);

interface RowOpts {
  planned: number;
  graded: number;
  attended?: number | null;
  late?: { n: number; days: number };
  date?: string;
}
/** Haftaning bitta kuniga (yoki berilgan sanaga) qator yozadi */
const daily = (teacher: Doc, weekKey: string, o: RowOpts, schoolId = school._id) =>
  TeacherActivityDaily.create({
    schoolId,
    teacherId: teacher._id,
    date: o.date ?? weekKey,
    planned: o.planned,
    graded: o.graded,
    attended: o.attended ?? null,
    lateBuckets: { d0: o.late ? 0 : 0, d1: 0, d2_3: o.late?.n ?? 0, d4p: 0 },
    lateDaysSum: o.late?.days ?? 0,
    computedAt: new Date(),
  });

const warns = (q: object = {}) => TeacherWarning.find({ schoolId: school._id, ...q }).lean();
const outbox = () => TelegramOutbox.find().sort({ _id: 1 }).lean();
const link = (id: string, chatId: number) =>
  User.updateOne({ _id: id }, { 'telegram.chatId': chatId, 'telegram.linkedAt': new Date() });

const api = (method: 'get' | 'post' | 'put', url: string, token: string) =>
  request(app)[method](`/api/v1${url}`).set(bearer(token));

beforeEach(async () => {
  clock.set(() => NOW);
  fake = new FakeTelegram();
  fake.install();
  await telegramManager.reload();
  school = await makeSchool('wa');
  school2 = await makeSchool('wb');
  t1 = await makeUser({ username: 'wt1', role: 'teacher', schoolId: school.id });
  await User.updateOne({ _id: t1.id }, { fullName: 'Aliyev <b>Ali' });
  t2 = await makeUser({ username: 'wt2', role: 'teacher', schoolId: school.id });
  t3 = await makeUser({ username: 'wt3', role: 'teacher', schoolId: school.id });
  outsider = await makeUser({ username: 'wout', role: 'teacher', schoolId: school2.id });
  admin = await makeUser({
    username: 'wadmin',
    role: 'school_admin',
    schoolId: school.id,
    permissions: ['teachers.activity'],
  });
  noPerm = await makeUser({ username: 'wnoperm', role: 'school_admin', schoolId: school.id });
  await makeUser({
    username: 'wadmin2',
    role: 'school_admin',
    schoolId: school2.id,
    permissions: ['teachers.activity'],
  });
  root = await makeUser({ username: 'wroot', role: 'superadmin' });
  [tokAdmin, tokNoPerm, tokT1, tokT2, tokRoot, tokAdmin2] = await Promise.all(
    ['wadmin', 'wnoperm', 'wt1', 'wt2', 'wroot', 'wadmin2'].map(
      async (u) => (await login(u)).token,
    ),
  );
  void outsider;
  void t3;
});
afterAll(uninstallTelegram);

async function startBot() {
  await TelegramBotConfig.create({
    key: 'platform',
    tokenEnc: encryptToken(VALID_TOKEN),
    tokenLast4: VALID_TOKEN.slice(-4),
    botUsername: 'yuksalish_test_bot',
    enabled: true,
  });
  await telegramManager.reload();
}

describe('sozlama', () => {
  it('standart: o`chiq; faqat superadmin yozadi (school_admin 403); noto`g`ri qiymat 400', async () => {
    const r = await api('get', '/settings/teacherActivity', tokAdmin);
    expect(r.status).toBe(200);
    expect(r.body.data.effective).toEqual({
      enabled: false,
      minGradedPct: 70,
      minAttendancePct: 90,
      maxAvgLateDays: 2,
      minPlannedLessons: 4,
      evaluateWeekday: 3,
      evaluateTime: '09:00',
      warnMode: 'approve',
      consecutiveWeeksToEscalate: 3,
      notifyTeacher: true,
      notifyAdmins: true,
    });
    const body = { scope: 'school', schoolId: school.id, values: { enabled: true } };
    expect((await api('put', '/settings/teacherActivity', tokAdmin).send(body)).status).toBe(403);
    expect((await api('put', '/settings/teacherActivity', tokRoot).send(body)).status).toBe(200);
    const bad = async (values: object) =>
      (
        await api('put', '/settings/teacherActivity', tokRoot).send({
          scope: 'school',
          schoolId: school.id,
          values,
        })
      ).status;
    expect(await bad({ minGradedPct: 101 })).toBe(400);
    expect(await bad({ minAttendancePct: -1 })).toBe(400);
    expect(await bad({ evaluateTime: '9:00' })).toBe(400);
    expect(await bad({ evaluateWeekday: 8 })).toBe(400);
    expect(await bad({ warnMode: 'x' })).toBe(400);
  });
});

describe('baholash', () => {
  it('chegaralar: 70% da nomzod emas, 60% nomzod; min darsdan kam: nomzod yo`q', async () => {
    await enable();
    await daily(t1, W0, { planned: 10, graded: 6 });
    await daily(t2, W0, { planned: 10, graded: 7 });
    await daily(t3, W0, { planned: 3, graded: 0 });
    const r = await evaluateWeek(school.id, W0);
    expect(r).toMatchObject({ skipped: null, created: 1, candidates: 1, sent: 0 });
    const w = await warns();
    expect(w).toHaveLength(1);
    expect(String(w[0]!.teacherId)).toBe(t1.id);
    expect(w[0]).toMatchObject({
      weekKey: W0,
      level: 1,
      status: 'candidate',
      reasons: ['graded'],
      metrics: { planned: 10, graded: 6, gradedPct: 60 },
    });
  });

  it('daily rejimda davomat sababi yo`q; lesson rejimda bor', async () => {
    await enable();
    await daily(t1, W0, { planned: 10, graded: 9, attended: 2 });
    await evaluateWeek(school.id, W0);
    expect(await warns()).toHaveLength(0);
    await settingsStore.set('school', school.id, 'attendance', { mode: 'lesson' }, root.id);
    await evaluateWeek(school.id, W0);
    const w = await warns();
    expect(w).toHaveLength(1);
    expect(w[0]!.reasons).toEqual(['attendance']);
    expect(w[0]!.metrics.attendedPct).toBe(20);
  });

  it('kechikish: o`rtacha 3 kun > 2 => late sababi', async () => {
    await enable();
    await daily(t1, W0, { planned: 10, graded: 10, late: { n: 4, days: 12 } });
    await evaluateWeek(school.id, W0);
    const w = await warns();
    expect(w[0]!.reasons).toEqual(['late']);
    expect(w[0]!.metrics.avgLateDays).toBe(3);
  });

  it('pending kun (backdate oynasi yopilmagan) bo`lsa baholanmaydi; hafta tugamagan bo`lsa ham', async () => {
    await enable();
    clock.set(() => new Date('2026-10-12T07:00:00Z')); // dushanba: pendingFrom = 09-oktabr
    await daily(t1, W0, { planned: 10, graded: 1 });
    await daily(t1, W0, { planned: 2, graded: 0, date: '2026-10-10' });
    expect((await evaluateWeek(school.id, W0)).skipped).toBe('pending');
    expect(await warns()).toHaveLength(0);
    expect(await TeacherWarningEval.countDocuments()).toBe(0);
    expect((await evaluateWeek(school.id, '2026-10-12')).skipped).toBe('not_finished');
  });

  it('level oshadi va 3 da to`xtaydi; uzilgan zanjir (rad etilgan) 1 dan boshlanadi', async () => {
    await enable({ consecutiveWeeksToEscalate: 5 });
    for (const w of [W_3, W_2, W_1, W0]) await daily(t1, w, { planned: 10, graded: 1 });
    for (const w of [W_3, W_2, W_1, W0]) await evaluateWeek(school.id, w);
    const levels = (await warns({ teacherId: t1._id })).sort((a, b) =>
      a.weekKey.localeCompare(b.weekKey),
    );
    expect(levels.map((x) => x.level)).toEqual([1, 2, 3, 3]);

    await TeacherWarning.deleteMany({});
    await TeacherWarning.updateOne(
      { schoolId: school._id, teacherId: t1._id, weekKey: W_1 },
      { $setOnInsert: { level: 2, status: 'dismissed' } },
      { upsert: true },
    );
    await evaluateWeek(school.id, W0);
    expect((await warns({ weekKey: W0 }))[0]!.level).toBe(1);
  });

  it('consecutiveWeeksToEscalate=2: ikkinchi haftada darhol 3-daraja', async () => {
    await enable({ consecutiveWeeksToEscalate: 2 });
    for (const w of [W_1, W0]) await daily(t1, w, { planned: 10, graded: 1 });
    await evaluateWeek(school.id, W_1);
    await evaluateWeek(school.id, W0);
    expect((await warns({ weekKey: W0 }))[0]!.level).toBe(3);
  });

  it('idempotent: qayta baholash yangi yozuv yaratmaydi; dismissed/sent ga tegilmaydi', async () => {
    await enable();
    await daily(t1, W0, { planned: 10, graded: 1 });
    await daily(t2, W0, { planned: 10, graded: 1 });
    await evaluateWeek(school.id, W0);
    await TeacherWarning.updateOne(
      { teacherId: t1._id },
      { status: 'dismissed', dismissReason: 'sabab' },
    );
    await TeacherWarning.updateOne({ teacherId: t2._id }, { status: 'sent' });
    // ma'lumot o'zgargan bo'lsa ham muzlatilgan nusxa o'zgarmaydi
    await TeacherActivityDaily.updateMany({}, { graded: 10 });
    const r = await evaluateWeek(school.id, W0);
    expect(r.created).toBe(0);
    const w = await warns();
    expect(w).toHaveLength(2);
    expect(w.find((x) => String(x.teacherId) === t1.id)).toMatchObject({
      status: 'dismissed',
      metrics: { graded: 1 },
    });
    expect(w.find((x) => String(x.teacherId) === t2.id)?.status).toBe('sent');
  });

  it('enabled=false va warnMode=off: hech narsa', async () => {
    await daily(t1, W0, { planned: 10, graded: 1 });
    expect((await evaluateWeek(school.id, W0)).skipped).toBe('disabled');
    await enable({ warnMode: 'off' });
    expect((await evaluateWeek(school.id, W0)).skipped).toBe('disabled');
    expect(await warns()).toHaveLength(0);
    expect(await TeacherWarningEval.countDocuments()).toBe(0);
  });

  it('auto rejim: darhol sent va o`qituvchiga navbat', async () => {
    await startBot();
    await link(t1.id, 5001);
    await enable({ warnMode: 'auto' });
    await daily(t1, W0, { planned: 18, graded: 9 });
    const r = await evaluateWeek(school.id, W0);
    expect(r).toMatchObject({ created: 1, sent: 1, candidates: 0 });
    const w = (await warns())[0]!;
    expect(w.status).toBe('sent');
    expect(w.sentAt).toBeTruthy();
    const rows = (await outbox()).filter((o) => o.kind === 'teacher_activity');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.dedupeKey).toBe(`tact:${w._id}`);
    // qayta baholash takroriy xabar yaratmaydi
    await evaluateWeek(school.id, W0);
    expect((await outbox()).filter((o) => o.kind === 'teacher_activity')).toHaveLength(1);
  });
});

describe('yuborish va rad etish (API)', () => {
  let wid: string;
  beforeEach(async () => {
    await enable();
    await daily(t1, W0, { planned: 18, graded: 9 });
    await evaluateWeek(school.id, W0);
    wid = String((await warns())[0]!._id);
    await startBot();
    await link(t1.id, 5001);
  });

  it('send: sent, audit, outbox matni raqamli va HTML-xavfsiz, o`qituvchi ilovada ko`radi', async () => {
    const r = await api('post', `/teacher-activity/warnings/${wid}/send`, tokAdmin);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ status: 'sent', decidedBy: admin.id });
    const rows = await outbox();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'teacher_activity',
      dedupeKey: `tact:${wid}`,
      chatId: 5001,
    });
    expect(rows[0]!.text).toContain('18 darsdan 9 tasiga baho qo‘yilgan');
    expect(rows[0]!.text).toContain('Aliyev &lt;b&gt;Ali');
    expect(rows[0]!.sendAfter.getTime()).toBe(NOW.getTime()); // 12:00: oynaning ichida
    expect(await AuditLog.countDocuments({ action: 'teacher_activity.warning_sent' })).toBe(1);

    const mine = await api('get', '/teacher-activity/me/warnings', tokT1);
    expect(mine.body.data.warnings).toHaveLength(1);
    expect(mine.body.data.warnings[0]).toMatchObject({ id: wid, seenAt: null });
    expect(mine.body.data.warnings[0].decidedBy).toBeUndefined();
    const seen = await api('post', `/teacher-activity/me/warnings/${wid}/seen`, tokT1);
    expect(seen.status).toBe(200);
    expect((await TeacherWarning.findById(wid))!.seenAt).toBeTruthy();
  });

  it('tunda yuborilsa ertalab 08:00 ga (Toshkent) ko`chadi', async () => {
    clock.set(() => NIGHT);
    await api('post', `/teacher-activity/warnings/${wid}/send`, tokAdmin).expect(200);
    const row = (await outbox())[0]!;
    expect(row.sendAfter.toISOString()).toBe('2026-10-15T03:00:00.000Z'); // payshanba 08:00
  });

  it('ikki parallel send: bitta outbox qatori, biri 409', async () => {
    const rs = await Promise.all([
      api('post', `/teacher-activity/warnings/${wid}/send`, tokAdmin),
      api('post', `/teacher-activity/warnings/${wid}/send`, tokRoot).set('X-School-Id', school.id),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await TelegramOutbox.countDocuments({ kind: 'teacher_activity' })).toBe(1);
    expect(await AuditLog.countDocuments({ action: 'teacher_activity.warning_sent' })).toBe(1);
  });

  it('notifyTeacher=false: sent, lekin Telegram xabari yo`q', async () => {
    await enable({ notifyTeacher: false });
    await api('post', `/teacher-activity/warnings/${wid}/send`, tokAdmin).expect(200);
    expect(await TelegramOutbox.countDocuments({ kind: 'teacher_activity' })).toBe(0);
    expect(
      (await api('get', '/teacher-activity/me/warnings', tokT1)).body.data.warnings,
    ).toHaveLength(1);
  });

  it('dismiss: sabab majburiy; faqat candidate dan; keyin send 409; o`qituvchi ko`rmaydi', async () => {
    const url = `/teacher-activity/warnings/${wid}/dismiss`;
    expect((await api('post', url, tokAdmin).send({})).status).toBe(400);
    expect((await api('post', url, tokAdmin).send({ reason: 'x'.repeat(201) })).status).toBe(400);
    const r = await api('post', url, tokAdmin).send({ reason: 'Kasal bo‘lgan' });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ status: 'dismissed', dismissReason: 'Kasal bo‘lgan' });
    expect((await api('post', url, tokAdmin).send({ reason: 'yana' })).status).toBe(409);
    expect((await api('post', `/teacher-activity/warnings/${wid}/send`, tokAdmin)).status).toBe(
      409,
    );
    expect(await AuditLog.countDocuments({ action: 'teacher_activity.warning_dismissed' })).toBe(1);
    expect(await TelegramOutbox.countDocuments({ kind: 'teacher_activity' })).toBe(0);
    expect(
      (await api('get', '/teacher-activity/me/warnings', tokT1)).body.data.warnings,
    ).toHaveLength(0);
  });

  it('ro`yxat filtrlari', async () => {
    const all = await api('get', '/teacher-activity/warnings', tokAdmin);
    expect(all.body.data.warnings).toHaveLength(1);
    expect(all.body.data.warnings[0].teacherName).toBe('Aliyev <b>Ali');
    const q = (s: string) => api('get', `/teacher-activity/warnings?${s}`, tokAdmin);
    expect((await q('status=sent')).body.data.warnings).toHaveLength(0);
    expect((await q(`status=candidate&weekKey=${W0}`)).body.data.warnings).toHaveLength(1);
    expect((await q(`teacherId=${t2.id}`)).body.data.warnings).toHaveLength(0);
    expect((await q('weekKey=2026-10-06')).status).toBe(400); // dushanba emas
    expect((await q('status=zzz')).status).toBe(400);
  });
});

describe('izolyatsiya va ruxsat', () => {
  let wid: string;
  beforeEach(async () => {
    await enable();
    await daily(t1, W0, { planned: 10, graded: 1 });
    await daily(t2, W0, { planned: 10, graded: 1 });
    await evaluateWeek(school.id, W0);
    wid = String((await warns({ teacherId: t1._id }))[0]!._id);
  });

  it('boshqa maktab admini: ro`yxat bo`sh, send/dismiss 404', async () => {
    expect(
      (await api('get', '/teacher-activity/warnings', tokAdmin2)).body.data.warnings,
    ).toHaveLength(0);
    expect((await api('post', `/teacher-activity/warnings/${wid}/send`, tokAdmin2)).status).toBe(
      404,
    );
    expect(
      (
        await api('post', `/teacher-activity/warnings/${wid}/dismiss`, tokAdmin2).send({
          reason: 'a',
        })
      ).status,
    ).toBe(404);
    expect((await TeacherWarning.findById(wid))!.status).toBe('candidate');
  });

  it('ruxsatsiz school_admin va o`qituvchi 403; evaluate faqat superadmin', async () => {
    expect((await api('get', '/teacher-activity/warnings', tokNoPerm)).status).toBe(403);
    expect((await api('post', `/teacher-activity/warnings/${wid}/send`, tokNoPerm)).status).toBe(
      403,
    );
    expect((await api('get', '/teacher-activity/warnings', tokT1)).status).toBe(403);
    expect((await api('post', `/teacher-activity/warnings/${wid}/send`, tokT1)).status).toBe(403);
    expect(
      (await api('post', '/teacher-activity/warnings/evaluate', tokAdmin).send({})).status,
    ).toBe(403);
    expect((await api('get', '/teacher-activity/me/warnings', tokAdmin)).status).toBe(403);
  });

  it('o`qituvchi boshqaning ogohlantirishini ko`rmaydi va seen qila olmaydi', async () => {
    await TeacherWarning.updateMany({}, { status: 'sent' });
    const mine = await api('get', '/teacher-activity/me/warnings', tokT2);
    expect(mine.body.data.warnings).toHaveLength(1);
    expect(mine.body.data.warnings[0].id).not.toBe(wid);
    expect((await api('post', `/teacher-activity/me/warnings/${wid}/seen`, tokT2)).status).toBe(
      404,
    );
    expect((await TeacherWarning.findById(wid))!.seenAt).toBeNull();
  });

  it('superadmin qo`lda baholaydi (weekKey ixtiyoriy); dushanba bo`lmasa 400', async () => {
    await TeacherWarning.deleteMany({});
    await TeacherWarningEval.deleteMany({});
    // evaluate avval kunlik qatorlarni qayta hisoblaydi: qo'lda kiritilgan qatorlar tozalanadi, nomzod chiqmaydi
    const r = await api('post', '/teacher-activity/warnings/evaluate', tokRoot)
      .set('X-School-Id', school.id)
      .send({ weekKey: W0 });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ weekKey: W0, skipped: null });
    const d = await api('post', '/teacher-activity/warnings/evaluate', tokRoot)
      .set('X-School-Id', school.id)
      .send({ weekKey: '2026-10-06' });
    expect(d.status).toBe(400);
    const def = await api('post', '/teacher-activity/warnings/evaluate', tokRoot)
      .set('X-School-Id', school.id)
      .send({});
    expect(def.body.data.weekKey).toBe(W0);
  });
});

describe('rahbariyat yig`masi', () => {
  beforeEach(async () => {
    await startBot();
    await link(admin.id, 7001);
    await link(noPerm.id, 7002);
    await link(root.id, 7003);
    await enable();
    await daily(t1, W0, { planned: 10, graded: 1 });
    await daily(t2, W0, { planned: 10, graded: 9 });
    await daily(t3, W0, { planned: 10, graded: 2 });
  });
  const sums = async () => (await outbox()).filter((o) => o.kind === 'teacher_activity_summary');

  it('faqat teachers.activity li admin; bitta; qayta baholashda takrorlanmaydi; obunachi superadmin ham', async () => {
    await User.updateOne({ _id: root.id }, { 'telegram.reportScope': 'all' });
    await evaluateWeek(school.id, W0);
    const s = await sums();
    expect(s.map((x) => x.chatId).sort()).toEqual([7001, 7003]);
    expect(s[0]!.text).toContain('Tasdiq kutayotgan nomzodlar: 2');
    expect(s[0]!.dedupeKey).toBe(`tactsum:${school.id}:${admin.id}:${W0}`);
    await evaluateWeek(school.id, W0);
    expect(await sums()).toHaveLength(2);
  });

  it('3-daraja o`qituvchi ismlari yig`mada', async () => {
    await enable({ consecutiveWeeksToEscalate: 1 });
    await evaluateWeek(school.id, W0);
    const s = await sums();
    expect(s).toHaveLength(1);
    expect(s[0]!.text).toContain('3-daraja');
    expect(s[0]!.text).toContain('Aliyev &lt;b&gt;Ali');
  });

  it('notifyAdmins=false yoki notify.teacherActivity=false: yig`ma yo`q; nomzod bo`lmasa ham yo`q', async () => {
    await enable({ notifyAdmins: false });
    await evaluateWeek(school.id, W0);
    expect(await sums()).toHaveLength(0);
    await enable({ notifyAdmins: true });
    await put('telegram', { notify: { teacherActivity: false } });
    await evaluateWeek(school.id, W0);
    expect(await sums()).toHaveLength(0);
    await put('telegram', null);
    await TeacherActivityDaily.updateMany({}, { graded: 10 });
    await TeacherWarning.deleteMany({});
    await evaluateWeek(school.id, W0);
    expect(await sums()).toHaveLength(0);
  });

  it('eski telegram sozlamasi (notify da yangi kalit yo`q) buzilmaydi: standart true', async () => {
    await put('telegram', { notify: { dailyReport: false } });
    const s = await getTelegramSettings(school.id);
    expect(s.notify.teacherActivity).toBe(true);
    expect(s.notify.dailyReport).toBe(false);
    await evaluateWeek(school.id, W0);
    expect(await sums()).toHaveLength(1);
  });
});

describe('soatlik job', () => {
  it('vaqti kelgan maktabni bir marta baholaydi; o`chiq maktabga tegmaydi; erta soatda hech narsa', async () => {
    await enable();
    await enable({}, school2.id);
    await put('teacherActivity', { enabled: false }, school2.id);
    // chorshanba 08:00 Toshkent: hali erta
    expect((await runWarningEvaluations(new Date('2026-10-14T03:00:00Z'))).checked).toBe(0);
    // 09:00
    const r = await runWarningEvaluations(new Date('2026-10-14T04:00:00Z'));
    expect(r).toMatchObject({ weekKey: W0, checked: 1, evaluated: 1, errors: 0 });
    expect(await TeacherWarningEval.countDocuments({ schoolId: school._id, weekKey: W0 })).toBe(1);
    expect(await TeacherWarningEval.countDocuments({ schoolId: school2._id })).toBe(0);
    // qayta ishga tushirish: baholanmaydi
    expect((await runWarningEvaluations(new Date('2026-10-14T05:00:00Z'))).checked).toBe(0);
    // payshanba: shu hafta baholangan bo'lsa ham qayta emas
    expect((await runWarningEvaluations(new Date('2026-10-15T04:00:00Z'))).checked).toBe(0);
  });

  it('o`tkazib yuborilgan kun (server o`chiq): keyingi soatlarda ushlab oladi', async () => {
    await enable();
    const r = await runWarningEvaluations(new Date('2026-10-16T10:00:00Z')); // juma
    expect(r.evaluated).toBe(1);
  });
});
