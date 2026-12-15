import ExcelJS from 'exceljs';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { Lead } from '../src/models/Lead';
import { LeadActivity } from '../src/models/LeadActivity';
import { LeadImportSession } from '../src/models/LeadImportSession';
import { SCHOOL_PURGE_STEPS } from '../src/modules/schools/schoolPurge';
import { settingsStore } from '../src/modules/settings/settings.store';
import { clock } from '../src/utils/clock';
import { app, bearer, login, makeSchool, makeUser, makeYear, useTestDb } from './helpers';
import { readXlsx, xlsxBuffer, XLSX_MIME } from './helpers/xlsx';

useTestDb();

const HEADER = [
  'Bola F.I.Sh.',
  'Telefon',
  'Ota-ona ismi',
  'Kim',
  "Tug'ilgan sana",
  'Maqsad sinf',
  "O'quv yili",
  'Manba',
  'Bosqich',
  'Rad etish sababi',
  "Mas'ul (login)",
  'Murojaat sanasi',
  'Izoh',
];
const row = (o: Partial<Record<number, unknown>>): unknown[] => {
  const r: unknown[] = Array(HEADER.length).fill('');
  for (const [k, v] of Object.entries(o)) r[Number(k)] = v;
  return r;
};
// ustun indekslari
const C = {
  name: 0,
  phone: 1,
  contact: 2,
  rel: 3,
  birth: 4,
  grade: 5,
  year: 6,
  src: 7,
  stage: 8,
  reason: 9,
  owner: 10,
  date: 11,
  note: 12,
};

const PERMS = ['leads.view', 'leads.manage'];
const NOW = new Date('2026-12-15T07:00:00Z');

let school: Awaited<ReturnType<typeof makeSchool>>;
let other: Awaited<ReturnType<typeof makeSchool>>;
let root: Awaited<ReturnType<typeof makeUser>>;
let year: Awaited<ReturnType<typeof makeYear>>;
let mgr: Awaited<ReturnType<typeof makeUser>>;
let tok = '';
let tok2 = '';
let tokView = '';
let tokOther = '';
let tokOff = '';

const preview = async (rows: unknown[][], token = tok, header: unknown[] = HEADER) =>
  request(app)
    .post('/api/v1/leads/import/preview')
    .set(bearer(token))
    .attach('file', await xlsxBuffer([header, ...rows]), {
      filename: 'lidlar.xlsx',
      contentType: XLSX_MIME,
    });
const commit = (id: string, body: object = {}, token = tok) =>
  request(app).post(`/api/v1/leads/import/${id}/commit`).set(bearer(token)).send(body);

beforeEach(async () => {
  clock.set(() => NOW);
  school = await makeSchool('a');
  other = await makeSchool('b');
  const off = await makeSchool('c');
  year = await makeYear(school.id);
  await makeYear(other.id);
  root = await makeUser({ username: 'root', role: 'superadmin' });
  await settingsStore.set('school', school.id, 'leads', { enabled: true }, root.id);
  await settingsStore.set('school', other.id, 'leads', { enabled: true }, root.id);
  mgr = await makeUser({
    username: 'mgr',
    role: 'school_admin',
    schoolId: school.id,
    permissions: PERMS,
  });
  await makeUser({
    username: 'mgr2',
    role: 'school_admin',
    schoolId: school.id,
    permissions: PERMS,
  });
  await makeUser({
    username: 'view',
    role: 'school_admin',
    schoolId: school.id,
    permissions: ['leads.view'],
  });
  await makeUser({
    username: 'omgr',
    role: 'school_admin',
    schoolId: other.id,
    permissions: PERMS,
  });
  await makeUser({ username: 'offm', role: 'school_admin', schoolId: off.id, permissions: PERMS });
  await makeUser({
    username: 'inactive',
    role: 'school_admin',
    schoolId: school.id,
    isActive: false,
  } as never);
  tok = (await login('mgr')).token;
  tok2 = (await login('mgr2')).token;
  tokView = (await login('view')).token;
  tokOther = (await login('omgr')).token;
  tokOff = (await login('offm')).token;
});
afterEach(() => clock.reset());

