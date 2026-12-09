import { randomUUID } from 'crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Contract } from '../src/models/Contract';
import { FinanceReminderLog } from '../src/models/FinanceReminderLog';
import { LedgerEntry } from '../src/models/LedgerEntry';
import { Parent } from '../src/models/Parent';
import { ParentLink } from '../src/models/ParentLink';
import { ParentTelegramOutbox } from '../src/models/ParentTelegramOutbox';
import { School } from '../src/models/School';
import { Setting } from '../src/models/Setting';
import {
  financeEventsIdle,
  reminderKindFor,
} from '../src/modules/parent-notify/parent-notify.finance';
import { telegramManager } from '../src/modules/telegram/telegram.manager';
import { parentTelegramManager } from '../src/modules/telegram/telegram.parent-manager';
import { processParentOutboxOnce } from '../src/modules/telegram/telegram.parent-outbox';
import { clock } from '../src/utils/clock';
import { app, bearer } from './helpers';
import {
  assertFinanceInvariants,
  at,
  financeWorld,
  payBody,
  setFinance,
  superToken,
  useFinanceDb,
} from './helpers/finance';
import {
  D,
  flushOutbox,
  runReminders,
  setupFinanceNotify,
  tgParent,
  type FinanceNotifyCtx,
} from './helpers/finance-notify';
import { startParentBot } from './helpers/parent-telegram';
import { enableParents, linkParent } from './helpers/parents';
import { FakeTelegram, uninstallTelegram } from './helpers/telegram';

useFinanceDb();

let fake: FakeTelegram;
beforeEach(async () => {
  await telegramManager.reload();
  fake = await startParentBot();
});
afterEach(async () => {
  await financeEventsIdle();
  clock.reset();
  await assertFinanceInvariants();
});
afterAll(uninstallTelegram);

type Ctx = FinanceNotifyCtx;
const setup = setupFinanceNotify;
const run = runReminders;
const rows = (prefix: string) =>
  ParentTelegramOutbox.find({ dedupeKey: { $regex: `^${prefix}` } }).sort({ _id: 1 });
const logs = (prefix?: string) =>
  FinanceReminderLog.countDocuments(prefix ? { key: { $regex: `^${prefix}` } } : {});
const texts = () => fake.sent.map((s) => s.text);
const toChat = (chatId: number) => fake.sent.filter((s) => s.chatId === chatId).map((s) => s.text);

describe('reminderKindFor (sof)', () => {
  const r = { beforeDays: 3, afterDue: true };
  it('before: muddatdan 3..1 kun oldin; muddat kuni emas; over: 1..7 kun keyin', () => {
    const due = '2026-12-10';
    expect(reminderKindFor('2026-12-06', due, r)).toBeNull();
    expect(reminderKindFor('2026-12-07', due, r)).toBe('before');
    expect(reminderKindFor('2026-12-09', due, r)).toBe('before');
    expect(reminderKindFor('2026-12-10', due, r)).toBeNull();
    expect(reminderKindFor('2026-12-11', due, r)).toBe('over');
    expect(reminderKindFor('2026-12-17', due, r)).toBe('over');
    expect(reminderKindFor('2026-12-18', due, r)).toBeNull();
    expect(reminderKindFor('2026-12-11', due, { ...r, afterDue: false })).toBeNull();
    expect(reminderKindFor('2026-12-08', due, { beforeDays: 1, afterDue: true })).toBeNull();
  });
});

