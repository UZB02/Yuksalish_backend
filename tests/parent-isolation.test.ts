import { describe, expect, it } from 'vitest';
import { ParentLink } from '../src/models/ParentLink';
import { School } from '../src/models/School';
import { Student } from '../src/models/Student';
import { useTestDb } from './helpers';
import { buildWorld } from './helpers/parent-world';
import { childRoutes, fillPath, getAs } from './helpers/parent-routes';

useTestDb();

/** Hamma `/children/:linkId/*` endpointlari bo'yicha, har holat uchun kutilgan status */
async function statuses(token: string, w: Awaited<ReturnType<typeof buildWorld>>, linkId: string) {
  const out: Record<string, { status: number; body: unknown }> = {};
  for (const route of childRoutes) {
    const res = await getAs(token, fillPath(w, route, linkId));
    out[route] = { status: res.status, body: res.body };
  }
  return out;
}

const expectAll = (r: Record<string, { status: number }>, status: number) => {
  for (const [route, v] of Object.entries(r)) expect([route, v.status]).toEqual([route, status]);
};

describe('parent izolyatsiya: endpoint ro`yxati routerdan olinadi', () => {
  it('kamida 13 ta GET /children/:linkId/* yo`l bor', () => {
    expect(childRoutes.length).toBeGreaterThanOrEqual(13);
    for (const p of [
      'summary',
      'grades',
      'attendance',
      'conduct',
      'timetable',
      'exams',
      'rating',
      'homeroom',
      'photo',
    ]) {
      expect(childRoutes.some((r) => r.endsWith(`/${p}`))).toBe(true);
    }
  });
});