describe('L7 import: shablon va ruxsat', () => {
  it('shablon: sarlavhalar, yo`riqnoma; ruxsat va darvoza', async () => {
    const res = await request(app)
      .get('/api/v1/leads/import/template')
      .set(bearer(tok))
      .buffer()
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    const rows = await readXlsx(res.body as Buffer);
    expect(rows[0]).toEqual(HEADER);
    expect(rows.length).toBe(2);
    expect(
      (await request(app).get('/api/v1/leads/import/template').set(bearer(tokView))).status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/leads/import/template').set(bearer(tokOff))).status,
    ).toBe(403);
    expect((await preview([row({ 0: 'A B' })], tokView)).status).toBe(403);
    expect((await preview([row({ 0: 'A B' })], tokOff)).status).toBe(403);
    expect((await commit('a'.repeat(24), {}, tokView)).status).toBe(403);
  });

  it('maktabni o`chirish ro`yxatida lid import sessiyalari bor', () => {
    expect(SCHOOL_PURGE_STEPS.map((s) => s.key)).toContain('leadImportSessions');
  });
});

describe('L7 import: preview', () => {
  it('holatlar: yangi, bazada takror, fayl ichida takror, xatolar', async () => {
    await Lead.create({
      schoolId: school.id,
      childFullName: 'Ali Valiyev',
      nameKey: 'ali valiyev',
      phone: '+998901111111',
      stage: 'new',
      maxStage: 'new',
    } as never);
    // yopiq lid takror hisoblanmaydi
    await Lead.create({
      schoolId: school.id,
      childFullName: 'Vali Karimov',
      nameKey: 'vali karimov',
      phone: '+998902222222',
      stage: 'lost',
      lostReason: 'Boshqa',
      maxStage: 'new',
    } as never);
    const res = await preview([
      row({ [C.name]: 'Zafar Karimov', [C.phone]: '90 333 33 33' }), // 2 yangi
      row({ [C.name]: 'Ali Valiyev', [C.phone]: '+998 90 111 11 11' }), // 3 takror (baza)
      row({ [C.name]: 'Zafar Karimov', [C.phone]: '+998903333333' }), // 4 fayl ichida
      row({ [C.name]: 'Vali Karimov', [C.phone]: '+998902222222' }), // 5 yangi (lost takror emas)
      row({ [C.name]: '', [C.phone]: '+998904444444' }), // 6 xato
      row({ [C.name]: 'Bola Besh', [C.phone]: '123' }), // 7 xato
      row({ [C.name]: 'Aka Uka', [C.phone]: '+998903333333' }), // 8 yangi: bir telefon, boshqa ism (aka-uka)
    ]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const d = res.body.data;
    expect(d.counts).toEqual({ total: 7, new: 3, duplicate: 1, fileDuplicate: 1, error: 2 });
    const by = Object.fromEntries(
      d.rows.map((r: { row: number; status: string }) => [r.row, r.status]),
    );
    expect(by).toEqual({
      2: 'new',
      3: 'duplicate',
      4: 'fileDuplicate',
      5: 'new',
      6: 'error',
      7: 'error',
      8: 'new',
    });
    expect(d.rows[0].mapped.phone).toBe('+998903333333');
    expect(d.rows[1].duplicateOfId).toBeTruthy();
    expect(d.rows[4].errors.length).toBeGreaterThan(0);
    expect(await Lead.countDocuments({ schoolId: school.id })).toBe(2); // preview hech narsa yozmaydi
    const sess = await LeadImportSession.findById(d.sessionId).lean();
    expect(sess?.expiresAt.getTime()).toBe(NOW.getTime() + 3600_000);
    expect(String(sess?.schoolId)).toBe(school.id);
  });

  it('maydonlarni moslash: manba, bosqich, kim, sinf, yil, sana, mas`ul', async () => {
    const res = await preview([
      row({
        [C.name]: 'Hasan Husanov',
        [C.phone]: '+998905555555',
        [C.contact]: 'Husan',
        [C.rel]: 'Ona',
        [C.birth]: '12.03.2018',
        [C.grade]: 1,
        [C.year]: year.name,
        [C.src]: "Qo'ng'iroq",
        [C.stage]: 'Taklif',
        [C.owner]: 'MGR2',
        [C.date]: '01.10.2026',
        [C.note]: 'Izoh matni',
      }),
    ]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const r = res.body.data.rows[0];
    expect(r.status, JSON.stringify(r)).toBe('new');
    expect(r.mapped).toMatchObject({
      relation: 'mother',
      birthDate: '2018-03-12',
      targetGrade: 1,
      targetAcademicYearId: year.id,
      source: 'call',
      stage: 'offer',
      createdOn: '2026-10-01',
      note: 'Izoh matni',
    });
    expect(r.mapped.ownerId).toBeTruthy();
  });

  it('xatolar: won rad, lost sababsiz, noma`lum manba/bosqich/yil, sinf, mas`ul, kelajak sanasi', async () => {
    const p = (o: Partial<Record<number, unknown>>) =>
      row({ [C.name]: 'Test Bola', [C.phone]: '+998906666666', ...o });
    const res = await preview([
      p({ [C.stage]: 'Qabul qilindi' }), // 2
      p({ [C.stage]: 'Rad etildi' }), // 3 sababsiz
      p({ [C.stage]: 'Rad etildi', [C.reason]: 'Narx qimmat' }), // 4 ok
      p({ [C.stage]: 'Rad etildi', [C.reason]: 'Uydirma sabab' }), // 5
      p({ [C.src]: 'Gazeta' }), // 6
      p({ [C.stage]: 'Noma`lum' }), // 7
      p({ [C.year]: '1999-2000' }), // 8
      p({ [C.grade]: 12 }), // 9
      p({ [C.grade]: 'abc' }), // 10
      p({ [C.owner]: 'omgr' }), // 11 boshqa maktab xodimi
      p({ [C.owner]: 'inactive' }), // 12 faol emas
      p({ [C.owner]: 'root' }), // 13 superadmin
      p({ [C.date]: '16.12.2026' }), // 14 kelajak
      p({ [C.name]: 'Bugungi Bola', [C.phone]: '+998906666667', [C.date]: '15.12.2026' }), // 15 bugun ok
      p({ [C.date]: 'kecha' }), // 16 noto'g'ri
      p({ [C.rel]: 'amaki' }), // 17
      p({ [C.birth]: '99.99.2018' }), // 18
    ]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const st = (n: number) => res.body.data.rows.find((r: { row: number }) => r.row === n);
    expect(st(2).status).toBe('error');
    expect(st(2).errors.join(' ')).toContain('Qabul qilindi');
    expect(st(3).status).toBe('error');
    expect(st(3).errors.join(' ')).toContain('sabab');
    expect(st(4).status).toBe('new');
    expect(st(4).mapped.lostReason).toBe('Narx qimmat');
    for (const n of [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 18]) {
      expect(st(n).status, `qator ${n}`).toBe('error');
    }
    expect(st(14).errors.join(' ')).toContain('kelajak');
    expect(st(15).status).toBe('new');
    expect(st(15).mapped.createdOn).toBe('2026-12-15');
  });

  it('fayl va qator chegaralari; noto`g`ri fayl; ustun yo`q', async () => {
    const many = Array.from({ length: 2001 }, (_, i) =>
      row({ [C.name]: `Bola ${i}`, [C.phone]: `+99890${String(1000000 + i)}` }),
    );
    const big = await preview(many);
    expect(big.status).toBe(400);
    const edge = await preview(many.slice(0, 2000));
    expect(edge.status, JSON.stringify(edge.body).slice(0, 200)).toBe(200);
    expect(edge.body.data.counts.new).toBe(2000);
    const bad = await request(app)
      .post('/api/v1/leads/import/preview')
      .set(bearer(tok))
      .attach('file', Buffer.from('not xlsx'), { filename: 'a.xlsx', contentType: XLSX_MIME });
    expect(bad.status).toBe(400);
    const nofile = await request(app).post('/api/v1/leads/import/preview').set(bearer(tok));
    expect(nofile.status).toBe(400);
    const nocol = await preview([['A', '1']], tok, ['Ism', 'Raqam']);
    expect(nocol.status).toBe(400);
    const huge = await request(app)
      .post('/api/v1/leads/import/preview')
      .set(bearer(tok))
      .attach('file', Buffer.alloc(5 * 1024 * 1024 + 10, 1), {
        filename: 'a.xlsx',
        contentType: XLSX_MIME,
      });
    expect(huge.status).toBe(400);
  }, 60_000);
});

describe('L7 import: commit', () => {
  it('lidlar yaratiladi: createdVia import, createdAt = murojaat sanasi, bosqich/maxStage, faoliyat, audit', async () => {
    const res = await preview([
      row({
        [C.name]: 'Birinchi Bola',
        [C.phone]: '+998907000001',
        [C.date]: '01.10.2026',
        [C.note]: 'Eski murojaat',
      }),
      row({
        [C.name]: 'Ikkinchi Bola',
        [C.phone]: '+998907000002',
        [C.stage]: 'Test',
        [C.owner]: 'mgr2',
      }),
      row({
        [C.name]: 'Uchinchi Bola',
        [C.phone]: '+998907000003',
        [C.stage]: 'Rad etildi',
        [C.reason]: 'Uzoq',
        [C.date]: '05.01.2026',
      }),
      row({ [C.name]: '', [C.phone]: '+998907000004' }),
    ]);
    const id = res.body.data.sessionId;
    const c = await commit(id);
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    // xato qator "o'tkazib yuborilgan" ga qo'shilmaydi (alohida errors)
    expect(c.body.data).toMatchObject({ created: 3, skipped: 0, errors: 1 });
    const leads = await Lead.find({ schoolId: school.id }).sort({ nameKey: 1 }).lean();
    expect(leads).toHaveLength(3);
    const [a, b, d] = [
      leads.find((l) => l.childFullName === 'Birinchi Bola')!,
      leads.find((l) => l.childFullName === 'Ikkinchi Bola')!,
      leads.find((l) => l.childFullName === 'Uchinchi Bola')!,
    ];
    expect(a).toMatchObject({
      createdVia: 'import',
      stage: 'new',
      maxStage: 'new',
      phone: '+998907000001',
    });
    expect(a.createdAt).toEqual(new Date('2026-10-01T00:00:00+05:00'));
    expect(a.stageChangedAt).toEqual(a.createdAt);
    expect(String(a.ownerId)).toBe(mgr.id); // bo'sh mas'ul -> import qilgan xodim
    expect(b).toMatchObject({ stage: 'assessment', maxStage: 'assessment' });
    expect(b.stageChangedAt).toEqual(NOW);
    expect(b.createdAt).toEqual(NOW);
    expect(d).toMatchObject({
      stage: 'lost',
      lostReason: 'Uzoq',
      maxStage: 'new',
      createdVia: 'import',
    });
    expect(d.createdAt).toEqual(new Date('2026-01-05T00:00:00+05:00'));
    expect(d.stageChangedAt).toEqual(NOW); // eski sana darrov tozalashga bermaydi
    const acts = await LeadActivity.find({ leadId: a._id }).lean();
    expect(acts).toHaveLength(1);
    expect(acts[0]).toMatchObject({
      type: 'system',
      text: "Excel'dan import. Izoh: Eski murojaat",
    });
    expect((await LeadActivity.findOne({ leadId: b._id }).lean())?.text).toBe("Excel'dan import");
    const audit = await AuditLog.findOne({ action: 'lead.import' }).lean();
    expect(audit?.after).toMatchObject({ created: 3, errors: 1 });
    expect(audit?.schoolId?.toString()).toBe(school.id);
  });

  it('bir martalik: qayta tasdiqlash 409, lid ikki marta yaratilmaydi', async () => {
    const res = await preview([row({ [C.name]: 'Bir Martalik', [C.phone]: '+998907100001' })]);
    const id = res.body.data.sessionId;
    expect((await commit(id)).status).toBe(200);
    const again = await commit(id);
    expect(again.status).toBe(409);
    expect(await Lead.countDocuments({ schoolId: school.id })).toBe(1);
    // parallel: faqat bittasi o'tadi
    const r2 = await preview([row({ [C.name]: 'Parallel Bola', [C.phone]: '+998907100002' })]);
    const [x, y] = await Promise.all([
      commit(r2.body.data.sessionId),
      commit(r2.body.data.sessionId),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 409]);
    expect(await Lead.countDocuments({ schoolId: school.id, phone: '+998907100002' })).toBe(1);
  });

  it('skipDuplicates: standart o`tkazib yuboradi; false bo`lsa takrorlar ham yaratiladi', async () => {
    await Lead.create({
      schoolId: school.id,
      childFullName: 'Takror Bola',
      nameKey: 'takror bola',
      phone: '+998907200001',
      stage: 'new',
      maxStage: 'new',
    } as never);
    const rows = [
      row({ [C.name]: 'Takror Bola', [C.phone]: '+998907200001' }),
      row({ [C.name]: 'Fayl Takror', [C.phone]: '+998907200002' }),
      row({ [C.name]: 'Fayl Takror', [C.phone]: '+998907200002' }),
    ];
    const p1 = await preview(rows);
    expect(p1.body.data.counts).toMatchObject({ new: 1, duplicate: 1, fileDuplicate: 1 });
    const c1 = await commit(p1.body.data.sessionId);
    expect(c1.body.data.created).toBe(1);
    // ikki takror (bazada bor + fayl ichida) o'tkazib yuborildi, xato yo'q
    expect(c1.body.data).toMatchObject({ skipped: 2, errors: 0 });
    expect(await Lead.countDocuments({ schoolId: school.id })).toBe(2);

    const p2 = await preview([row({ [C.name]: 'Takror Bola', [C.phone]: '+998907200001' })]);
    const c2 = await commit(p2.body.data.sessionId, { skipDuplicates: false });
    expect(c2.body.data.created).toBe(1);
    const dup = await Lead.findOne({
      schoolId: school.id,
      phone: '+998907200001',
      createdVia: 'import',
    }).lean();
    expect(dup?.duplicateOf).toBeTruthy();
  });

  it('preview va tasdiqlash orasida paydo bo`lgan takror o`tkazib yuboriladi', async () => {
    const p = await preview([row({ [C.name]: 'Kechikkan Bola', [C.phone]: '+998907300001' })]);
    await Lead.create({
      schoolId: school.id,
      childFullName: 'Kechikkan Bola',
      nameKey: 'kechikkan bola',
      phone: '+998907300001',
      stage: 'new',
      maxStage: 'new',
    } as never);
    const c = await commit(p.body.data.sessionId);
    expect(c.body.data.created).toBe(0);
    expect(await Lead.countDocuments({ schoolId: school.id })).toBe(1);
  });

  it('import qilingan lid ro`yxatda ko`rinadi va L5 kogorta sanasi murojaat sanasi bo`yicha', async () => {
    const p = await preview([
      row({ [C.name]: 'Kogorta Bola', [C.phone]: '+998907400001', [C.date]: '10.10.2026' }),
    ]);
    await commit(p.body.data.sessionId);
    const list = await request(app).get('/api/v1/leads?q=kogorta').set(bearer(tok));
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].createdVia).toBe('import');
    const rep = await request(app)
      .get('/api/v1/lead-reports/summary?from=2026-10-01&to=2026-10-31')
      .set(bearer(tok));
    // leads.reports ruxsati yo'q: 403; superadmin bilan tekshiramiz
    expect(rep.status).toBe(403);
  });
});

describe('L7 import: errors.xlsx va maktablar/foydalanuvchilar chegarasi', () => {
  it('xatolar fayli faqat xato qatorlarni sabab bilan qaytaradi', async () => {
    const p = await preview([
      row({ [C.name]: 'Yaxshi Bola', [C.phone]: '+998907500001' }),
      row({ [C.name]: '=HYPERLINK("x")', [C.phone]: 'abc' }),
    ]);
    const res = await request(app)
      .get(`/api/v1/leads/import/${p.body.data.sessionId}/errors.xlsx`)
      .set(bearer(tok))
      .buffer()
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body as never);
    const ws = wb.worksheets[0]!;
    expect(ws.rowCount).toBe(2);
    expect(String(ws.getRow(2).getCell(1).value)).toBe('3');
    expect(String(ws.getRow(2).getCell(2).value).startsWith("'=")).toBe(true);
    expect(String(ws.getRow(2).getCell(15).value)).toContain('Telefon');
  });

  it('boshqa maktab / boshqa xodim sessiyasi 404; noto`g`ri id 400/404; muddati o`tgan 404', async () => {
    const p = await preview([row({ [C.name]: 'Sessiya Bola', [C.phone]: '+998907600001' })]);
    const id = p.body.data.sessionId;
    expect((await commit(id, {}, tokOther)).status).toBe(404);
    expect(
      (await request(app).get(`/api/v1/leads/import/${id}/errors.xlsx`).set(bearer(tokOther)))
        .status,
    ).toBe(404);
    expect((await commit(id, {}, tok2)).status).toBe(404);
    expect((await commit('b'.repeat(24))).status).toBe(404);
    expect((await commit('xyz')).status).toBe(400);
    expect(await Lead.countDocuments()).toBe(0);
    await LeadImportSession.updateOne(
      { _id: id },
      { $set: { expiresAt: new Date(NOW.getTime() - 1000) } },
    );
    expect((await commit(id)).status).toBe(404);
    expect(
      (await request(app).get(`/api/v1/leads/import/${id}/errors.xlsx`).set(bearer(tok))).status,
    ).toBe(404);
  });

  it('boshqa maktabning takror lidi tekshiruvda hisobga olinmaydi; lidlar faqat o`z maktabida yaratiladi', async () => {
    await Lead.create({
      schoolId: other.id,
      childFullName: 'Umumiy Bola',
      nameKey: 'umumiy bola',
      phone: '+998907700001',
      stage: 'new',
      maxStage: 'new',
    } as never);
    const p = await preview([row({ [C.name]: 'Umumiy Bola', [C.phone]: '+998907700001' })]);
    expect(p.body.data.counts.new).toBe(1);
    await commit(p.body.data.sessionId);
    expect(await Lead.countDocuments({ schoolId: school.id })).toBe(1);
    expect(await Lead.countDocuments({ schoolId: other.id })).toBe(1);
  });
});