describe('before / over oynalari', () => {
  it('oyna tashqarisida yo‘q; before bir marta; over bir marta; oyna o‘tgach yo‘q', async () => {
    const x: Ctx = await setup();
    expect((await run(D('06'))).messages).toBe(0); // due-4
    expect(await logs()).toBe(0);
    expect((await run(D('07'))).messages).toBe(1); // due-3
    const t = toChat(1001);
    expect(t).toHaveLength(1);
    expect(t[0]).toContain('dekabr');
    expect(t[0]).toContain('1 000 000');
    expect(t[0]).toContain('10.12.2026');
    expect(t[0]).toContain('Talaba a 1');
    expect(toChat(1002)).toHaveLength(0); // p2 to'lovchi emas
    expect((await run(D('08'))).messages).toBe(0); // dedupe
    expect((await run(D('09'))).messages).toBe(0);
    expect((await run(D('10'))).messages).toBe(0); // muddat kuni
    expect((await run(D('11'))).messages).toBe(1); // over
    expect(toChat(1001)[1]).toContain('o‘tdi');
    expect((await run(D('12'))).messages).toBe(0); // over bir marta
    expect((await run(D('18'))).messages).toBe(0);
    expect(await logs('fr:before')).toBe(1);
    expect(await logs('fr:over')).toBe(1);
    expect(x.c.id).toBeTruthy();
  });

  it('afterDue=false: over yo‘q; beforeDays=1: faqat muddatdan 1 kun oldin', async () => {
    await setup({ finance: { reminders: { afterDue: false, beforeDays: 1 } } });
    expect((await run(D('08'))).messages).toBe(0);
    expect((await run(D('09'))).messages).toBe(1);
    expect((await run(D('11'))).messages).toBe(0);
    expect(await rows('fr:over')).toHaveLength(0);
  });

  it('qisman to‘lov: summa shu oy qolig‘i', async () => {
    const x = await setup();
    await x.pay(400_000);
    expect((await run(D('08'))).messages).toBe(1);
    const t = toChat(1001).find((s) => s.includes('To‘lanishi kerak'));
    expect(t).toContain('600 000');
  });

  it('avans oyni qoplasa yo‘q va log ham yo‘q', async () => {
    const x = await setup();
    await x.pay(1_000_000);
    expect((await run(D('08'))).messages).toBe(0);
    expect(await logs('fr:before')).toBe(0);
    expect(await rows('fr:before')).toHaveLength(0);
  });

  it('recalcPendingAt bor yoki shartnoma faol emas: yo‘q', async () => {
    const x = await setup();
    await Contract.updateOne({ _id: x.c.id }, { recalcPendingAt: new Date() });
    expect((await run(D('08'))).messages).toBe(0);
    expect(await logs()).toBe(0);
    await Contract.updateOne({ _id: x.c.id }, { recalcPendingAt: null, status: 'terminated' });
    expect((await run(D('08'))).messages).toBe(0);
    expect(await logs()).toBe(0);
    await Contract.updateOne({ _id: x.c.id }, { status: 'active' });
    expect((await run(D('08'))).messages).toBe(1);
  });

  it('boshlang‘ich qarz bor: oy qolig‘i xabarda, umumiy qarz alohida qatorda', async () => {
    const x = await setup();
    const o = await x.api.post(`/students/${x.s1.id}/opening-balance`, {
      kind: 'debt',
      amount: 500_000,
      idempotencyKey: randomUUID(),
    });
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    // boshlang'ich qoldiq (opening) xabar tug'dirmaydi
    await financeEventsIdle();
    await processParentOutboxOnce(new Date(clock.now().getTime() + 1000));
    expect(texts()).toHaveLength(0);
    expect((await run(D('08'))).messages).toBe(1);
    const t = toChat(1001).find((m) => m.includes('To‘lanishi kerak')) as string;
    expect(t).toContain('1 000 000');
    expect(t).toContain('Umumiy qarz: 1 500 000');
  });

  it('bir xil xabar ikki marta yurgizilganda 1 ta (log + outbox dedupe)', async () => {
    await setup();
    await run(D('08'));
    await run(D('08'));
    expect(texts()).toHaveLength(1);
    expect(await ParentTelegramOutbox.countDocuments({ dedupeKey: /^fr:before/ })).toBe(1);
    expect(await logs('fr:before')).toBe(1);
    // log o'chirilsa ham outbox kaliti takror yubormaydi
    await FinanceReminderLog.deleteMany({});
    await run(D('08'));
    expect(texts()).toHaveLength(1);
  });
});

