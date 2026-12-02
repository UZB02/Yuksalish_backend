import crypto from 'crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../src/config/env';
import { Parent } from '../src/models/Parent';
import { ParentInvite } from '../src/models/ParentInvite';
import { ParentLink } from '../src/models/ParentLink';
import { ParentLoginToken } from '../src/models/ParentLoginToken';
import { ParentTelegramOutbox } from '../src/models/ParentTelegramOutbox';
import { Setting } from '../src/models/Setting';
import { resetParentBotLimits } from '../src/modules/telegram/telegram.parent-bot';
import { clock } from '../src/utils/clock';
import { app, makeStudent, useTestDb } from './helpers';
import {
  linkParent,
  makeCode,
  makeParent,
  parentBearer,
  parentCookie,
  setupSchool,
} from './helpers/parents';
import { ownContact, replyText, say, startParentBot, textMsg } from './helpers/parent-telegram';
import { FakeTelegram, uninstallTelegram } from './helpers/telegram';

useTestDb();

const PHONE = '+998901234567';
const CHAT = 111;
let fake: FakeTelegram;

beforeEach(async () => {
  resetParentBotLimits();
  fake = await startParentBot();
});
afterEach(() => {
  clock.reset();
});
afterAll(uninstallTelegram);

const send = async (text: string, chat = CHAT) => replyText(await say(textMsg(chat, text)));
/** Raqami ro'yxatda yo'q, lekin Telegram bilan tasdiqlangan ota-ona */
async function linkedParent(chat = CHAT, phone = PHONE) {
  await say(ownContact(chat, phone));
  return (await Parent.findOne({ phone }))!;
}

describe('/start, /help', () => {
  it('ulanmagan chat: tushuntirish + raqam tugmasi; ulangan: qisqa menyu', async () => {
    const r = await say(textMsg(CHAT, '/start'));
    expect(typeof r === 'object' && r?.contactButton).toBeTruthy();
    expect(replyText(r)).toContain('Raqamni ulashish');
    expect(typeof (await say(textMsg(CHAT, 'salom')))).toBe('object');

    await linkedParent();
    const r2 = await say(textMsg(CHAT, '/start'));
    expect(typeof r2 === 'string' || !r2?.contactButton).toBe(true);
    expect(replyText(r2)).toContain('/kirish');
  });

  it('guruh chati e‘tiborsiz', async () => {
    expect(await say({ ...textMsg(CHAT, '/start'), chatType: 'supergroup' })).toBeNull();
  });
});

describe('/kod', () => {
  it('ulanmagan chat uchun kod qabul qilinmaydi', async () => {
    const { school, student, admin } = await setupSchool('s1');
    const code = await makeCode(school.id, student.id, admin.id);
    expect(await send(`/kod ${code}`)).toContain('Avval raqamingizni');
    expect(await ParentInvite.countDocuments({ usedAt: { $ne: null } })).toBe(0);
  });

  it('to‘g‘ri kod: farzand active (invite_code), kod bir marta ishlaydi; kichik harf va probel bilan ham', async () => {
    const { school, student, admin } = await setupSchool('s1');
    const p = await linkedParent();
    const code = await makeCode(school.id, student.id, admin.id, 'father');
    const text = await send(`/kod ${code.toLowerCase().replace('-', ' ')}`);
    expect(text).toContain('Karimov Aziz');
    expect(text).toContain(school.name);
    const link = await ParentLink.findOne({ parentId: p.id });
    expect(link).toMatchObject({ status: 'active', source: 'invite_code', relation: 'father' });
    // ikkinchi chat/ota-ona shu kodni ishlata olmaydi
    await linkedParent(222, '+998931112233');
    expect(await send(`/kod ${code}`, 222)).toContain('yaroqsiz');
  });

  it('yaroqsiz kodning barcha ko‘rinishi bir xil javob beradi', async () => {
    const a = await setupSchool('s1');
    const b = await setupSchool('s2', { enabled: false }); // parents o'chiq maktab
    await linkedParent();
    const used = await makeCode(a.school.id, a.student.id, a.admin.id);
    await ParentInvite.updateMany({}, { usedAt: new Date() });
    const revoked = await makeCode(
      a.school.id,
      (await makeStudent(a.school.id, a.cls.id, 'Aliyev A')).id,
      a.admin.id,
    );
    await ParentInvite.updateOne({ revokedAt: null, usedAt: null }, { revokedAt: new Date() });
    const expired = await makeCode(
      a.school.id,
      (await makeStudent(a.school.id, a.cls.id, 'Aliyev B')).id,
      a.admin.id,
    );
    await ParentInvite.updateOne(
      { revokedAt: null, usedAt: null },
      { expiresAt: new Date(Date.now() - 1000) },
    );
    const disabled = await makeCode(b.school.id, b.student.id, b.admin.id);
    const blockedStudent = await makeStudent(a.school.id, a.cls.id, 'Aliyev C');
    const blockedCode = await makeCode(a.school.id, blockedStudent.id, a.admin.id);
    const me = await Parent.findOne({ phone: PHONE });
    await linkParent(me!.id, blockedStudent, { status: 'blocked' });

    const replies = new Set<string>();
    for (const c of [used, revoked, expired, disabled, blockedCode, 'ABCD-2345', 'abc', '!!!!']) {
      resetParentBotLimits();
      replies.add(await send(`/kod ${c}`));
    }
    expect(replies.size).toBe(1);
    expect([...replies][0]).toContain('yaroqsiz');
    expect(await ParentLink.countDocuments({ status: 'active' })).toBe(0);
  });

  it('allaqachon qo‘shilgan farzand; argumentsiz yordam', async () => {
    const { school, student, admin } = await setupSchool('s1');
    const p = await linkedParent();
    await linkParent(p.id, student);
    const code = await makeCode(school.id, student.id, admin.id);
    expect(await send(`/kod ${code}`)).toContain('allaqachon');
    expect(await ParentInvite.countDocuments({ usedAt: { $ne: null } })).toBe(0); // kod saqlanadi
    expect(await send('/kod')).toContain('/kod XXXX-XXXX');
  });

  it('limit: chat bo‘yicha 5 urinish / 15 daqiqa (to‘g‘ri kod ham to‘siladi), vaqt o‘tgach ochiladi', async () => {
    const { school, student, admin } = await setupSchool('s1');
    await linkedParent();
    for (let i = 0; i < 5; i++) expect(await send('/kod ZZZZ-2222')).toContain('yaroqsiz');
    const code = await makeCode(school.id, student.id, admin.id);
    expect(await send(`/kod ${code}`)).toContain('juda ko‘p');
    expect(await ParentLink.countDocuments()).toBe(0);
    // boshqa chatga ta'sir qilmaydi
    await linkedParent(222, '+998931112233');
    expect(await send('/kod ZZZZ-2222', 222)).toContain('yaroqsiz');
    clock.set(() => new Date(Date.now() + 16 * 60_000));
    expect(await send(`/kod ${code}`)).toContain('Karimov Aziz');
  });
});