describe('parent izolyatsiya (IDOR)', () => {
  it('asos: o`z faol linki bilan hamma endpoint 200 va Cache-Control: private, no-store', async () => {
    const w = await buildWorld();
    expectAll(await statuses(w.tokens.p1, w, w.l11.id), 200);
    const res = await getAs(w.tokens.p1, `/api/v1/parent/children/${w.l11.id}/summary`);
    expect(res.headers['cache-control']).toBe('private, no-store');
    // aka-uka linki ham ishlaydi (bo'sh ma'lumot bilan)
    const brother = await getAs(w.tokens.p1, `/api/v1/parent/children/${w.l12.id}/summary`);
    expect(brother.status).toBe(200);
  });

  it('begona link id: boshqa ota-ona, boshqa maktab, noto`g`ri id -> hamma endpoint 404', async () => {
    const w = await buildWorld();
    // p2 -> p1 linki (bir maktab, boshqa oila)
    expectAll(await statuses(w.tokens.p2, w, w.l11.id), 404);
    // p3 -> boshqa maktab linki
    expectAll(await statuses(w.tokens.p3, w, w.l11.id), 404);
    // p1 -> boshqa oila va boshqa maktab linklari
    expectAll(await statuses(w.tokens.p1, w, w.l2.id), 404);
    expectAll(await statuses(w.tokens.p1, w, w.l3.id), 404);
    // ID formati noto'g'ri
    expectAll(await statuses(w.tokens.p1, w, 'abc'), 404);
    expectAll(await statuses(w.tokens.p1, w, '0'.repeat(24)), 404);
  });

  it('har holatda BIR XIL 404 javob (sababni oshkor qilmaydi)', async () => {
    const w = await buildWorld();
    const url = (id: string) => `/api/v1/parent/children/${id}/summary`;
    const foreign = await getAs(w.tokens.p2, url(w.l11.id));
    const missing = await getAs(w.tokens.p1, url('0'.repeat(24)));
    await ParentLink.updateOne({ _id: w.l11.id }, { status: 'blocked' });
    const blocked = await getAs(w.tokens.p1, url(w.l11.id));
    await ParentLink.updateOne({ _id: w.l11.id }, { status: 'active' });
    await w.setParents(w.schoolA.id, { enabled: false });
    const disabled = await getAs(w.tokens.p1, url(w.l11.id));
    for (const r of [foreign, missing, blocked, disabled]) {
      expect(r.status).toBe(404);
      expect(r.body).toEqual(foreign.body);
    }
  });

  it('o`z linki, lekin blocked yoki pending -> 404; aka-uka linki ta`sirlanmaydi', async () => {
    const w = await buildWorld();
    await ParentLink.updateOne({ _id: w.l11.id }, { status: 'blocked' });
    expectAll(await statuses(w.tokens.p1, w, w.l11.id), 404);
    expect((await getAs(w.tokens.p1, `/api/v1/parent/children/${w.l12.id}/summary`)).status).toBe(
      200,
    );
    await ParentLink.updateOne({ _id: w.l11.id }, { status: 'pending' });
    expectAll(await statuses(w.tokens.p1, w, w.l11.id), 404);
  });

  it('o`quvchi o`chirilgan (isDeleted) -> 404', async () => {
    const w = await buildWorld();
    await Student.updateOne({ _id: w.a1.id }, { isDeleted: true });
    expectAll(await statuses(w.tokens.p1, w, w.l11.id), 404);
  });

  it('link.schoolId o`quvchi maktabiga mos kelmasa -> 404 (nomuvofiqlik)', async () => {
    const w = await buildWorld();
    await ParentLink.updateOne({ _id: w.l11.id }, { schoolId: w.schoolB.id });
    expectAll(await statuses(w.tokens.p1, w, w.l11.id), 404);
  });

  it('maktab parents.enabled=false -> 404; yoqilsa qaytadi', async () => {
    const w = await buildWorld();
    await w.setParents(w.schoolA.id, { enabled: false });
    expectAll(await statuses(w.tokens.p1, w, w.l11.id), 404);
    await w.setParents(w.schoolA.id, { enabled: true });
    expectAll(await statuses(w.tokens.p1, w, w.l11.id), 200);
  });

  it('maktab nofaol yoki o`chirilmoqda -> 404', async () => {
    const w = await buildWorld();
    await School.updateOne({ _id: w.schoolA.id }, { isActive: false });
    expectAll(await statuses(w.tokens.p1, w, w.l11.id), 404);
    await School.updateOne({ _id: w.schoolA.id }, { isActive: true, deletingAt: new Date() });
    expectAll(await statuses(w.tokens.p1, w, w.l11.id), 404);
  });

  it('afterLeave: close -> ketgan/bitirgan 404; keep -> 200', async () => {
    const w = await buildWorld();
    for (const status of ['transferred', 'graduated'] as const) {
      await Student.updateOne({ _id: w.a1.id }, { status });
      await w.setParents(w.schoolA.id, { afterLeave: 'close' });
      expectAll(await statuses(w.tokens.p1, w, w.l11.id), 404);
      await w.setParents(w.schoolA.id, { afterLeave: 'keep' });
      expectAll(await statuses(w.tokens.p1, w, w.l11.id), 200);
    }
  });

  it('har bo`lim sozlamasi o`chiq -> o`sha bo`lim 404, qolganlari 200', async () => {
    const w = await buildWorld();
    const map: Record<string, string> = {
      showGrades: '/grades',
      showAttendance: '/attendance',
      showConduct: '/conduct',
      showExams: '/exams',
      showRating: '/rating',
      showTimetable: '/timetable',
      showHomeroom: '/homeroom',
      showPhoto: '/photo',
    };
    for (const [key, part] of Object.entries(map)) {
      await w.setParents(w.schoolA.id, { [key]: false });
      const r = await statuses(w.tokens.p1, w, w.l11.id);
      for (const [route, v] of Object.entries(r)) {
        const off =
          route.includes(`/children/:linkId${part}`) ||
          // showPhoto o'chiq bo'lsa sinf rahbari rasmi ham yopiladi
          (key === 'showPhoto' && route.endsWith('/homeroom/photo'));
        // showHomeroom o'chiq bo'lsa homeroom/photo ham yopiq (`/homeroom` prefiksi)
        expect([key, route, v.status]).toEqual([key, route, off ? 404 : 200]);
      }
      await w.setParents(w.schoolA.id, { [key]: true });
    }
  });

  it('boshqa ota-ona o`z farzandini ko`radi, ro`yxatda faqat o`zining farzandlari', async () => {
    const w = await buildWorld();
    const list = await getAs(w.tokens.p1, '/api/v1/parent/children');
    expect(list.body.data.children.map((c: { fullName: string }) => c.fullName).sort()).toEqual([
      'Karimov Aziz',
      'Karimov Botir',
    ]);
    const l2 = await getAs(w.tokens.p2, '/api/v1/parent/children');
    expect(l2.body.data.children).toHaveLength(1);
    expect(l2.body.data.children[0].fullName).toBe('Saidov Sardor');
    expect(JSON.stringify(l2.body)).not.toContain('Karimov');
  });
});
