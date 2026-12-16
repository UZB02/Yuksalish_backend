import fs from 'fs/promises';
import path from 'path';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ExamAttempt } from '../src/models/ExamAttempt';
import { ExamFile } from '../src/models/ExamFile';
import { ExamSession } from '../src/models/ExamSession';
import { blockQuestionCount, normalizeBlocks } from '../src/modules/exams/blocks/blocks.core';
import {
  fileQid,
  nextFileCode,
  parseFileQid,
  poolOfFileBlock,
} from '../src/modules/exams/filetest/filetest.core';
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
 * "Fayl + kalit" rejimida blok guruhlari: har guruh o'z variantlari (A-D), fayllari va kalitini yuklaydi,
 * o'quvchi faqat o'z guruhining fayli/kalitini oladi.
 */
type Doc = { id: string };
let school: Awaited<ReturnType<typeof makeSchool>>;
let other: Awaited<ReturnType<typeof makeSchool>>;
let math: Doc;
let c7a: Doc;
let admin = '';
let oadmin = '';
let t1 = '';
let t2 = '';
let tfree = '';
let t1Id = '';
let t2Id = '';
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

/** Guruhli yuklash: ?groupId= */
function upload(t: string, sid: string, bid: string, gid: string | null, tag: string) {
  const q = gid ? `?groupId=${gid}` : '';
  return request(app)
    .post(`/api/v1/exams/my-blocks/${sid}/${bid}/files${q}`)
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
/** Ikkinchi guruh kaliti (boshqa javoblar), ball yig'indisi 5 */
const KEY_C = [
  { no: 1, type: 'choice', options: 4, correct: ['B'], points: 1 },
  { no: 2, type: 'short', accepted: ['7'], points: 1 },
  { no: 3, type: 'choice', options: 4, correct: ['A'], points: 2 },
  { no: 4, type: 'short', accepted: ['Buxoro'], points: 1 },
];
const KEY_D = [
  { no: 1, type: 'choice', options: 4, correct: ['D'], points: 1 },
  { no: 2, type: 'short', accepted: ['9'], points: 1 },
  { no: 3, type: 'choice', options: 4, correct: ['C'], points: 2 },
  { no: 4, type: 'short', accepted: ['Xiva'], points: 1 },
];
const ANS: Record<string, Record<number, unknown>> = {
  A: { 1: 'C', 2: '25', 3: ['B', 'D'], 4: 'Toshkent' },
  B: { 1: 'A', 2: '1/2', 3: 'E', 4: 'Samarqand' },
  C: { 1: 'B', 2: '7', 3: 'A', 4: 'Buxoro' },
  D: { 1: 'D', 2: '9', 3: 'C', 4: 'Xiva' },
};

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
  const uf = await makeUser({ username: 'tgfree', role: 'teacher', schoolId: school.id });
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
  for (const n of ['S1', 'S2', 'S3', 'S4']) await makeStudent(school.id, c7a.id, `Oquvchi ${n}`);
  void uf;
});

interface S {
  id: string;
  bid: string;
  A: string;
  B: string;
  k: Record<'S1' | 'S2' | 'S3' | 'S4', string>;
}

/**
 * Guruhli fayl bloki: t1 -> "Algebra" (S1,S2), t2 -> "Geometriya" (S3,S4). Blok `file` rejimida, qoralama.
 * Yetkazish/fayl/kalit hali yo'q.
 */
