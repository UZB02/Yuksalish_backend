import ExcelJS from 'exceljs';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { Parent } from '../src/models/Parent';
import { ParentInvite } from '../src/models/ParentInvite';
import { app, bearer, login, makeClass, makeStudent, makeUser, useTestDb } from './helpers';
import { linkParent, makeCode, makeParent, setupSchool } from './helpers/parents';

useTestDb();

const PH = '+998901110001';

async function world() {
  const A = await setupSchool('st-a');
  const B = await setupSchool('st-b');
  const cls6 = await makeClass(A.school.id, A.year.id, '6-B');
  const mk = (name: string, classId = A.cls.id, extra = {}) =>
    makeStudent(A.school.id, classId, name, extra);
  // s1: faol, parolli, Telegram ulangan, telefon bor
  const s1 = A.student; // Karimov Aziz (5-A)
  await s1.updateOne({ parentPhone: PH });
  const p1 = await makeParent({ phone: PH });
  await Parent.updateOne({ _id: p1.id }, { 'telegram.chatId': 777001, 'telegram.linkedAt': new Date() });
  await linkParent(p1.id, s1);
  // ko'p maktabli ota-ona: shu p1 B maktabdagi farzandi bilan ham bog'liq (A hisobida ko'rinmasin)
  await linkParent(p1.id, B.student);
  // s2: admin qo'shgan, parolsiz -> kirmagan
  const s2 = await mk('Aliyev Vali', A.cls.id, { parentPhone: '+998901110002' });
  const p2 = await makeParent({ phone: '+998901110002', password: null });
  await linkParent(p2.id, s2, { source: 'import' });
  // s3: Telegram tasdiqlagan, parolsiz -> kirgan sanaladi, Telegram bor
  const s3 = await mk('Bekov Sher', cls6.id);
  const p3 = await makeParent({ phone: '+998901110003', password: null });
  await Parent.updateOne(
    { _id: p3.id },
    { phoneVerifiedAt: new Date(), 'telegram.chatId': 777003, 'telegram.linkedAt': new Date() },
  );
  await linkParent(p3.id, s3, { source: 'phone_match' });
  // s4: faqat blocked link
  const s4 = await mk('Davlatov Zafar', cls6.id);
  const p4 = await makeParent({ phone: '+998901110004' });
  await linkParent(p4.id, s4, { status: 'blocked' });
  // s5: faqat pending
  const s5 = await mk('Egamov Omad', cls6.id);
  await linkParent(p4.id, s5, { status: 'pending', source: 'phone_match' });
  // s6: link yo'q, amaldagi kod bor, telefon yo'q
  const s6 = await mk('Fozilov Jasur');
  await makeCode(A.school.id, s6.id, A.admin.id);
  // ishlatilgan/bekor kod hisobga olinmaydi
  await makeCode(A.school.id, s6.id, A.admin.id);
  await ParentInvite.updateOne({ studentId: s6.id }, { usedAt: new Date() });
  // ketgan o'quvchi hisobga kirmaydi
  const left = await mk('Gulomov Ketgan', A.cls.id, { status: 'transferred' });
  await linkParent(p4.id, left);
  const adm = (await login(A.admin.username)).token;
  return { A, B, adm, s: { s1, s2, s3, s4, s5, s6 }, cls6 };
}