describe('/farzandlar', () => {
  it('faqat shu ota-onaning ko‘rinadigan farzandlari (blocked / pending / boshqa ota-ona yo‘q)', async () => {
    const { school, cls, student } = await setupSchool('s1');
    const s2 = await makeStudent(school.id, cls.id, 'Karimova Dilnoza');
    const s3 = await makeStudent(school.id, cls.id, 'Aliyev Blocked');
    const s4 = await makeStudent(school.id, cls.id, 'Aliyev Pending');
    const s5 = await makeStudent(school.id, cls.id, 'Valiyev Boshqa');
    const p = await linkedParent();
    const other = await makeParent({ phone: '+998935556677', password: null });
    await linkParent(p.id, student);
    await linkParent(p.id, s2);
    await linkParent(p.id, s3, { status: 'blocked' });
    await linkParent(p.id, s4, { status: 'pending' });
    await linkParent(other.id, s5);
    const text = await send('/farzandlar');
    expect(text).toContain('Karimov Aziz');
    expect(text).toContain('Karimova Dilnoza');
    expect(text).toContain('5-A');
    expect(text).toContain(school.name);
    for (const hidden of ['Blocked', 'Pending', 'Boshqa']) expect(text).not.toContain(hidden);
  });

  it('maktabda parents o‘chirilsa ro‘yxat bo‘sh', async () => {
    const { school, student } = await setupSchool('s1');
    const p = await linkedParent();
    await linkParent(p.id, student);
    await Setting.updateOne(
      { scope: 'school', schoolId: school.id, key: 'parents' },
      { 'value.enabled': false },
    );
    expect(await send('/farzandlar')).toContain('Hozircha ulangan farzand yo‘q');
  });

  it('ulanmagan chat', async () => {
    expect(await send('/farzandlar')).toContain('Avval raqamingizni');
  });
});

