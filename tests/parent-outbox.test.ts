import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { Parent } from '../src/models/Parent';
import { ParentTelegramOutbox } from '../src/models/ParentTelegramOutbox';
import { Setting } from '../src/models/Setting';
import { TelegramOutbox } from '../src/models/TelegramOutbox';
import { TelegramApiError } from '../src/modules/telegram/telegram.client';
import { telegramManager } from '../src/modules/telegram/telegram.manager';
import { MAX_ATTEMPTS, processOutboxOnce } from '../src/modules/telegram/telegram.outbox';
import { parentTelegramManager } from '../src/modules/telegram/telegram.parent-manager';
import {
  enqueueParentMessages,
  parentTelegramNotify,
  processParentOutboxOnce,
} from '../src/modules/telegram/telegram.parent-outbox';
import {
  parentSendAfter,
  quietAwareSendAfter,
} from '../src/modules/telegram/telegram.parent-quiet';
import { makeSchool, useTestDb } from './helpers';
import { makeParent } from './helpers/parents';
import { startParentBot } from './helpers/parent-telegram';
import { FakeTelegram, PARENT_TOKEN, uninstallTelegram } from './helpers/telegram';

useTestDb();

let fake: FakeTelegram;
let pid: string;
let pid2: string;

const link = (id: string, chatId: number) =>
  Parent.updateOne(
    { _id: id },
    { 'telegram.chatId': chatId, 'telegram.linkedAt': new Date(), phoneVerifiedAt: new Date() },
  );

beforeEach(async () => {
  await telegramManager.reload();
  fake = await startParentBot();
  pid = (await makeParent({ phone: '+998901234567', password: null })).id;
  pid2 = (await makeParent({ phone: '+998931112233', password: null })).id;
  await link(pid, 111);
  await link(pid2, 222);
});
afterAll(uninstallTelegram);

describe('enqueue', () => {
  it('ulangan ota-onaga yoziladi; ulanmagan, nofaol va bot ishlamasa jim o‘tkazib yuboriladi', async () => {
    expect(await parentTelegramNotify.enqueue({ parentId: pid, text: 'salom', kind: 't' })).toBe(1);
    const row = await ParentTelegramOutbox.findOne();
    expect(row).toMatchObject({ chatId: 111, status: 'pending', priority: 0, parseMode: null });

    await Parent.updateOne({ _id: pid2 }, { 'telegram.chatId': null });
    expect(await parentTelegramNotify.enqueue({ parentId: pid2, text: 'x', kind: 't' })).toBe(0);
    await Parent.updateOne({ _id: pid }, { isActive: false });
    expect(await parentTelegramNotify.enqueue({ parentId: pid, text: 'x', kind: 't' })).toBe(0);
    expect(await ParentTelegramOutbox.countDocuments()).toBe(1);

    await parentTelegramManager.stop();
    await Parent.updateOne({ _id: pid }, { isActive: true });
    expect(await parentTelegramNotify.enqueue({ parentId: pid, text: 'y', kind: 't' })).toBe(0);
    expect(await ParentTelegramOutbox.countDocuments()).toBe(1);
  });

  it('dedupeKey takroriy yozuvni to‘sadi; uzun matn bo‘laklanadi (dedupe#i)', async () => {
    const item = { parentId: pid, text: 'abs', kind: 'att', dedupeKey: 'pabs:1' };
    expect(await enqueueParentMessages([item])).toBe(1);
    expect(await enqueueParentMessages([item])).toBe(0);
    // partiya ichida bittasi takror bo'lsa, qolganlari yoziladi
    expect(await enqueueParentMessages([item, { ...item, dedupeKey: 'pabs:2' }])).toBe(1);
    expect(await ParentTelegramOutbox.countDocuments()).toBe(2);

    const long = `${'a'.repeat(3000)}\n${'b'.repeat(3000)}`;
    await enqueueParentMessages([{ parentId: pid, text: long, kind: 'x', dedupeKey: 'long' }]);
    const keys = (await ParentTelegramOutbox.find({ kind: 'x' })).map((r) => r.dedupeKey).sort();
    expect(keys).toEqual(['long#1', 'long#2']);
  });

  it('mavjud xodim navbatiga tegmaydi', async () => {
    await parentTelegramNotify.enqueue({ parentId: pid, text: 'salom', kind: 't' });
    expect(await TelegramOutbox.countDocuments()).toBe(0);
  });
});

