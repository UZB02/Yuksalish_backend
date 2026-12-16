import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { ExamAttempt } from '../src/models/ExamAttempt';
import { ExamAttemptArchive } from '../src/models/ExamAttemptArchive';
import { ExamSession } from '../src/models/ExamSession';
import {
  blockMaxQuestionCount,
  blockQuestionCount,
  effectiveItems,
  effectiveItemsForGroup,
  groupOfMember,
  normalizeBlocks,
  totalQuestionCount,
} from '../src/modules/exams/blocks/blocks.core';
import { decryptPin } from '../src/modules/exams/sessions/pin';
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
let other: Awaited<ReturnType<typeof makeSchool>>;
let math: Doc;
let c7a: Doc;
let topic: Doc;
let admin = '';
let oadmin = '';
let t1 = '';
let t2 = '';
let tfree = '';
let tother = '';
let t1Id = '';
let t2Id = '';
const q: Record<string, string> = {};
const stu: Record<string, string> = {};
const DEV = 'device-aaaaaaaa';

const call = (
  m: 'get' | 'post' | 'patch' | 'delete' | 'put',
  url: string,
  t: string,
  body?: object,
  schoolId = school.id,
) => {
  const r = request(app)[m](`/api/v1/exams${url}`).set(bearer(t)).set('X-School-Id', schoolId);
  return body ? r.send(body) : r;
};
const ec = async (m: 'get' | 'post' | 'put', url: string, token: string | null, body?: object) => {
  let r = request(app)[m](`/api/v1/exam-client${url}`).set('X-Forwarded-For', '10.0.0.9');
  if (token) r = r.set('Authorization', `Bearer ${token}`);
  return body ? await r.send(body) : await r;
};
const text = (t: string) => [{ type: 'text', text: t }];
const single = (label: string) => ({
  type: 'single',
  content: text(label),
  options: [
    { id: 'a', content: text('A') },
    { id: 'b', content: text('B') },
  ],
  answer: { optionId: 'a' },
  points: 2,
});
async function mkQ(label: string) {
  const r = await call('post', '/questions', admin, {
    topicId: topic.id,
    status: 'active',
    sharing: { mode: 'subject' },
    ...single(label),
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data.id as string;
}

beforeEach(async () => {
  school = await makeSchool('a');
  other = await makeSchool('b');
  const year = await makeYear(school.id);
  await makeYear(other.id);
  math = await makeSubject('Matematika');
  const rootU = await makeUser({ username: 'root', role: 'superadmin' });
  const u1 = await makeUser({ username: 'tg1', role: 'teacher', schoolId: school.id });
  const u2 = await makeUser({ username: 'tg2', role: 'teacher', schoolId: school.id });
  const uf = await makeUser({ username: 'tgfree', role: 'teacher', schoolId: school.id });
  await makeUser({ username: 'tgother', role: 'teacher', schoolId: other.id });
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
  t1Id = u1.id;
  t2Id = u2.id;
  c7a = (await makeClass(school.id, year.id, '7-A')) as unknown as Doc;
  const c8 = (await makeClass(school.id, year.id, '8-A')) as unknown as Doc;
  const c9 = (await makeClass(school.id, year.id, '9-A')) as unknown as Doc;
  await assignSubject(school.id, c7a as never, math.id, u1.id);
  await assignSubject(school.id, c8 as never, math.id, u2.id);
  await assignSubject(school.id, c9 as never, math.id, uf.id);
  for (const s of [school, other]) {
    await settingsStore.set('school', s.id, 'exams', { enabled: true }, rootU.id);
  }
  admin = (await login('admin')).token;
  oadmin = (await login('oadmin')).token;
  t1 = (await login('tg1')).token;
  t2 = (await login('tg2')).token;
  tfree = (await login('tgfree')).token;
  tother = (await login('tgother')).token;
  topic = (await call('post', `/subjects/${math.id}/topics`, admin, { name: 'Algebra' })).body.data;
  for (const k of ['q1', 'q2', 'q3', 'q4', 'q5', 'qc']) q[k] = await mkQ(`Savol ${k}`);
  for (const n of ['S1', 'S2', 'S3', 'S4']) {
    stu[n] = String((await makeStudent(school.id, c7a.id, `Oquvchi ${n}`))._id);
  }
});

const startAt = () => new Date(Date.now() + 3 * 3_600_000);

interface Mk {
  groupsEnabled?: boolean;
  groupsEqual?: boolean;
  target?: number;
  title?: string;
}
async function mkSession(o: Mk = {}, extra: object = {}) {
  const r = await call('post', '/sessions', admin, {
    title: o.title ?? 'Guruhli imtihon',
    type: 'quarter',
    classIds: [c7a.id],
    blocks: [
      {
        subjectId: math.id,
        targetCount: o.target ?? 2,
        coefficient: 1,
        contributorIds: [t1Id, t2Id],
        items: [],
        ...(o.groupsEnabled === false
          ? {}
          : { groupsEnabled: true, groupsEqual: o.groupsEqual ?? true }),
      },
    ],
    scoringMode: 'points',
    timingMode: 'common',
    durationMin: 40,
    scheduledStart: startAt().toISOString(),
    resultsMode: 'score_answers',
    shuffleQuestions: false,
    shuffleOptions: false,
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const id = r.body.data.id as string;
  const bid = r.body.data.blocks[0].id as string;
  const p = await call('post', `/sessions/${id}/participants`, admin, { classIds: [c7a.id] });
  expect(p.status, JSON.stringify(p.body)).toBe(201);
  return { id, bid };
}
const my = (
  m: 'get' | 'post' | 'patch' | 'delete' | 'put',
  s: { id: string; bid: string },
  t: string,
  path: string,
  body?: object,
) => call(m, `/my-blocks/${s.id}/${s.bid}${path}`, t, body);
const comp = (
  m: 'get' | 'post' | 'patch' | 'delete' | 'put',
  s: { id: string; bid: string },
  path: string,
  body?: object,
) => call(m, `/sessions/${s.id}/blocks/${s.bid}${path}`, admin, body);

const keyOf = async (s: { id: string }, name: string) => {
  const d = (await ExamSession.findById(s.id))!;
  return d.participants.find((p) => p.fullName === `Oquvchi ${name}`)!.key;
};

/** 2 guruh: t1 -> "Algebra" (S1,S2, q1,q2), t2 -> "Geometriya" (S3,S4, q3,q4). Qoralama holatida */
async function grouped(o: Mk = {}) {
  const s = await mkSession(o);
  const ga = await my('post', s, t1, '/groups', { name: 'Algebra' });
  expect(ga.status, JSON.stringify(ga.body)).toBe(201);
  const gb = await my('post', s, t2, '/groups', { name: 'Geometriya' });
  expect(gb.status, JSON.stringify(gb.body)).toBe(201);
  const A = ga.body.data.id as string;
  const B = gb.body.data.id as string;
  const k = { S1: '', S2: '', S3: '', S4: '' };
  for (const n of ['S1', 'S2', 'S3', 'S4'] as const) k[n] = await keyOf(s, n);
  expect(
    (
      await my('put', s, t1, '/groups/assign', {
        assignments: [
          { key: k.S1, groupId: A },
          { key: k.S2, groupId: A },
        ],
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await my('put', s, t2, '/groups/assign', {
        assignments: [
          { key: k.S3, groupId: B },
          { key: k.S4, groupId: B },
        ],
      })
    ).status,
  ).toBe(200);
  const qa = await my('post', s, t1, '/questions', { questionIds: [q.q1, q.q2] });
  expect(qa.status, JSON.stringify(qa.body)).toBe(200);
  const qb = await my('post', s, t2, '/questions', { questionIds: [q.q3, q.q4] });
  expect(qb.status, JSON.stringify(qb.body)).toBe(200);
  return { ...s, A, B, k };
}

async function scheduled(o: Mk = {}) {
  const g = await grouped(o);
  // Fan bo'yicha tasdiq (o'qituvchisi bor fan) va rejalashtirish
  expect((await comp('post', g, '/ready', { ready: true })).status).toBe(200);
  const sub = await call('post', `/sessions/${g.id}/submit`, admin, { confirmShort: true });
  expect(sub.status, JSON.stringify(sub.body)).toBe(200);
  const doc = (await ExamSession.findById(g.id))!;
  const pins: Record<string, string> = {};
  for (const p of doc.participants) pins[p.fullName] = decryptPin(p.pinEnc, g.id)!;
  return { ...g, code: doc.code!, start: doc.scheduledStart, pins };
}
type Sch = Awaited<ReturnType<typeof scheduled>>;

const at = (d: Date) => clock.set(() => d);
const mins = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);
async function join(s: Sch, n: string) {
  return ec('post', '/join', null, { code: s.code, pin: s.pins[`Oquvchi ${n}`], deviceId: DEV });
}
async function joinStart(s: Sch, n: string) {
  const j = await join(s, n);
  expect(j.status, JSON.stringify(j.body)).toBe(200);
  const st = await ec('post', '/start', j.body.data.token);
  expect(st.status, JSON.stringify(st.body)).toBe(200);
  return {
    token: j.body.data.token as string,
    join: j.body.data,
    ids: (st.body.data.questions as { id: string }[]).map((x) => x.id).sort(),
  };
}
const sorted = (...a: string[]) => [...a].sort();

// ---------------------------------------------------------------------------------------------
describe('birlik: effectiveItems / effectiveItemsForGroup / sonlar', () => {
  const blk = (extra: Record<string, unknown> = {}) =>
    normalizeBlocks({
      blocks: [
        {
          blockId: 'b1',
          subjectId: 's',
          items: [{ kind: 'manual', questionIds: ['c1'] }],
          contribQuestions: [
            { questionId: 'a1', addedBy: 'u', addedAt: null, groupId: 'GA' },
            { questionId: 'b1', addedBy: 'u', addedAt: null, groupId: 'GB' },
            { questionId: 'x1', addedBy: 'u', addedAt: null },
          ],
          contribRules: [{ ruleId: 'r1', topicIds: ['t'], count: 3, addedBy: 'u', groupId: 'GB' }],
          groupsEnabled: true,
          groups: [
            { groupId: 'GA', name: 'A', teacherId: null, memberKeys: ['k1'] },
            { groupId: 'GB', name: 'B', teacherId: null, memberKeys: ['k2'] },
          ],
          ...extra,
        },
      ],
    })[0]!;
  const ids = (items: ReturnType<typeof effectiveItems>) =>
    items.flatMap((i) =>
      i.kind === 'manual' ? (i.questionIds ?? []).map(String) : [`rule:${i.count}`],
    );

  it("effectiveItems hamma savollar birlashmasini qaytaradi (guruhdan qat'i nazar)", () => {
    expect(ids(effectiveItems(blk()))).toEqual(['c1', 'a1', 'b1', 'x1', 'rule:3']);
  });
  it('effectiveItemsForGroup = items + umumiy + shu guruh', () => {
    const b = blk();
    expect(ids(effectiveItemsForGroup(b, 'GA'))).toEqual(['c1', 'a1', 'x1']);
    expect(ids(effectiveItemsForGroup(b, 'GB'))).toEqual(['c1', 'b1', 'x1', 'rule:3']);
    expect(ids(effectiveItemsForGroup(b, null))).toEqual(['c1', 'x1']);
    expect(groupOfMember(b, 'k2')?.groupId).toBe('GB');
    expect(groupOfMember(b, 'zzz')).toBeNull();
  });
  it("blockQuestionCount: guruh bo'yicha; berilmasa eng kami; guruhsiz blokda avvalgidek", () => {
    const b = blk();
    expect(blockQuestionCount(b, 'GA')).toBe(3);
    expect(blockQuestionCount(b, 'GB')).toBe(6);
    expect(blockQuestionCount(b)).toBe(3);
    expect(blockMaxQuestionCount(b)).toBe(6);
    expect(totalQuestionCount([b], () => 'GB')).toBe(6);
    expect(totalQuestionCount([b])).toBe(3);
    const off = blk({ groupsEnabled: false });
    expect(blockQuestionCount(off)).toBe(7); // guruhsiz: hammasi birlashadi (qo'lda 4 + qoida 3)
    expect(blockQuestionCount(off, 'GA')).toBe(blockQuestionCount(off));
  });
  it("eski hujjat (maydonsiz): guruh yo'q, hisoblar avvalgidek", () => {
    const b = normalizeBlocks({
      blocks: [
        {
          blockId: 'b1',
          subjectId: 's',
          items: [{ kind: 'manual', questionIds: ['q1', 'q2'] }],
          contribQuestions: [{ questionId: 'q3', addedBy: 'u', addedAt: null }],
        },
      ],
    })[0]!;
    expect(b).toMatchObject({ groupsEnabled: false, groupsEqual: true, groups: [] });
    expect(blockQuestionCount(b)).toBe(3);
    expect(ids(effectiveItems(b))).toEqual(['q1', 'q2', 'q3']);
    const legacy = normalizeBlocks({
      sections: [{ items: [{ kind: 'manual', questionIds: ['a'] }] }],
    });
    expect(legacy[0]).toMatchObject({ legacy: true, groupsEnabled: false, groups: [] });
  });
});

// ---------------------------------------------------------------------------------------------
describe('ruxsatlar matritsasi', () => {
  it("o'qituvchi faqat o'z guruhini yaratadi/tahrirlaydi; boshqa guruhdagi o'quvchini ola olmaydi", async () => {
    const g = await grouped();
    // ikkinchi guruh yaratib bo'lmaydi (bitta o'qituvchi - bitta guruh)
    expect((await my('post', g, t1, '/groups', { name: 'Yana' })).status).toBe(409);
    // boshqa o'qituvchi nomidan yaratib bo'lmaydi
    expect((await my('post', g, t1, '/groups', { name: 'X', teacherId: t2Id })).status).toBe(403);
    // t1 t2 ning o'quvchisini o'ziga ola olmaydi
    const take = await my('put', g, t1, '/groups/assign', {
      assignments: [{ key: g.k.S3, groupId: g.A }],
    });
    expect(take.status, JSON.stringify(take.body)).toBe(403);
    // t1 boshqa guruhni tahrirlay/o'chira olmaydi
    expect((await my('patch', g, t1, `/groups/${g.B}`, { name: 'Hack' })).status).toBe(403);
    expect((await my('delete', g, t1, `/groups/${g.B}`)).status).toBe(403);
    expect(
      (await my('patch', g, t1, `/groups/${g.B}`, { memberKeys: [g.k.S1, g.k.S3, g.k.S4] })).status,
    ).toBe(403);
    // o'z guruhi: nom o'zgaradi, o'qituvchini almashtira olmaydi
    expect((await my('patch', g, t1, `/groups/${g.A}`, { name: 'Algebra 2' })).status).toBe(200);
    expect((await my('patch', g, t1, `/groups/${g.A}`, { teacherId: t2Id })).status).toBe(403);
    // boshqa guruhning savolini o'ziga qo'sha olmaydi va boshqa guruhga qo'sha olmaydi
    expect(
      (await my('post', g, t1, '/questions', { questionIds: [q.q5], groupId: g.B })).status,
    ).toBe(403);
    // dublikat nom
    expect((await my('patch', g, t1, `/groups/${g.A}`, { name: 'geometriya' })).status).toBe(409);
  });

  it("sozlamani faqat tuzuvchi o'zgartiradi; o'qituvchi ko'ra oladi, boshqalar 404", async () => {
    const g = await grouped();
    expect((await my('patch', g, t1, '/groups-settings', { groupsEqual: false })).status).toBe(403);
    expect(
      (await comp('patch', g, '/groups-settings', { groupsEqual: false })).body.data.block,
    ).toMatchObject({ groupsEnabled: true, groupsEqual: false });
    // guruhlar bor: o'chirib bo'lmaydi
    expect((await comp('patch', g, '/groups-settings', { groupsEnabled: false })).status).toBe(409);
    // GET: o'qituvchi ham guruhlar va ishtirokchilarni ko'radi (ism, sinf, guruh)
    const r = await my('get', g, t1, '/groups');
    expect(r.status).toBe(200);
    expect(r.body.data.role).toBe('contributor');
    expect(r.body.data.canConfigure).toBe(false);
    expect(r.body.data.groups).toHaveLength(2);
    const s1 = r.body.data.participants.find((p: { key: string }) => p.key === g.k.S1);
    expect(s1).toMatchObject({
      fullName: 'Oquvchi S1',
      className: '7-A',
      groupId: g.A,
      groupName: 'Algebra',
    });
    expect(r.body.data.ungrouped).toBe(0);
    const mineA = r.body.data.groups.find((x: { id: string }) => x.id === g.A);
    expect(mineA).toMatchObject({ mine: true, canEdit: true, memberCount: 2, questionCount: 2 });
    expect(r.body.data.groups.find((x: { id: string }) => x.id === g.B)).toMatchObject({
      mine: false,
      canEdit: false,
    });
    // biriktirilmagan o'qituvchi, boshqa maktab o'qituvchisi va boshqa maktab admini: 404
    expect((await my('get', g, tfree, '/groups')).status).toBe(404);
    expect((await my('get', g, tother, '/groups')).status).toBe(404);
    expect(
      (await call('get', `/sessions/${g.id}/blocks/${g.bid}/groups`, oadmin, undefined, other.id))
        .status,
    ).toBe(404);
    expect(
      (await call('get', `/my-blocks/${g.id}/${g.bid}/groups`, oadmin, undefined, other.id)).status,
    ).toBe(404);
    // o'qituvchi tuzuvchi yo'liga kira olmaydi
    expect((await call('get', `/sessions/${g.id}/blocks/${g.bid}/groups`, t1)).status).toBe(404);
  });

  it("tuzuvchi hamma guruhni boshqaradi va o'quvchini ko'chiradi; groupId guruhsiz blokda 400", async () => {
    const g = await grouped();
    const mv = await comp('put', g, '/groups/assign', {
      assignments: [{ key: g.k.S1, groupId: g.B }],
    });
    expect(mv.status, JSON.stringify(mv.body)).toBe(200);
    const doc = normalizeBlocks((await ExamSession.findById(g.id))!)[0]!;
    expect(doc.groups.find((x) => x.groupId === g.A)!.memberKeys).toEqual([g.k.S2]);
    expect(doc.groups.find((x) => x.groupId === g.B)!.memberKeys.sort()).toEqual(
      sorted(g.k.S1, g.k.S3, g.k.S4),
    );
    // tuzuvchi o'qituvchisiz guruh yaratadi, unga savol qo'shadi; o'qituvchini tayinlaydi
    const c = await comp('post', g, '/groups', { name: 'Admin guruhi', teacherId: null });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    const add = await my('post', g, admin, '/questions', {
      questionIds: [q.q5],
      groupId: c.body.data.id,
    });
    expect(add.status, JSON.stringify(add.body)).toBe(200);
    expect((await comp('patch', g, `/groups/${c.body.data.id}`, { teacherId: t1Id })).status).toBe(
      200,
    );
    // tuzuvchi uchun groupId yo'q = butun blok (hamma guruhga umumiy)
    const common = await my('post', g, admin, '/questions', { questionIds: [q.qc] });
    expect(common.status).toBe(200);
    const stored = normalizeBlocks((await ExamSession.findById(g.id))!)[0]!;
    expect(stored.contribQuestions.find((x) => x.questionId === q.qc)!.groupId).toBeUndefined();
    expect(stored.contribQuestions.find((x) => x.questionId === q.q5)!.groupId).toBe(
      c.body.data.id,
    );
    // guruhsiz blokda groupId -> 400
    const plain = await mkSession({ groupsEnabled: false, title: 'Oddiy' });
    const bad = await my('post', plain, t1, '/questions', { questionIds: [q.q1], groupId: g.A });
    expect(bad.status, JSON.stringify(bad.body)).toBe(400);
    expect((await my('post', plain, t1, '/groups', { name: 'X' })).status).toBe(409);
    expect((await my('get', plain, t1, '/groups')).body.data).toMatchObject({
      groups: [],
      participants: [],
    });
  });

  it("o'qituvchi savolni o'z guruhiga avtomatik qo'shadi; guruhi yo'q bo'lsa 409; qoida ham guruhga", async () => {
    const s = await mkSession();
    // guruhi yo'q: savol qo'sha olmaydi
    expect((await my('post', s, t1, '/questions', { questionIds: [q.q1] })).status).toBe(409);
    const ga = await my('post', s, t1, '/groups', { name: 'Algebra' });
    expect(ga.status).toBe(201);
    expect((await my('post', s, t1, '/questions', { questionIds: [q.q1] })).status).toBe(200);
    const rule = await my('post', s, t1, '/rules', {
      allTopics: true,
      difficulty: 2,
      count: 1,
    });
    expect(rule.status, JSON.stringify(rule.body)).toBe(201);
    const b = normalizeBlocks((await ExamSession.findById(s.id))!)[0]!;
    expect(b.contribQuestions[0]!.groupId).toBe(ga.body.data.id);
    expect(b.contribRules[0]!.groupId).toBe(ga.body.data.id);
    // t2 o'z guruhi bo'lmagani uchun t1 ning savollarini ko'rmaydi
    await my('post', s, t2, '/groups', { name: 'Geometriya' });
    const list2 = await my('get', s, t2, '');
    expect(list2.body.data.questions).toHaveLength(0);
    expect(list2.body.data.rules).toHaveLength(0);
    const list1 = await my('get', s, t1, '');
    expect(list1.body.data.questions).toHaveLength(1);
    expect(list1.body.data.questions[0]).toMatchObject({
      groupId: ga.body.data.id,
      groupName: 'Algebra',
    });
    // tuzuvchi hammasini ko'radi
    const all = await comp('get', s, '/questions');
    expect(all.body.data.questions).toHaveLength(1);
  });

  it("qulf savol qo'shish qulfi bilan bir xil: rejalashtirilgach guruh o'zgarmaydi", async () => {
    const s = await scheduled();
    expect((await my('post', s, t1, '/groups', { name: 'Kech' })).status).toBe(403);
    expect((await comp('post', s, '/groups', { name: 'Kech' })).status).toBe(403);
    expect(
      (await my('put', s, t1, '/groups/assign', { assignments: [{ key: s.k.S1, groupId: null }] }))
        .status,
    ).toBe(403);
    expect((await my('delete', s, t1, `/groups/${s.A}`)).status).toBe(403);
    expect((await comp('patch', s, '/groups-settings', { groupsEqual: false })).status).toBe(403);
    expect((await my('get', s, t1, '/groups')).body.data).toMatchObject({
      locked: true,
      lockReason: 'status',
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('ochish tekshiruvi', () => {
  const submit = (s: { id: string }, body: object = { confirmShort: true }) =>
    call('post', `/sessions/${s.id}/submit`, admin, body);
  const ready = async (s: { id: string; bid: string }) =>
    comp('post', s, '/ready', { ready: true });
  const messages = (r: { body: { error?: { details?: { message: string }[] } } }) =>
    (r.body.error?.details ?? []).map((d) => d.message).join(' | ');

  it("guruhsiz o'quvchi bo'lsa sessiya ochilmaydi (soni va ismi ko'rsatiladi)", async () => {
    const g = await grouped();
    await my('put', g, t1, '/groups/assign', { assignments: [{ key: g.k.S2, groupId: null }] });
    await ready(g);
    const r = await submit(g);
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    expect(messages(r)).toContain("1 ta o'quvchi guruhsiz");
    expect(messages(r)).toContain('Oquvchi S2');
    expect((await ExamSession.findById(g.id))!.status).toBe('draft');
    // guruhga qaytarilsa ochiladi
    // tuzuvchi "tayyor" belgisi qo'ygan: o'qituvchi uchun yopiq (403), tuzuvchi o'zgartira oladi
    expect(
      (await my('put', g, t1, '/groups/assign', { assignments: [{ key: g.k.S2, groupId: g.A }] }))
        .status,
    ).toBe(403);
    expect(
      (await comp('put', g, '/groups/assign', { assignments: [{ key: g.k.S2, groupId: g.A }] }))
        .status,
    ).toBe(200);
    const again = await submit(g);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
  });

  it("o'quvchi ikki guruhda bo'lsa ochilmaydi", async () => {
    const g = await grouped();
    await ExamSession.updateOne(
      { _id: g.id },
      { $push: { 'blocks.0.groups.1.memberKeys': g.k.S1 } },
    );
    await ready(g);
    const r = await submit(g);
    expect(r.status).toBe(400);
    expect(messages(r)).toContain('bir nechta guruhda');
  });

  it("savolsiz guruh bo'lsa ochilmaydi", async () => {
    const g = await grouped();
    await comp('post', g, '/groups', { name: "Bo'sh", memberKeys: [] });
    await ready(g);
    const r = await submit(g);
    expect(r.status).toBe(400);
    expect(messages(r)).toContain("«Bo'sh» guruhida savol yo'q");
  });

  it("groupsEqual=true: har guruh savol soni targetCount ga teng bo'lishi shart", async () => {
    const g = await grouped();
    // B guruhiga qo'shimcha savol: 3 ta (kerak 2)
    await my('post', g, t2, '/questions', { questionIds: [q.q5] });
    await ready(g);
    const r = await submit(g);
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    expect(messages(r)).toContain(
      "«Geometriya» guruhida 3 ta savol, teng bo'lishi uchun 2 ta kerak",
    );
    expect(messages(r)).toContain("2 ta o'quvchi");
    // groupsEqual=false: teng bo'lish shart emas
    await comp('patch', g, '/groups-settings', { groupsEqual: false });
    expect((await submit(g)).status).toBe(200);
  });

  it("groupsEqual=false: maqsaddan kam bo'lsa confirmShort talab qilinadi (409)", async () => {
    const g = await grouped({ groupsEqual: false });
    await my('delete', g, t2, `/questions/${q.q4}`);
    await ready(g);
    const r = await submit(g, {});
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect((await submit(g, { confirmShort: true })).status).toBe(200);
  });

  it('guruhsiz blok va eski imtihon avvalgidek ochiladi', async () => {
    const s = await mkSession({ groupsEnabled: false, title: 'Oddiy' });
    await my('post', s, t1, '/questions', { questionIds: [q.q1, q.q2] });
    await ready(s);
    expect((await submit(s)).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------
describe('savol tanlash', () => {
  it("2 guruh: har o'quvchi faqat o'z guruhi savollarini oladi; groupId attemptga snapshot", async () => {
    const s = await scheduled();
    at(mins(s.start, 5));
    const a1 = await joinStart(s, 'S1');
    const a2 = await joinStart(s, 'S2');
    const a3 = await joinStart(s, 'S3');
    const a4 = await joinStart(s, 'S4');
    expect(a1.ids).toEqual(sorted(q.q1, q.q2));
    expect(a2.ids).toEqual(sorted(q.q1, q.q2));
    expect(a3.ids).toEqual(sorted(q.q3, q.q4));
    expect(a4.ids).toEqual(sorted(q.q3, q.q4));
    // join javobidagi savollar soni guruh bo'yicha
    expect(a1.join.exam.questionCount).toBe(2);
    const at1 = (await ExamAttempt.findOne({ sessionId: s.id, participantKey: s.k.S1 }))!;
    const at3 = (await ExamAttempt.findOne({ sessionId: s.id, participantKey: s.k.S3 }))!;
    expect(at1.blockGroups).toEqual({ [s.bid]: s.A });
    expect(at3.blockGroups).toEqual({ [s.bid]: s.B });
    // birovning javob savoli kalit va tartibdan tashqarida: urinish order faqat o'zinikini saqlaydi
    expect(at1.order.map((o) => o.qid).sort()).toEqual(sorted(q.q1, q.q2));
  });

  it('umumiy (butun blok) savol hamma guruhga tushadi', async () => {
    const g = await grouped({ groupsEqual: false });
    await my('post', g, admin, '/questions', { questionIds: [q.qc] });
    expect((await comp('post', g, '/ready', { ready: true })).status).toBe(200);
    expect(
      (await call('post', `/sessions/${g.id}/submit`, admin, { confirmShort: true })).status,
    ).toBe(200);
    const doc = (await ExamSession.findById(g.id))!;
    const pin = decryptPin(doc.participants.find((p) => p.key === g.k.S1)!.pinEnc, g.id)!;
    at(mins(doc.scheduledStart, 5));
    const j = await ec('post', '/join', null, { code: doc.code, pin, deviceId: DEV });
    const st = await ec('post', '/start', j.body.data.token);
    expect((st.body.data.questions as { id: string }[]).map((x) => x.id).sort()).toEqual(
      sorted(q.q1, q.q2, q.qc),
    );
  });

  it('guruhi topilmasa aniq xato, urinish boshlanmaydi', async () => {
    const s = await scheduled();
    // keyin qo'shilgan o'quvchi (guruhsiz)
    const ns = await makeStudent(school.id, c7a.id, 'Oquvchi Kech');
    void ns;
    await call('post', `/sessions/${s.id}/participants`, admin, { classIds: [c7a.id] });
    const doc = (await ExamSession.findById(s.id))!;
    const late = doc.participants.find((p) => p.fullName === 'Oquvchi Kech')!;
    at(mins(s.start, 5));
    const j = await ec('post', '/join', null, {
      code: s.code,
      pin: decryptPin(late.pinEnc, s.id),
      deviceId: DEV,
    });
    expect(j.status, JSON.stringify(j.body)).toBe(200);
    const st = await ec('post', '/start', j.body.data.token);
    expect(st.status).toBe(409);
    expect(JSON.stringify(st.body)).toContain(
      'Guruhingiz belgilanmagan, nazoratchiga murojaat qiling',
    );
    const at1 = (await ExamAttempt.findOne({ sessionId: s.id, participantKey: late.key }))!;
    expect(at1.status).toBe('joined');
    expect(at1.order).toHaveLength(0);
    // boshqalar ishlayveradi
    expect((await joinStart(s, 'S1')).ids).toEqual(sorted(q.q1, q.q2));
  });

  it("ishtirokchini olib tashlash a'zolik kalitini guruhdan ham chiqaradi", async () => {
    const g = await grouped();
    const r = await call('delete', `/sessions/${g.id}/participants/${g.k.S4}`, admin);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const b = normalizeBlocks((await ExamSession.findById(g.id))!)[0]!;
    expect(b.groups.find((x) => x.groupId === g.B)!.memberKeys).toEqual([g.k.S3]);
    const v = await my('get', g, t2, '/groups');
    expect(v.body.data.participants).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------------------------
describe("boshlagan o'quvchi", () => {
  it("urinishi boshlangan o'quvchining guruhini o'zgartirish taqiqlanadi", async () => {
    const g = await grouped();
    const doc = (await ExamSession.findById(g.id))!;
    await ExamAttempt.create({
      schoolId: school.id,
      sessionId: g.id,
      participantKey: g.k.S1,
      participantKind: 'student',
      fullName: 'Oquvchi S1',
      tokenHash: 'h'.repeat(64),
      tokenExpiresAt: new Date(Date.now() + 3_600_000),
      deviceId: DEV,
      status: 'in_progress',
      startedAt: new Date(),
    });
    void doc;
    const mv = await comp('put', g, '/groups/assign', {
      assignments: [{ key: g.k.S1, groupId: g.B }],
    });
    expect(mv.status, JSON.stringify(mv.body)).toBe(409);
    expect(JSON.stringify(mv.body)).toContain('Oquvchi S1');
    const un = await my('put', g, t1, '/groups/assign', {
      assignments: [{ key: g.k.S1, groupId: null }],
    });
    expect(un.status).toBe(409);
    // guruhni o'chirib ham bo'lmaydi
    expect((await my('delete', g, t1, `/groups/${g.A}`)).status).toBe(409);
    // boshlamagan o'quvchi ko'chiriladi
    expect(
      (await comp('put', g, '/groups/assign', { assignments: [{ key: g.k.S3, groupId: g.A }] }))
        .status,
    ).toBe(200);
  });

  it("guruhni o'chirish: a'zolar guruhsiz, guruh savollari/qoidalari blokdan chiqadi", async () => {
    const g = await grouped();
    const d = await my('delete', g, t2, `/groups/${g.B}`);
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(d.body.data).toMatchObject({ removed: true, removedQuestions: 2, ungrouped: 2 });
    const b = normalizeBlocks((await ExamSession.findById(g.id))!)[0]!;
    expect(b.groups).toHaveLength(1);
    expect(b.contribQuestions.map((c) => c.questionId).sort()).toEqual(sorted(q.q1, q.q2));
  });
});

// ---------------------------------------------------------------------------------------------
describe('retake', () => {
  it("restart: yangi urinish o'sha guruh savollarini oladi", async () => {
    const s = await scheduled();
    at(mins(s.start, 5));
    const a = await joinStart(s, 'S3');
    expect(a.ids).toEqual(sorted(q.q3, q.q4));
    await ec('put', '/answers', a.token, {
      clientSeq: 1,
      answers: [{ qid: a.ids[0], value: 'a', flagged: false }],
    });
    expect((await ec('post', '/submit', a.token)).status).toBe(200);
    const r = await call('post', `/sessions/${s.id}/participants/${s.k.S3}/retake`, admin, {
      mode: 'restart',
      reason: 'Qaytadan topshirsin',
      minutes: 10,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // guruhni o'zgartirib bo'lmaydi (arxivlangan urinish bor), lekin sessiya qoralama emas ham
    const b = await joinStart(s, 'S3');
    expect(b.ids).toEqual(sorted(q.q3, q.q4));
    const fresh = (await ExamAttempt.findOne({ sessionId: s.id, participantKey: s.k.S3 }))!;
    expect(fresh.blockGroups).toEqual({ [s.bid]: s.B });
    // boshqa guruh o'quvchisi o'zining savollarini oladi
    const c = await joinStart(s, 'S1');
    expect(c.ids).toEqual(sorted(q.q1, q.q2));
  });

  it("arxivlangan urinishi bor o'quvchi ko'chirilmaydi", async () => {
    const g = await grouped();
    await ExamAttemptArchive.create({
      schoolId: school.id,
      sessionId: g.id,
      participantKey: g.k.S2,
      archivedAt: new Date(),
      archivedBy: 'x',
      reason: 'sinov',
      mode: 'restart',
    });
    const mv = await comp('put', g, '/groups/assign', {
      assignments: [{ key: g.k.S2, groupId: g.B }],
    });
    expect(mv.status).toBe(409);
  });
});

// ---------------------------------------------------------------------------------------------
describe('natijalar', () => {
  it("qatorda guruh nomi va blok bo'yicha guruh kesimi (o'qituvchi, soni, o'rtacha ball/max, %)", async () => {
    const s = await scheduled();
    at(mins(s.start, 5));
    const a1 = await joinStart(s, 'S1');
    const a2 = await joinStart(s, 'S2');
    const a3 = await joinStart(s, 'S3');
    // S1: 2/2 to'g'ri (4/4); S2: 1 to'g'ri (2/4); S3: noto'g'ri (0/4); S4 boshlamadi
    const send = async (t: { token: string; ids: string[] }, vals: string[]) => {
      await ec('put', '/answers', t.token, {
        clientSeq: 1,
        answers: t.ids.map((id, i) => ({ qid: id, value: vals[i], flagged: false })),
      });
      expect((await ec('post', '/submit', t.token)).status).toBe(200);
    };
    await send(a1, ['a', 'a']);
    await send(a2, ['a', 'b']);
    await send(a3, ['b', 'b']);
    const r = await call('get', `/sessions/${s.id}/results`, admin);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const row = (key: string) => r.body.data.rows.find((x: { key: string }) => x.key === key);
    expect(row(s.k.S1).groups).toEqual([{ blockId: s.bid, groupId: s.A, name: 'Algebra' }]);
    expect(row(s.k.S4).groups).toEqual([{ blockId: s.bid, groupId: s.B, name: 'Geometriya' }]);
    expect(row(s.k.S1)).toMatchObject({ earned: 4, max: 4, percent: 100 });
    const stats = r.body.data.groupStats as {
      blockId: string;
      groups: Record<string, unknown>[];
    }[];
    expect(stats).toHaveLength(1);
    expect(stats[0]!.blockId).toBe(s.bid);
    expect(stats[0]!.groups.find((x) => x.groupId === s.A)).toMatchObject({
      name: 'Algebra',
      teacherId: t1Id,
      teacherName: expect.any(String),
      participants: 2,
      submitted: 2,
      averageEarned: 3,
      averageMax: 4,
      averagePercent: 75,
    });
    expect(stats[0]!.groups.find((x) => x.groupId === s.B)).toMatchObject({
      name: 'Geometriya',
      teacherId: t2Id,
      participants: 2,
      submitted: 1,
      averageEarned: 0,
      averageMax: 4,
      averagePercent: 0,
    });
    // tafsilot: ishtirokchi guruhi
    const d = await call('get', `/sessions/${s.id}/results/${s.k.S1}`, admin);
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(d.body.data.groups[0].name).toBe('Algebra');
  });

  it('guruhsiz imtihon natijasida groups/groupStats maydoni chiqmaydi', async () => {
    const s = await mkSession({ groupsEnabled: false, title: 'Oddiy' });
    await my('post', s, t1, '/questions', { questionIds: [q.q1, q.q2] });
    await comp('post', s, '/ready', { ready: true });
    expect(
      (await call('post', `/sessions/${s.id}/submit`, admin, { confirmShort: true })).status,
    ).toBe(200);
    const doc = (await ExamSession.findById(s.id))!;
    const p0 = doc.participants[0]!;
    at(mins(doc.scheduledStart, 5));
    const j = await ec('post', '/join', null, {
      code: doc.code,
      pin: decryptPin(p0.pinEnc, s.id),
      deviceId: DEV,
    });
    expect((await ec('post', '/start', j.body.data.token)).status).toBe(200);
    const r = await call('get', `/sessions/${s.id}/results`, admin);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).not.toHaveProperty('groupStats');
    expect(r.body.data.rows[0]).not.toHaveProperty('groups');
  });
});

// ---------------------------------------------------------------------------------------------
describe('fayl bloki, shablon/nusxa, oldingi imtihondan olish', () => {
  it("content=file blokda guruhlar yoqiladi; guruhli blok faylga o'tadi (guruhlar saqlanadi)", async () => {
    // Fayl + kalit rejimida guruhlar endi ruxsat (FAYL_KALIT_GURUHLAR): taqiq olib tashlandi
    const s = await mkSession({ groupsEnabled: false, title: 'Fayl' });
    await ExamSession.updateOne({ _id: s.id }, { $set: { 'blocks.0.content': 'file' } });
    const r = await comp('patch', s, '/groups-settings', { groupsEnabled: true });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(normalizeBlocks((await ExamSession.findById(s.id))!)[0]!.groupsEnabled).toBe(true);
    // guruhli blokni fayl rejimiga o'tkazish
    const g = await grouped({ title: 'Guruhli' });
    const sw = await my('put', g, t1, '/content', { content: 'file', from: 'bank' });
    expect(sw.status, JSON.stringify(sw.body)).toBe(200);
    const after = normalizeBlocks((await ExamSession.findById(g.id))!)[0]!;
    expect(after.content).toBe('file');
    expect(after.groupsEnabled).toBe(true);
    expect(after.groups.length).toBeGreaterThan(0);
  });

  it("nusxa va shablon: faqat sozlamalar ko'chadi, a'zolik va guruhlar ko'chmaydi", async () => {
    const g = await grouped({ groupsEqual: false });
    const cp = await call('post', `/sessions/${g.id}/copy`, admin);
    expect(cp.status, JSON.stringify(cp.body)).toBe(201);
    const nb = cp.body.data.session.blocks[0];
    expect(nb).toMatchObject({ groupsEnabled: true, groupsEqual: false });
    expect(nb.groups ?? []).toEqual([]);
    expect(cp.body.data.warnings.join(' ')).toContain('Guruhlarga tegishli 4 ta savol');
    const copy = normalizeBlocks((await ExamSession.findById(cp.body.data.session.id))!)[0]!;
    expect(copy.groups).toEqual([]);
    expect(copy.items).toEqual([]);
    // shablon
    const t = await call('post', '/templates', admin, {
      title: 'Guruhli shablon',
      blocks: [
        {
          subjectId: math.id,
          targetCount: 2,
          coefficient: 1,
          contributorIds: [],
          items: [],
          groupsEnabled: true,
          groupsEqual: false,
        },
      ],
    });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    expect(t.body.data.blocks[0]).toMatchObject({ groupsEnabled: true, groupsEqual: false });
    const fromT = await call('post', '/sessions', admin, {
      title: 'Shablondan',
      type: 'quarter',
      templateId: t.body.data.id,
      classIds: [c7a.id],
      scheduledStart: startAt().toISOString(),
      durationMin: 40,
    });
    expect(fromT.status, JSON.stringify(fromT.body)).toBe(201);
    expect(fromT.body.data.blocks[0]).toMatchObject({ groupsEnabled: true, groupsEqual: false });
  });

  it('oldingi imtihondan olish: refId orqali moslab TAKLIF qaytaradi, yozmaydi', async () => {
    const prev = await grouped();
    expect(prev.id).toBeTruthy();
    const next = await mkSession({ title: 'Yangi imtihon' });
    const before = JSON.stringify(
      normalizeBlocks((await ExamSession.findById(next.id))!)[0]!.groups,
    );
    // o'qituvchi: faqat o'z guruhi taklifi
    const r1 = await my('get', next, t1, '/groups/suggest-previous');
    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    expect(r1.body.data.source).toMatchObject({ sessionId: prev.id });
    expect(r1.body.data.groups).toHaveLength(1);
    expect(r1.body.data.groups[0]).toMatchObject({ name: 'Algebra', teacherAvailable: true });
    const newKeys = {
      S1: await keyOf(next, 'S1'),
      S2: await keyOf(next, 'S2'),
    };
    expect(r1.body.data.groups[0].matched.map((m: { key: string }) => m.key).sort()).toEqual(
      sorted(newKeys.S1, newKeys.S2),
    );
    expect(r1.body.data.groups[0].matched[0].currentGroupId).toBeNull();
    // tuzuvchi: ikkala guruh
    const r2 = await comp('get', next, '/groups/suggest-previous');
    expect(r2.body.data.groups).toHaveLength(2);
    // o'quvchi keyin olib tashlangan bo'lsa missing
    await call('delete', `/sessions/${next.id}/participants/${newKeys.S2}`, admin);
    const r3 = await my('get', next, t1, '/groups/suggest-previous');
    expect(r3.body.data.groups[0].matched).toHaveLength(1);
    expect(r3.body.data.groups[0].missing).toEqual([{ fullName: 'Oquvchi S2', className: '7-A' }]);
    // hech narsa yozilmagan
    expect(JSON.stringify(normalizeBlocks((await ExamSession.findById(next.id))!)[0]!.groups)).toBe(
      before,
    );
    // biriktirilmagan o'qituvchi: 404; boshqa fan/yo'q: bo'sh
    expect((await my('get', next, tfree, '/groups/suggest-previous')).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------------
describe('eski hujjat (maydonsiz) avvalgidek ishlaydi', () => {
  it('guruh maydonlari bazadan olib tashlansa ham: ochish, tanlash va GET xatosiz', async () => {
    const s = await mkSession({ groupsEnabled: false, title: 'Eski' });
    await my('post', s, t1, '/questions', { questionIds: [q.q1, q.q2] });
    await comp('post', s, '/ready', { ready: true });
    // maydonlarni xom hujjatdan olib tashlaymiz (eski hujjat ko'rinishi)
    await ExamSession.collection.updateOne(
      { _id: (await ExamSession.findById(s.id))!._id },
      {
        $unset: {
          'blocks.0.groupsEnabled': '',
          'blocks.0.groupsEqual': '',
          'blocks.0.groups': '',
          'blocks.0.groupsRev': '',
        },
      },
    );
    const raw = (await ExamSession.collection.findOne({
      _id: (await ExamSession.findById(s.id))!._id,
    }))!;
    expect((raw.blocks as Record<string, unknown>[])[0]).not.toHaveProperty('groupsEnabled');
    const g = await my('get', s, t1, '/groups');
    expect(g.status).toBe(200);
    expect(g.body.data.block).toMatchObject({ groupsEnabled: false, groupsEqual: true });
    expect(g.body.data.groups).toEqual([]);
    const det = await my('get', s, t1, '');
    expect(det.status).toBe(200);
    expect(det.body.data.block).toMatchObject({ count: 2, groupsEnabled: false });
    const sub = await call('post', `/sessions/${s.id}/submit`, admin, { confirmShort: true });
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    const doc = (await ExamSession.findById(s.id))!;
    const p = doc.participants[0]!;
    at(mins(doc.scheduledStart, 5));
    const j = await ec('post', '/join', null, {
      code: doc.code,
      pin: decryptPin(p.pinEnc, s.id),
      deviceId: DEV,
    });
    const st = await ec('post', '/start', j.body.data.token);
    expect(st.status, JSON.stringify(st.body)).toBe(200);
    expect((st.body.data.questions as { id: string }[]).map((x) => x.id).sort()).toEqual(
      sorted(q.q1, q.q2),
    );
    const at1 = (await ExamAttempt.findOne({ sessionId: s.id, participantKey: p.key }))!;
    expect(at1.blockGroups).toBeUndefined();
    const raw1 = await ExamAttempt.collection.findOne({ _id: at1._id });
    expect(raw1).not.toHaveProperty('blockGroups');
  });
});

// ---------------------------------------------------------------------------------------------
describe("scheduled/open: kech qo'shilgan o'quvchini guruhga qo'yish", () => {
  it("open da qo'shilgan o'quvchi: ogohlantirish, assign, /start o'z guruhi savollari", async () => {
    const s = await scheduled();
    at(mins(s.start, 5));
    await joinStart(s, 'S1'); // sessiya open bo'ladi
    expect((await ExamSession.findById(s.id))!.status).toBe('open');
    await makeStudent(school.id, c7a.id, 'Oquvchi Kech');
    const add = await call('post', `/sessions/${s.id}/participants`, admin, {
      classIds: [c7a.id],
    });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    expect(add.body.data.ungroupedInGroupBlocks).toEqual([
      { blockId: s.bid, title: expect.any(String), count: 1 },
    ]);
    const doc = (await ExamSession.findById(s.id))!;
    const late = doc.participants.find((p) => p.fullName === 'Oquvchi Kech')!;
    // guruhsiz: /start 409
    const j = await ec('post', '/join', null, {
      code: s.code,
      pin: decryptPin(late.pinEnc, s.id),
      deviceId: DEV,
    });
    const tok = j.body.data.token as string;
    expect((await ec('post', '/start', tok)).status).toBe(409);
    // o'qituvchi open da assign qila olmaydi
    expect(
      (await my('put', s, t2, '/groups/assign', { assignments: [{ key: late.key, groupId: s.B }] }))
        .status,
    ).toBe(403);
    // tuzuvchi qila oladi; guruh yaratish/sozlama esa qulf
    const as = await comp('put', s, '/groups/assign', {
      assignments: [{ key: late.key, groupId: s.B }],
    });
    expect(as.status, JSON.stringify(as.body)).toBe(200);
    expect(as.body.data.canAssign).toBe(true);
    expect((await comp('post', s, '/groups', { name: 'Yangi' })).status).toBe(403);
    expect((await comp('patch', s, '/groups-settings', { groupsEqual: false })).status).toBe(403);
    expect((await comp('delete', s, `/groups/${s.B}`)).status).toBe(403);
    const st = await ec('post', '/start', tok);
    expect(st.status, JSON.stringify(st.body)).toBe(200);
    expect((st.body.data.questions as { id: string }[]).map((x) => x.id).sort()).toEqual(
      sorted(q.q3, q.q4),
    );
    const b = normalizeBlocks((await ExamSession.findById(s.id))!)[0]!;
    expect(b.groupsRev).toBeGreaterThan(0);
  });

  it("open da boshlagan o'quvchini ko'chirish taqiqlanadi", async () => {
    const s = await scheduled();
    at(mins(s.start, 5));
    await joinStart(s, 'S1');
    const mv = await comp('put', s, '/groups/assign', {
      assignments: [{ key: s.k.S1, groupId: s.B }],
    });
    expect(mv.status, JSON.stringify(mv.body)).toBe(409);
    // boshlamagan S2 ko'chiriladi
    expect(
      (await comp('put', s, '/groups/assign', { assignments: [{ key: s.k.S2, groupId: s.B }] }))
        .status,
    ).toBe(200);
  });
});