describe('parents stats', () => {
  it("sonlar: aralash holatlar, faqat o'z maktabi", async () => {
    const { adm } = await world();
    const r = await request(app).get('/api/v1/parents/stats').set(bearer(adm));
    expect(r.status).toBe(200);
    const d = r.body.data;
    expect(d).toMatchObject({
      students: 6,
      withParent: 3, // s1, s2, s3
      activated: 2, // s1, s3
      telegram: 2, // s1, s3
      noPhone: 4, // s3,s4,s5,s6
      pendingLinks: 1,
      unusedInvites: 1,
      withParentPct: 50,
      activatedPct: 33.3,
      telegramPct: 33.3,
    });
    expect(d.linksBySource).toEqual({ admin: 1, import: 1, phone_match: 2, invite_code: 0, lead: 0 });
    const c5 = d.classes.find((c: { className: string }) => c.className === '5-A');
    const c6 = d.classes.find((c: { className: string }) => c.className === '6-B');
    expect(d.classes.map((c: { className: string }) => c.className)).toEqual(['5-A', '6-B']);
    expect(c5).toMatchObject({ students: 3, withParent: 2, activated: 1, noPhone: 1, unusedInvites: 1 });
    expect(c6).toMatchObject({ students: 3, withParent: 1, activated: 1, pendingLinks: 1, telegram: 1 });
    expect(JSON.stringify(d)).not.toContain('777001');
  });

  it("ko'p maktabli ota-ona B da faqat B hisobida", async () => {
    const { B } = await world();
    const adm = (await login(B.admin.username)).token;
    const d = (await request(app).get('/api/v1/parents/stats').set(bearer(adm))).body.data;
    expect(d).toMatchObject({ students: 1, withParent: 1, activated: 1, telegram: 1 });
  });

  it("ro'yxat: filtrlar, sinf, sahifalash, telefon chiqmaydi", async () => {
    const { adm, cls6 } = await world();
    const get = (qs: string) => request(app).get(`/api/v1/parents/stats/students?${qs}`).set(bearer(adm));
    const names = (r: request.Response) => r.body.data.map((x: { fullName: string }) => x.fullName).sort();
    expect(names(await get('filter=no_parent'))).toEqual(['Davlatov Zafar', 'Egamov Omad', 'Fozilov Jasur']);
    expect(names(await get('filter=not_activated'))).toHaveLength(4);
    expect(names(await get('filter=no_telegram'))).toHaveLength(4);
    expect(names(await get('filter=no_phone'))).toHaveLength(4);
    const c6 = await get(`classId=${cls6.id}&filter=no_parent`);
    expect(names(c6)).toEqual(['Davlatov Zafar', 'Egamov Omad']);
    const p = await get('limit=2&page=2');
    expect(p.body.data).toHaveLength(2);
    expect(p.body.meta).toMatchObject({ total: 6, totalPages: 3, page: 2 });
    const all = await get('limit=100');
    expect(JSON.stringify(all.body)).not.toMatch(/\+998|777001|parentPhone/);
    const row = all.body.data.find((x: { fullName: string }) => x.fullName === 'Egamov Omad');
    expect(row).toMatchObject({
      className: '6-B',
      hasParentPhone: false,
      status: 'no_parent',
      pendingLinks: 1,
    });
    expect((await get('filter=bad')).status).toBe(400);
  });

  it('maktab kesimi va ruxsatlar', async () => {
    const { A, B, adm } = await world();
    const teacher = await makeUser({ username: 'st-t', role: 'teacher', schoolId: A.school.id });
    const noPerm = await makeUser({ username: 'st-np', role: 'school_admin', schoolId: A.school.id });
    const sa = await makeUser({ username: 'st-sa', role: 'superadmin' });
    const tt = (await login(teacher.username)).token;
    const np = (await login(noPerm.username)).token;
    const st = (await login(sa.username)).token;
    for (const url of ['/api/v1/parents/stats', '/api/v1/parents/stats/students']) {
      expect((await request(app).get(url)).status).toBe(401);
      expect((await request(app).get(url).set(bearer(tt))).status).toBe(403);
      expect((await request(app).get(url).set(bearer(np))).status).toBe(403);
      expect((await request(app).get(url).set(bearer(st))).status).toBe(400);
      expect(
        (await request(app).get(url).set(bearer(st)).set('X-School-Id', A.school.id)).status,
      ).toBe(200);
    }
    // boshqa maktab sinfi -> 404
    const r = await request(app)
      .get(`/api/v1/parents/stats/students?classId=${B.cls.id}`)
      .set(bearer(adm));
    expect(r.status).toBe(404);
    // superadmin B bilan: A talabalari ko'rinmaydi
    const sb = await request(app).get('/api/v1/parents/stats').set(bearer(st)).set('X-School-Id', B.school.id);
    expect(sb.body.data.students).toBe(1);
  });
});

describe('reports parents-coverage', () => {
  const url = '/api/v1/reports/parents-coverage';

  it('JSON va Excel: parents.manage bilan, reports.* siz', async () => {
    const { A, adm } = await world();
    const j = await request(app).get(url).set(bearer(adm));
    expect(j.status).toBe(200);
    expect(j.body.data.stats.students).toBe(6);
    const x = await request(app)
      .get(`${url}/export`)
      .set(bearer(adm))
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(x.status).toBe(200);
    expect(x.headers['content-type']).toContain('spreadsheetml');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.body as never);
    expect(wb.worksheets.length).toBeGreaterThanOrEqual(2);
    const text = JSON.stringify(wb.worksheets.map((w) => w.getSheetValues()));
    expect(text).toContain('Karimov Aziz');
    expect(text).toContain(PH); // admin uchun telefon bor
    expect(text).not.toContain('777001'); // chatId hech qachon
    const log = await AuditLog.findOne({ action: 'reports.export', entityId: 'parents-coverage' });
    expect(log).toBeTruthy();
    // pdf ham ishlaydi
    const pdf = await request(app).get(`${url}/export?format=pdf`).set(bearer(adm));
    expect(pdf.status).toBe(200);
    // o'qituvchi / ruxsatsiz admin
    const teacher = await makeUser({ username: 'rp-t', role: 'teacher', schoolId: A.school.id });
    const rep = await makeUser({
      username: 'rp-rep',
      role: 'school_admin',
      schoolId: A.school.id,
      permissions: ['reports.view', 'reports.export'],
    });
    for (const u of [teacher, rep]) {
      const t = (await login(u.username)).token;
      expect((await request(app).get(url).set(bearer(t))).status).toBe(403);
      expect((await request(app).get(`${url}/export`).set(bearer(t))).status).toBe(403);
    }
  });
});