async function mkGrouped(extra: object = {}): Promise<S> {
  const r = await call('post', '/sessions', admin, {
    title: 'Guruhli fayl',
    type: 'quarter',
    classIds: [c7a.id],
    blocks: [
      {
        subjectId: math.id,
        targetCount: 0,
        coefficient: 1,
        contributorIds: [t1Id, t2Id],
        items: [],
        groupsEnabled: true,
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
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const id = r.body.data.id as string;
  const bid = r.body.data.blocks[0].id as string;
  expect(
    (await call('post', `/sessions/${id}/participants`, admin, { classIds: [c7a.id] })).status,
  ).toBe(201);
  const sw = await call('put', `/my-blocks/${id}/${bid}/content`, admin, {
    content: 'file',
    from: 'bank',
  });
  expect(sw.status, JSON.stringify(sw.body)).toBe(200);
  const ga = await call('post', `/my-blocks/${id}/${bid}/groups`, t1, { name: 'Algebra' });
  expect(ga.status, JSON.stringify(ga.body)).toBe(201);
  const gb = await call('post', `/my-blocks/${id}/${bid}/groups`, t2, { name: 'Geometriya' });
  expect(gb.status, JSON.stringify(gb.body)).toBe(201);
  const doc = (await ExamSession.findById(id))!;
  const k = { S1: '', S2: '', S3: '', S4: '' };
  for (const n of ['S1', 'S2', 'S3', 'S4'] as const) {
    k[n] = doc.participants.find((p) => p.fullName === `Oquvchi ${n}`)!.key;
  }
  const A = ga.body.data.id as string;
  const B = gb.body.data.id as string;
  const as1 = await call('put', `/my-blocks/${id}/${bid}/groups/assign`, t1, {
    assignments: [
      { key: k.S1, groupId: A },
      { key: k.S2, groupId: A },
    ],
  });
  expect(as1.status, JSON.stringify(as1.body)).toBe(200);
  const as2 = await call('put', `/my-blocks/${id}/${bid}/groups/assign`, t2, {
    assignments: [
      { key: k.S3, groupId: B },
      { key: k.S4, groupId: B },
    ],
  });
  expect(as2.status, JSON.stringify(as2.body)).toBe(200);
  return { id, bid, A, B, k };
}

const ftUrl = (s: S, gid: string | null) =>
  `/my-blocks/${s.id}/${s.bid}/file-test${gid ? `?groupId=${gid}` : ''}`;

/** Guruh uchun variantlar: fayl yuklaydi (screen) va kalitni saqlaydi. Qaytaradi: harf -> fayl id */
async function fillGroup(
  s: S,
  t: string,
  gid: string,
  variants: { letter: string; key: unknown[] }[],
  delivery: 'screen' | 'paper' = 'screen',
) {
  const files: Record<string, string> = {};
  const body = [];
  for (const v of variants) {
    let ids: string[] = [];
    if (delivery === 'screen') {
      const up = await upload(t, s.id, s.bid, gid, `${gid}${v.letter}`);
      expect(up.status, JSON.stringify(up.body)).toBe(200);
      files[v.letter] = up.body.data.file.id;
      ids = [up.body.data.file.id];
    }
    body.push({ letter: v.letter, kind: 'pdf', files: ids, key: v.key });
  }
  const put = await call('put', ftUrl(s, gid), t, { delivery, variants: body });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
  return files;
}

interface Ready {
  s: S;
  fa: Record<string, string>;
  fb: Record<string, string>;
}
/** Ikkala guruh to'liq: Algebra A,B; Geometriya C,D */
async function mkFull(delivery: 'screen' | 'paper' = 'screen'): Promise<Ready> {
  const s = await mkGrouped();
  const fa = await fillGroup(
    s,
    t1,
    s.A,
    [
      { letter: 'A', key: KEY_A },
      { letter: 'B', key: KEY_B },
    ],
    delivery,
  );
  const fb = await fillGroup(
    s,
    t2,
    s.B,
    [
      { letter: 'C', key: KEY_C },
      { letter: 'D', key: KEY_D },
    ],
    delivery,
  );
  return { s, fa, fb };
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
const stored = async (s: S) => normalizeBlocks((await ExamSession.findById(s.id))!)[0]!;

// ---------------------------------------------------------------------------------------------
describe('birlik: qid formati va guruh kodi', () => {
  it('fileQid / parseFileQid ikkala format; guruhsiz format O`ZGARMAYDI; <= 40 belgi', () => {
    const b = 'a'.repeat(24);
    expect(fileQid(b, 'A', 3)).toBe(`fk:${b}:A:3`);
    expect(fileQid(b, 'A', 3, 'g2')).toBe(`fk:${b}:g2:A:3`);
    expect(fileQid(b, 'D', 200, 'g20').length).toBeLessThanOrEqual(40);
    expect(parseFileQid(`fk:${b}:A:3`)).toEqual({ blockId: b, code: null, letter: 'A', no: 3 });
    expect(parseFileQid(`fk:${b}:g12:C:40`)).toEqual({
      blockId: b,
      code: 'g12',
      letter: 'C',
      no: 40,
    });
    expect(parseFileQid(`fk:${b}:X:3`)).toBeNull();
    expect(parseFileQid('q:123')).toBeNull();
    expect(nextFileCode([])).toBe('g1');
    expect(nextFileCode(['g1', null, 'g3'])).toBe('g4');
  });

  it('poolOfFileBlock: guruh yorlig`i va guruh kodli qid', () => {
    const b = 'b'.repeat(24);
    const pool = poolOfFileBlock(
      b,
      null,
      {
        delivery: 'screen',
        variants: [
          {
            letter: 'A',
            kind: 'pdf',
            files: [],
            key: [{ no: 1, type: 'short', accepted: ['1'], points: 1 }],
          },
        ],
      },
      { code: 'g1', name: 'Algebra' },
    );
    expect(pool[0]!.questionId).toBe(`fk:${b}:g1:A:1`);
    expect(pool[0]!.content[0]!.text).toBe('«Algebra» A varianti: 1-savol');
  });
});

// ---------------------------------------------------------------------------------------------
describe('o`tkazish, guruh ruxsati, saqlash', () => {
  it('fayl blokida guruhlar yoqiladi va bank bloki guruhli bo`lsa ham fayl rejimiga o`tadi; guruh kodlari beriladi', async () => {
    const s = await mkGrouped();
    const b = await stored(s);
    expect(b.content).toBe('file');
    expect(b.groupsEnabled).toBe(true);
    expect(b.groups.map((g) => g.fileCode)).toEqual(['g1', 'g2']);
    // qaytib bank ga: guruhlar saqlanadi
    const back = await call('put', `/my-blocks/${s.id}/${s.bid}/content`, admin, {
      content: 'bank',
      from: 'file',
    });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect((await stored(s)).groups).toHaveLength(2);
  });

  it('groupId majburiy/taqiqlangan; noma`lum guruh 404; o`qituvchi faqat o`z guruhiga yoza oladi, boshqasini ko`ra olmaydi', async () => {
    const s = await mkGrouped();
    const body = {
      delivery: 'screen',
      variants: [{ letter: 'A', kind: 'pdf', files: [], key: KEY_A }],
    };
    // groupId siz put: 400
    expect((await call('put', ftUrl(s, null), t1, body)).status).toBe(400);
    expect((await upload(t1, s.id, s.bid, null, 'x')).status).toBe(400);
    // noma'lum guruh
    expect((await call('put', ftUrl(s, 'f'.repeat(24)), admin, body)).status).toBe(404);
    // o'qituvchi boshqa guruhga: 403 (yozish, yuklash, o'qish)
    expect((await call('put', ftUrl(s, s.B), t1, body)).status).toBe(403);
    expect((await upload(t1, s.id, s.bid, s.B, 'x')).status).toBe(403);
    expect((await call('get', ftUrl(s, s.B), t1)).status).toBe(403);
    expect((await call('put', ftUrl(s, s.A), t2, body)).status).toBe(403);
    // biriktirilmagan o'qituvchi va boshqa maktab: 404
    expect((await call('put', ftUrl(s, s.A), tfree, body)).status).toBe(404);
    expect((await call('get', ftUrl(s, s.A), oadmin, undefined, other.id)).status).toBe(404);
    // o'z guruhiga yozadi
    const ok = await call('put', ftUrl(s, s.A), t1, body);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ groupId: s.A, questions: 4 });
    expect(ok.body.data.variants[0].key).toHaveLength(4);
    // tuzuvchi (admin) istalgan guruhga
    const adm = await call('put', ftUrl(s, s.B), admin, {
      delivery: 'screen',
      variants: [{ letter: 'C', kind: 'pdf', files: [], key: KEY_C }],
    });
    expect(adm.status, JSON.stringify(adm.body)).toBe(200);
  });

  it('GET: guruhsiz so`rovda faqat guruhlar xulosasi (kalitsiz); guruh bo`yicha to`liq; guruhsiz blokka groupId taqiqlangan', async () => {
    const s = await mkGrouped();
    await fillGroup(s, t1, s.A, [{ letter: 'A', key: KEY_A }]);
    const ov = await call('get', ftUrl(s, null), admin);
    expect(ov.status, JSON.stringify(ov.body)).toBe(200);
    expect(ov.body.data).toMatchObject({ groupsEnabled: true, groupId: null, variants: [] });
    const gA = ov.body.data.groups.find((g: { id: string }) => g.id === s.A);
    expect(gA).toMatchObject({ name: 'Algebra', questions: 4, mine: false, canEdit: true });
    expect(JSON.stringify(ov.body)).not.toContain('Toshkent');
    // t1 xulosada o'z guruhini tahrir qila oladi, boshqasini yo'q
    const ov1 = await call('get', ftUrl(s, null), t1);
    expect(ov1.body.data.groups.map((g: { canEdit: boolean }) => g.canEdit)).toEqual([true, false]);
    const g = await call('get', ftUrl(s, s.A), t1);
    expect(g.body.data.variants[0].key[3].accepted).toEqual(['Toshkent']);
    // guruhsiz blok: groupId 400
    const r = await call('post', '/sessions', admin, {
      title: 'Oddiy',
      type: 'quarter',
      classIds: [c7a.id],
      blocks: [
        { subjectId: math.id, targetCount: 0, coefficient: 1, contributorIds: [t1Id], items: [] },
      ],
      scoringMode: 'points',
      timingMode: 'common',
      durationMin: 40,
      scheduledStart: startAt().toISOString(),
      resultsMode: 'score',
    });
    const id = r.body.data.id as string;
    const bid = r.body.data.blocks[0].id as string;
    await call('put', `/my-blocks/${id}/${bid}/content`, admin, { content: 'file', from: 'bank' });
    const plain = await call('get', `/my-blocks/${id}/${bid}/file-test?groupId=${s.A}`, t1);
    expect(plain.status).toBe(400);
    const okPlain = await call('get', `/my-blocks/${id}/${bid}/file-test`, t1);
    expect(okPlain.status).toBe(200);
    expect(okPlain.body.data.groupsEnabled).toBe(false);
  });

  it('kalit matni o`qish: guruhli blokda groupId talab qilinadi va ruxsat guruhga bog`liq', async () => {
    const s = await mkGrouped();
    const url = `/my-blocks/${s.id}/${s.bid}/file-test/key/parse`;
    expect((await call('post', url, t1, { text: '1-C 2-A' })).status).toBe(400);
    expect((await call('post', `${url}?groupId=${s.B}`, t1, { text: '1-C' })).status).toBe(403);
    const ok = await call('post', `${url}?groupId=${s.A}`, t1, { text: '1-C 2-A' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.items).toHaveLength(2);
  });

  it('ikki guruh saqlash va guruhlar tahriri bir-birini bosmaydi (groupsRev); fayl testi guruh nomi o`zgarsa ham qoladi', async () => {
    const s = await mkGrouped();
    await fillGroup(s, t1, s.A, [{ letter: 'A', key: KEY_A }]);
    await fillGroup(s, t2, s.B, [{ letter: 'C', key: KEY_C }]);
    let b = await stored(s);
    expect(b.groups[0]!.fileTest!.variants[0]!.letter).toBe('A');
    expect(b.groups[1]!.fileTest!.variants[0]!.letter).toBe('C');
    expect(b.groups.map((g) => g.fileCode)).toEqual(['g1', 'g2']);
    expect(b.targetCount).toBe(4);
    expect(b.fileTest?.delivery).toBe('screen');
    // guruh nomini o'zgartirish, a'zolik: fayl testi saqlanadi
    const ren = await call('patch', `/my-blocks/${s.id}/${s.bid}/groups/${s.A}`, t1, {
      name: 'Algebra-1',
    });
    expect(ren.status, JSON.stringify(ren.body)).toBe(200);
    b = await stored(s);
    expect(b.groups[0]!.name).toBe('Algebra-1');
    expect(b.groups[0]!.fileTest!.variants[0]!.key).toHaveLength(4);
    expect(b.groups[0]!.fileCode).toBe('g1');
    // sessiya tahriri (storeBlocks) ham guruh testini yo'qotmaydi
    const patch = await call('patch', `/sessions/${s.id}`, admin, {
      title: 'Yangi nom',
      blocks: [
        {
          blockId: s.bid,
          subjectId: math.id,
          targetCount: 0,
          coefficient: 1,
          contributorIds: [t1Id, t2Id],
          items: [],
          groupsEnabled: true,
          groupsEqual: true,
        },
      ],
    });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    b = await stored(s);
    expect(b.groups.map((g) => g.fileCode)).toEqual(['g1', 'g2']);
    expect(b.groups[1]!.fileTest!.variants[0]!.letter).toBe('C');
    expect(b.content).toBe('file');
  });

  it('REGRESSIYA: ikki o`qituvchi bir vaqtda o`z guruhini saqlasa ikkalasi ham saqlanadi (poyga himoyasi)', async () => {
    const s = await mkGrouped();
    const mk = (k: unknown[], l: string) => ({
      delivery: 'screen',
      variants: [{ letter: l, kind: 'pdf', files: [], key: k }],
    });
    const [r1, r2] = await Promise.all([
      call('put', ftUrl(s, s.A), t1, mk(KEY_A, 'A')),
      call('put', ftUrl(s, s.B), t2, mk(KEY_C, 'C')),
    ]);
    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    expect(r2.status, JSON.stringify(r2.body)).toBe(200);
    const b = await stored(s);
    expect(b.groups[0]!.fileTest!.variants[0]!.letter).toBe('A');
    expect(b.groups[1]!.fileTest!.variants[0]!.letter).toBe('C');
    expect(b.groups.map((g) => g.fileCode).sort()).toEqual(['g1', 'g2']);
  });

  it('fayl: o`z guruhi fayli ko`rinadi, boshqa guruh faylini o`z kalitiga bog`lab bo`lmaydi (400), boshqa guruh faylini ko`rish 403/404', async () => {
    const s = await mkGrouped();
    const fa = await fillGroup(s, t1, s.A, [{ letter: 'A', key: KEY_A }]);
    const fb = await fillGroup(s, t2, s.B, [{ letter: 'C', key: KEY_C }]);
    // t1 B guruhi faylini A kalitiga bog'lamoqchi
    const steal = await call('put', ftUrl(s, s.A), t1, {
      delivery: 'screen',
      variants: [{ letter: 'A', kind: 'pdf', files: [fb.C], key: KEY_A }],
    });
    expect(steal.status, JSON.stringify(steal.body)).toBe(400);
    // guruhsiz yo'l bilan ham bo'lmaydi (guruhli fayl)
    // ko'rish
    const view = (t: string, id: string, gid?: string) =>
      call('get', `/my-blocks/${s.id}/${s.bid}/files/${id}${gid ? `?groupId=${gid}` : ''}`, t);
    expect((await view(t1, fa.A!, s.A)).status).toBe(200);
    expect((await view(t1, fa.A!)).status).toBe(200); // groupId yozuvdan olinadi
    expect((await view(t1, fb.C!)).status).toBe(403); // boshqa guruh, o'qituvchi ruxsatsiz
    expect((await view(t1, fb.C!, s.A)).status).toBe(404); // guruh mos emas
    expect((await view(admin, fb.C!)).status).toBe(200);
    // yozuvlarda groupId
    const docA = await ExamFile.findById(fa.A);
    expect(docA!.groupId).toBe(s.A);
    // fayl bog'langan
    expect((await ExamFile.findById(fa.A))!.bound).toBe(true);
    // olib tashlangan fayl o'chadi (o'z guruhida)
    const clear = await call('put', ftUrl(s, s.A), t1, { delivery: 'screen', variants: [] });
    expect(clear.status, JSON.stringify(clear.body)).toBe(200);
    expect(await ExamFile.findById(fa.A)).toBeNull();
    expect(await ExamFile.findById(fb.C)).not.toBeNull();
  });

  it('guruhni o`chirish: fayl testi (kalit/fayl) bor bo`lsa rad; bo`shatilgach o`chadi', async () => {
    const s = await mkGrouped();
    await fillGroup(s, t1, s.A, [{ letter: 'A', key: KEY_A }]);
    const del = await call('delete', `/my-blocks/${s.id}/${s.bid}/groups/${s.A}`, t1);
    expect(del.status, JSON.stringify(del.body)).toBe(409);
    expect((await stored(s)).groups).toHaveLength(2);
    await call('put', ftUrl(s, s.A), t1, { delivery: 'screen', variants: [] });
    const ok = await call('delete', `/my-blocks/${s.id}/${s.bid}/groups/${s.A}`, t1);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await stored(s)).groups).toHaveLength(1);
  });

  it('blockQuestionCount: guruh kaliti bo`yicha; guruhsiz o`quvchi (null) 0; berilmasa eng kam guruh', async () => {
    const s = await mkGrouped();
    await fillGroup(s, t1, s.A, [{ letter: 'A', key: KEY_A }]);
    await fillGroup(s, t2, s.B, [{ letter: 'C', key: KEY_C.slice(0, 3) }]);
    const b = await stored(s);
    expect(blockQuestionCount(b, s.A)).toBe(4);
    expect(blockQuestionCount(b, s.B)).toBe(3);
    expect(blockQuestionCount(b, null)).toBe(0);
    expect(blockQuestionCount(b)).toBe(3);
    expect(b.targetCount).toBe(3);
  });
});

// ---------------------------------------------------------------------------------------------
describe('rejalashtirish: tenglik qoidasi, guruh nomi bilan xato', () => {
  it('har guruh to`liq bo`lishi shart (xato guruh nomi bilan); soni va ball teng bo`lishi shart', async () => {
    const s = await mkGrouped();
    await fillGroup(s, t1, s.A, [{ letter: 'A', key: KEY_A }]);
    // Geometriya hali bo'sh
    let r = await call('post', `/sessions/${s.id}/blocks/${s.bid}/ready`, admin, { ready: true });
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    expect(JSON.stringify(r.body)).toContain('Geometriya');
    // kalit soni teng emas (3 ta). Tuzuvchi "tayyor" qo'ygach o'qituvchi yoza olmaydi: tuzuvchi tahrirlaydi
    await fillGroup(s, t2, s.B, [{ letter: 'C', key: KEY_C.slice(0, 3) }]);
    r = await call('post', `/sessions/${s.id}/blocks/${s.bid}/ready`, admin, { ready: true });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const sub = await call('post', `/sessions/${s.id}/submit`, admin, { confirmShort: true });
    expect(sub.status, JSON.stringify(sub.body)).toBe(400);
    expect(JSON.stringify(sub.body)).toMatch(/Geometriya.*3 ta savol/);
    // soni teng, ball boshqa
    const key = KEY_C.map((k, i) => (i === 0 ? { ...k, points: 3 } : k));
    await fillGroup(s, admin, s.B, [{ letter: 'C', key }]);
    await call('post', `/sessions/${s.id}/blocks/${s.bid}/ready`, admin, { ready: true });
    const sub2 = await call('post', `/sessions/${s.id}/submit`, admin, { confirmShort: true });
    expect(sub2.status, JSON.stringify(sub2.body)).toBe(400);
    expect(JSON.stringify(sub2.body)).toMatch(/ballar yig'indisi/);
    expect(JSON.stringify(sub2.body)).toContain('Geometriya');
    // to'g'rilanadi
    await fillGroup(s, admin, s.B, [{ letter: 'C', key: KEY_C }]);
    const sch = await schedule(s);
    expect(sch.code).toBeTruthy();
  });

  it('groupsEqual=false: soni/ball farqi ruxsat', async () => {
    const s = await mkGrouped();
    expect(
      (
        await call('patch', `/sessions/${s.id}/blocks/${s.bid}/groups-settings`, admin, {
          groupsEqual: false,
        })
      ).status,
    ).toBe(200);
    await fillGroup(s, t1, s.A, [{ letter: 'A', key: KEY_A }]);
    await fillGroup(s, t2, s.B, [{ letter: 'C', key: KEY_C.slice(0, 3) }]);
    const sch = await schedule(s);
    expect(sch.code).toBeTruthy();
  });

  it('guruhsiz o`quvchi bor: rejalashtirish rad etiladi; keyin qo`shilgan guruhsiz o`quvchi uchun start 409', async () => {
    const { s } = await mkFull();
    // S4 ni guruhdan chiqaramiz
    const out = await call('put', `/sessions/${s.id}/blocks/${s.bid}/groups/assign`, admin, {
      assignments: [{ key: s.k.S4, groupId: null }],
    });
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    await call('post', `/sessions/${s.id}/blocks/${s.bid}/ready`, admin, { ready: true });
    const sub = await call('post', `/sessions/${s.id}/submit`, admin, { confirmShort: true });
    expect(sub.status, JSON.stringify(sub.body)).toBe(400);
    expect(JSON.stringify(sub.body)).toMatch(/guruhsiz/);
    // qaytaramiz va rejalashtiramiz
    await call('put', `/sessions/${s.id}/blocks/${s.bid}/groups/assign`, admin, {
      assignments: [{ key: s.k.S4, groupId: s.B }],
    });
    const sch = await schedule(s);
    // yangi o'quvchi (guruhsiz) imtihon boshlanishida
    await makeStudent(school.id, c7a.id, 'Oquvchi S5');
    const add = await call('post', `/sessions/${s.id}/participants`, admin, { classIds: [c7a.id] });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    const doc = (await ExamSession.findById(s.id))!;
    const p5 = doc.participants.find((p) => p.fullName === 'Oquvchi S5')!;
    sch.pins['Oquvchi S5'] = decryptPin(p5.pinEnc, s.id)!;
    at(mins(sch.start, 1));
    const t = await join(sch, 'Oquvchi S5');
    const st = await ec('post', '/start', t);
    expect(st.status, JSON.stringify(st.body)).toBe(409);
    expect(JSON.stringify(st.body)).toMatch(/Guruhingiz/);
    expect((await ExamAttempt.findOne({ sessionId: s.id, participantKey: p5.key }))!.status).toBe(
      'joined',
    );
  });

  it('qulf: rejalashtirilgach (draft emas) o`qituvchi guruh testini o`zgartira olmaydi', async () => {
    const { s } = await mkFull();
    await schedule(s);
    const r = await call('put', ftUrl(s, s.A), t1, { delivery: 'screen', variants: [] });
    expect(r.status).toBe(403);
    expect((await upload(t1, s.id, s.bid, s.A, 'late')).status).toBe(403);
  });
});

// ---------------------------------------------------------------------------------------------
describe('imtihon topshirish: o`z guruhi varianti, IDOR, natijalar', () => {
  async function started() {
    const { s, fa, fb } = await mkFull();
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
    return { sch, fa, fb, tokens, starts };
  }

  it('o`quvchi faqat o`z guruhi variantini oladi (tekis taqsimlanadi), savollar guruh kodli qid bilan, kalit chiqmaydi', async () => {
    const { sch, fa, fb, tokens, starts } = await started();
    const vA = ['S1', 'S2'].map((n) => starts[n].files[0].variant).sort();
    const vB = ['S3', 'S4'].map((n) => starts[n].files[0].variant).sort();
    expect(vA).toEqual(['A', 'B']); // guruh ichida tekis
    expect(vB).toEqual(['C', 'D']);
    for (const n of ['S1', 'S2']) {
      const f = starts[n].files[0];
      expect(f.blockId).toBe(sch.bid);
      expect(f.files).toEqual([{ id: fa[f.variant]! }]);
      const qs = (starts[n].questions as { id: string; no: number }[]).filter((q) =>
        q.id.startsWith('fk:'),
      );
      expect(qs.map((q) => q.id)).toEqual([1, 2, 3, 4].map((i) => qid(sch, 'g1', f.variant, i)));
      expect(qs.map((q) => q.no)).toEqual([1, 2, 3, 4]);
    }
    for (const n of ['S3', 'S4']) {
      const f = starts[n].files[0];
      expect(f.files).toEqual([{ id: fb[f.variant]! }]);
      const qs = (starts[n].questions as { id: string }[]).filter((q) => q.id.startsWith('fk:'));
      expect(qs.map((q) => q.id)).toEqual([1, 2, 3, 4].map((i) => qid(sch, 'g2', f.variant, i)));
    }
    // kalit chiqmaydi
    const dump = JSON.stringify(starts).toLowerCase();
    for (const w of [
      'toshkent',
      'samarqand',
      'buxoro',
      'xiva',
      'accepted',
      '"correct"',
      'filetest',
    ]) {
      expect(dump, w).not.toContain(w);
    }
    // snapshot va hisoblagich
    const att = (await ExamAttempt.findOne({
      sessionId: sch.id,
      participantKey: sch.k.S1,
    }))!;
    expect(att.blockGroups?.[sch.bid]).toBe(sch.A);
    const doc = (await ExamSession.findById(sch.id))!;
    expect(doc.fileCounters?.[`${sch.bid}_${sch.A}`]).toBe(2);
    expect(doc.fileCounters?.[`${sch.bid}_${sch.B}`]).toBe(2);
    // idempotent
    const again = await ec('post', '/start', tokens.S1!);
    expect(again.body.data.files[0].variant).toBe(starts.S1.files[0].variant);
    // blok savollar soni
    expect(starts.S1.blocks.find((b: { id: string }) => b.id === sch.bid).questionCount).toBe(4);
  });

  it('IDOR: boshqa guruh faylini (id bilan) so`rash 404; o`z guruhining ikkinchi varianti ham 404; o`z fayli 200', async () => {
    const { sch, fa, fb, tokens, starts } = await started();
    for (const n of ['S1', 'S2']) {
      const mine = starts[n].files[0].files[0].id as string;
      expect((await ec('get', `/files/${mine}`, tokens[n]!)).status, n).toBe(200);
      for (const id of Object.values(fb)) {
        expect((await ec('get', `/files/${id}`, tokens[n]!)).status, `${n} -> ${id}`).toBe(404);
      }
      const sibling = Object.values(fa).find((x) => x !== mine)!;
      expect((await ec('get', `/files/${sibling}`, tokens[n]!)).status).toBe(404);
    }
    for (const n of ['S3', 'S4']) {
      const mine = starts[n].files[0].files[0].id as string;
      expect((await ec('get', `/files/${mine}`, tokens[n]!)).status).toBe(200);
      for (const id of Object.values(fa)) {
        expect((await ec('get', `/files/${id}`, tokens[n]!)).status).toBe(404);
      }
    }
    // fileMap faqat o'z guruhi fayllari
    const att = (await ExamAttempt.findOne({
      sessionId: sch.id,
      participantKey: sch.k.S3,
    }))!;
    expect(Object.keys(att.fileMap)).toHaveLength(1);
    // fileMap buzilsa ham (begona guruh fayli yozilgan bo'lsa) ExamFile.groupId himoyasi
    await ExamAttempt.updateOne({ _id: att._id }, { $set: { [`fileMap.${fa.A}`]: sch.bid } });
    expect((await ec('get', `/files/${fa.A}`, tokens.S3!)).status).toBe(404);
  });

  it('boshqa guruh savoliga javob berib bo`lmaydi; o`z savollariga javob baholanadi; natijalar guruh va variant bilan', async () => {
    const { sch, tokens, starts } = await started();
    const v1 = starts.S1.files[0].variant as string;
    const v3 = starts.S3.files[0].variant as string;
    // S1 (Algebra) Geometriya savoliga: 400
    const bad = await ec('put', '/answers', tokens.S1!, {
      clientSeq: 1,
      answers: [{ qid: qid(sch, 'g2', v3, 1), value: 'B' }],
    });
    expect(bad.status).toBe(400);
    // guruh kodisiz (eski format) ham begona: 400
    const bad2 = await ec('put', '/answers', tokens.S1!, {
      clientSeq: 1,
      answers: [{ qid: `fk:${sch.bid}:${v1}:1`, value: 'C' }],
    });
    expect(bad2.status).toBe(400);
    const send = async (n: 'S1' | 'S3', code: string, v: string, mode: 'all' | 'none') => {
      const t = tokens[n]!;
      const put = await ec('put', '/answers', t, {
        clientSeq: 2,
        answers: [1, 2, 3, 4].map((i) => ({
          qid: qid(sch, code, v, i),
          value:
            mode === 'all'
              ? ANS[v]![i]
              : ({ 1: 'A', 2: 'x', 3: 'B', 4: 'x' } as Record<number, string>)[i],
        })),
      });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
      const sub = await ec('post', '/submit', t);
      expect(sub.status, JSON.stringify(sub.body)).toBe(200);
      return sub.body.data;
    };
    const d1 = await send('S1', 'g1', v1, 'all');
    expect(d1.score).toMatchObject({ earned: 5, max: 5 });
    const d3 = await send('S3', 'g2', v3, 'none');
    expect(d3.score).toMatchObject({ earned: 0, max: 5 });
    // natijalar jadvali: guruh va variant
    const res = await call('get', `/sessions/${sch.id}/results`, admin);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const row1 = res.body.data.rows.find((r: { fullName: string }) => r.fullName === 'Oquvchi S1');
    expect(row1).toMatchObject({ variant: v1, earned: 5 });
    expect(row1.groups).toEqual([{ blockId: sch.bid, groupId: sch.A, name: 'Algebra' }]);
    const row3 = res.body.data.rows.find((r: { fullName: string }) => r.fullName === 'Oquvchi S3');
    expect(row3.groups[0]).toMatchObject({ groupId: sch.B, name: 'Geometriya' });
    // guruhlar kesimi
    const gs = res.body.data.groupStats[0].groups as {
      groupId: string;
      submitted: number;
      averagePercent: number | null;
    }[];
    expect(gs.find((g) => g.groupId === sch.A)).toMatchObject({
      submitted: 1,
      averagePercent: 100,
    });
    expect(gs.find((g) => g.groupId === sch.B)).toMatchObject({ submitted: 1, averagePercent: 0 });
    // tafsilot: savol yorlig'i guruh nomi bilan
    const det = await call('get', `/sessions/${sch.id}/results/${sch.k.S1}`, admin);
    expect(det.status, JSON.stringify(det.body)).toBe(200);
    expect(det.body.data.questions[0].content[0].text).toBe(`«Algebra» ${v1} varianti: 1-savol`);
    expect(det.body.data.variants[sch.bid]).toBe(v1);
    expect(det.body.data.groups[0].name).toBe('Algebra');
    // tahlil: savollar guruh kodi bilan alohida
    const an = await call('get', `/sessions/${sch.id}/results/analysis`, admin);
    expect(an.status, JSON.stringify(an.body)).toBe(200);
    const ids = (an.body.data.questions as { id: string }[]).map((q) => q.id);
    expect(ids.filter((i) => i.startsWith(`fk:${sch.bid}:g1:`))).toHaveLength(8);
    expect(ids.filter((i) => i.startsWith(`fk:${sch.bid}:g2:`))).toHaveLength(8);
  });

  it('boshqa guruhning faylini rejalashtirishdan keyin ham ko`rib bo`lmaydi (o`qituvchi fileFor), natija rejimi score: yopiq', async () => {
    const { sch, fb } = await started();
    const id = Object.values(fb)[0]!;
    expect((await call('get', `/my-blocks/${sch.id}/${sch.bid}/files/${id}`, t1)).status).toBe(403);
  });
});

// ---------------------------------------------------------------------------------------------
describe('qog`oz yetkazish: guruh variantlari', () => {
  async function paperStarted() {
    const { s } = await mkFull('paper');
    const sch = await schedule(s);
    at(mins(sch.start, 1));
    const tokens: Record<string, string> = {};
    for (const n of ['S1', 'S3']) {
      tokens[n] = await join(sch, `Oquvchi ${n}`);
      expect((await ec('post', '/start', tokens[n]!)).status).toBe(200);
    }
    return { sch, tokens };
  }

  it('o`quvchiga faqat o`z guruhi harflari ko`rinadi; boshqa guruh harfi tanlanmaydi; tanlagach savollar guruh kodli', async () => {
    const { sch, tokens } = await paperStarted();
    const st1 = await ec('post', '/start', tokens.S1!);
    expect(st1.body.data.files[0]).toMatchObject({
      delivery: 'paper',
      variant: null,
      variants: ['A', 'B'],
      files: [],
    });
    const st3 = await ec('post', '/start', tokens.S3!);
    expect(st3.body.data.files[0].variants).toEqual(['C', 'D']);
    // boshqa guruh harfi: 400 Variant topilmadi
    const wrong = await ec('post', '/variant', tokens.S1!, { blockId: sch.bid, variant: 'C' });
    expect(wrong.status).toBe(400);
    expect(JSON.stringify(wrong.body)).toContain('Variant topilmadi');
    expect(
      (await ec('post', '/variant', tokens.S3!, { blockId: sch.bid, variant: 'A' })).status,
    ).toBe(400);
    const ch = await ec('post', '/variant', tokens.S1!, { blockId: sch.bid, variant: 'B' });
    expect(ch.status, JSON.stringify(ch.body)).toBe(200);
    const qs = (ch.body.data.questions as { id: string }[]).filter((q) => q.id.startsWith('fk:'));
    expect(qs.map((q) => q.id)).toEqual([1, 2, 3, 4].map((i) => qid(sch, 'g1', 'B', i)));
    // javob va baho: guruh B kaliti bo'yicha
    const put = await ec('put', '/answers', tokens.S1!, {
      clientSeq: 1,
      answers: [1, 2, 3, 4].map((i) => ({ qid: qid(sch, 'g1', 'B', i), value: ANS.B![i] })),
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const sub = await ec('post', '/submit', tokens.S1!);
    expect(sub.body.data.score).toMatchObject({ earned: 5, max: 5 });
    // Geometriya o'quvchisi D ni tanlaydi
    expect(
      (await ec('post', '/variant', tokens.S3!, { blockId: sch.bid, variant: 'D' })).status,
    ).toBe(200);
  });

  it('tuzuvchi variantni tuzatadi: faqat o`quvchi guruhi harflari, javoblar savol raqami bo`yicha ko`chadi (guruh kodi saqlanadi)', async () => {
    const { sch, tokens } = await paperStarted();
    await ec('post', '/variant', tokens.S1!, { blockId: sch.bid, variant: 'A' });
    const put = await ec('put', '/answers', tokens.S1!, {
      clientSeq: 1,
      answers: [
        { qid: qid(sch, 'g1', 'A', 1), value: 'A' },
        { qid: qid(sch, 'g1', 'A', 2), value: '1/2' },
        { qid: qid(sch, 'g1', 'A', 3), value: ['E'] },
        { qid: qid(sch, 'g1', 'A', 4), value: 'Samarqand' },
      ],
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    await ec('post', '/submit', tokens.S1!);
    const url = `/sessions/${sch.id}/results/${sch.k.S1}/variant`;
    // boshqa guruh harfi: rad
    const bad = await call('put', url, admin, { blockId: sch.bid, variant: 'C' });
    expect(bad.status, JSON.stringify(bad.body)).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('Variant topilmadi');
    const fix = await call('put', url, admin, { blockId: sch.bid, variant: 'B' });
    expect(fix.status, JSON.stringify(fix.body)).toBe(200);
    expect(fix.body.data).toEqual({ variant: 'B', previous: 'A' });
    const att = (await ExamAttempt.findOne({
      sessionId: sch.id,
      participantKey: sch.k.S1,
    }))!;
    expect(att.fileVariants[sch.bid]).toBe('B');
    expect(att.order.filter((o) => o.blockId === sch.bid).map((o) => o.qid)).toEqual(
      [1, 2, 3, 4].map((i) => qid(sch, 'g1', 'B', i)),
    );
    expect(att.saved.map((x) => x.qid).filter((q) => q.startsWith('fk:'))).toEqual(
      [1, 2, 3, 4].map((i) => qid(sch, 'g1', 'B', i)),
    );
    // ball qayta hisoblandi: B javoblari B kaliti bo'yicha to'g'ri
    const det = await call('get', `/sessions/${sch.id}/results/${sch.k.S1}`, admin);
    expect(det.body.data.fileBlocks[0]).toMatchObject({
      letters: ['A', 'B'],
      variant: 'B',
      groupName: 'Algebra',
    });
    // 3-savol B da 'single': massiv qiymat noto'g'ri, qolganlari B kaliti bo'yicha to'g'ri
    expect(det.body.data.questions.map((q: { ok: boolean }) => q.ok)).toEqual([
      true,
      true,
      false,
      true,
    ]);
    // boshlamagan o'quvchi: 409
    await join(sch, 'Oquvchi S2'); // kirdi, lekin boshlamagan
    expect(
      (
        await call('put', `/sessions/${sch.id}/results/${sch.k.S2}/variant`, admin, {
          blockId: sch.bid,
          variant: 'A',
        })
      ).status,
    ).toBe(409);
  });
});

// ---------------------------------------------------------------------------------------------
describe('orqaga moslik: guruhsiz fayl bloki va nusxa', () => {
  it('guruhsiz fayl bloki: qid eski formatda, groupId siz put ishlaydi, javob shakli o`zgarmaydi', async () => {
    const r = await call('post', '/sessions', admin, {
      title: 'Oddiy fayl',
      type: 'quarter',
      classIds: [c7a.id],
      blocks: [
        { subjectId: math.id, targetCount: 0, coefficient: 1, contributorIds: [t1Id], items: [] },
      ],
      scoringMode: 'points',
      timingMode: 'common',
      durationMin: 40,
      scheduledStart: startAt().toISOString(),
      resultsMode: 'score_answers',
    });
    const id = r.body.data.id as string;
    const bid = r.body.data.blocks[0].id as string;
    expect(
      (
        await call('put', `/my-blocks/${id}/${bid}/content`, admin, {
          content: 'file',
          from: 'bank',
        })
      ).status,
    ).toBe(200);
    const put = await call('put', `/my-blocks/${id}/${bid}/file-test`, t1, {
      delivery: 'paper',
      variants: [{ letter: 'A', kind: 'pdf', files: [], key: KEY_A }],
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.data).toMatchObject({
      delivery: 'paper',
      questions: 4,
      groupsEnabled: false,
      groupId: null,
    });
    const b = normalizeBlocks((await ExamSession.findById(id))!)[0]!;
    expect(b.fileTest!.variants[0]!.key).toHaveLength(4);
    expect(b.targetCount).toBe(4);
    expect(b.groups).toEqual([]);
  });

  it('imtihon nusxasi: guruhli fayl bloki nusxasi buzilmaydi (guruhlar ko`chmaydi)', async () => {
    const { s } = await mkFull();
    const cp = await call('post', `/sessions/${s.id}/copy`, admin);
    expect(cp.status, JSON.stringify(cp.body)).toBe(201);
    const nb = normalizeBlocks((await ExamSession.findById(cp.body.data.session.id))!)[0]!;
    expect(nb.content).toBe('file');
    expect(nb.groups).toEqual([]);
    expect(nb.groupsEnabled).toBe(true);
  });

  it('shablon: guruh fayl testi shablonga ko`chmaydi', async () => {
    const t = await call('post', '/templates', admin, {
      title: 'Shablon',
      blocks: [
        {
          subjectId: math.id,
          targetCount: 2,
          coefficient: 1,
          contributorIds: [],
          items: [],
          groupsEnabled: true,
          groupsEqual: true,
        },
      ],
    });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    expect(t.body.data.blocks[0]).toMatchObject({ groupsEnabled: true });
    expect(JSON.stringify(t.body)).not.toMatch(/fileCode|variants/);
  });
});
