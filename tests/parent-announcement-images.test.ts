import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import request from 'supertest';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { ParentAnnouncement } from '../src/models/ParentAnnouncement';
import { ParentAnnouncementImage } from '../src/models/ParentAnnouncementImage';
import { ParentLink } from '../src/models/ParentLink';
import { runParentImageCleanup } from '../src/modules/parent-announcements/announcements.images.service';
import { signedImageUrl } from '../src/modules/parent-announcements/announcements.images.signed';
import {
  diskProbe,
  imagesConfig,
  setImagesDir,
} from '../src/modules/parent-announcements/announcements.images.storage';
import { processAnnouncementsOnce } from '../src/modules/parent-announcements/announcements.worker';
import { clock } from '../src/utils/clock';
import { app, bearer, login, makeClass, makeStudent, makeUser, useTestDb } from './helpers';
import { linkParent, makeParent, parentBearer, parentLogin, setupSchool } from './helpers/parents';

useTestDb();

const T0 = '2026-11-18T07:00:00Z';
const API = '/api/v1/parent-announcements';
const DAY = 86_400_000;
const defaults = { ...imagesConfig };
let dir: string;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ann-images-test-'));
  setImagesDir(dir);
});
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  clock.set(() => new Date(T0));
  Object.assign(imagesConfig, defaults, { dir });
  await fs.rm(dir, { recursive: true, force: true });
});
afterEach(() => {
  clock.reset();
  Object.assign(imagesConfig, defaults, { dir });
  diskProbe.freeBytes = origFree;
});
const origFree = diskProbe.freeBytes;

/** Diskdagi (tmp dan tashqari) fayllar soni */
const filesOnDisk = async () =>
  (await fs.readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isFile()).length;
const tmpFiles = async () => (await fs.readdir(path.join(dir, '.tmp')).catch(() => [])).length;

// ---------- Rasm yasash ----------
const jpeg = (w = 3000, h = 2000) =>
  sharp({ create: { width: w, height: h, channels: 3, background: '#cc3322' } })
    .jpeg()
    .toBuffer();
/** GPS, mualliflik va ICC bilan JPEG (metadata sizib chiqmasligini tekshirish uchun) */
const jpegWithExif = () =>
  sharp({ create: { width: 800, height: 600, channels: 3, background: '#2233cc' } })
    .jpeg()
    .withExif({
      IFD0: { Copyright: 'SECRET-OWNER' },
      IFD3: {
        GPSLatitudeRef: 'N',
        GPSLatitude: '41/1 20/1 0/1',
        GPSLongitudeRef: 'E',
        GPSLongitude: '69/1 10/1 0/1',
      },
    })
    .withIccProfile('srgb')
    .toBuffer();
const png = () =>
  sharp({ create: { width: 200, height: 100, channels: 4, background: '#00ff0080' } })
    .png()
    .toBuffer();

let seq = 0;
async function world() {
  const w = await setupSchool(`img${++seq}`);
  const admin = await makeUser({
    username: `imgadm${seq}`,
    role: 'school_admin',
    schoolId: w.school.id,
    permissions: ['parents.announce'],
  });
  const admin2 = await makeUser({
    username: `imgadm2_${seq}`,
    role: 'school_admin',
    schoolId: w.school.id,
    permissions: ['parents.announce'],
  });
  const phone = `+99890${String(2000000 + seq)}`;
  const parent = await makeParent({ phone });
  const link = await linkParent(parent.id, w.student);
  const token = (await login(admin.username)).token;
  const token2 = (await login(admin2.username)).token;
  const pTok = async () => (await parentLogin(phone)).token;
  return { ...w, admin, admin2, token, token2, parent, link, pTok };
}
type W = Awaited<ReturnType<typeof world>>;

const upload = (
  token: string,
  buf: Buffer | string,
  filename = 'a.jpg',
  contentType = 'image/jpeg',
) =>
  request(app)
    .post(`${API}/images`)
    .set(bearer(token))
    .attach('file', buf as Buffer, { filename, contentType });
const uploadOk = async (token: string, buf?: Buffer) => {
  const res = await upload(token, buf ?? (await jpeg(800, 600)));
  expect(res.status).toBe(201);
  return res.body.data as { id: string; w: number; h: number; size: number; thumbUrl: string };
};
const createAnn = (token: string, extra: Record<string, unknown> = {}) =>
  request(app)
    .post(API)
    .set(bearer(token))
    .send({
      title: 'Sayohat',
      body: 'Ertaga muzeyga boramiz.',
      audience: { type: 'school' },
      ...extra,
    });