describe('worker', () => {
  const row = (extra: Record<string, unknown> = {}) =>
    ParentTelegramOutbox.create({
      parentId: pid,
      chatId: 111,
      text: 'xabar',
      kind: 't',
      ...extra,
    });

  it('yuboradi (ota-onalar boti klienti orqali) va sent belgilaydi', async () => {
    await row({ parseMode: 'HTML' });
    const r = await processParentOutboxOnce();
    expect(r.sent).toBe(1);
    expect(fake.sent).toEqual([
      { token: PARENT_TOKEN, chatId: 111, text: 'xabar', opts: { parseMode: 'HTML' } },
    ]);
    const m = await ParentTelegramOutbox.findOne();
    expect(m).toMatchObject({ status: 'sent', attempts: 1 });
    expect(m?.cleanupAt).toBeInstanceOf(Date);
  });

  it('sendAfter kelmagan xabar yuborilmaydi; priority yuqori oldin ketadi', async () => {
    await row({ text: 'kelajak', sendAfter: new Date(Date.now() + 3_600_000) });
    await row({ text: 'past', priority: 0 });
    await row({ text: 'yuqori', priority: 5, chatId: 111 });
    await processParentOutboxOnce();
    expect(fake.sent.map((s) => s.text)).toEqual(['yuqori', 'past']);
  });

  it('xodim worker‘i ota-onalar xabariga tegmaydi, aksincha ham', async () => {
    await row();
    expect((await processOutboxOnce()).sent).toBe(0); // xodim boti ishlamayapti va navbat boshqa
    expect(await ParentTelegramOutbox.countDocuments({ status: 'pending' })).toBe(1);
  });

  it('bot ishlamasa hech narsa qilmaydi', async () => {
    await row();
    await parentTelegramManager.stop();
    expect(await processParentOutboxOnce()).toMatchObject({ sent: 0, failed: 0 });
    expect((await ParentTelegramOutbox.findOne())?.status).toBe('pending');
  });

  it('403: xabar failed, Parent chati uziladi, shu ota-onaning qolgan xabarlari bekor; boshqa ota-ona tegilmaydi', async () => {
    await row({ text: 'a' });
    await row({ text: 'b' });
    await ParentTelegramOutbox.create({ parentId: pid2, chatId: 222, text: 'c', kind: 't' });
    fake.sendErrors.push(new TelegramApiError('Forbidden: bot was blocked', { code: 403 }));
    const r = await processParentOutboxOnce();
    expect(r.failed).toBeGreaterThanOrEqual(1);
    const p = await Parent.findById(pid).select('+telegram.chatId');
    expect(p?.telegram.chatId ?? null).toBeNull();
    expect(p?.phoneVerifiedAt).toBeTruthy();
    const mine = await ParentTelegramOutbox.find({ parentId: pid });
    expect(mine.every((m) => m.status === 'failed')).toBe(true);
    expect(mine.map((m) => m.lastError).sort()).toEqual(['bot_blocked', 'unlinked']);
    // boshqa ota-onaga xabar ketdi
    expect(fake.sent.map((s) => s.chatId)).toEqual([222]);
    expect(await AuditLog.countDocuments({ action: 'parent.telegram_unlink' })).toBe(1);
  });

  it('429: partiya to‘xtaydi, retry_after dan keyin qayta uriladi, urinish hisoblanmaydi', async () => {
    await row();
    await row({ text: 'ikkinchi' });
    fake.sendErrors.push(new TelegramApiError('Too Many Requests', { code: 429, retryAfter: 7 }));
    const now = new Date();
    const r = await processParentOutboxOnce(now);
    expect(r.rateLimited).toBe(true);
    expect(fake.sent).toHaveLength(0);
    const first = await ParentTelegramOutbox.findOne({ text: 'xabar' });
    expect(first?.attempts).toBe(0);
    expect(first?.lastError).toBe('rate_limited');
    expect(first!.sendAfter.getTime()).toBe(now.getTime() + 7000);
    const later = await processParentOutboxOnce(new Date(now.getTime() + 8000));
    expect(later.sent).toBe(2);
  });

  it('4xx darhol failed; 5xx eksponensial backoff va MAX_ATTEMPTS dan keyin failed', async () => {
    await row({ text: 'perm' });
    fake.sendErrors.push(new TelegramApiError('Bad Request: chat not found', { code: 400 }));
    await processParentOutboxOnce();
    expect(await ParentTelegramOutbox.findOne({ text: 'perm' })).toMatchObject({
      status: 'failed',
      attempts: 1,
    });
    // chat ulangan bo'lib qoladi (400 uzmaydi)
    expect((await Parent.findById(pid).select('+telegram.chatId'))?.telegram.chatId).toBe(111);

    await row({ text: 'retry' });
    let now = new Date();
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      fake.sendErrors.push(new TelegramApiError('boom', { code: 500 }));
      await processParentOutboxOnce(now);
      const m = await ParentTelegramOutbox.findOne({ text: 'retry' });
      if (i < MAX_ATTEMPTS) {
        expect(m).toMatchObject({ status: 'pending', attempts: i });
        expect(m!.sendAfter.getTime()).toBeGreaterThan(now.getTime());
        now = new Date(m!.sendAfter.getTime() + 1);
      } else {
        expect(m).toMatchObject({ status: 'failed', attempts: MAX_ATTEMPTS });
      }
    }
  });

  it('uzilgan yoki nofaol ota-onaga yuborilmaydi (unlinked)', async () => {
    await row();
    await Parent.updateOne({ _id: pid }, { 'telegram.chatId': 999 });
    const r = await processParentOutboxOnce();
    expect(r).toMatchObject({ sent: 0, failed: 1 });
    expect(fake.sent).toHaveLength(0);
    expect((await ParentTelegramOutbox.findOne())?.lastError).toBe('unlinked');
  });
});

