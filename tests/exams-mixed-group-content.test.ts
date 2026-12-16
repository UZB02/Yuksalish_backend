import fs from 'fs/promises';
import path from 'path';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ExamAttempt } from '../src/models/ExamAttempt';
import { ExamSession } from '../src/models/ExamSession';
import {
  attemptContentOf,
  blockHasBank,
  blockHasFile,
  blockMaxQuestionCount,
  blockQuestionCount,
  groupContentOf,
  normalizeBlocks,
  visibleForInspect,
} from '../src/modules/exams/blocks/blocks.core';
import { filesConfig } from '../src/modules/exams/filetest/filetest.storage';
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
// Parallel test fayllari (exams-filetest*) bir papkani beforeEach da o'chiradi: bu fayl o'z papkasida ishlaydi
filesConfig.dir = path.resolve(
  filesConfig.dir,
  '..',
  `exam-files-${path.basename(__filename, '.test.ts')}-${process.pid}`,
);

/**
 * Aralash blok: HAR guruh o'z usulini tanlaydi (1-guruh "Fayl + kalit", 2-guruh "Savollar banki").
 * Regressiya: guruhsiz bank, guruhsiz fayl, guruhli bank, guruhli fayl (eskicha, `groups[].content` yozilmaydi).
 */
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
let t1Id = '';
let t2Id = '';
const q: Record<string, string> = {};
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
const ec = (m: 'get' | 'post' | 'put', url: string, token: string | null, body?: object) => {
  let r = request(app)[m](`/api/v1/exam-client${url}`).set('X-Forwarded-For', '10.0.0.7');
  if (token) r = r.set('Authorization', `Bearer ${token}`);
  return body ? r.send(body) : r;
};
const at = (d: Date) => clock.set(() => d);
const mins = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);
const startAt = () => new Date(Date.now() + 3 * 3_600_000);

const pdf = (tag: string) =>
  Buffer.from(
    `%PDF-1.4\n%${tag}\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n`,
    'latin1',
  );
function upload(t: string, sid: string, bid: string, gid: string | null, tag: string) {
  const qs = gid ? `?groupId=${gid}` : '';
  return request(app)
    .post(`/api/v1/exams/my-blocks/${sid}/${bid}/files${qs}`)
    .set(bearer(t))
    .set('X-School-Id', school.id)
    .attach('file', pdf(tag), { filename: 'a.pdf', contentType: 'application/octet-stream' });
}