/** Rasmli e'lon yaratadi va ota-onaga yetkazadi */
async function publishWith(w: W, token: string, ids: string[]) {
  const res = await createAnn(token, { imageIds: ids });
  expect(res.status).toBe(201);
  await processAnnouncementsOnce();
  return res.body.data.id as string;
}
const pGet = (t: string, p: string) =>
  request(app).get(`/api/v1/parent/announcements${p}`).set(parentBearer(t));

describe('yuklash: tur, hajm, metadata', () => {
  it("katta rasm 2048 ga kichrayadi, JPEG, EXIF/GPS/ICC/XMP yo'q, eskiz 480", async () => {
    const w = await world();
    const d = await uploadOk(w.token, await jpegWithExif());
    expect(d).toMatchObject({ w: 800, h: 600 });
    const big = await uploadOk(w.token, await jpeg(3000, 2000));
    expect(big.w).toBe(2048);
    expect(big.h).toBe(1365);

    for (const [path_, maxSide] of [
      [`${API}/images/${d.id}`, 2048],
      [`${API}/images/${d.id}/thumb`, 480],
    ] as const) {
      const res = await request(app)
        .get(path_)
        .set(bearer(w.token))
        .buffer(true)
        .parse((r, cb) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => cb(null, Buffer.concat(chunks)));
        });
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('image/jpeg');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      const buf = res.body as Buffer;
      const meta = await sharp(buf).metadata();
      expect(meta.format).toBe('jpeg');
      expect(meta.exif).toBeUndefined();
      expect(meta.icc).toBeUndefined();
      expect(meta.xmp).toBeUndefined();
      expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(maxSide);
      expect(buf.toString('latin1')).not.toContain('SECRET-OWNER');
    }
    expect(await tmpFiles()).toBe(0);
    expect(await filesOnDisk()).toBe(4);
  });

  it('EXIF yo‘nalishi bo‘yicha buriladi; PNG (alfa) JPEG ga aylanadi', async () => {
    const w = await world();
    const rotated = await sharp({
      create: { width: 300, height: 200, channels: 3, background: '#fff' },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const d = await uploadOk(w.token, rotated);
    expect(d).toMatchObject({ w: 200, h: 300 });
    const p = await upload(w.token, await png(), 'x.png', 'image/png');
    expect(p.status).toBe(201);
    const doc = await ParentAnnouncementImage.findById(p.body.data.id);
    expect(doc?.status).toBe('pending');
    expect(doc?.announcementId).toBeNull();
    expect(doc?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(doc?.storageName).toMatch(/^[0-9a-f]{32}$/);
  });

  it("noto'g'ri turlar 400: png kengaytmali matn, gif, svg, bo'sh, fayl yo'q", async () => {
    const w = await world();
    const cases: [Buffer, string, string][] = [
      [Buffer.from('bu rasm emas, oddiy matn'.repeat(20)), 'fake.png', 'image/png'],
      [
        Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\xff\xff\xff\x00\x00\x00;', 'latin1'),
        'a.jpg',
        'image/jpeg',
      ],
      [
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
        'a.svg',
        'image/svg+xml',
      ],
      [Buffer.alloc(0), 'a.jpg', 'image/jpeg'],
    ];
    for (const [buf, name, type] of cases) {
      const res = await upload(w.token, buf, name, type);
      expect(res.status, name).toBe(400);
    }
    const noFile = await request(app).post(`${API}/images`).set(bearer(w.token));
    expect(noFile.status).toBe(400);
    // Buzilgan JPEG (sarlavha to'g'ri, ichi axlat)
    const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
    expect((await upload(w.token, broken)).status).toBe(400);
    expect(await ParentAnnouncementImage.countDocuments()).toBe(0);
    expect(await filesOnDisk()).toBe(0);
    expect(await tmpFiles()).toBe(0);
  });

  it('10 MB dan katta fayl 400 va tmp qolmaydi', async () => {
    const w = await world();
    const big = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.alloc(10 * 1024 * 1024 + 10, 1),
    ]);
    const res = await upload(w.token, big);
    expect(res.status).toBe(400);
    expect(await tmpFiles()).toBe(0);
  });

  it("ruxsatsiz foydalanuvchi (parents.announce yo'q) 403", async () => {
    const w = await world();
    const t = await makeUser({ username: `noperm${seq}`, role: 'teacher', schoolId: w.school.id });
    const tok = (await login(t.username)).token;
    expect((await upload(tok, await jpeg(100, 100))).status).toBe(403);
  });
});

