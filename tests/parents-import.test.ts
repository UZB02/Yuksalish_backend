import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { Parent } from '../src/models/Parent';
import { ParentImportSession } from '../src/models/ParentImportSession';
import { ParentLink } from '../src/models/ParentLink';
import { Student } from '../src/models/Student';
import { app, bearer, login, makeClass, makeStudent, makeUser, useTestDb } from './helpers';
import { linkParent, makeParent, setupSchool } from './helpers/parents';
import { readXlsx, xlsxBuffer, XLSX_MIME } from './helpers/xlsx';

useTestDb();

const HEAD = ["O'quvchi ID", "O'quvchi F.I.O.", 'Sinf', 'Ota-ona F.I.O.', 'Telefon', 'Kim'];
const P1 = '+998901234567';
const P2 = '+998931112233';

type A = Awaited<ReturnType<typeof setupSchool>>;
let A: A;
let B: A;
let token: string;
let teacherToken: string;
let noPermToken: string;
let cls6: Awaited<ReturnType<typeof makeClass>>;

beforeEach(async () => {
  A = await setupSchool('imp-a');
  B = await setupSchool('imp-b');
  cls6 = await makeClass(A.school.id, A.year.id, '6-B');
  await Student.updateOne({ _id: A.student._id }, { studentCode: 'S-1' });
  await makeUser({ username: 'tch', role: 'teacher', schoolId: A.school.id });
  await makeUser({ username: 'noperm', role: 'school_admin', schoolId: A.school.id });
  token = (await login(A.admin.username)).token;
  teacherToken = (await login('tch')).token;
  noPermToken = (await login('noperm')).token;
});

const upload = async (rows: unknown[][], tok = token, header = HEAD) =>
  request(app)
    .post('/api/v1/parents/import/preview')
    .set(bearer(tok))
    .attach('file', await xlsxBuffer([header, ...rows]), {
      filename: 'ota-onalar.xlsx',
      contentType: XLSX_MIME,
    });
const confirm = (importId: string, tok = token) =>
  request(app).post('/api/v1/parents/import/confirm').set(bearer(tok)).send({ importId });

describe('parents import: shablon', () => {
  it("shablon: sarlavhalar, namuna qator va yo'riqnoma varag'i", async () => {
    const res = await request(app)
      .get('/api/v1/parents/import/template')
      .set(bearer(token))
      .buffer()
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    const rows = await readXlsx(res.body as Buffer);
    expect(rows[0]).toEqual(HEAD);
    expect(rows).toHaveLength(2);
  });
});