describe('vaqt: sendTime, tungi, dam olish, bot o‘chiq', () => {
  it('sendTime dan oldin va CATCHUP oynasidan keyin yo‘q; oynada bor', async () => {
    await setup();
    expect((await run(D('08', '04:00'))).messages).toBe(0); // 09:00
    expect((await run(D('08', '05:45'))).messages).toBe(0); // 10:45 (>30 daqiqa)
    expect(await logs()).toBe(0);
    expect((await run(D('08', '05:20'))).messages).toBe(1); // 10:20
  });

  it('tungi sendTime va dam olish kuni: o‘sha kuni yo‘q, keyingi ish kuni yetib oladi', async () => {
    const x = await setup({ finance: { reminders: { sendTime: '23:00' } } });
    expect((await run(D('08', '18:00'))).messages).toBe(0); // 23:00 tungi
    // dam olish kuni: over oynasi (12-11..12-17), yakshanba 12-13 (Toshkent 10:00)
    await setFinance(x.w.school.id, { reminders: { sendTime: '10:00' } });
    expect((await run(D('13'))).messages).toBe(0);
    expect(await logs()).toBe(0);
    expect((await run(D('14'))).messages).toBe(1); // dushanba, due+4
  });

  it('bot o‘chiq: log yozilmaydi; bot yoqilgach yetib oladi', async () => {
    await setup();
    await parentTelegramManager.stop();
    expect((await run(D('08'))).messages).toBe(0);
    expect(await logs()).toBe(0);
    expect(await ParentTelegramOutbox.countDocuments()).toBe(0);
    await parentTelegramManager.reload();
    expect((await run(D('09'))).messages).toBe(1); // oyna davom etmoqda
    expect(await logs('fr:before')).toBe(1);
  });
});

describe('gate: har biri o‘chiq bo‘lsa 0', () => {
  const cases: [string, (x: Ctx) => Promise<unknown>][] = [
    ['finance.enabled=false', (x) => setFinance(x.w.school.id, {}, false)],
    [
      'reminders.enabled=false',
      (x) => setFinance(x.w.school.id, { reminders: { enabled: false } }),
    ],
    [
      'parents.enabled=false',
      (x) =>
        Setting.updateOne(
          { scope: 'school', schoolId: x.w.school.id, key: 'parents' },
          { value: { enabled: false, showFinance: true } },
        ),
    ],
    [
      'parents.showFinance=false',
      (x) =>
        Setting.updateOne(
          { scope: 'school', schoolId: x.w.school.id, key: 'parents' },
          { value: { enabled: true, showFinance: false } },
        ),
    ],
    ['maktab faol emas', (x) => School.updateOne({ _id: x.w.school.id }, { isActive: false })],
    [
      'maktab o‘chirilmoqda (deletingAt)',
      (x) => School.updateOne({ _id: x.w.school.id }, { deletingAt: new Date() }),
    ],
    ['barcha havolalar bloklangan', () => ParentLink.updateMany({}, { status: 'blocked' })],
  ];
  for (const [name, mutate] of cases) {
    it(name, async () => {
      const x = await setup();
      await mutate(x);
      const s = await run(D('08'));
      expect(s.messages, name).toBe(0);
      expect(texts()).toHaveLength(0);
      expect(await ParentTelegramOutbox.countDocuments()).toBe(0);
    });
  }
});