describe('kvotalar', () => {
  it('maktab oylik kvotasi: oshsa 429, yangi Toshkent oyida qayta ochiladi, boshqa maktabga ta’sir qilmaydi', async () => {
    const w = await world();
    const w2 = await world();
    const first = await uploadOk(w.token);
    const size = (await ParentAnnouncementImage.findById(first.id))!.size;
    imagesConfig.schoolMonthlyBytes = size + 10;
    const res = await upload(w.token, await jpeg(800, 600));
    expect(res.status).toBe(429);
    expect(await ParentAnnouncementImage.countDocuments({ schoolId: w.school.id })).toBe(1);
    expect(await filesOnDisk()).toBe(2);
    // Boshqa maktab o'z kvotasida
    expect((await upload(w2.token, await jpeg(800, 600))).status).toBe(201);
    // Keyingi oy
    clock.set(() => new Date('2026-12-02T07:00:00Z'));
    expect((await upload(w.token, await jpeg(800, 600))).status).toBe(201);
  });

  it("diskda bo'sh joy chegarasi: min + hajm yetmasa 503, fayl va yozuv qolmaydi", async () => {
    const w = await world();
    imagesConfig.minFreeBytes = 1024 * 1024 * 1024 * 1024 * 1024; // 1 PB: hech qachon yetmaydi
    const res = await upload(w.token, await jpeg(800, 600));
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
    // Mock: bo'sh joy 0
    imagesConfig.minFreeBytes = 1;
    diskProbe.freeBytes = async () => 0;
    expect((await upload(w.token, await jpeg(800, 600))).status).toBe(503);
    expect(await ParentAnnouncementImage.countDocuments()).toBe(0);
    expect(await filesOnDisk()).toBe(0);
    expect(await tmpFiles()).toBe(0);
    // Yetarli joy bo'lsa o'tadi
    diskProbe.freeBytes = async () => 10 * 1024 * 1024 * 1024;
    expect((await upload(w.token, await jpeg(800, 600))).status).toBe(201);
  });

  it("global jami hajm oshsa 409; bog'lanmagan rasmlar soni cheklangan (429)", async () => {
    const w = await world();
    await uploadOk(w.token);
    imagesConfig.maxTotalBytes = 10;
    const res = await upload(w.token, await jpeg(800, 600));
    expect(res.status).toBe(409);
    imagesConfig.maxTotalBytes = defaults.maxTotalBytes;
    imagesConfig.maxPendingPerUser = 1;
    expect((await upload(w.token, await jpeg(800, 600))).status).toBe(429);
    // Boshqa xodimning hisobiga ta'sir qilmaydi
    expect((await upload(w.token2, await jpeg(800, 600))).status).toBe(201);
  });

  it('sharp navbati to‘lsa 503', async () => {
    const w = await world();
    imagesConfig.maxQueue = 0;
    const big = await jpeg(4000, 3000);
    const results = await Promise.all([1, 2, 3].map(() => upload(w.token, big)));
    const codes = results.map((r) => r.status).sort();
    expect(codes).toContain(201);
    expect(codes).toContain(503);
    expect(await tmpFiles()).toBe(0);
  });
});

