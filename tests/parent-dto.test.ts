import { describe, expect, it } from 'vitest';
import { useTestDb } from './helpers';
import { childRoutes, fillPath, getAs } from './helpers/parent-routes';
import { buildWorld, SECRETS, type World } from './helpers/parent-world';

useTestDb();

/** Hech qachon chiqmaydigan maydon nomlari (docs/OTA_ONA_REJA.md 7-bo'lim, 4-qoida) */
const FORBIDDEN_KEYS = [
  'schoolId',
  'studentId',
  'teacherId',
  'markedBy',
  'updatedBy',
  'createdBy',
  'userId',
  'parentId',
  'classId',
  'statusId',
  'behaviorTypeId',
  'studentCode',
  'parentPhone',
  'phone',
  'passwordHash',
  'chatId',
  'note',
  'room',
  'reason',
  'password',
  'token',
  '_id',
  '__v',
];

function collectKeys(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) v.forEach((x) => collectKeys(x, out));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      out.add(k);
      collectKeys(x, out);
    }
  }
  return out;
}

async function allResponses(w: World) {
  const out: { route: string; body: unknown; text: string }[] = [];
  for (const route of childRoutes) {
    if (route.endsWith('/photo')) continue; // baytlar
    const res = await getAs(w.tokens.p1, fillPath(w, route, w.l11.id));
    expect([route, res.status]).toEqual([route, 200]);
    out.push({ route, body: res.body, text: JSON.stringify(res.body) });
  }
  return out;
}

function assertNoLeaks(
  w: World,
  responses: Awaited<ReturnType<typeof allResponses>>,
  allowComment: boolean,
) {
  const secrets = [
    'Saidov',
    'Sardor', // sinfdosh
    'Omar', // boshqa maktab
    'Botir', // aka (boshqa farzand)
    'Ota Ikki',
    SECRETS.attendanceNote,
    SECRETS.room,
    SECRETS.studentCode,
    '+998909998877', // o'quvchi parentPhone
    'ICHKI-SABAB',
    w.a1.id,
    w.a3.id,
    w.schoolA.id,
    w.schoolB.id,
    w.teacher.id,
    ...(allowComment ? [] : [SECRETS.comment]),
  ];
  for (const r of responses) {
    const keys = collectKeys(r.body);
    for (const k of FORBIDDEN_KEYS) expect([r.route, k, keys.has(k)]).toEqual([r.route, k, false]);
    if (!allowComment) expect([r.route, keys.has('comment')]).toEqual([r.route, false]);
    for (const s of secrets) expect([r.route, s, r.text.includes(s)]).toEqual([r.route, s, false]);
  }
}

describe('parent-dto: taqiqlangan maydonlar va boshqa o`quvchilar', () => {
  it('standart sozlamada: hech bir javobda taqiqlangan kalit/qiymat yo`q', async () => {
    const w = await buildWorld();
    const responses = await allResponses(w);
    expect(responses.length).toBeGreaterThanOrEqual(11);
    assertNoLeaks(w, responses, false);
    // teacherName (xulq) faqat showConductTeacher bilan
    const conduct = responses.find((r) => r.route.endsWith('/conduct'));
    expect(conduct?.text).not.toContain('teacherName');
  });

  it('hamma ko`rsatish yoqilganda ham (izoh, o`qituvchi, o`tgan yillar): ichki id va boshqalar yo`q', async () => {
    const w = await buildWorld();
    await w.setParents(w.schoolA.id, {
      showComments: true,
      showConductTeacher: true,
      showPastYears: true,
      showHomeroomPhone: true,
    });
    const responses = await allResponses(w);
    assertNoLeaks(w, responses, true);
    // izoh faqat yoqilganda chiqadi
    expect(responses.some((r) => r.text.includes(SECRETS.comment))).toBe(true);
  });

  it('/children: ichki id va boshqa ota-ona ma`lumoti yo`q', async () => {
    const w = await buildWorld();
    const list = await getAs(w.tokens.p1, '/api/v1/parent/children');
    const keys = collectKeys(list.body);
    for (const k of ['schoolId', 'studentId', 'studentCode', 'parentPhone', 'userId', 'classId'])
      expect(keys.has(k)).toBe(false);
    expect(JSON.stringify(list.body)).not.toMatch(
      /Saidov|Olimov|Ota Ikki|Ota Uch|ADMIN|CODE-SECRET/,
    );
  });

  it('boshqa ota-ona o`z farzandi ma`lumotida p1 ning farzandi/izohi yo`q', async () => {
    const w = await buildWorld();
    for (const route of childRoutes) {
      if (route.endsWith('/photo')) continue;
      const url = fillPath(w, route, w.l2.id).replace(
        w.exams.score.a1Attempt.id,
        w.exams.score.a3Attempt.id,
      );
      const res = await getAs(w.tokens.p2, url);
      if (res.status !== 200) continue;
      const text = JSON.stringify(res.body);
      expect([route, text.includes('Karimov')]).toEqual([route, false]);
      expect([route, text.includes(w.a1.id)]).toEqual([route, false]);
    }
  });
});