describe('parents import: preview', () => {
  it('har natija turi: create, link, exists, error', async () => {
    const s2 = await makeStudent(A.school.id, A.cls.id, 'Aliyev Vali');
    const s3 = await makeStudent(A.school.id, A.cls.id, 'Soliyev Sardor');
    const p = await makeParent({ phone: P2, fullName: 'Mavjud Ota', password: null });
    await linkParent(p.id, s3);

    const res = await upload([
      ['S-1', '', '', 'Karimov Karim', '90 123 45 67', 'ota'], // create (yangi Parent)
      ['', 'Aliyev Vali', '5-A', 'Aliyeva Gul', '93 111 22 33', 'ona'], // link (mavjud Parent)
      ['', 'Soliyev Sardor', '5a', 'Boshqa Ism', P2, 'vasiy'], // exists
      ['', 'Yoq Odam', '5-A', 'Xxx Yyy', P1, 'ota'], // error: topilmadi
    ]);
    expect(res.status).toBe(200);
    const st = res.body.data.rows.map((r: { status: string }) => r.status);
    expect(st).toEqual(['create', 'link', 'exists', 'error']);
    expect(res.body.data.summary).toMatchObject({
      total: 4,
      create: 1,
      link: 1,
      exists: 1,
      error: 1,
      newParents: 1,
    });
    expect(res.body.data.importId).toBeTruthy();
    // Mavjud ota-ona ismi ogohlantirishda ochilmaydi
    const row2 = res.body.data.rows[1];
    expect(row2.student.fullName).toBe('Aliyev Vali');
    expect(JSON.stringify(res.body.data.rows)).not.toContain('Mavjud Ota');
    expect(s2.id).toBeTruthy();
    expect(await ParentLink.countDocuments()).toBe(1); // preview yozmaydi
  });

  it("o'quvchi: studentCode va ism+sinf; bir nechta mos kelsa xato", async () => {
    await makeStudent(A.school.id, A.cls.id, 'Tohirov Ali');
    await makeStudent(A.school.id, A.cls.id, 'Tohirov Ali'); // aynan bir xil, bir sinf
    await makeStudent(A.school.id, cls6.id, 'Tohirov Ali'); // boshqa sinfda bitta
    const res = await upload([
      ['S-1', 'Boshqa Ism', '9-Z', 'Ota Bir', P1, 'ota'], // kod ustun, ism e'tiborga olinmaydi
      ['', 'Tohirov Ali', '5-A', 'Ota Ikki', P1, 'ota'], // 2 ta mos
      ['', 'tohirov ali', '6 b', 'Ota Uch', P2, 'ona'], // 1 ta mos (sinf kaliti 6b)
      ['', 'Tohirov Ali', '', 'Ota Tort', P2, 'ona'], // sinf yo'q
      ['', 'Tohirov Ali', '1-X', 'Ota Besh', P2, 'ona'], // sinf topilmadi
      ['YOQ-KOD', '', '', 'Ota Olti', P2, 'ona'], // kod topilmadi
    ]);
    const rows = res.body.data.rows;
    expect(rows[0].status).toBe('create');
    expect(rows[1].errors[0]).toMatch(/Bir nechta/);
    expect(rows[2].status).toBe('create');
    expect(rows[3].status).toBe('error');
    expect(rows[4].errors[0]).toMatch(/Sinf topilmadi/);
    expect(rows[5].errors[0]).toMatch(/topilmadi \(ID/);
  });

  it('telefon formatlari, chet el, kim, majburiy maydonlar', async () => {
    const res = await upload([
      ['S-1', '', '', 'Ota Bir', '901234567', 'Ota'], // 9 raqam, ok
      ['S-1', '', '', 'Ota Ikki', '8 (93) 111-22-33', 'ona'], // eski format
      ['S-1', '', '', 'Ota Uch', '+7 912 345 67 89', 'ota'], // chet el
      ['S-1', '', '', 'Ota Tort', '12345', 'ota'], // noto'g'ri
      ['S-1', '', '', 'Ota Besh', '901234567, 931112233', 'ota'], // bir nechta
      ['S-1', '', '', 'Ota Olti', P1, 'amaki'], // kim noto'g'ri
      ['S-1', '', '', 'Ota Yetti', P1, ''], // kim yo'q
      ['S-1', '', '', '', P1, 'ota'], // ism yo'q
      ['S-1', '', '', '=HYPERLINK("x")', P1, 'ota'], // formula belgisi
    ]);
    const rows = res.body.data.rows;
    expect(rows[0].data.phone).toBe(P1);
    expect(rows[0].status).toBe('create');
    expect(rows[1].data.phone).toBe('+998931112233');
    expect(rows[2].errors[0]).toMatch(/Chet el/);
    expect(rows[3].errors[0]).toMatch(/formati/);
    expect(rows[4].errors[0]).toMatch(/bitta telefon/);
    expect(rows[5].errors[0]).toMatch(/'Kim'/);
    expect(rows[6].errors[0]).toMatch(/kiritilmagan/);
    expect(rows[7].status).toBe('error');
    expect(rows[8].errors[0]).toMatch(/belgi/);
  });

  it('fayl ichida takror, bitta telefon - bir nechta farzand (aka-uka) normal', async () => {
    const s2 = await makeStudent(A.school.id, A.cls.id, 'Karimov Bobur');
    const res = await upload([
      ['S-1', '', '', 'Karimov Karim', P1, 'ota'],
      ['S-1', '', '', 'Karimov Karim', P1, 'ota'], // takror
      ['', 'Karimov Bobur', '5-A', 'Karimov K.', P1, 'ota'], // aka-uka: link, boshqa ism ogohlantirishi
    ]);
    const rows = res.body.data.rows;
    expect(rows.map((r: { status: string }) => r.status)).toEqual(['create', 'error', 'link']);
    expect(rows[1].errors[0]).toMatch(/Faylda 2-qator/);
    expect(rows[2].warnings[0]).toMatch(/boshqa ism/);
    expect(res.body.data.summary.newParents).toBe(1);
    expect(s2.id).toBeTruthy();
  });

  it('blocked link: ochilmaydi (error)', async () => {
    const p = await makeParent({ phone: P1, password: null });
    await linkParent(p.id, A.student, { status: 'blocked' });
    const res = await upload([['S-1', '', '', 'Ota Bir', P1, 'ota']]);
    expect(res.body.data.rows[0].status).toBe('error');
    expect(res.body.data.rows[0].errors[0]).toMatch(/bloklangan/);
  });

  it("boshqa maktab o'quvchisi (kod va ism+sinf) topilmaydi", async () => {
    await Student.updateOne({ _id: B.student._id }, { studentCode: 'B-77' });
    const res = await upload([
      ['B-77', '', '', 'Ota Bir', P1, 'ota'],
      ['', 'Karimov Aziz', '5-A', 'Ota Ikki', P2, 'ota'], // ism A maktabda ham bor (Karimov Aziz)
    ]);
    expect(res.body.data.rows[0].status).toBe('error');
    expect(res.body.data.rows[1].studentId).toBe(A.student.id); // faqat o'z maktabi
    const bId = B.student.id;
    expect(JSON.stringify(res.body.data)).not.toContain(bId);
  });

  it("nofaol (ketgan) o'quvchi topilmaydi", async () => {
    await Student.updateOne({ _id: A.student._id }, { status: 'left' });
    const res = await upload([['S-1', '', '', 'Ota Bir', P1, 'ota']]);
    expect(res.body.data.rows[0].status).toBe('error');
  });

  it("limitlar: >1000 qator, noto'g'ri fayl, ustun yo'q, fayl yo'q", async () => {
    const many = Array.from({ length: 1001 }, (_, i) => ['S-1', '', '', `Ota ${i}`, P1, 'ota']);
    expect((await upload(many)).status).toBe(400);
    expect((await upload([['x']], token, ['A', 'B'])).status).toBe(400);
    const bad = await request(app)
      .post('/api/v1/parents/import/preview')
      .set(bearer(token))
      .attach('file', Buffer.from('not xlsx'), { filename: 'a.xlsx', contentType: XLSX_MIME });
    expect(bad.status).toBe(400);
    const none = await request(app).post('/api/v1/parents/import/preview').set(bearer(token));
    expect(none.status).toBe(400);
    const big = await request(app)
      .post('/api/v1/parents/import/preview')
      .set(bearer(token))
      .attach('file', Buffer.alloc(5 * 1024 * 1024 + 10), {
        filename: 'a.xlsx',
        contentType: XLSX_MIME,
      });
    expect(big.status).toBe(400);
  });
});

describe('parents import: confirm', () => {
  it('create/link yaratadi: parolsiz Parent, source import, active, audit', async () => {
    const s2 = await makeStudent(A.school.id, A.cls.id, 'Aliyev Vali');
    const pv = await upload([
      ['S-1', '', '', 'Karimov Karim', P1, 'ota'],
      ['', 'Aliyev Vali', '5-A', 'Karimov Karim', P1, 'vasiy'],
      ['', 'Yoq', '5-A', 'Ota', P2, 'ona'],
    ]);
    const res = await confirm(pv.body.data.importId);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      created: 1,
      linked: 1,
      newParents: 1,
      skipped: 0,
      failed: 1,
    });
    const parent = await Parent.findOne({ phone: P1 });
    expect(parent?.fullName).toBe('Karimov Karim');
    expect(parent?.passwordHash).toBeUndefined();
    const links = await ParentLink.find({ parentId: parent!._id }).sort({ relation: 1 });
    expect(links).toHaveLength(2);
    expect(links.every((l) => l.status === 'active' && l.source === 'import')).toBe(true);
    expect(links.every((l) => String(l.schoolId) === A.school.id)).toBe(true);
    expect(String(links[0].createdBy)).toBe(A.admin.id);
    expect(links.map((l) => String(l.studentId)).sort()).toEqual([A.student.id, s2.id].sort());
    const logs = await AuditLog.find({ action: 'parent.link.import' });
    expect(logs).toHaveLength(1);
    expect(logs[0].after).toMatchObject({ created: 1, linked: 1, failed: 1 });
  });

  it('mavjud Parent ismi o`zgarmaydi', async () => {
    await makeParent({ phone: P1, fullName: 'Eski Ism', password: null });
    const pv = await upload([['S-1', '', '', 'Yangi Ism', P1, 'ota']]);
    const res = await confirm(pv.body.data.importId);
    expect(res.body.data).toMatchObject({ created: 0, linked: 1, newParents: 0 });
    expect((await Parent.findOne({ phone: P1 }))?.fullName).toBe('Eski Ism');
  });

  it("ikki marta confirm: 409; yo'q/begona importId: 404", async () => {
    const pv = await upload([['S-1', '', '', 'Ota Bir', P1, 'ota']]);
    const id = pv.body.data.importId;
    expect((await confirm(id)).status).toBe(200);
    expect((await confirm(id)).status).toBe(409);
    expect(await ParentLink.countDocuments()).toBe(1);
    expect((await confirm('64b000000000000000000000')).status).toBe(404);
    expect((await confirm('xyz')).status).toBe(404);
  });

  it('parallel confirm: faqat bittasi bajaradi (atomik consumed)', async () => {
    const pv = await upload([['S-1', '', '', 'Ota Bir', P1, 'ota']]);
    const id = pv.body.data.importId;
    const rs = await Promise.all([confirm(id), confirm(id), confirm(id)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(await ParentLink.countDocuments()).toBe(1);
  });

  it('boshqa maktab admini sessiyani tasdiqlay olmaydi (404)', async () => {
    const pv = await upload([['S-1', '', '', 'Ota Bir', P1, 'ota']]);
    const tokB = (await login(B.admin.username)).token;
    expect((await confirm(pv.body.data.importId, tokB)).status).toBe(404);
    expect(await ParentLink.countDocuments()).toBe(0);
    expect((await confirm(pv.body.data.importId)).status).toBe(200);
  });

  it("muddati o'tgan sessiya: 404", async () => {
    const pv = await upload([['S-1', '', '', 'Ota Bir', P1, 'ota']]);
    await ParentImportSession.updateOne(
      { _id: pv.body.data.importId },
      { expiresAt: new Date(Date.now() - 1000) },
    );
    expect((await confirm(pv.body.data.importId)).status).toBe(404);
  });

  it("o'rtada o'zgarish: link allaqachon qo'shilgan, o'quvchi ketgan, link bloklangan -> o'tkaziladi", async () => {
    const s2 = await makeStudent(A.school.id, A.cls.id, 'Aliyev Vali');
    const s3 = await makeStudent(A.school.id, A.cls.id, 'Soliyev Sardor');
    const pv = await upload([
      ['S-1', '', '', 'Ota Bir', P1, 'ota'],
      ['', 'Aliyev Vali', '5-A', 'Ota Bir', P1, 'ota'],
      ['', 'Soliyev Sardor', '5-A', 'Ota Bir', P1, 'ota'],
    ]);
    expect(pv.body.data.summary).toMatchObject({ create: 1, link: 2 });
    // preview dan keyin: 1) boshqa admin Parent+link qo'shdi, 2) o'quvchi ketdi, 3) hech narsa
    const p = await makeParent({ phone: P1, fullName: 'Boshqa', password: null });
    await linkParent(p.id, A.student);
    await Student.updateOne({ _id: s2._id }, { status: 'left' });

    const res = await confirm(pv.body.data.importId);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ created: 0, linked: 1, skipped: 2, newParents: 0 });
    expect(res.body.data.changed).toHaveLength(2);
    expect(res.body.data.changed.map((c: { row: number }) => c.row).sort()).toEqual([2, 3]);
    expect(await ParentLink.countDocuments({ parentId: p._id })).toBe(2);
    expect(await ParentLink.exists({ parentId: p._id, studentId: s3._id })).toBeTruthy();
    expect((await Parent.findOne({ phone: P1 }))?.fullName).toBe('Boshqa');
  });

  it('confirm vaqtida blocked link bo`lib qolsa: ochilmaydi', async () => {
    const pv = await upload([['S-1', '', '', 'Ota Bir', P1, 'ota']]);
    const p = await makeParent({ phone: P1, password: null });
    await linkParent(p.id, A.student, { status: 'blocked' });
    const res = await confirm(pv.body.data.importId);
    expect(res.body.data).toMatchObject({ created: 0, linked: 0, skipped: 1 });
    expect((await ParentLink.findOne({ parentId: p._id }))?.status).toBe('blocked');
  });
});