describe('qabul qiluvchilar tartibi va prefs', () => {
  it('payerLinkId -> isPayer -> hammasi', async () => {
    const x = await setup();
    const p3 = await tgParent('+998901000003', 1003);
    const l3 = await linkParent(p3.id, x.s1, { isPayer: true });
    // 1) payerLinkId = l2 (isPayer emas): faqat p2
    await Contract.updateOne({ _id: x.c.id }, { payerLinkId: x.l2.id });
    await run(D('08'));
    expect([toChat(1001).length, toChat(1002).length, toChat(1003).length]).toEqual([0, 1, 0]);
    // 2) payerLinkId yo'q: isPayer havolalar (p1, p3)
    await Contract.updateOne({ _id: x.c.id }, { payerLinkId: null });
    await FinanceReminderLog.deleteMany({});
    await ParentTelegramOutbox.deleteMany({});
    fake.sent.length = 0;
    await run(D('08'));
    expect([toChat(1001).length, toChat(1002).length, toChat(1003).length]).toEqual([1, 0, 1]);
    // 3) hech kim isPayer emas: hamma faol havolalar; bloklangan emas
    await ParentLink.updateMany({}, { isPayer: false });
    await ParentLink.updateOne({ _id: l3.id }, { status: 'blocked' });
    await FinanceReminderLog.deleteMany({});
    await ParentTelegramOutbox.deleteMany({});
    fake.sent.length = 0;
    await run(D('08'));
    expect([toChat(1001).length, toChat(1002).length, toChat(1003).length]).toEqual([1, 1, 0]);
    // 4) payerLinkId bloklangan havola: u o'tkaziladi (isPayer yo'q -> hamma faol)
    await Contract.updateOne({ _id: x.c.id }, { payerLinkId: l3.id });
    await FinanceReminderLog.deleteMany({});
    await ParentTelegramOutbox.deleteMany({});
    fake.sent.length = 0;
    await run(D('08'));
    expect([toChat(1001).length, toChat(1002).length, toChat(1003).length]).toEqual([1, 1, 0]);
  });

  it('Parent.notifyPrefs.finance=false va ParentLink.notify.finance=false before/over ni to‘xtatadi', async () => {
    const x = await setup();
    await Parent.updateOne({ _id: x.p1.id }, { 'notifyPrefs.finance': false });
    expect((await run(D('08'))).messages).toBe(0);
    expect(texts()).toHaveLength(0);
    await FinanceReminderLog.deleteMany({});
    await Parent.updateOne({ _id: x.p1.id }, { 'notifyPrefs.finance': true });
    await ParentLink.updateOne({ _id: x.l1.id }, { 'notify.finance': false });
    expect((await run(D('08'))).messages).toBe(0);
    await FinanceReminderLog.deleteMany({});
    await ParentLink.updateOne({ _id: x.l1.id }, { 'notify.finance': true });
    expect((await run(D('08'))).messages).toBe(1);
  });

  it('eski hujjat (finance maydoni yo‘q) = yoqilgan', async () => {
    const x = await setup();
    await Parent.collection.updateOne({ _id: x.p1._id }, { $unset: { 'notifyPrefs.finance': '' } });
    await ParentLink.collection.updateOne({ _id: x.l1._id }, { $unset: { 'notify.finance': '' } });
    expect((await run(D('08'))).messages).toBe(1);
  });

  it('prefs finance paid xabarini to‘xtatmaydi', async () => {
    const x = await setup();
    await Parent.updateOne({ _id: x.p1.id }, { 'notifyPrefs.finance': false });
    await ParentLink.updateOne({ _id: x.l1.id }, { 'notify.finance': false });
    await x.pay(300_000);
    await processParentOutboxOnce(new Date(clock.now().getTime() + 1000));
    expect(toChat(1001)).toHaveLength(1);
    expect(toChat(1001)[0]).toContain('300 000');
  });
});

