import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { ExamAttempt } from '../src/models/ExamAttempt';
import { ExamAttemptArchive } from '../src/models/ExamAttemptArchive';
import { ExamSession } from '../src/models/ExamSession';
import { decryptPin } from '../src/modules/exams/sessions/pin';
import { recomputeDeadlines } from '../src/modules/exams/sessions/sessions.service';
import { settingsStore } from '../src/modules/settings/settings.store';
import { clock } from '../src/utils/clock';
import {
  app,
  assignSubject,
  bearer,
  login,
  makeClass,
  makeSchool,
  makeStudent,
  makeSubject,
  makeUser,
  makeYear,
  useTestDb,
} from './helpers';

useTestDb();

type Doc = { id: string };
let school: Awaited<ReturnType<typeof makeSchool>>;
let math: Doc;
let admin = '';
let oadmin = '';
let root = '';
let tsup = '';
let tout = '';
let tsupId = '';
let topic: Doc;
let c7a: Doc;

const adm = (m: 'get' | 'post' | 'patch', url: string, t: string, body?: object) => {
  const r = request(app)[m](`/api/v1/exams${url}`).set(bearer(t)).set('X-School-Id', school.id);
  return body ? r.send(body) : r;
};
const ec = async (m: 'get' | 'post' | 'put', url: string, token: string | null, body?: object) => {
  let r = request(app)[m](`/api/v1/exam-client${url}`).set('X-Forwarded-For', '10.0.0.1');
  if (token) r = r.set('Authorization', `Bearer ${token}`);
  return body ? await r.send(body) : await r;
};
const text = (t: string) => [{ type: 'text', text: t }];
const mkQ = async (extra: Record<string, unknown>) => {
  const r = await adm('post', '/questions', admin, {
    topicId: topic.id,
    status: 'active',
    sharing: { mode: 'subject' },
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data.id as string;
};

interface Setup {
  id: string;
  code: string;
  start: Date;
  pins: Record<string, { pin: string; key: string }>;
}

async function setup() {
  const opts = [
    { id: 'a', content: text('A') },
    { id: 'b', content: text('B') },
    { id: 'c', content: text('C') },
  ];
  const mk = (t: string, right: string) =>
    mkQ({
      type: 'single',
      content: text(t),
      options: opts,
      answer: { optionId: right },
      points: 2,
    });
  const q = [await mk('Birinchi', 'b'), await mk('Ikkinchi', 'a'), await mk('Uchinchi', 'c')];
  for (let i = 0; i < 3; i++) await makeStudent(school.id, c7a.id, `Oquvchi ${i + 1}`);
  const start = new Date(Date.now() + 3_600_000);
  const created = await adm('post', '/sessions', admin, {
    title: 'Qayta sinov',
    type: 'quarter',
    subjectId: math.id,
    classIds: [c7a.id],
    sections: [{ title: 'B', items: [{ kind: 'manual', questionIds: q }] }],
    scheduledStart: start.toISOString(),
    durationMin: 40,
    resultsMode: 'score',
    shuffleQuestions: false,
    shuffleOptions: false,
    supervisorIds: [tsupId],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = created.body.data.id as string;
  await adm('post', `/sessions/${id}/participants`, admin, { classIds: [c7a.id] });
  expect((await adm('post', `/sessions/${id}/submit`, admin)).status).toBe(200);
  const doc = (await ExamSession.findById(id))!;
  const pins: Setup['pins'] = {};
  for (const p of doc.participants)
    pins[p.fullName] = { pin: decryptPin(p.pinEnc, id)!, key: p.key };
  return { id, code: doc.code!, start, pins } as Setup;
}

const at = (d: Date) => clock.set(() => d);
const mins = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);

async function join(s: Setup, name: string, device = 'device-aaaaaaaa') {
  return ec('post', '/join', null, { code: s.code, pin: s.pins[name]!.pin, deviceId: device });
}
async function joinStart(s: Setup, name: string) {
  const j = await join(s, name);
  expect(j.status, JSON.stringify(j.body)).toBe(200);
  const token = j.body.data.token as string;
  const st = await ec('post', '/start', token);
  expect(st.status, JSON.stringify(st.body)).toBe(200);
  return { token, questions: st.body.data.questions as { id: string }[] };
}
const answer = (token: string, qid: string, value: string, seq: number) =>
  ec('put', '/answers', token, { clientSeq: seq, answers: [{ qid, value, flagged: false }] });
const retake = (s: Setup, name: string, t: string, body: object) =>
  adm('post', `/sessions/${s.id}/participants/${s.pins[name]!.key}/retake`, t, body);
const live = (s: Setup, t = admin) => adm('get', `/sessions/${s.id}/live`, t);
const results = (s: Setup) => adm('get', `/sessions/${s.id}/results`, admin);

/** Oquvchi 1: 2 ta javob (1 ta to'g'ri) bilan topshirdi */
async function submitted(s: Setup, name = 'Oquvchi 1') {
  at(mins(s.start, 5));
  const a = await joinStart(s, name);
  await answer(a.token, a.questions[0]!.id, 'b', 1);
  await answer(a.token, a.questions[1]!.id, 'c', 2);
  const sub = await ec('post', '/submit', a.token);
  expect(sub.status, JSON.stringify(sub.body)).toBe(200);
  return a;
}

beforeEach(async () => {
  school = await makeSchool('a');
  const other = await makeSchool('b');
  const year = await makeYear(school.id);
  await makeYear(other.id);
  math = await makeSubject('Matematika');
  const rootU = await makeUser({ username: 'root', role: 'superadmin' });
  const t1 = await makeUser({ username: 'tmath', role: 'teacher', schoolId: school.id });
  const sup = await makeUser({ username: 'tsup', role: 'teacher', schoolId: school.id });
  tsupId = sup.id;
  await makeUser({ username: 'tout', role: 'teacher', schoolId: school.id });
  await makeUser({
    username: 'admin',
    role: 'school_admin',
    schoolId: school.id,
    permissions: ['exams.manage'],
  });
  await makeUser({
    username: 'oadmin',
    role: 'school_admin',
    schoolId: other.id,
    permissions: ['exams.manage'],
  });
  c7a = (await makeClass(school.id, year.id, '7-A')) as unknown as Doc;
  await assignSubject(school.id, c7a as never, math.id, t1.id);
  for (const sc of [school, other])
    await settingsStore.set('school', sc.id, 'exams', { enabled: true }, rootU.id);
  admin = (await login('admin')).token;
  oadmin = (await login('oadmin')).token;
  root = (await login('root')).token;
  tsup = (await login('tsup')).token;
  tout = (await login('tout')).token;
  const tp = await adm('post', `/subjects/${math.id}/topics`, admin, { name: 'Kasrlar' });
  topic = tp.body.data as Doc;
});

describe('POST /participants/:key/retake: ruxsat va tekshiruvlar', () => {
  it('nazoratchi, ma`muriyat va superadmin mumkin; begona o`qituvchi va boshqa maktab 404; tokensiz 401', async () => {
    const s = await setup();
    await submitted(s);
    const body = { mode: 'continue', reason: 'Internet uzildi', minutes: 10 };
    expect((await retake(s, 'Oquvchi 1', tout, body)).status).toBe(404);
    const o = await request(app)
      .post(`/api/v1/exams/sessions/${s.id}/participants/${s.pins['Oquvchi 1']!.key}/retake`)
      .set(bearer(oadmin))
      .send(body);
    expect(o.status).toBe(404);
    expect(
      (
        await request(app)
          .post(`/api/v1/exams/sessions/${s.id}/participants/${s.pins['Oquvchi 1']!.key}/retake`)
          .send(body)
      ).status,
    ).toBe(401);
    expect((await retake(s, 'Oquvchi 1', tsup, body)).status).toBe(200);
  });

  it('admin va superadmin ham mumkin; bayroq canRetake faqat open da', async () => {
    const s = await setup();
    expect((await adm('get', `/sessions/${s.id}`, admin)).body.data.canRetake).toBe(false);
    await submitted(s);
    expect((await adm('get', `/sessions/${s.id}`, admin)).body.data.canRetake).toBe(true);
    expect((await adm('get', `/sessions/${s.id}`, tsup)).body.data.canRetake).toBe(true);
    const r = await retake(s, 'Oquvchi 1', admin, { mode: 'restart', reason: 'Texnik nosozlik' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    await submitted(s);
    expect(
      (await retake(s, 'Oquvchi 1', root, { mode: 'continue', reason: 'Yana bir bor', minutes: 5 }))
        .status,
    ).toBe(200);
    await ExamSession.updateOne({ _id: s.id }, { $set: { status: 'closed' } });
    expect((await adm('get', `/sessions/${s.id}`, admin)).body.data.canRetake).toBe(false);
  });

  it('validatsiya: continue uchun minutes majburiy, qisqa sabab, ortiqcha maydon; 409: ochiq emas, kirmagan, topshirmagan', async () => {
    const s = await setup();
    const k = 'Oquvchi 1';
    for (const bad of [
      { mode: 'continue', reason: 'Sabab bor' },
      { mode: 'continue', reason: 'ab', minutes: 5 },
      { mode: 'restart', reason: 'Sabab bor', minutes: 0 },
      { mode: 'restart', reason: 'Sabab bor', minutes: 241 },
      { mode: 'x', reason: 'Sabab bor' },
      { mode: 'restart', reason: 'Sabab bor', extra: 1 },
    ]) {
      const r = await retake(s, k, admin, bad);
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }
    // sessiya hali ochiq emas (rejalashtirilgan)
    const ok = { mode: 'restart', reason: 'Sabab bor' };
    expect((await retake(s, k, admin, ok)).status).toBe(409);
    at(mins(s.start, 5));
    const a = await joinStart(s, k);
    // sessiya ochiq, lekin urinish hali tugamagan
    const r2 = await retake(s, k, admin, ok);
    expect(r2.status).toBe(409);
    expect(r2.body.error.message).toMatch(/topshirmagan/);
    // kirmagan ishtirokchi
    expect((await retake(s, 'Oquvchi 2', admin, ok)).status).toBe(409);
    expect(a.token).toBeTruthy();
    // noma'lum kalit
    const nk = await adm('post', `/sessions/${s.id}/participants/ZZZZZZZZ/retake`, admin, ok);
    expect(nk.status).toBe(404);
  });
});

describe('continue', () => {
  it('umumiy oyna tugagach ham: javoblar saqlangan, qayta kirish, topshirish va ball qayta hisoblanadi', async () => {
    const s = await setup();
    const a = await submitted(s);
    const key = s.pins['Oquvchi 1']!.key;
    const before = (await ExamAttempt.findOne({ participantKey: key }))!;
    expect(before.score?.earned ?? 0).toBeGreaterThanOrEqual(0);
    // imtihon umumiy tugashi (40 daq) dan keyin
    at(mins(s.start, 50));
    const r = await retake(s, 'Oquvchi 1', tsup, {
      mode: 'continue',
      reason: 'Internet uzildi',
      minutes: 10,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      mode: 'continue',
      retakes: 1,
      prevScore: { earned: 2, max: 6 },
    });
    const att = (await ExamAttempt.findOne({ participantKey: key }))!;
    expect(att).toMatchObject({ status: 'in_progress', submittedAt: null, terminated: null });
    expect(att.score).toBeNull();
    expect(att.scoredAt).toBeNull();
    expect(att.deadline!.getTime()).toBe(mins(s.start, 60).getTime());
    expect(att.order).toHaveLength(3);
    // Bir xil qurilma: qayta kirish (umumiy oyna yopiq bo'lsa ham)
    const j = await join(s, 'Oquvchi 1');
    expect(j.status, JSON.stringify(j.body)).toBe(200);
    expect(j.body.data.attemptStatus).toBe('in_progress');
    const st = await ec('post', '/start', j.body.data.token);
    expect(st.status, JSON.stringify(st.body)).toBe(200);
    expect(st.body.data.status).toBe('in_progress');
    expect(st.body.data.saved).toHaveLength(2);
    // Uchinchi javob + topshirish: ball qayta hisoblanadi (b va c to'g'ri emas/to'g'ri: 1-to'g'ri, 2-noto'g'ri, 3-to'g'ri)
    await answer(j.body.data.token, st.body.data.questions[2].id, 'c', 3);
    const sub = await ec('post', '/submit', j.body.data.token);
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    expect(sub.body.data.score).toMatchObject({ earned: 4, max: 6 });
    expect(a.token).toBeTruthy();
    // ikkinchi marta qayta ruxsat shu paytda yana mumkin (yana topshirilgan), tarix 2 ta
    const r2 = await retake(s, 'Oquvchi 1', admin, {
      mode: 'continue',
      reason: 'Yana davom',
      minutes: 5,
    });
    expect(r2.status).toBe(200);
    expect(r2.body.data.retakes).toBe(2);
    expect(r2.body.data.prevScore).toEqual({ earned: 4, max: 6 });
  });

  it('terminated holatdan ham; live: in_progress va terminated null; natijalar bahosiz (qayta hisoblanadi)', async () => {
    const s = await setup();
    at(mins(s.start, 5));
    const a = await joinStart(s, 'Oquvchi 1');
    const key = s.pins['Oquvchi 1']!.key;
    await answer(a.token, a.questions[0]!.id, 'b', 1);
    const stop = await adm('post', `/sessions/${s.id}/participants/${key}/terminate`, tsup, {
      reason: 'Qoida buzildi',
    });
    expect(stop.status).toBe(200);
    const row0 = (await live(s)).body.data.rows.find((x: { key: string }) => x.key === key);
    expect(row0.terminated).toBeTruthy();
    const r = await retake(s, 'Oquvchi 1', tsup, {
      mode: 'continue',
      reason: 'Xato to‘xtatildi',
      minutes: 15,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const lv = await live(s);
    const row = lv.body.data.rows.find((x: { key: string }) => x.key === key);
    expect(row.status).toBe('in_progress');
    expect(row.terminated ?? null).toBeNull();
    expect(lv.body.data.counts).toMatchObject({ terminated: 0, inProgress: 1, submitted: 0 });
    // eski token bilan ham davom etadi, javob saqlanadi va topshiriladi
    const put = await answer(a.token, a.questions[1]!.id, 'a', 2);
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const sub = await ec('post', '/submit', a.token);
    expect(sub.body.data.score).toMatchObject({ earned: 4, max: 6 });
    const res = await results(s);
    const mine = res.body.data.rows.find((x: { fullName: string }) => x.fullName === 'Oquvchi 1');
    expect(mine.status).toBe('submitted');
    expect(mine.terminated ?? null).toBeNull();
  });

  it('tarix (retakes), allowReentry (boshqa qurilma), DTO soni va audit yoziladi', async () => {
    const s = await setup();
    await submitted(s);
    const key = s.pins['Oquvchi 1']!.key;
    // ruxsatsiz boshqa qurilma: 409
    expect((await join(s, 'Oquvchi 1', 'device-bbbbbbbb')).status).toBe(409);
    const r = await retake(s, 'Oquvchi 1', tsup, {
      mode: 'continue',
      reason: 'Planshet buzildi',
      minutes: 10,
    });
    expect(r.status).toBe(200);
    const doc = (await ExamSession.findById(s.id))!;
    const p = doc.participants.find((x) => x.key === key)!;
    expect(p.allowReentry).toBe(true);
    expect(p.retakes).toHaveLength(1);
    expect(p.retakes![0]).toMatchObject({
      mode: 'continue',
      reason: 'Planshet buzildi',
      by: tsupId,
      prevScore: { earned: 2, max: 6 },
    });
    expect(p.retakes![0]!.byName).toBeTruthy();
    const g = await adm('get', `/sessions/${s.id}`, admin);
    const dto = (g.body.data.participants as { key: string; retakes: number }[]).find(
      (x) => x.key === key,
    )!;
    expect(dto.retakes).toBe(1);
    expect(JSON.stringify(g.body)).not.toContain('Planshet');
    // boshqa qurilmadan kirish mumkin
    const j = await join(s, 'Oquvchi 1', 'device-bbbbbbbb');
    expect(j.status, JSON.stringify(j.body)).toBe(200);
    const log = await AuditLog.findOne({ action: 'exam.session.retake' });
    expect(log).toBeTruthy();
    expect(log!.after).toMatchObject({ mode: 'continue', participantKey: key, minutes: 10 });
  });

  it('poyga: ikki bir vaqtdagi continue: bittasi 200, ikkinchisi 409', async () => {
    const s = await setup();
    await submitted(s);
    const body = { mode: 'continue', reason: 'Poyga sinovi', minutes: 10 };
    const rs = await Promise.all([
      retake(s, 'Oquvchi 1', admin, body),
      retake(s, 'Oquvchi 1', tsup, body),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    const doc = (await ExamSession.findById(s.id))!;
    expect(doc.participants.find((x) => x.key === s.pins['Oquvchi 1']!.key)!.retakes).toHaveLength(
      1,
    );
  });

  it('blokma-blok: joriy blok qayta ochiladi (deadline = hozir + minutes), oldingi bloklar yopiq; sessiya cho`zilsa ham qisqarmaydi', async () => {
    const s = await setup();
    at(mins(s.start, 5));
    const a = await joinStart(s, 'Oquvchi 1');
    const key = s.pins['Oquvchi 1']!.key;
    const t0 = mins(s.start, 5);
    const state = [
      {
        blockId: 'b1',
        durationMin: 20,
        startedAt: t0,
        deadline: mins(t0, 20),
        extraMin: 0,
        closedAt: mins(t0, 10),
      },
      {
        blockId: 'b2',
        durationMin: 20,
        startedAt: mins(t0, 10),
        deadline: mins(t0, 30),
        extraMin: 0,
        closedAt: mins(t0, 12),
      },
    ];
    await ExamAttempt.updateOne(
      { participantKey: key },
      {
        $set: {
          blockState: state,
          blockIndex: 1,
          hardDeadline: mins(s.start, 40),
          status: 'submitted',
          submittedAt: mins(t0, 12),
        },
      },
    );
    at(mins(s.start, 30));
    const r = await retake(s, 'Oquvchi 1', tsup, {
      mode: 'continue',
      reason: 'Blokni davom ettirish',
      minutes: 25,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const att = (await ExamAttempt.findOne({ participantKey: key }))!;
    expect(att.status).toBe('in_progress');
    expect(att.blockIndex).toBe(1);
    expect(att.blockState[0]!.closedAt).toBeTruthy();
    expect(att.blockState[1]!.closedAt).toBeNull();
    expect(att.blockState[1]!.deadline!.getTime()).toBe(mins(s.start, 55).getTime());
    expect(att.hardDeadline!.getTime()).toBe(mins(s.start, 55).getTime());
    expect(att.deadline!.getTime()).toBe(mins(s.start, 55).getTime());
    const hb = await ec('post', '/heartbeat', a.token);
    expect(hb.status).toBe(200);
    expect(hb.body.data.status).toBe('in_progress');
    expect(hb.body.data.block).toMatchObject({ index: 1, id: 'b2' });
    // retakeUntil: sessiya vaqti qayta hisoblansa ham muddat qisqarmaydi

    await recomputeDeadlines((await ExamSession.findById(s.id))!);
    const again = (await ExamAttempt.findOne({ participantKey: key }))!;
    expect(again.deadline!.getTime()).toBe(mins(s.start, 55).getTime());
    expect(again.status).toBe('in_progress');
  });
});

describe('restart', () => {
  it('eski urinish arxivga ko`chadi, asl o`chadi; yangi bo`sh urinish; natijalarda faqat joriy; arxiv natijaga aralashmaydi', async () => {
    const s = await setup();
    await submitted(s);
    await submitted(s, 'Oquvchi 2');
    const key = s.pins['Oquvchi 1']!.key;
    const old = (await ExamAttempt.findOne({ participantKey: key }))!;
    const oldId = String(old._id);
    at(mins(s.start, 50)); // umumiy oyna yopilgan
    // to'liq vaqtsiz kirib bo'lmasdi: restart fullTimeGranted beradi
    const r = await retake(s, 'Oquvchi 1', admin, {
      mode: 'restart',
      reason: 'Boshidan topshirsin',
      minutes: 5,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      mode: 'restart',
      retakes: 1,
      prevScore: { earned: 2, max: 6 },
    });
    expect(await ExamAttempt.findOne({ participantKey: key })).toBeNull();
    const arch = await ExamAttemptArchive.find({}).lean();
    expect(arch).toHaveLength(1);
    expect(arch[0]).toMatchObject({
      participantKey: key,
      status: 'submitted',
      mode: 'restart',
      reason: 'Boshidan topshirsin',
      answeredCount: 2,
    });
    expect(String(arch[0]!._id)).toBe(oldId);
    expect((arch[0] as unknown as { saved: unknown[] }).saved).toHaveLength(2);
    expect(arch[0]!.archivedBy).toBeTruthy();
    const doc = (await ExamSession.findById(s.id))!;
    const p = doc.participants.find((x) => x.key === key)!;
    expect(p).toMatchObject({ fullTimeGranted: true, extraMinutes: 5 });
    expect(p.retakes).toHaveLength(1);
    // natijalar: Oquvchi 1 hali boshlamagan
    const res = await results(s);
    const m1 = res.body.data.rows.find((x: { fullName: string }) => x.fullName === 'Oquvchi 1');
    expect(m1.status).toBe('not_started');
    // yangi urinish bilan kiradi (to'liq vaqt), bo'sh
    const j = await join(s, 'Oquvchi 1', 'device-cccccccc');
    expect(j.status, JSON.stringify(j.body)).toBe(200);
    const st = await ec('post', '/start', j.body.data.token);
    expect(st.status, JSON.stringify(st.body)).toBe(200);
    expect(st.body.data.saved).toEqual([]);
    const fresh = (await ExamAttempt.findOne({ participantKey: key }))!;
    expect(String(fresh._id)).not.toBe(oldId);
    expect(fresh.answeredCount).toBe(0);
    expect(fresh.deadline!.getTime()).toBe(mins(s.start, 50 + 40 + 5).getTime());
    await answer(j.body.data.token, st.body.data.questions[0].id, 'b', 1);
    const sub = await ec('post', '/submit', j.body.data.token);
    expect(sub.body.data.score).toMatchObject({ earned: 2, max: 6 });
    const res2 = await results(s);
    const m2 = res2.body.data.rows.find((x: { fullName: string }) => x.fullName === 'Oquvchi 1');
    expect(m2.status).toBe('submitted');
    expect(
      res2.body.data.rows.filter((x: { status: string }) => x.status === 'submitted'),
    ).toHaveLength(2);
    // arxiv o'zgarmagan
    expect(await ExamAttemptArchive.countDocuments({})).toBe(1);
    const log = await AuditLog.findOne({ action: 'exam.session.retake' });
    expect(log!.after).toMatchObject({ mode: 'restart', participantKey: key, minutes: 5 });
  });

  it('terminated holatdan restart; keyin yana restart: arxivda ikkalasi', async () => {
    const s = await setup();
    at(mins(s.start, 5));
    const a = await joinStart(s, 'Oquvchi 1');
    const key = s.pins['Oquvchi 1']!.key;
    await answer(a.token, a.questions[0]!.id, 'b', 1);
    await adm('post', `/sessions/${s.id}/participants/${key}/terminate`, tsup, { reason: 'Qoida' });
    const r = await retake(s, 'Oquvchi 1', tsup, { mode: 'restart', reason: 'Qaytadan boshlasin' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const arch = await ExamAttemptArchive.find({}).lean();
    expect(arch[0]).toMatchObject({ participantKey: key });
    expect((arch[0] as { terminated?: { reason: string } }).terminated?.reason).toBe('Qoida');
    const b = await joinStart(s, 'Oquvchi 1');
    await ec('post', '/submit', b.token);
    expect(
      (await retake(s, 'Oquvchi 1', tsup, { mode: 'restart', reason: 'Yana qaytadan' })).status,
    ).toBe(200);
    expect(await ExamAttemptArchive.countDocuments({})).toBe(2);
    expect(await ExamAttempt.countDocuments({ participantKey: key })).toBe(0);
    const p = (await ExamSession.findById(s.id))!.participants.find((x) => x.key === key)!;
    expect(p.retakes).toHaveLength(2);
  });

  it('poyga: ikki bir vaqtdagi restart: bittasi 200, ikkinchisi 409; arxivda bitta nusxa; restart va continue to`qnashuvi', async () => {
    const s = await setup();
    await submitted(s);
    const body = { mode: 'restart', reason: 'Poyga sinovi' };
    const rs = await Promise.all([
      retake(s, 'Oquvchi 1', admin, body),
      retake(s, 'Oquvchi 1', tsup, body),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await ExamAttemptArchive.countDocuments({})).toBe(1);
    const p = (await ExamSession.findById(s.id))!.participants.find(
      (x) => x.key === s.pins['Oquvchi 1']!.key,
    )!;
    expect(p.retakes).toHaveLength(1);
    // arxiv-idempotent: asl _id bo'yicha ikkinchi upsert nusxa qo'shmaydi
    const arch = (await ExamAttemptArchive.findOne({}).lean())!;
    await ExamAttemptArchive.updateOne(
      { _id: arch._id },
      { $setOnInsert: { reason: 'boshqa' } },
      { upsert: true },
    );
    expect(await ExamAttemptArchive.countDocuments({})).toBe(1);

    const s2 = await submitted(s, 'Oquvchi 2').then(() => s);
    const mix = await Promise.all([
      retake(s2, 'Oquvchi 2', admin, { mode: 'restart', reason: 'Aralash poyga' }),
      retake(s2, 'Oquvchi 2', tsup, { mode: 'continue', reason: 'Aralash poyga', minutes: 5 }),
    ]);
    expect(mix.map((r) => r.status).sort()).toEqual([200, 409]);
    const k2 = s.pins['Oquvchi 2']!.key;
    const att = await ExamAttempt.findOne({ participantKey: k2 });
    const archived = await ExamAttemptArchive.countDocuments({ participantKey: k2 });
    // yo yangi urinishsiz arxivlangan, yo davom etayotgan urinish va arxivsiz
    expect(att ? archived : archived).toBe(att ? 0 : 1);
  });
});