describe('parents import: xatolar fayli', () => {
  it('xato qatorlar Excel da, formula belgisi zararsizlantirilgan', async () => {
    const pv = await upload([
      ['S-1', '', '', 'Ota Bir', P1, 'ota'],
      ['S-1', '', '', '=CMD()', '12345', 'ota'],
    ]);
    const res = await request(app)
      .get(`/api/v1/parents/import/${pv.body.data.importId}/errors`)
      .set(bearer(token))
      .buffer()
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    const rows = await readXlsx(res.body as Buffer);
    expect(rows).toHaveLength(2);
    expect(rows[1][0]).toBe(3);
    expect(String(rows[1][4])).toBe("'=CMD()");
    const other = (await login(B.admin.username)).token;
    expect(
      (
        await request(app)
          .get(`/api/v1/parents/import/${pv.body.data.importId}/errors`)
          .set(bearer(other))
      ).status,
    ).toBe(404);
  });
});

describe('parents import: ruxsat', () => {
  it("o'qituvchi 403, ruxsatsiz admin 403, tokensiz 401 (hamma endpoint)", async () => {
    const file = await xlsxBuffer([HEAD, ['S-1', '', '', 'Ota', P1, 'ota']]);
    for (const tok of [teacherToken, noPermToken]) {
      const h = bearer(tok);
      expect((await request(app).get('/api/v1/parents/import/template').set(h)).status).toBe(403);
      expect(
        (
          await request(app)
            .post('/api/v1/parents/import/preview')
            .set(h)
            .attach('file', file, { filename: 'a.xlsx', contentType: XLSX_MIME })
        ).status,
      ).toBe(403);
      expect(
        (await request(app).post('/api/v1/parents/import/confirm').set(h).send({ importId: 'x' }))
          .status,
      ).toBe(403);
      expect(
        (await request(app).get('/api/v1/parents/import/64b000000000000000000000/errors').set(h))
          .status,
      ).toBe(403);
    }
    expect((await request(app).get('/api/v1/parents/import/template')).status).toBe(401);
  });
});