describe('kassa hodisalari: paid / refund / reversed', () => {
  const flush = flushOutbox;

  it('paid: to‘lovchiga, ichki ma‘lumotsiz; idempotent takror = 1 xabar', async () => {
    const x = await setup();
    const key = randomUUID();
    const body = payBody(x.s1.id, 400_000, { idempotencyKey: key, note: 'maxfiy-izoh-123' });
    const r1 = await x.api.post('/payments', body);
    expect(r1.status).toBe(201);
    const r2 = await x.api.post('/payments', body);
    expect(r2.status).toBe(200);
    await financeEventsIdle();
    await flush();
    expect(texts()).toHaveLength(1);
    const t = texts()[0] as string;
    expect(t).toContain('400 000');
    expect(t).toContain(r1.body.data.receiptNo);
    expect(t).not.toContain('maxfiy-izoh-123');
    expect(t).not.toContain('fadmin_a');
    expect(toChat(1002)).toHaveLength(0);
    expect(await logs('fr:paid')).toBe(1);
    expect(await ParentTelegramOutbox.countDocuments({ dedupeKey: /^fr:paid/ })).toBe(1);
  });

  it('paymentNotify=false yoki finance/parents/showFinance o‘chiq: paid yo‘q; reminders.enabled=false paid ni to‘xtatmaydi', async () => {
    const a = await setup({ finance: { reminders: { paymentNotify: false } } });
    await a.pay(100_000);
    await flush();
    expect(texts()).toHaveLength(0);
    expect(await logs()).toBe(0);
    await setFinance(a.w.school.id, { reminders: { paymentNotify: true, enabled: false } });
    await a.pay(110_000);
    await flush();
    expect(texts()).toHaveLength(1);
    await Setting.updateOne(
      { scope: 'school', schoolId: a.w.school.id, key: 'parents' },
      { value: { enabled: true, showFinance: false } },
    );
    await a.pay(120_000);
    await flush();
    expect(texts()).toHaveLength(1);
  });

  it('tungi to‘lov: xabar ertalabga suriladi; shu to‘lov storno qilinsa pending bekor, ota-onaga hech narsa', async () => {
    const x = await setup();
    at(D('08', '17:30')); // 22:30 Toshkent
    const p = await x.pay(200_000);
    const [row] = await rows('fr:paid');
    expect(row!.status).toBe('pending');
    expect(row!.sendAfter.toISOString()).toBe('2026-12-09T02:00:00.000Z'); // 07:00 Toshkent
    await flush();
    expect(texts()).toHaveLength(0);
    const rev = await x.api.post(`/entries/${p.id}/reverse`, { reason: 'xato kiritildi' });
    expect(rev.status).toBe(200);
    await financeEventsIdle();
    const after = await rows('fr:paid');
    expect(after[0]!.status).toBe('failed');
    expect(after[0]!.lastError).toBe('reversed');
    at(D('09', '03:00'));
    await flush();
    expect(texts()).toHaveLength(0);
    expect(await rows('fr:rev')).toHaveLength(0);
  });

  it('ketgan to‘lov storno qilinsa: faqat unga xabar ketgan ota-onaga reversed xabari; sabab chiqmaydi', async () => {
    const x = await setup();
    const p = await x.pay(250_000);
    await flush();
    expect(texts()).toHaveLength(1);
    const rev = await x.api.post(`/entries/${p.id}/reverse`, { reason: 'maxfiy-sabab-777' });
    expect(rev.status).toBe(200);
    await financeEventsIdle();
    await flush();
    expect(texts()).toHaveLength(2);
    const t = texts()[1] as string;
    expect(t).toContain('bekor qilindi');
    expect(t).toContain('250 000');
    expect(t).not.toContain('maxfiy-sabab-777');
    expect(await logs('fr:rev')).toBe(1);
    expect(toChat(1002)).toHaveLength(0);
  });

  it('storno: asl xabar umuman yo‘q bo‘lsa (ota-ona o‘chirgan gate) reversed ham yo‘q', async () => {
    const x = await setup({ finance: { reminders: { paymentNotify: false } } });
    const p = await x.pay(250_000);
    await setFinance(x.w.school.id, { reminders: { paymentNotify: true } });
    await x.api.post(`/entries/${p.id}/reverse`, { reason: 'xato kiritildi' });
    await financeEventsIdle();
    await flush();
    expect(texts()).toHaveLength(0);
  });

  it('refund: avans qaytarilganda xabar; kassir/sabab yo‘q', async () => {
    const x = await setup();
    await x.pay(1_500_000); // 500 000 avans
    await flush();
    fake.sent.length = 0;
    const r = await x.api.post('/refunds', {
      studentId: x.s1.id,
      amount: 200_000,
      method: 'cash',
      reason: 'maxfiy-qaytarish-sababi',
      idempotencyKey: randomUUID(),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    await financeEventsIdle();
    await flush();
    expect(texts()).toHaveLength(1);
    const t = texts()[0] as string;
    expect(t).toContain('qaytarildi');
    expect(t).toContain('200 000');
    expect(t).not.toContain('maxfiy-qaytarish-sababi');
    // qaytarish stornosi: xabar ketgan -> reversed (refund turi)
    const entry = await LedgerEntry.findOne({ type: 'refund' });
    const rev = await x.api.post(`/entries/${entry!.id}/reverse`, { reason: 'xato qaytarish' });
    expect(rev.status).toBe(200);
    await financeEventsIdle();
    await flush();
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toContain('qaytarish bekor qilindi');
  });

  it('boshqa maktab ota-onasi A maktab to‘lovidan xabar olmaydi', async () => {
    const x = await setup();
    // boshqa maktab ota-onasi (A maktab to'lovidan xabar olmaydi)
    const wb = await financeWorld('b');
    await enableParents(wb.school.id, { showFinance: true });
    const pb = await tgParent('+998901000009', 1009);
    await linkParent(pb.id, wb.students[0]!, { isPayer: true });
    await x.pay(100_000);
    await flush();
    expect(toChat(1009)).toHaveLength(0);
    expect(toChat(1001)).toHaveLength(1);
  });
});

describe('finance sozlamasi (reminders, contractFields, contract)', () => {
  const put = (token: string, schoolId: string, values: object) =>
    request(app)
      .put('/api/v1/settings/finance')
      .set(bearer(token))
      .send({ scope: 'school', schoolId, values });

  it('standartlar, qisman to‘ldirish, validatsiya; maktab admini yoza olmaydi', async () => {
    const w = await financeWorld('a', { enabled: false });
    const root = await superToken();
    const get = await request(app).get('/api/v1/settings/finance').set(bearer(w.tokens.admin));
    expect(get.body.data.effective).toMatchObject({
      reminders: {
        enabled: true,
        beforeDays: 3,
        afterDue: true,
        paymentNotify: true,
        sendTime: '10:00',
      },
      contractFields: { pinfl: false, passport: false },
      contract: { termsText: '', bankName: '', account: '', mfo: '', directorName: '', tin: '' },
    });
    expect((await put(w.tokens.admin, w.school.id, { reminders: { beforeDays: 2 } })).status).toBe(
      403,
    );
    const ok = await put(root, w.school.id, {
      reminders: { beforeDays: 5 },
      contract: { bankName: 'Bank' },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const eff = (
      await request(app)
        .get('/api/v1/settings/finance')
        .set(bearer(root))
        .set('X-School-Id', w.school.id)
    ).body.data.effective;
    expect(eff.reminders).toMatchObject({ beforeDays: 5, sendTime: '10:00', enabled: true });
    expect(eff.contract).toMatchObject({ bankName: 'Bank', account: '' });
    for (const bad of [
      { reminders: { beforeDays: 0 } },
      { reminders: { beforeDays: 11 } },
      { reminders: { beforeDays: 1.5 } },
      { reminders: { sendTime: '25:00' } },
      { reminders: { sendTime: '9:00' } },
      { contract: { termsText: 'x'.repeat(8001) } },
      { contractFields: { pinfl: 'ha' } },
    ])
      expect((await put(root, w.school.id, bad)).status, JSON.stringify(bad)).toBe(400);
    expect(
      (await put(root, w.school.id, { contract: { termsText: 'x'.repeat(8000) } })).status,
    ).toBe(200);
  });
});