describe('admin: ko‘rish, o‘chirish, izolyatsiya', () => {
  it("pending rasmni faqat yaratuvchi ko'radi va o'chiradi; boshqa xodim/maktab 404", async () => {
    const w = await world();
    const w2 = await world();
    const d = await uploadOk(w.token);
    expect((await request(app).get(`${API}/images/${d.id}`).set(bearer(w.token))).status).toBe(200);
    expect(d.thumbUrl).toBe(`${API}/images/${d.id}/thumb`);
    // boshqa xodim (shu maktab) va boshqa maktab xodimi
    for (const tok of [w.token2, w2.token]) {
      expect((await request(app).get(`${API}/images/${d.id}`).set(bearer(tok))).status).toBe(404);
      expect((await request(app).get(`${API}/images/${d.id}/thumb`).set(bearer(tok))).status).toBe(
        404,
      );
      expect((await request(app).delete(`${API}/images/${d.id}`).set(bearer(tok))).status).toBe(
        404,
      );
    }
    expect(await filesOnDisk()).toBe(2);
    const del = await request(app).delete(`${API}/images/${d.id}`).set(bearer(w.token));
    expect(del.status).toBe(200);
    expect(await ParentAnnouncementImage.countDocuments()).toBe(0);
    expect(await filesOnDisk()).toBe(0);
    expect((await request(app).delete(`${API}/images/${d.id}`).set(bearer(w.token))).status).toBe(
      404,
    );
  });

  it("e'longa bog'langan rasmni o'chirib bo'lmaydi; shu maktab xodimi ko'ra oladi, boshqa maktab yo'q", async () => {
    const w = await world();
    const w2 = await world();
    const d = await uploadOk(w.token);
    await publishWith(w, w.token, [d.id]);
    expect((await request(app).delete(`${API}/images/${d.id}`).set(bearer(w.token))).status).toBe(
      404,
    );
    expect(await filesOnDisk()).toBe(2);
    expect((await request(app).get(`${API}/images/${d.id}`).set(bearer(w.token2))).status).toBe(
      200,
    );
    expect((await request(app).get(`${API}/images/${d.id}`).set(bearer(w2.token))).status).toBe(
      404,
    );
  });
});