describe('tungi soat / ish kuni yordamchisi (quietAwareSendAfter)', () => {
  const WORK = [1, 2, 3, 4, 5];
  const at = (iso: string) => new Date(iso);
  // 2026-11-18 = chorshanba. Toshkent = UTC+5
  it('ish kuni 07:00-21:00 — darhol', () => {
    const t = at('2026-11-18T07:00:00Z'); // 12:00
    expect(quietAwareSendAfter(t, WORK)).toBe(t);
    const edgeStart = at('2026-11-18T02:00:00Z'); // 07:00 aniq
    expect(quietAwareSendAfter(edgeStart, WORK)).toBe(edgeStart);
    const edgeEnd = at('2026-11-18T15:59:00Z'); // 20:59
    expect(quietAwareSendAfter(edgeEnd, WORK)).toBe(edgeEnd);
  });

  it('ertalab 07:00 gacha — shu kuni 07:00', () => {
    expect(quietAwareSendAfter(at('2026-11-18T01:59:00Z'), WORK).toISOString()).toBe(
      '2026-11-18T02:00:00.000Z',
    );
    // UTC sanasi boshqa, Toshkent sanasi boshqa: 01:00 Toshkent (payshanba)
    expect(quietAwareSendAfter(at('2026-11-18T20:00:00Z'), WORK).toISOString()).toBe(
      '2026-11-19T02:00:00.000Z',
    );
  });

  it('21:00 dan keyin — keyingi ish kuni 07:00', () => {
    expect(quietAwareSendAfter(at('2026-11-18T16:00:00Z'), WORK).toISOString()).toBe(
      '2026-11-19T02:00:00.000Z',
    );
    expect(quietAwareSendAfter(at('2026-11-18T18:30:00Z'), WORK).toISOString()).toBe(
      '2026-11-19T02:00:00.000Z',
    );
    // juma kechasi -> dushanba
    expect(quietAwareSendAfter(at('2026-11-20T17:00:00Z'), WORK).toISOString()).toBe(
      '2026-11-23T02:00:00.000Z',
    );
  });

  it('dam olish kuni (kunduzi ham, ertalab ham) — keyingi ish kuni 07:00', () => {
    expect(quietAwareSendAfter(at('2026-11-21T07:00:00Z'), WORK).toISOString()).toBe(
      '2026-11-23T02:00:00.000Z',
    ); // shanba 12:00
    expect(quietAwareSendAfter(at('2026-11-21T23:30:00Z'), WORK).toISOString()).toBe(
      '2026-11-23T02:00:00.000Z',
    ); // yakshanba 04:30
    expect(quietAwareSendAfter(at('2026-11-22T07:00:00Z'), WORK).toISOString()).toBe(
      '2026-11-23T02:00:00.000Z',
    );
  });

  it('shanba ish kuni bo‘lsa: juma kechasi -> shanba 07:00; bo‘sh ro‘yxat = har kuni ish kuni', () => {
    expect(quietAwareSendAfter(at('2026-11-20T17:00:00Z'), [1, 2, 3, 4, 5, 6]).toISOString()).toBe(
      '2026-11-21T02:00:00.000Z',
    );
    const t = at('2026-11-21T07:00:00Z');
    expect(quietAwareSendAfter(t, [])).toBe(t);
    expect(quietAwareSendAfter(at('2026-11-21T17:00:00Z'), []).toISOString()).toBe(
      '2026-11-22T02:00:00.000Z',
    );
  });

  it('parentSendAfter: maktab sozlamasidan (telegram.workdays, bo‘lmasa attendance.workingWeekdays)', async () => {
    const school = await makeSchool('s1');
    const fri = at('2026-11-20T17:00:00Z'); // juma 22:00
    // standart ish kunlari (attendance): dushanba-shanba yoki shunga o'xshash — natija workdays ga bog'liq
    const dflt = await parentSendAfter(school.id, fri);
    expect(dflt.getTime()).toBeGreaterThan(fri.getTime());
    await Setting.create({
      scope: 'school',
      schoolId: school.id,
      key: 'telegram',
      value: { workdays: [1, 2, 3, 4, 5] },
    });
    expect((await parentSendAfter(school.id, fri)).toISOString()).toBe('2026-11-23T02:00:00.000Z');
    await Setting.updateOne(
      { scope: 'school', schoolId: school.id, key: 'telegram' },
      { 'value.workdays': [1, 2, 3, 4, 5, 6] },
    );
    expect((await parentSendAfter(school.id, fri)).toISOString()).toBe('2026-11-21T02:00:00.000Z');
  });
});