describe('/kirish va POST /parent-auth/token-login', () => {
  const tokenOf = (text: string) => /<code>([\w-]+)<\/code>/.exec(text)?.[1] ?? '';
  const tokenLogin = (token: string) =>
    request(app).post('/api/v1/parent-auth/token-login').send({ token });
  const envMut = env as unknown as { PARENT_PUBLIC_URL?: string };
  afterEach(() => {
    delete envMut.PARENT_PUBLIC_URL;
  });

  it('PARENT_PUBLIC_URL bo‘lmasa faqat kod; token bazada faqat xesh; parolsiz ota-ona kiradi; bir martalik', async () => {
    const p = await linkedParent();
    const text = await send('/kirish');
    const token = tokenOf(text);
    expect(token).toHaveLength(32);
    expect(text).not.toContain('http');
    const row = await ParentLoginToken.findOne({ parentId: p.id });
    expect(row?.tokenHash).toBe(crypto.createHash('sha256').update(token).digest('hex'));
    expect(JSON.stringify(row)).not.toContain(token);

    const res = await tokenLogin(token);
    expect(res.status).toBe(200);
    expect(res.body.data.parent.phone).toBe(PHONE);
    expect(res.body.data.accessToken).toBeTruthy();
    expect(parentCookie((res.headers['set-cookie'] ?? []) as unknown as string[])).toContain(
      'parentRefresh=',
    );
    const me = await request(app)
      .get('/api/v1/parent/me')
      .set(parentBearer(res.body.data.accessToken));
    expect(me.status).toBe(200);
    expect((await Parent.findById(p.id))?.activatedAt).toBeTruthy();

    // ikkinchi marta ishlamaydi
    expect((await tokenLogin(token)).status).toBe(401);
  });

  it('havola PARENT_PUBLIC_URL bilan /login?t= ko‘rinishida', async () => {
    envMut.PARENT_PUBLIC_URL = 'https://parents.example.uz/';
    await linkedParent();
    const text = await send('/kirish');
    const m = /https:\/\/parents\.example\.uz\/login\?t=([\w-]{32})/.exec(text);
    expect(m).not.toBeNull();
    expect(text).not.toContain('example.uz//');
    expect((await tokenLogin(m![1]!)).status).toBe(200);
  });

  it('muddati 10 daqiqa; yangi token eskisini bekor qiladi', async () => {
    await linkedParent();
    const t1 = tokenOf(await send('/kirish'));
    const t2 = tokenOf(await send('/kirish'));
    expect((await tokenLogin(t1)).status).toBe(401);
    clock.set(() => new Date(Date.now() + 10 * 60_000 + 5_000));
    expect((await tokenLogin(t2)).status).toBe(401);
  });

  it('Telegram tasdig‘i bo‘lmagan ota-ona uchun token yo‘q; ulanmagan chat /kirish ololmaydi', async () => {
    expect(await send('/kirish')).toContain('Avval raqamingizni');
    const p = await makeParent({ phone: PHONE, password: 'Parent123' });
    // qo'lda yaratilgan token (tasdiqsiz ota-ona) — kirish rad
    const raw = crypto.randomBytes(24).toString('base64url');
    await ParentLoginToken.create({
      parentId: p.id,
      tokenHash: crypto.createHash('sha256').update(raw).digest('hex'),
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect((await tokenLogin(raw)).status).toBe(401);
  });

  it('yaroqsiz / noto‘g‘ri shakldagi token', async () => {
    expect((await tokenLogin('x'.repeat(32))).status).toBe(401);
    expect((await tokenLogin('qisqa')).status).toBe(400);
    expect((await request(app).post('/api/v1/parent-auth/token-login').send({})).status).toBe(400);
  });

  it('nofaol ota-ona kira olmaydi; /stop dan keyin token bekor', async () => {
    const p = await linkedParent();
    const t1 = tokenOf(await send('/kirish'));
    await Parent.updateOne({ _id: p.id }, { isActive: false });
    expect((await tokenLogin(t1)).status).toBe(401);
    await Parent.updateOne({ _id: p.id }, { isActive: true });
    const t2 = tokenOf(await send('/kirish'));
    await send('/stop');
    expect(await ParentLoginToken.countDocuments({ parentId: p.id })).toBe(0);
    expect((await tokenLogin(t2)).status).toBe(401);
  });

  it('/kirish limiti: chat bo‘yicha 5/15 daqiqa', async () => {
    await linkedParent();
    for (let i = 0; i < 5; i++) expect(await send('/kirish')).toContain('<code>');
    expect(await send('/kirish')).toContain('juda ko‘p');
  });
});

describe('/stop', () => {
  it('chat uziladi, navbatdagi xabarlar bekor, qayta ulash mumkin', async () => {
    const p = await linkedParent();
    await ParentTelegramOutbox.create({ parentId: p.id, chatId: CHAT, text: 'x', kind: 't' });
    const r = await say(textMsg(CHAT, '/stop'));
    expect(typeof r === 'object' && r?.removeKeyboard).toBe(true);
    const after = await Parent.findById(p.id).select('+telegram.chatId');
    expect(after?.telegram.chatId ?? null).toBeNull();
    expect(after?.phoneVerifiedAt).toBeTruthy(); // raqam egaligi saqlanadi
    expect((await ParentTelegramOutbox.findOne())?.status).toBe('failed');
    expect(await send('/farzandlar')).toContain('Avval raqamingizni');
    expect(await send('/stop')).toContain('ulanmagan');
    // qayta ulanish
    await say(ownContact(CHAT, PHONE));
    expect((await Parent.findById(p.id).select('+telegram.chatId'))?.telegram.chatId).toBe(CHAT);
  });
});