describe("e'lon yaratish: imageIds", () => {
  it("rasmlar e'longa tartib bilan bog'lanadi; GET /:id images; audit imageCount; preview tekshirmaydi", async () => {
    const w = await world();
    const a = await uploadOk(w.token);
    const b = await uploadOk(w.token);
    const c = await uploadOk(w.token);
    // preview: yaroqsiz id lar ham o'tadi, hech narsa bog'lanmaydi
    const pv = await createAnn(w.token, {
      preview: true,
      imageIds: ['0'.repeat(24), a.id],
    });
    expect(pv.status).toBe(200);
    expect(await ParentAnnouncementImage.countDocuments({ status: 'ready' })).toBe(0);

    const res = await createAnn(w.token, { imageIds: [c.id, a.id, b.id] });
    expect(res.status).toBe(201);
    const annId = res.body.data.id as string;
    expect(res.body.data.images.map((i: { id: string }) => i.id)).toEqual([c.id, a.id, b.id]);
    const docs = await ParentAnnouncementImage.find({ announcementId: annId }).sort({ order: 1 });
    expect(docs.map((x) => [String(x._id), x.order, x.status])).toEqual([
      [c.id, 0, 'ready'],
      [a.id, 1, 'ready'],
      [b.id, 2, 'ready'],
    ]);
    const exp = new Date(T0).getTime() + 365 * DAY;
    expect(Math.abs(docs[0]!.deleteAfter!.getTime() - exp)).toBeLessThan(1000);
    const get = await request(app).get(`${API}/${annId}`).set(bearer(w.token));
    expect(get.body.data.images).toEqual([
      { id: c.id, w: 800, h: 600, order: 0 },
      { id: a.id, w: 800, h: 600, order: 1 },
      { id: b.id, w: 800, h: 600, order: 2 },
    ]);
    const audit = await AuditLog.findOne({ action: 'parent_announcement.create' });
    expect((audit?.after as { imageCount?: number }).imageCount).toBe(3);
  });

  it("zod: >10 ta, takroriy, noto'g'ri id -> 400 va hech narsa yozilmaydi", async () => {
    const w = await world();
    const d = await uploadOk(w.token);
    const eleven = Array.from({ length: 11 }, (_, i) => String(i).padStart(24, 'a'));
    for (const imageIds of [eleven, [d.id, d.id], ['nope']]) {
      expect((await createAnn(w.token, { imageIds })).status).toBe(400);
    }
    expect(await ParentAnnouncement.countDocuments()).toBe(0);
  });

  it("begona maktab rasmi, boshqa xodimning pending rasmi, e'longa bog'langan rasm: 400, hech narsa yozilmaydi, yaxshi rasm pending qoladi", async () => {
    const w = await world();
    const w2 = await world();
    const mine = await uploadOk(w.token);
    const foreign = await uploadOk(w2.token);
    const colleague = await uploadOk(w.token2);
    for (const bad of [foreign.id, colleague.id, '0'.repeat(24)]) {
      const res = await createAnn(w.token, { imageIds: [mine.id, bad] });
      expect(res.status).toBe(400);
      expect(res.body.error.details[0].path).toBe('imageIds');
    }
    expect(await ParentAnnouncement.countDocuments()).toBe(0);
    const m = await ParentAnnouncementImage.findById(mine.id);
    expect([m?.status, m?.announcementId, m?.deleteAfter]).toEqual(['pending', null, null]);
    // Allaqachon bog'langan rasm qayta ishlatilmaydi
    await publishWith(w, w.token, [mine.id]);
    expect((await createAnn(w.token, { imageIds: [mine.id] })).status).toBe(400);
    expect(await ParentAnnouncement.countDocuments()).toBe(1);
  });

  it("parallel ikki e'longa bir rasm: faqat bittasi yutadi", async () => {
    const w = await world();
    const d = await uploadOk(w.token);
    const extra = await uploadOk(w.token);
    const [r1, r2] = await Promise.all([
      createAnn(w.token, { title: 'A', imageIds: [d.id] }),
      createAnn(w.token, { title: 'B', imageIds: [extra.id, d.id] }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([201, 400]);
    const winner = r1.status === 201 ? r1 : r2;
    expect(await ParentAnnouncement.countDocuments()).toBe(1);
    const img = await ParentAnnouncementImage.findById(d.id);
    expect(String(img?.announcementId)).toBe(winner.body.data.id);
    // Yutqazgan e'lon bog'lagan boshqa rasm qaytarilgan bo'lishi kerak (yutuvchi unga ega bo'lmasa)
    const ex = await ParentAnnouncementImage.findById(extra.id);
    if (winner === r1) expect([ex?.status, ex?.announcementId]).toEqual(['pending', null]);
  });
});

describe('ota-ona: imzoli URL va izolyatsiya', () => {
  async function setup() {
    const w = await world();
    const d1 = await uploadOk(w.token, await jpegWithExif());
    const d2 = await uploadOk(w.token);
    const annId = await publishWith(w, w.token, [d1.id, d2.id]);
    const token = await w.pTok();
    return { w, d1, d2, annId, token };
  }
  const fetchUrl = (url: string) => request(app).get(url);

  it("GET /:id images (url, thumbUrl), ro'yxatda imageCount + birinchi eskiz; URL tokensiz ochiladi", async () => {
    const { d1, d2, annId, token } = await setup();
    const res = await pGet(token, `/${annId}`);
    expect(res.status).toBe(200);
    const imgs = res.body.data.images as {
      id: string;
      w: number;
      h: number;
      url: string;
      thumbUrl: string;
    }[];
    expect(imgs.map((i) => i.id)).toEqual([d1.id, d2.id]);
    expect(imgs[0]).toMatchObject({ w: 800, h: 600 });
    expect(imgs[0]!.url).toMatch(
      new RegExp(
        `^/api/v1/parent/announcements/${annId}/images/${d1.id}\\?v=full&exp=\\d+&sig=[0-9a-f]{24}\\.[0-9a-f]{64}$`,
      ),
    );
    const full = await fetchUrl(imgs[0]!.url);
    expect(full.status).toBe(200);
    expect(full.headers['content-type']).toBe('image/jpeg');
    expect(full.headers['x-content-type-options']).toBe('nosniff');
    expect(full.headers['cache-control']).toBe('private, max-age=600');
    expect(full.headers['content-disposition']).toBe('inline');
    const thumb = await fetchUrl(imgs[0]!.thumbUrl);
    expect(thumb.status).toBe(200);
    expect(Number(thumb.headers['content-length'])).toBeLessThan(
      Number(full.headers['content-length']),
    );

    const list = await pGet(token, '');
    expect(list.body.data[0]).toMatchObject({ id: annId, imageCount: 2 });
    expect(list.body.data[0].thumbUrl).toContain(`/images/${d1.id}?v=thumb`);
    expect(list.body.data[0].images).toBeUndefined();
  });

  it("rasmsiz e'lon: images [] / imageCount 0, thumbUrl null", async () => {
    const w = await world();
    const annId = await publishWith(w, w.token, []);
    const token = await w.pTok();
    expect((await pGet(token, `/${annId}`)).body.data.images).toEqual([]);
    const l = (await pGet(token, '')).body.data[0];
    expect([l.imageCount, l.thumbUrl]).toEqual([0, null]);
  });

  it('IDOR: begona ota-ona, ko‘chirilgan imzo, buzilgan va muddati o‘tgan imzo', async () => {
    const { w, d1, d2, annId, token } = await setup();
    const url = ((await pGet(token, `/${annId}`)).body.data.images[0] as { url: string }).url;
    const now = new Date(T0);

    // Begona ota-ona (boshqa maktab) o'z nomidan to'g'ri imzo yasay olsa ham receipt yo'q -> 404
    const w2 = await world();
    const other = await makeParent({ phone: '+998909999001' });
    await linkParent(other.id, w2.student);
    expect((await fetchUrl(signedImageUrl(other.id, annId, d1.id, 'full', now))).status).toBe(404);
    // Shu maktabdagi, lekin e'lon oluvchi bo'lmagan ota-ona
    const stranger = await makeParent({ phone: '+998909999002' });
    const cls2 = await makeClass(w.school.id, w.year.id, '9-Z');
    const st2 = await makeStudent(w.school.id, cls2.id, 'Boshqa Bola');
    await linkParent(stranger.id, st2);
    expect((await fetchUrl(signedImageUrl(stranger.id, annId, d1.id, 'full', now))).status).toBe(
      404,
    );
    // Imzodagi parentId ni almashtirish
    expect((await fetchUrl(url.replace(/sig=[0-9a-f]{24}/, `sig=${other.id}`))).status).toBe(404);
    // Imzoni boshqa imageId ga ko'chirish
    expect((await fetchUrl(url.replace(d1.id, d2.id))).status).toBe(404);
    // v / exp / sig buzilgan yoki yo'q
    expect((await fetchUrl(url.replace('v=full', 'v=thumb'))).status).toBe(404);
    expect((await fetchUrl(url.replace(/exp=\d+/, 'exp=99999999999'))).status).toBe(404);
    expect(
      (
        await fetchUrl(
          url.replace(
            /sig=[0-9a-f]{24}\.[0-9a-f]/,
            (m) => m.slice(0, -1) + (m.endsWith('0') ? '1' : '0'),
          ),
        )
      ).status,
    ).toBe(404);
    expect((await fetchUrl(url.split('&sig=')[0] as string)).status).toBe(404);
    expect((await fetchUrl(url + '&sig=x')).status).toBe(404);
    expect((await fetchUrl(`${url.split('?')[0]}?v=full`)).status).toBe(404);
    // Asl URL ishlaydi
    expect((await fetchUrl(url)).status).toBe(200);
    // Muddati o'tgan (10 daqiqadan keyin)
    clock.set(() => new Date(new Date(T0).getTime() + 11 * 60_000));
    expect((await fetchUrl(url)).status).toBe(404);
  });

  it("e'lonlararo: boshqa e'lon rasmi shu e'lon yo'li bilan; boshqa maktab rasmi; pending rasm -> 404", async () => {
    const { w, d1, annId, token } = await setup();
    const other = await uploadOk(w.token);
    const ann2 = await publishWith(w, w.token, [other.id]);
    const w2 = await world();
    const foreign = await uploadOk(w2.token);
    const pending = await uploadOk(w.token);
    const pid = w.parent.id;
    const now = new Date(T0);
    // ann2 rasmi, ann1 yo'li bilan
    expect((await fetchUrlSigned(pid, annId, other.id, now)).status).toBe(404);
    // ann1 rasmi, ann2 yo'li bilan
    expect((await fetchUrlSigned(pid, ann2, d1.id, now)).status).toBe(404);
    expect((await fetchUrlSigned(pid, annId, foreign.id, now)).status).toBe(404);
    expect((await fetchUrlSigned(pid, annId, pending.id, now)).status).toBe(404);
    // To'g'ri juftliklar ishlaydi
    expect((await fetchUrlSigned(pid, annId, d1.id, now)).status).toBe(200);
    expect((await fetchUrlSigned(pid, ann2, other.id, now)).status).toBe(200);
    void token;
  });

  it("qaytarib olingan e'lon va bloklangan link: rasm darhol 404, e'lon GET ham 404", async () => {
    const { w, d1, annId, token } = await setup();
    const url = ((await pGet(token, `/${annId}`)).body.data.images[0] as { url: string }).url;
    expect((await fetchUrl(url)).status).toBe(200);

    // Link bloklanadi
    await ParentLink.updateOne({ _id: w.link.id }, { status: 'blocked' });
    expect((await fetchUrl(url)).status).toBe(404);
    expect((await pGet(token, `/${annId}`)).status).toBe(404);
    await ParentLink.updateOne({ _id: w.link.id }, { status: 'active' });
    expect((await fetchUrl(url)).status).toBe(200);

    // Qaytarib olish: ota-onaga darhol yopiladi, rasmlar +30 kunga rejalashtiriladi
    const wd = await request(app).post(`${API}/${annId}/withdraw`).set(bearer(w.token));
    expect(wd.status).toBe(200);
    expect((await fetchUrl(url)).status).toBe(404);
    expect((await pGet(token, `/${annId}`)).status).toBe(404);
    const docs = await ParentAnnouncementImage.find({ announcementId: annId });
    expect(docs).toHaveLength(2);
    for (const d of docs) {
      expect(Math.abs(d.deleteAfter!.getTime() - (new Date(T0).getTime() + 30 * DAY))).toBeLessThan(
        1000,
      );
      expect(d.status).toBe('ready');
    }
    void d1;
  });

  it("e'lon rasmlari ota-ona tokenisiz ham ochiladi, lekin /parent boshqa yo'llari token talab qiladi", async () => {
    const { annId } = await setup();
    expect((await request(app).get(`/api/v1/parent/announcements/${annId}`)).status).toBe(401);
    expect((await request(app).get('/api/v1/parent/announcements')).status).toBe(401);
    expect(
      (await request(app).get(`/api/v1/parent/announcements/${annId}/images/${annId}`)).status,
    ).toBe(404);
  });
});
const fetchUrlSigned = (pid: string, ann: string, img: string, now: Date) =>
  request(app).get(signedImageUrl(pid, ann, img, 'full', now));

describe('tozalash va maktabni o‘chirish', () => {
  it("24 soatdan eski pending va muddati o'tgan rasmlar fayl bilan o'chadi; yangilari qoladi", async () => {
    const w = await world();
    const oldPending = await uploadOk(w.token);
    const freshPending = await uploadOk(w.token);
    const bound = await uploadOk(w.token);
    const expired = await uploadOk(w.token);
    const alive = await uploadOk(w.token);
    await publishWith(w, w.token, [bound.id]);
    const ann2 = await publishWith(w, w.token, [expired.id, alive.id]);
    void ann2;
    await ParentAnnouncementImage.updateOne(
      { _id: oldPending.id },
      { createdAt: new Date(new Date(T0).getTime() - 25 * 3600_000) },
    );
    await ParentAnnouncementImage.updateOne(
      { _id: freshPending.id },
      { createdAt: new Date(new Date(T0).getTime() - 23 * 3600_000) },
    );
    await ParentAnnouncementImage.updateOne(
      { _id: expired.id },
      { deleteAfter: new Date(new Date(T0).getTime() - 1000) },
    );
    expect(await filesOnDisk()).toBe(10);
    // Eski yarim yozilgan tmp fayl
    await fs.mkdir(path.join(dir, '.tmp'), { recursive: true });
    const stale = path.join(dir, '.tmp', 'up-stale');
    await fs.writeFile(stale, 'x');
    const old = new Date(new Date(T0).getTime() - 3 * DAY);
    await fs.utimes(stale, old, old);

    const r = await runParentImageCleanup();
    expect(r).toEqual({ pending: 1, expired: 1 });
    const left = (await ParentAnnouncementImage.find().select('_id'))
      .map((x) => String(x._id))
      .sort();
    expect(left).toEqual([freshPending.id, bound.id, alive.id].sort());
    expect(await filesOnDisk()).toBe(6);
    expect(await tmpFiles()).toBe(0);
    // Qayta ishga tushirish: hech narsa o'zgarmaydi
    expect(await runParentImageCleanup()).toEqual({ pending: 0, expired: 0 });
  });

  it("fayl o'chirish xatosi tozalashni to'xtatmaydi (fayl allaqachon yo'q)", async () => {
    const w = await world();
    const d = await uploadOk(w.token);
    const doc = await ParentAnnouncementImage.findById(d.id);
    await fs.rm(path.join(dir, doc!.storageName));
    await ParentAnnouncementImage.updateOne(
      { _id: d.id },
      { createdAt: new Date(new Date(T0).getTime() - 2 * DAY) },
    );
    expect(await runParentImageCleanup()).toEqual({ pending: 1, expired: 0 });
    expect(await ParentAnnouncementImage.countDocuments()).toBe(0);
    expect(await filesOnDisk()).toBe(0);
  });
});