const KEY_A = [
  { no: 1, type: 'choice', options: 4, correct: ['C'], points: 1 },
  { no: 2, type: 'short', accepted: ['25'], points: 1 },
  { no: 3, type: 'choice', options: 5, correct: ['B', 'D'], points: 2 },
  { no: 4, type: 'short', accepted: ['Toshkent'], points: 1 },
];
const KEY_B = [
  { no: 1, type: 'choice', options: 4, correct: ['A'], points: 1 },
  { no: 2, type: 'short', accepted: ['0.5', '1/2'], points: 1 },
  { no: 3, type: 'choice', options: 5, correct: ['E'], points: 2 },
  { no: 4, type: 'short', accepted: ['Samarqand'], points: 1 },
];
const ANS: Record<string, Record<number, unknown>> = {
  A: { 1: 'C', 2: '25', 3: ['B', 'D'], 4: 'Toshkent' },
  B: { 1: 'A', 2: '1/2', 3: 'E', 4: 'Samarqand' },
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

afterAll(async () => {
  await fs.rm(filesConfig.dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await fs.rm(filesConfig.dir, { recursive: true, force: true });
  school = await makeSchool('a');
  other = await makeSchool('b');
  const year = await makeYear(school.id);
  await makeYear(other.id);
  math = await makeSubject('Matematika');
  const rootU = await makeUser({ username: 'root', role: 'superadmin' });
  const u1 = await makeUser({ username: 'tg1', role: 'teacher', schoolId: school.id });
  const u2 = await makeUser({ username: 'tg2', role: 'teacher', schoolId: school.id });
  await makeUser({ username: 'tgfree', role: 'teacher', schoolId: school.id });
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
  await assignSubject(school.id, c7a as never, math.id, u1.id);
  const c8 = (await makeClass(school.id, year.id, '8-A')) as unknown as Doc;
  await assignSubject(school.id, c8 as never, math.id, u2.id);
  for (const s of [school, other]) {
    await settingsStore.set('school', s.id, 'exams', { enabled: true }, rootU.id);
  }
  admin = (await login('admin')).token;
  oadmin = (await login('oadmin')).token;
  t1 = (await login('tg1')).token;
  t2 = (await login('tg2')).token;
  tfree = (await login('tgfree')).token;
  topic = (await call('post', `/subjects/${math.id}/topics`, admin, { name: 'Algebra' })).body.data;
  for (const k of ['b1', 'b2', 'b3', 'b4', 'b5', 'qc']) q[k] = await mkQ(`Savol ${k}`);
  for (const n of ['S1', 'S2', 'S3', 'S4']) await makeStudent(school.id, c7a.id, `Oquvchi ${n}`);
});

interface S {
  id: string;
  bid: string;
  A: string;
  B: string;
  k: Record<'S1' | 'S2' | 'S3' | 'S4', string>;
}

/**
 * Blok (default usul: bank), maqsad 4, ikki guruh: t1 -> "Algebra" (S1,S2), t2 -> "Geometriya" (S3,S4).
 * Hech narsa to'ldirilmagan.
 */
async function mkGrouped(o: { target?: number; groups?: boolean } = {}): Promise<S> {
  const r = await call('post', '/sessions', admin, {
    title: 'Aralash',
    type: 'quarter',
    classIds: [c7a.id],
    blocks: [
      {
        subjectId: math.id,
        targetCount: o.target ?? 4,
        coefficient: 1,
        contributorIds: [t1Id, t2Id],
        items: [],
        groupsEnabled: o.groups !== false,
        groupsEqual: true,
      },
    ],
    scoringMode: 'points',
    timingMode: 'common',
    durationMin: 40,
    scheduledStart: startAt().toISOString(),
    resultsMode: 'score_answers',
    shuffleQuestions: false,
    shuffleOptions: false,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const id = r.body.data.id as string;
  const bid = r.body.data.blocks[0].id as string;
  expect(
    (await call('post', `/sessions/${id}/participants`, admin, { classIds: [c7a.id] })).status,
  ).toBe(201);
  const k = { S1: '', S2: '', S3: '', S4: '' };
  const doc = (await ExamSession.findById(id))!;
  for (const n of ['S1', 'S2', 'S3', 'S4'] as const) {
    k[n] = doc.participants.find((p) => p.fullName === `Oquvchi ${n}`)!.key;
  }
  if (o.groups === false) return { id, bid, A: '', B: '', k };
  const ga = await call('post', `/my-blocks/${id}/${bid}/groups`, t1, { name: 'Algebra' });
  expect(ga.status, JSON.stringify(ga.body)).toBe(201);
  const gb = await call('post', `/my-blocks/${id}/${bid}/groups`, t2, { name: 'Geometriya' });
  expect(gb.status, JSON.stringify(gb.body)).toBe(201);
  const A = ga.body.data.id as string;
  const B = gb.body.data.id as string;
  expect(
    (
      await call('put', `/my-blocks/${id}/${bid}/groups/assign`, t1, {
        assignments: [
          { key: k.S1, groupId: A },
          { key: k.S2, groupId: A },
        ],
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await call('put', `/my-blocks/${id}/${bid}/groups/assign`, t2, {
        assignments: [
          { key: k.S3, groupId: B },
          { key: k.S4, groupId: B },
        ],
      })
    ).status,
  ).toBe(200);
  return { id, bid, A, B, k };
}

const gUrl = (s: S, gid: string, via: 'my' | 'session' = 'my') =>
  via === 'my'
    ? `/my-blocks/${s.id}/${s.bid}/groups/${gid}/content`
    : `/sessions/${s.id}/blocks/${s.bid}/groups/${gid}/content`;
const ftUrl = (s: S, gid: string | null) =>
  `/my-blocks/${s.id}/${s.bid}/file-test${gid ? `?groupId=${gid}` : ''}`;
const stored = async (s: { id: string }) =>
  normalizeBlocks((await ExamSession.findById(s.id))!)[0]!;
const rawBlock = async (s: { id: string }) =>
  (await ExamSession.findById(s.id).lean())!.blocks[0] as unknown as {
    groups: { groupId: string; content?: unknown }[];
    targetCount: number;
    status: string;
  };

/** Guruhni fayl usuliga o'tkazadi (o'z o'qituvchisi) */
async function toFile(s: S, gid: string, t: string, from: 'bank' | 'file' = 'bank') {
  const r = await call('patch', gUrl(s, gid), t, { content: 'file', from });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r;
}

/** Fayl guruhi uchun A (va B) variantlari; screen: fayl yuklaydi. Qaytaradi harf -> fayl id */
async function fillFile(
  s: S,
  t: string,
  gid: string,
  delivery: 'screen' | 'paper' = 'screen',
): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const variants = [];
  for (const v of [
    { letter: 'A', key: KEY_A },
    { letter: 'B', key: KEY_B },
  ]) {
    let ids: string[] = [];
    if (delivery === 'screen') {
      const up = await upload(t, s.id, s.bid, gid, `${gid}${v.letter}`);
      expect(up.status, JSON.stringify(up.body)).toBe(200);
      files[v.letter] = up.body.data.file.id;
      ids = [up.body.data.file.id];
    }
    variants.push({ letter: v.letter, kind: 'pdf', files: ids, key: v.key });
  }
  const put = await call('put', ftUrl(s, gid), t, { delivery, variants });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
  return files;
}

/** Geometriya (bank) guruhiga 4 ta savol (t2) */
async function fillBank(s: S, n = 4) {
  const ids = [q.b1, q.b2, q.b3, q.b4, q.b5].slice(0, n);
  const r = await call('post', `/my-blocks/${s.id}/${s.bid}/questions`, t2, {
    questionIds: ids,
    groupId: s.B,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return ids;
}

/** To'liq aralash blok: Algebra = fayl (A,B), Geometriya = bank (4 savol) */
async function mkMixed(delivery: 'screen' | 'paper' = 'screen') {
  const s = await mkGrouped();
  await toFile(s, s.A, t1);
  const fa = await fillFile(s, t1, s.A, delivery);
  const bank = await fillBank(s);
  return { s, fa, bank };
}

async function schedule(s: S) {
  const ready = await call('post', `/sessions/${s.id}/blocks/${s.bid}/ready`, admin, {
    ready: true,
  });
  expect(ready.status, JSON.stringify(ready.body)).toBe(200);
  const sub = await call('post', `/sessions/${s.id}/submit`, admin, { confirmShort: true });
  expect(sub.status, JSON.stringify(sub.body)).toBe(200);
  const doc = (await ExamSession.findById(s.id))!;
  const pins: Record<string, string> = {};
  for (const p of doc.participants) pins[p.fullName] = decryptPin(p.pinEnc, s.id)!;
  return { ...s, code: doc.code!, start: doc.scheduledStart, pins };
}
type Sch = Awaited<ReturnType<typeof schedule>>;
async function join(s: Sch, name: string) {
  const j = await ec('post', '/join', null, { code: s.code, pin: s.pins[name], deviceId: DEV });
  expect(j.status, JSON.stringify(j.body)).toBe(200);
  return j.body.data.token as string;
}
const qid = (s: { bid: string }, code: string, letter: string, no: number) =>
  `fk:${s.bid}:${code}:${letter}:${no}`;

// ---------------------------------------------------------------------------------------------
describe('birlik: samarali usul va hisoblar', () => {
  const blk = (content: 'bank' | 'file', own: [string | null, string | null], extra = {}) =>
    normalizeBlocks({
      blocks: [
        {
          blockId: 'b1',
          subjectId: 's',
          content,
          items: [{ kind: 'manual', questionIds: ['c1'] }],
          contribQuestions: [
            { questionId: 'a1', addedBy: 'u', addedAt: null, groupId: 'GA' },
            { questionId: 'b1', addedBy: 'u', addedAt: null, groupId: 'GB' },
            { questionId: 'x1', addedBy: 'u', addedAt: null },
          ],
          contribRules: [{ ruleId: 'r1', topicIds: ['t'], count: 3, addedBy: 'u', groupId: 'GB' }],
          groupsEnabled: true,
          groups: [
            { groupId: 'GA', name: 'A', memberKeys: ['k1'], content: own[0], fileTest: ft(4) },
            { groupId: 'GB', name: 'B', memberKeys: ['k2'], content: own[1], fileTest: ft(2) },
          ],
          ...extra,
        },
      ],
    })[0]!;
  const ft = (n: number) => ({
    variants: [
      {
        letter: 'A',
        kind: 'pdf',
        files: [],
        key: Array.from({ length: n }, (_, i) => ({
          no: i + 1,
          type: 'short',
          accepted: ['x'],
          points: 1,
        })),
      },
    ],
  });

  it("groupContentOf: guruh o'zi -> blok; guruhsiz blokda blok usuli", () => {
    const b = blk('bank', ['file', null]);
    expect(groupContentOf(b, b.groups[0]!)).toBe('file');
    expect(groupContentOf(b, b.groups[1]!)).toBe('bank');
    const f = blk('file', [null, 'bank']);
    expect(groupContentOf(f, f.groups[0]!)).toBe('file');
    expect(groupContentOf(f, f.groups[1]!)).toBe('bank');
    expect(groupContentOf({ groupsEnabled: false, content: 'file' }, { content: 'bank' })).toBe(
      'file',
    );
  });

  it("aralash blokda bank elementlari TOZALANMAYDI; hamma guruh fayl bo'lsa tozalanadi (yashirin saqlanadi)", () => {
    const m = blk('bank', ['file', null]);
    expect(blockHasBank(m) && blockHasFile(m)).toBe(true);
    expect(m.items).toHaveLength(1);
    expect(m.contribQuestions).toHaveLength(3);
    const m2 = blk('file', [null, 'bank']);
    expect(m2.items).toHaveLength(1); // blok fayl, lekin bitta bank guruhi bor
    const allFile = blk('bank', ['file', 'file']);
    expect(blockHasBank(allFile)).toBe(false);
    expect(allFile.items).toEqual([]);
    expect(allFile.contribQuestions).toEqual([]);
    expect(allFile.bankCount).toBe(3); // GA: c1 + a1 + x1 = 3, GB: c1 + b1 + x1 + 3 qoida = 6 -> eng kami 3
    const oldFile = blk('file', [null, null]);
    expect(oldFile.items).toEqual([]);
    expect(oldFile.bankCount).toBeGreaterThan(0);
  });

  it('blockQuestionCount: guruh usuli bo`yicha (fayl: kalit, bank: umumiy + o`z); max; guruhsiz null', () => {
    const m = blk('bank', ['file', null]);
    expect(blockQuestionCount(m, 'GA')).toBe(4); // fayl kaliti
    expect(blockQuestionCount(m, 'GB')).toBe(6); // c1 + b1 + x1 + 3 qoida
    expect(blockQuestionCount(m)).toBe(4);
    expect(blockMaxQuestionCount(m)).toBe(6);
    const m2 = blk('file', ['bank', null]);
    expect(blockQuestionCount(m2, 'GA')).toBe(3); // c1 + a1 + x1
    expect(blockQuestionCount(m2, 'GB')).toBe(2);
    expect(blockQuestionCount(m2, null)).toBe(0); // guruhsiz ishtirokchi: blok usuli fayl
    const pure = blk('file', [null, null]);
    expect(blockQuestionCount(pure, 'GA')).toBe(4);
    expect(blockMaxQuestionCount(pure)).toBe(2); // eskicha: fayl blokida eng kami
  });

  it('attemptContentOf: snapshot, bo`lmasa guruh joriy usuli; visibleForInspect fayl guruhi elementlarini tushiradi', () => {
    const m = blk('bank', ['file', null]);
    expect(attemptContentOf(m, { blockGroups: { b1: 'GA' } })).toBe('file');
    expect(attemptContentOf(m, { blockGroups: { b1: 'GB' } })).toBe('bank');
    expect(attemptContentOf(m, { blockGroups: { b1: 'GB' }, blockContent: { b1: 'file' } })).toBe(
      'file',
    );
    const v = visibleForInspect(m);
    expect(v.contribQuestions.map((c) => c.questionId)).toEqual(['b1', 'x1']);
    expect(v.contribRules).toHaveLength(1);
    expect(visibleForInspect(blk('bank', [null, null]))).toEqual(blk('bank', [null, null]));
  });
});

// ---------------------------------------------------------------------------------------------
describe('guruh usulini almashtirish: ruxsat, qulf, javob shakli', () => {
  it('o`qituvchi o`z guruhini almashtiradi; samarali va o`z usuli javoblarda; fileCode beriladi; boshqa guruh tegilmaydi', async () => {
    const s = await mkGrouped();
    const r = await call('patch', gUrl(s, s.A), t1, { content: 'file', from: 'bank' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const ga = r.body.data.groups.find((g: { id: string }) => g.id === s.A);
    const gb = r.body.data.groups.find((g: { id: string }) => g.id === s.B);
    expect(ga).toMatchObject({ content: 'file', ownContent: 'file' });
    expect(gb).toMatchObject({ content: 'bank', ownContent: null });
    expect(r.body.data.block.content).toBe('bank'); // blokning o'z (standart) usuli
    const raw = await rawBlock(s);
    expect(raw.groups.find((g) => g.groupId === s.B)).not.toHaveProperty('content');
    const b = await stored(s);
    expect(b.groups[0]!.fileCode).toBe('g1');
    expect(b.groups[0]!.content).toBe('file');
    expect(b.groups[1]!.content).toBeNull();
    // my-block get
    const mb = await call('get', `/my-blocks/${s.id}/${s.bid}`, t1);
    expect(mb.status, JSON.stringify(mb.body)).toBe(200);
    expect(mb.body.data.block.groups).toEqual([
      expect.objectContaining({ id: s.A, content: 'file', ownContent: 'file', mine: true }),
      expect.objectContaining({ id: s.B, content: 'bank', ownContent: null, mine: false }),
    ]);
    // filetest get: xulosa va tanlangan guruh
    const ov = await call('get', ftUrl(s, null), admin);
    expect(ov.body.data.groups.map((g: { content: string }) => g.content)).toEqual([
      'file',
      'bank',
    ]);
    expect(ov.body.data.groups[1]).toMatchObject({ ownContent: null, complete: true });
    const one = await call('get', ftUrl(s, s.A), t1);
    expect(one.body.data).toMatchObject({ groupContent: 'file', groupOwnContent: 'file' });
    // tuzuvchi bloklar ro'yxati
    const ses = await call('get', `/sessions/${s.id}`, admin);
    expect(ses.status).toBe(200);
    expect(ses.body.data.blocks[0].groups.map((g: { content: string }) => g.content)).toEqual([
      'file',
      'bank',
    ]);
  });

  it('ruxsat: boshqa guruh 403, biriktirilmagan 404, boshqa maktab 404, from mos kelmasa 409, noto`g`ri body 400', async () => {
    const s = await mkGrouped();
    expect((await call('patch', gUrl(s, s.B), t1, { content: 'file', from: 'bank' })).status).toBe(
      403,
    );
    expect(
      (await call('patch', gUrl(s, s.A), tfree, { content: 'file', from: 'bank' })).status,
    ).toBe(404);
    expect(
      (await call('patch', gUrl(s, s.A), oadmin, { content: 'file', from: 'bank' }, other.id))
        .status,
    ).toBe(404);
    expect(
      (await call('patch', gUrl(s, 'f'.repeat(24)), admin, { content: 'file', from: 'bank' }))
        .status,
    ).toBe(404);
    expect((await call('patch', gUrl(s, s.A), t1, { content: 'file', from: 'file' })).status).toBe(
      409,
    );
    expect((await call('patch', gUrl(s, s.A), t1, { content: 'xxx', from: 'bank' })).status).toBe(
      400,
    );
    expect((await call('patch', gUrl(s, s.A), t1, { content: 'file' })).status).toBe(400);
    // tuzuvchi (ikkala yo'l) hamma guruhni almashtiradi; session yo'li o'qituvchiga yopiq
    expect(
      (await call('patch', gUrl(s, s.B, 'session'), t2, { content: 'file', from: 'bank' })).status,
    ).toBeGreaterThanOrEqual(403);
    const ok = await call('patch', gUrl(s, s.B, 'session'), admin, {
      content: 'file',
      from: 'bank',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await stored(s)).groups[1]!.content).toBe('file');
    const back = await call('patch', gUrl(s, s.B), admin, { content: 'bank', from: 'file' });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect((await stored(s)).groups[1]!.content).toBe('bank');
  });

  it('bir xil usul: yozilmaydi (groupsRev o`zgarmaydi); qaytarilganda boshqa usul mazmuni saqlanadi', async () => {
    const s = await mkGrouped();
    const rev = (await stored(s)).groupsRev;
    expect((await call('patch', gUrl(s, s.A), t1, { content: 'bank', from: 'bank' })).status).toBe(
      200,
    );
    expect((await stored(s)).groupsRev).toBe(rev);
    await toFile(s, s.A, t1);
    await fillFile(s, t1, s.A, 'paper');
    const back = await call('patch', gUrl(s, s.A), t1, { content: 'bank', from: 'file' });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    const g = (await stored(s)).groups[0]!;
    expect(g.content).toBe('bank');
    expect(g.fileTest!.variants).toHaveLength(2); // fayl mazmuni o'chmadi
    await toFile(s, s.A, t1, 'bank');
    expect((await call('get', ftUrl(s, s.A), t1)).body.data.questions).toBe(4);
  });

  it('qulf: tuzuvchi "tayyor" qilgach o`qituvchi almashtira olmaydi (403); tuzuvchi mumkin; rejalashtirilgach 403', async () => {
    const { s } = await mkMixed();
    const ready = await call('post', `/sessions/${s.id}/blocks/${s.bid}/ready`, admin, {
      ready: true,
    });
    expect(ready.status, JSON.stringify(ready.body)).toBe(200);
    expect((await call('patch', gUrl(s, s.A), t1, { content: 'bank', from: 'file' })).status).toBe(
      403,
    );
    // tuzuvchi almashtira oladi va blok "tayyor" belgisi qaytariladi
    const adm = await call('patch', gUrl(s, s.A, 'session'), admin, {
      content: 'bank',
      from: 'file',
    });
    expect(adm.status, JSON.stringify(adm.body)).toBe(200);
    expect((await rawBlock(s)).status).toBe('open');
    await call('patch', gUrl(s, s.A, 'session'), admin, { content: 'file', from: 'bank' });
    await schedule(s);
    expect(
      (await call('patch', gUrl(s, s.A), admin, { content: 'bank', from: 'file' })).status,
    ).toBe(403);
  });

  it('maqsad: aralash blokda bank maqsadi tegilmaydi; hamma guruh fayl bo`lsa kalit soniga teng', async () => {
    const s = await mkGrouped({ target: 5 });
    await toFile(s, s.A, t1);
    await fillFile(s, t1, s.A);
    expect((await rawBlock(s)).targetCount).toBe(5); // Geometriya hamon bank
    await toFile(s, s.B, admin, 'bank');
    // bank guruhi qolmadi: bank maqsadi (5) saqlanadi; Geometriya kaliti hali yo'q (0): maqsad hali yangilanmagan
    expect((await rawBlock(s)).targetCount).toBe(5);
    expect(((await rawBlock(s)) as unknown as { bankTarget: number }).bankTarget).toBe(5);
    await fillFile(s, admin, s.B);
    expect((await rawBlock(s)).targetCount).toBe(4); // fayl bloki qoidasi: eng kam kalit
    // bankka qaytganda bank maqsadi tiklanadi
    await call('patch', gUrl(s, s.B), admin, { content: 'bank', from: 'file' });
    expect((await rawBlock(s)).targetCount).toBe(5);
  });

  it('blok darajasidagi usul: o`z usuli yo`q guruhlar uchun standart; o`z usulli guruh o`zgarmaydi', async () => {
    const s = await mkGrouped();
    await toFile(s, s.A, t1);
    const sw = await call('put', `/my-blocks/${s.id}/${s.bid}/content`, admin, {
      content: 'file',
      from: 'bank',
    });
    expect(sw.status, JSON.stringify(sw.body)).toBe(200);
    const b = await stored(s);
    expect(b.groups.map((g) => groupContentOf(b, g))).toEqual(['file', 'file']);
    expect(b.groups.map((g) => g.content)).toEqual(['file', null]);
    expect(b.targetCount).toBe(4); // o'z usulli guruh bor: maqsad tegilmaydi
    const back = await call('put', `/my-blocks/${s.id}/${s.bid}/content`, admin, {
      content: 'bank',
      from: 'file',
    });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    const b2 = await stored(s);
    expect(b2.groups.map((g) => groupContentOf(b2, g))).toEqual(['file', 'bank']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('yozuvlar: bank/fayl faqat o`z usulidagi guruhga (atomik shart)', () => {
  it('fayl guruhiga savol qo`shib bo`lmaydi (409); bank guruhiga fayl yozib/yuklab bo`lmaydi (409); aksi ishlaydi', async () => {
    const s = await mkGrouped();
    await toFile(s, s.A, t1);
    // fayl guruhiga bank savoli
    const bad = await call('post', `/my-blocks/${s.id}/${s.bid}/questions`, t1, {
      questionIds: [q.b1],
      groupId: s.A,
    });
    expect(bad.status, JSON.stringify(bad.body)).toBe(409);
    // bank guruhiga fayl: put, upload, kalit
    const body = {
      delivery: 'screen',
      variants: [{ letter: 'A', kind: 'pdf', files: [], key: KEY_A }],
    };
    expect((await call('put', ftUrl(s, s.B), t2, body)).status).toBe(409);
    expect((await upload(t2, s.id, s.bid, s.B, 'x')).status).toBe(409);
    expect(
      (await call('post', `/my-blocks/${s.id}/${s.bid}/file-test/key/parse`, t2, { text: '1-A' }))
        .status,
    ).toBe(400); // groupId yo'q: validatsiya (guruh majburiy)
    // to'g'ri: fayl guruhiga fayl, bank guruhiga bank
    expect((await call('put', ftUrl(s, s.A), t1, body)).status).toBe(200);
    await fillBank(s, 2);
    expect((await stored(s)).contribQuestions.map((c) => c.groupId)).toEqual([s.B, s.B]);
  });

  it('umumiy (guruhsiz) bank yozuvi: aralash blokda ruxsat; hamma guruh fayl bo`lsa 409', async () => {
    const s = await mkGrouped();
    await toFile(s, s.A, t1);
    const ok = await call('post', `/my-blocks/${s.id}/${s.bid}/questions`, admin, {
      questionIds: [q.qc],
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    // endi Geometriya ham fayl: umumiy bank yozuvi rad
    await toFile(s, s.B, admin, 'bank');
    const bad = await call('post', `/my-blocks/${s.id}/${s.bid}/questions`, admin, {
      questionIds: [q.b5],
    });
    expect(bad.status, JSON.stringify(bad.body)).toBe(409);
    // umumiy savol hamma guruhga emas, faqat bank guruhlariga: sanoq yashirin
    const b = await stored(s);
    expect(blockHasBank(b)).toBe(false);
    expect(b.contribQuestions).toEqual([]); // yashirin (DB da saqlanadi)
    expect(
      ((await rawBlock(s)) as unknown as { contribQuestions: unknown[] }).contribQuestions,
    ).toHaveLength(1);
  });

  it('qoida (tasodifiy tanlash) fayl guruhiga qo`shib bo`lmaydi; bank guruhiga mumkin', async () => {
    const s = await mkGrouped();
    await toFile(s, s.A, t1);
    const rule = (gid: string, t: string) =>
      call('post', `/my-blocks/${s.id}/${s.bid}/rules`, t, {
        topicIds: [topic.id],
        difficulty: 2,
        count: 1,
        groupId: gid,
      });
    const bad = await rule(s.A, t1);
    expect(bad.status, JSON.stringify(bad.body)).toBe(409);
    const ok = await rule(s.B, t2);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  });
});

// ---------------------------------------------------------------------------------------------
describe('rejalashtirish: teng = faqat savollar soni, fayl guruhi kaliti, bank guruhi savollari', () => {
  it('aralash blok: ball tengligi tekshirilmaydi (fayl 5 ball, bank 8 ball), soni teng bo`lishi shart (xato guruh nomi bilan)', async () => {
    const s = await mkGrouped();
    await toFile(s, s.A, t1);
    await fillFile(s, t1, s.A);
    await fillBank(s, 2); // bank guruhida 2 ta, maqsad 4
    await call('post', `/sessions/${s.id}/blocks/${s.bid}/ready`, admin, { ready: true });
    const bad = await call('post', `/sessions/${s.id}/submit`, admin, { confirmShort: true });
    expect(bad.status, JSON.stringify(bad.body)).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('Geometriya');
    expect(JSON.stringify(bad.body)).toContain('teng bo');
    expect(JSON.stringify(bad.body)).not.toContain('ballar yig');
    // qolgan 2 ta savol: soni teng (4 = 4), ballar farqli (5 va 8): o'tadi
    expect(
      (
        await call('post', `/my-blocks/${s.id}/${s.bid}/questions`, admin, {
          questionIds: [q.b3, q.b4],
          groupId: s.B,
        })
      ).status,
    ).toBe(200);
    await call('post', `/sessions/${s.id}/blocks/${s.bid}/ready`, admin, { ready: true });
    const ok = await call('post', `/sessions/${s.id}/submit`, admin, { confirmShort: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  it('fayl guruhida kalit yo`q: "tayyor" xato guruh nomi bilan; bank guruhida savol yo`q: rejalashtirish aniq xato', async () => {
    const s = await mkGrouped();
    await toFile(s, s.A, t1);
    const rd = () =>
      call('post', `/sessions/${s.id}/blocks/${s.bid}/ready`, admin, { ready: true });
    const bad = await rd();
    expect(bad.status, JSON.stringify(bad.body)).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('Algebra');
    expect(JSON.stringify(bad.body)).not.toContain('Geometriya'); // bank guruhi fayl talab qilmaydi
    await fillFile(s, t1, s.A);
    expect((await rd()).status).toBe(200);
    const sub = await call('post', `/sessions/${s.id}/submit`, admin, { confirmShort: true });
    expect(sub.status, JSON.stringify(sub.body)).toBe(400);
    const txt = JSON.stringify(sub.body);
    expect(txt).toContain('Geometriya');
    expect(txt).toContain('savol yo');
    expect(txt).not.toContain('Algebra');
  });

  it('bank guruhi fayli tekshirilmaydi (faqat fayl guruhi): bank guruhidagi eski (yashirin) fayl testi to`liq bo`lmasa ham o`tadi', async () => {
    const { s } = await mkMixed('paper');
    // Geometriyaga to'liqsiz (yashirin) fayl testi yozib qo'yamiz: fayl guruhiga o'tib, to'ldirib, bankka qaytamiz
    await toFile(s, s.B, t2, 'bank');
    await call('put', ftUrl(s, s.B), t2, {
      delivery: 'paper',
      variants: [
        {
          letter: 'A',
          kind: 'pdf',
          files: [],
          key: [{ no: 1, type: 'short', accepted: ['1'], points: 1 }],
        },
      ],
    });
    await call('patch', gUrl(s, s.B), t2, { content: 'bank', from: 'file' });
    const sch = await schedule(s);
    expect(sch.code).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------------------------
describe('imtihon topshirish: har o`quvchi o`z guruhi usulini oladi', () => {
  async function started(delivery: 'screen' | 'paper' = 'screen') {
    const { s, fa, bank } = await mkMixed(delivery);
    const sch = await schedule(s);
    at(mins(sch.start, 1));
    const tokens: Record<string, string> = {};
    const starts: Record<string, any> = {};
    for (const n of ['S1', 'S2', 'S3', 'S4']) {
      tokens[n] = await join(sch, `Oquvchi ${n}`);
      const st = await ec('post', '/start', tokens[n]!);
      expect(st.status, JSON.stringify(st.body)).toBe(200);
      starts[n] = st.body.data;
    }
    return { sch, fa, bank, tokens, starts };
  }
  const isFile = (id: string) => id.startsWith('fk:');

  it('fayl guruhi: faqat fayl + fk savollar (bank savollari YO`Q); bank guruhi: faqat o`z bank savollari, fayl YO`Q; snapshot yoziladi', async () => {
    const { sch, fa, bank, tokens, starts } = await started();
    for (const n of ['S1', 'S2']) {
      const ids = (starts[n].questions as { id: string }[]).map((x) => x.id);
      expect(ids).toHaveLength(4);
      expect(ids.every(isFile), n).toBe(true);
      const f = starts[n].files[0];
      expect(f.blockId).toBe(sch.bid);
      expect(f.files).toEqual([{ id: fa[f.variant]! }]);
      expect(ids).toEqual([1, 2, 3, 4].map((i) => qid(sch, 'g1', f.variant, i)));
    }
    expect(['S1', 'S2'].map((n) => starts[n].files[0].variant).sort()).toEqual(['A', 'B']);
    for (const n of ['S3', 'S4']) {
      const ids = (starts[n].questions as { id: string }[]).map((x) => x.id);
      expect([...ids].sort()).toEqual([...bank].sort());
      expect(starts[n].files).toEqual([]);
    }
    // kalit chiqmaydi
    const dump = JSON.stringify(starts).toLowerCase();
    for (const w of ['toshkent', 'samarqand', 'accepted', '"correct"']) {
      expect(dump, w).not.toContain(w);
    }
    // snapshot
    const a1 = (await ExamAttempt.findOne({ sessionId: sch.id, participantKey: sch.k.S1 }))!;
    const a3 = (await ExamAttempt.findOne({ sessionId: sch.id, participantKey: sch.k.S3 }))!;
    expect(a1.blockContent?.[sch.bid]).toBe('file');
    expect(a3.blockContent?.[sch.bid]).toBe('bank');
    expect(a3.blockGroups?.[sch.bid]).toBe(sch.B);
    expect(a3.fileVariants).toEqual({});
    expect(Object.keys(a3.fileMap)).toHaveLength(0);
    // idempotent
    const again = await ec('post', '/start', tokens.S1!);
    expect(again.body.data.files[0].variant).toBe(starts.S1.files[0].variant);
    // blok savollar soni har ikki guruhda 4
    for (const n of ['S1', 'S3']) {
      expect(starts[n].blocks.find((b: { id: string }) => b.id === sch.bid).questionCount).toBe(4);
    }
  });

  it('IDOR: bank guruhi o`quvchisi fayl guruhi faylini ola olmaydi (404); fayl guruhi o`quvchisi faqat o`z varianti fayli', async () => {
    const { fa, tokens, starts } = await started();
    for (const id of Object.values(fa)) {
      expect((await ec('get', `/files/${id}`, tokens.S3!)).status, id).toBe(404);
    }
    const mine = starts.S1.files[0].files[0].id as string;
    expect((await ec('get', `/files/${mine}`, tokens.S1!)).status).toBe(200);
    const sibling = Object.values(fa).find((x) => x !== mine)!;
    expect((await ec('get', `/files/${sibling}`, tokens.S1!)).status).toBe(404);
  });

  it('javoblar: o`z usulidagi savollar baholanadi, boshqa guruh savoli 400; natijalar usullar bo`yicha', async () => {
    const { sch, tokens, starts, bank } = await started();
    const v1 = starts.S1.files[0].variant as string;
    // bank o'quvchi fayl savoliga, fayl o'quvchi bank savoliga: 400
    expect(
      (
        await ec('put', '/answers', tokens.S3!, {
          clientSeq: 1,
          answers: [{ qid: qid(sch, 'g1', v1, 1), value: 'C' }],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await ec('put', '/answers', tokens.S1!, {
          clientSeq: 1,
          answers: [{ qid: bank[0]!, value: 'a' }],
        })
      ).status,
    ).toBe(400);
    const put1 = await ec('put', '/answers', tokens.S1!, {
      clientSeq: 1,
      answers: [1, 2, 3, 4].map((i) => ({ qid: qid(sch, 'g1', v1, i), value: ANS[v1]![i] })),
    });
    expect(put1.status, JSON.stringify(put1.body)).toBe(200);
    const s1 = await ec('post', '/submit', tokens.S1!);
    expect(s1.body.data.score).toMatchObject({ earned: 5, max: 5 });
    const put3 = await ec('put', '/answers', tokens.S3!, {
      clientSeq: 1,
      answers: bank.map((id) => ({ qid: id, value: 'a' })),
    });
    expect(put3.status, JSON.stringify(put3.body)).toBe(200);
    const s3 = await ec('post', '/submit', tokens.S3!);
    expect(s3.body.data.score).toMatchObject({ earned: 8, max: 8 });
    // natijalar jadvali
    const res = await call('get', `/sessions/${sch.id}/results`, admin);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const row = (n: string) =>
      res.body.data.rows.find((r: { fullName: string }) => r.fullName === `Oquvchi ${n}`);
    expect(row('S1')).toMatchObject({ variant: v1, earned: 5, max: 5 });
    expect(row('S1').groups[0]).toMatchObject({ groupId: sch.A, name: 'Algebra' });
    expect(row('S3')).toMatchObject({ variant: null, earned: 8, max: 8 });
    expect(row('S3').groups[0]).toMatchObject({ groupId: sch.B, name: 'Geometriya' });
    const gs = res.body.data.groupStats[0].groups as { groupId: string; submitted: number }[];
    expect(gs.find((g) => g.groupId === sch.A)).toMatchObject({ submitted: 1 });
    expect(gs.find((g) => g.groupId === sch.B)).toMatchObject({ submitted: 1 });
    // tafsilot: fayl o'quvchida fileBlocks, bank o'quvchida yo'q
    const d1 = await call('get', `/sessions/${sch.id}/results/${sch.k.S1}`, admin);
    expect(d1.status, JSON.stringify(d1.body)).toBe(200);
    expect(d1.body.data.fileBlocks).toHaveLength(1);
    expect(d1.body.data.fileBlocks[0]).toMatchObject({ groupName: 'Algebra', variant: v1 });
    const d3 = await call('get', `/sessions/${sch.id}/results/${sch.k.S3}`, admin);
    expect(d3.body.data.fileBlocks).toEqual([]);
    expect(d3.body.data.variants).toEqual({});
  });

  it('qog`oz yetkazish: faqat fayl guruhi o`quvchisi variant tanlaydi; bank o`quvchisi 409; tuzatish faqat fayl o`quvchisiga', async () => {
    const { sch, tokens, starts } = await started('paper');
    expect(starts.S1.files[0]).toMatchObject({ delivery: 'paper', variant: null });
    expect(starts.S1.files[0].variants).toEqual(['A', 'B']);
    expect(starts.S3.files).toEqual([]);
    // bank o'quvchisi variant tanlay olmaydi
    expect(
      (await ec('post', '/variant', tokens.S3!, { blockId: sch.bid, variant: 'A' })).status,
    ).toBe(409);
    // fayl o'quvchisi tanlaydi: savollar guruh kodli
    const ch = await ec('post', '/variant', tokens.S1!, { blockId: sch.bid, variant: 'B' });
    expect(ch.status, JSON.stringify(ch.body)).toBe(200);
    const fk = (ch.body.data.questions as { id: string }[]).map((x) => x.id).filter(isFile);
    expect(fk).toEqual([1, 2, 3, 4].map((i) => qid(sch, 'g1', 'B', i)));
    // bank o'quvchisining savollari joyida (fayl savollari aralashmagan)
    const st3 = await ec('post', '/start', tokens.S3!);
    expect((st3.body.data.questions as { id: string }[]).some((x) => isFile(x.id))).toBe(false);
    // tuzatish: bank o'quvchisi 409, fayl o'quvchisi (boshlagan) 200
    const url = (k: string) => `/sessions/${sch.id}/results/${k}/variant`;
    expect(
      (await call('put', url(sch.k.S3), admin, { blockId: sch.bid, variant: 'A' })).status,
    ).toBe(409);
    const fix = await call('put', url(sch.k.S1), admin, { blockId: sch.bid, variant: 'A' });
    expect(fix.status, JSON.stringify(fix.body)).toBe(200);
    expect(fix.body.data).toEqual({ variant: 'A', previous: 'B' });
  });

  it('o`quvchi guruhi yo`q: start 409 (eskicha), urinish holati o`zgarmaydi', async () => {
    const { s } = await mkMixed();
    const doc = (await ExamSession.findById(s.id))!;
    const key = doc.participants.find((p) => p.fullName === 'Oquvchi S4')!.key;
    // S4 ni guruhdan chiqaramiz va rejalashtirishdan keyin start qilamiz
    const sch = await schedule(s);
    await ExamSession.updateOne(
      { _id: s.id },
      { $pull: { 'blocks.$[].groups.$[].memberKeys': key } },
    );
    at(mins(sch.start, 1));
    const tk = await join(sch, 'Oquvchi S4');
    const st = await ec('post', '/start', tk);
    expect(st.status).toBe(409);
  });
});

// ---------------------------------------------------------------------------------------------
describe('REGRESSIYA: eski xatti-harakat va hujjatlar o`zgarmaydi', () => {
  it('guruhsiz bank: savol qo`shish, rejalashtirish, start; guruhga `content` yozilmaydi', async () => {
    const s = await mkGrouped({ groups: false, target: 2 });
    expect(
      (
        await call('post', `/my-blocks/${s.id}/${s.bid}/questions`, t1, {
          questionIds: [q.b1, q.b2],
        })
      ).status,
    ).toBe(200);
    const sch = await schedule(s);
    at(mins(sch.start, 1));
    const tk = await join(sch, 'Oquvchi S1');
    const st = await ec('post', '/start', tk);
    expect(st.status, JSON.stringify(st.body)).toBe(200);
    expect((st.body.data.questions as { id: string }[]).map((x) => x.id).sort()).toEqual(
      [q.b1, q.b2].sort(),
    );
    const att = (await ExamAttempt.findOne({ sessionId: sch.id, participantKey: sch.k.S1 }))!;
    expect(att.blockContent).toBeUndefined();
    expect(att.blockGroups).toBeUndefined();
    // bank blokiga fayl yozib bo'lmaydi (eskicha 409)
    const s2 = await mkGrouped({ groups: false, target: 2 });
    expect(
      (
        await call('put', `/my-blocks/${s2.id}/${s2.bid}/file-test`, t1, {
          delivery: 'paper',
          variants: [{ letter: 'A', kind: 'pdf', files: [], key: KEY_A }],
        })
      ).status,
    ).toBe(409);
  });

  it('guruhsiz fayl: groupId siz put, qid eski formatda, start/natija o`zgarmagan', async () => {
    const s = await mkGrouped({ groups: false });
    expect(
      (
        await call('put', `/my-blocks/${s.id}/${s.bid}/content`, admin, {
          content: 'file',
          from: 'bank',
        })
      ).status,
    ).toBe(200);
    const put = await call('put', `/my-blocks/${s.id}/${s.bid}/file-test`, t1, {
      delivery: 'paper',
      variants: [{ letter: 'A', kind: 'pdf', files: [], key: KEY_A }],
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect((await stored(s)).targetCount).toBe(4);
    // guruh usulini almashtirish endpointi guruhsiz blokda: 409
    expect(
      (await call('patch', gUrl(s, 'f'.repeat(24)), admin, { content: 'bank', from: 'file' }))
        .status,
    ).toBe(409);
    const sch = await schedule(s);
    at(mins(sch.start, 1));
    const tk = await join(sch, 'Oquvchi S1');
    const st = await ec('post', '/start', tk);
    expect(st.status, JSON.stringify(st.body)).toBe(200);
    expect(st.body.data.files[0]).toMatchObject({ delivery: 'paper', variants: ['A'] });
    const ch = await ec('post', '/variant', tk, { blockId: sch.bid, variant: 'A' });
    expect(ch.status).toBe(200);
    expect((ch.body.data.questions as { id: string }[]).map((x) => x.id)).toEqual(
      [1, 2, 3, 4].map((i) => `fk:${sch.bid}:A:${i}`),
    );
  });

  it('guruhli bank (hamma guruh bank): har guruh o`z savollari; `content` DB ga yozilmaydi; teng tekshiruvi maqsad bo`yicha', async () => {
    const s = await mkGrouped({ target: 2 });
    const add = (t: string, gid: string, ids: string[]) =>
      call('post', `/my-blocks/${s.id}/${s.bid}/questions`, t, { questionIds: ids, groupId: gid });
    expect((await add(t1, s.A, [q.b1, q.b2])).status).toBe(200);
    expect((await add(t2, s.B, [q.b3, q.b4])).status).toBe(200);
    const raw = await rawBlock(s);
    expect(raw.groups.every((g) => !('content' in g))).toBe(true);
    const sch = await schedule(s);
    at(mins(sch.start, 1));
    const t = await join(sch, 'Oquvchi S3');
    const st = await ec('post', '/start', t);
    expect((st.body.data.questions as { id: string }[]).map((x) => x.id).sort()).toEqual(
      [q.b3, q.b4].sort(),
    );
    const att = (await ExamAttempt.findOne({ sessionId: sch.id, participantKey: sch.k.S3 }))!;
    expect(att.blockContent?.[sch.bid]).toBe('bank');
    // guruhlar tahriri `content` ni qo'shmaydi
    const raw2 = await rawBlock(s);
    expect(raw2.groups.every((g) => !('content' in g))).toBe(true);
  });

  it('guruhli fayl (hamma guruh blok usuli bilan fayl): ball tengligi saqlanadi; start fayl + fk savollar', async () => {
    const s = await mkGrouped();
    expect(
      (
        await call('put', `/my-blocks/${s.id}/${s.bid}/content`, admin, {
          content: 'file',
          from: 'bank',
        })
      ).status,
    ).toBe(200);
    await fillFile(s, t1, s.A);
    // Geometriya: 4 ta savol, lekin ballar 4 (KEY_A 5 ball)
    const lowKey = KEY_A.map((k) => ({ ...k, points: 1 }));
    const files: string[] = [];
    const up = await upload(t2, s.id, s.bid, s.B, 'gb');
    files.push(up.body.data.file.id);
    const put = await call('put', ftUrl(s, s.B), t2, {
      delivery: 'screen',
      variants: [{ letter: 'A', kind: 'pdf', files, key: lowKey }],
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const b = await stored(s);
    expect(b.groups.every((g) => g.content === null)).toBe(true);
    await call('post', `/sessions/${s.id}/blocks/${s.bid}/ready`, admin, { ready: true });
    const bad = await call('post', `/sessions/${s.id}/submit`, admin, { confirmShort: true });
    expect(bad.status, JSON.stringify(bad.body)).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('ballar yig');
  });

  it('sessiya tahriri (storeBlocks) guruh usulini va aralash blok maqsadini yo`qotmaydi', async () => {
    const { s } = await mkMixed();
    const patch = await call('patch', `/sessions/${s.id}`, admin, {
      title: 'Yangi nom',
      blocks: [
        {
          blockId: s.bid,
          subjectId: math.id,
          targetCount: 4,
          coefficient: 1,
          contributorIds: [t1Id, t2Id],
          items: [],
          groupsEnabled: true,
          groupsEqual: true,
        },
      ],
    });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    const b = await stored(s);
    expect(b.groups.map((g) => g.content)).toEqual(['file', null]);
    expect(b.groups[0]!.fileTest!.variants).toHaveLength(2);
    expect(b.targetCount).toBe(4);
    expect(b.content).toBe('bank');
  });
});
