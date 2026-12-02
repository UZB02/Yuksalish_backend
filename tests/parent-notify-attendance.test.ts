import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Parent } from '../src/models/Parent';
import { ParentNotifyJob } from '../src/models/ParentNotifyJob';
import { ParentTelegramOutbox } from '../src/models/ParentTelegramOutbox';
import { TelegramOutbox } from '../src/models/TelegramOutbox';
import { clock } from '../src/utils/clock';
import { useTestDb } from './helpers';
import { at, DAY, notifyWorld, setNow, T0 } from './helpers/parent-notify';
import { startParentBot } from './helpers/parent-telegram';
import { FakeTelegram, uninstallTelegram } from './helpers/telegram';
import { telegramManager } from '../src/modules/telegram/telegram.manager';
import { processParentNotifyOnce, MAX_MESSAGES_PER_STUDENT_DAY } from '../src/modules/parent-notify/parent-notify.worker';
import { Setting } from '../src/models/Setting';
import { parentTelegramManager } from '../src/modules/telegram/telegram.parent-manager';

useTestDb();

let fake: FakeTelegram;
beforeEach(async () => {
  setNow();
  await telegramManager.reload();
  fake = await startParentBot();
});
afterEach(() => clock.reset());
afterAll(uninstallTelegram);

const sentTexts = () => fake.sent.map((s) => s.text);

describe('rejimlar', () => {
  it('immediate: hozir yoziladi va yuboriladi (kunlik rejim: maktabga kelmadi)', async () => {
    const w = await notifyWorld({ mode: 'immediate' });
    await w.set(w.student, 'absent_unexcused');
    const job = await ParentNotifyJob.findOne();
    expect(job).toMatchObject({ status: 'pending', lessonNo: 0, date: DAY });
    expect(job?.dueAt.getTime()).toBe(at(T0).getTime());
    await w.flush();
    expect(sentTexts()).toEqual(['Karimov Aziz (5-A) bugun maktabga kelmadi.']);
    expect(fake.sent[0]?.opts?.parseMode).toBe('HTML');
    const row = await ParentTelegramOutbox.findOne();
    expect(row).toMatchObject({ priority: 10, kind: 'attendance' });
    expect(row?.dedupeKey).toBe(`pabs:${w.student.id}:${DAY}:0:absent_unexcused:${w.parent.id}`);
    expect(await ParentNotifyJob.findOne()).toMatchObject({
      status: 'done',
      notifiedCategory: 'absent_unexcused',
    });
    expect(await TelegramOutbox.countDocuments()).toBe(0);
  });

  it('delayed: dueAt = hozir + delayMinutes; muddatdan oldin ketmaydi', async () => {
    const w = await notifyWorld({ mode: 'delayed', delayMinutes: 20 });
    await w.set(w.student, 'absent_unexcused');
    const job = await ParentNotifyJob.findOne();
    expect(job?.dueAt.getTime()).toBe(at(T0).getTime() + 20 * 60_000);
    await w.flush();
    expect(fake.sent).toHaveLength(0);
    expect((await ParentNotifyJob.findOne())?.status).toBe('pending');
    await w.flush('2026-11-18T07:21:00Z');
    expect(fake.sent).toHaveLength(1);
  });

  it('end_of_day: standart 15:00 (10:00Z), sozlama endOfDayTime bilan almashadi; o‘tib ketgan bo‘lsa hozir', async () => {
    const w = await notifyWorld({ mode: 'end_of_day' });
    await w.set(w.student, 'late', { minutes: 5 });
    expect((await ParentNotifyJob.findOne())?.dueAt.toISOString()).toBe('2026-11-18T10:00:00.000Z');
    await ParentNotifyJob.deleteMany();
    await w.setCfg({ enabled: true, absenceNotify: { mode: 'end_of_day', endOfDayTime: '16:30' } });
    await w.set(w.student, 'late', { minutes: 5 });
    expect((await ParentNotifyJob.findOne())?.dueAt.toISOString()).toBe('2026-11-18T11:30:00.000Z');
    // vaqt o'tgan: darhol
    await ParentNotifyJob.deleteMany();
    setNow('2026-11-18T12:00:00Z');
    await w.set(w.student, 'late', { minutes: 5 });
    expect((await ParentNotifyJob.findOne())?.dueAt.toISOString()).toBe('2026-11-18T12:00:00.000Z');
  });

  it('off: hech narsa yozilmaydi', async () => {
    const w = await notifyWorld({ mode: 'off' });
    await w.set(w.student, 'absent_unexcused');
    expect(await ParentNotifyJob.countDocuments()).toBe(0);
    await w.flush();
    expect(fake.sent).toHaveLength(0);
  });

  it('sozlamada endOfDayTime yo‘q eski override ham ishlaydi (standart 15:00)', async () => {
    const w = await notifyWorld({ mode: 'end_of_day', delayMinutes: 5 });
    await w.set(w.student, 'absent_unexcused');
    expect((await ParentNotifyJob.findOne())?.dueAt.toISOString()).toBe('2026-11-18T10:00:00.000Z');
  });
});

describe('tuzatish', () => {
  it('oyna ichida present ga tuzatilsa jim; sababli ham jim; sababli yo‘q yozuvi job yaratmaydi', async () => {
    const w = await notifyWorld({ mode: 'delayed', delayMinutes: 15 });
    await w.set(w.student, 'absent_unexcused');
    await w.set(w.student, 'present');
    await w.flush('2026-11-18T07:20:00Z');
    expect(fake.sent).toHaveLength(0);
    expect((await ParentNotifyJob.findOne())?.status).toBe('dropped');

    await w.set(w.student, 'absent_excused');
    await w.flush('2026-11-18T07:40:00Z');
    expect(fake.sent).toHaveLength(0);
    await ParentNotifyJob.deleteMany();
    await w.set(w.student, 'absent_excused');
    expect(await ParentNotifyJob.countDocuments()).toBe(0);
  });

  it('xabar ketgandan keyin present ga o‘zgarsa bitta "Tuzatish"; keyin yana sababsiz — yangi xabar', async () => {
    const w = await notifyWorld({ mode: 'immediate' });
    await w.set(w.student, 'absent_unexcused');
    await w.flush();
    await w.set(w.student, 'present');
    expect(await ParentNotifyJob.findOne()).toMatchObject({ status: 'pending' });
    await w.flush();
    expect(sentTexts()).toEqual([
      'Karimov Aziz (5-A) bugun maktabga kelmadi.',
      'Tuzatish: Karimov Aziz (5-A) bugun maktabda qatnashgan.',
    ]);
    const fix = await ParentTelegramOutbox.findOne({ kind: 'attendance_fix' });
    expect(fix?.dedupeKey).toMatch(/^pfix:/);
    // takroriy present: yangi xabar yo'q
    await w.set(w.student, 'present');
    await w.flush();
    expect(fake.sent).toHaveLength(2);
    // yana sababsiz: yangi kalit bilan, dedupe to'smaydi
    await w.set(w.student, 'absent_unexcused');
    await w.flush();
    expect(fake.sent).toHaveLength(3);
    expect(sentTexts()[2]).toContain('kelmadi');
  });

  it('xabar ketgandan keyin sababli yoki o‘chirilgan: tuzatish; xabar ketmagan bo‘lsa jim', async () => {
    const w = await notifyWorld({ mode: 'immediate' });
    await w.set(w.student, 'absent_unexcused');
    await w.flush();
    await w.set(w.student, 'absent_excused');
    await w.flush();
    expect(sentTexts()[1]).toBe(
      'Tuzatish: Karimov Aziz (5-A) bugun sababli yo‘q deb belgilandi.',
    );
    await w.set(w.student, 'late', { minutes: 7 });
    await w.flush();
    expect(sentTexts()[2]).toBe('Karimov Aziz (5-A) bugun maktabga 7 daqiqa kechikdi.');
    await w.set(w.student, 'delete');
    await w.flush();
    expect(sentTexts()[3]).toContain('bekor qilindi');
    expect(fake.sent).toHaveLength(4);
  });

  it('late -> sababsiz: yangi xabar, takroriy saqlash dueAt ni surmaydi, dedupe', async () => {
    const w = await notifyWorld({ mode: 'delayed', delayMinutes: 15 });
    await w.set(w.student, 'absent_unexcused');
    const due = (await ParentNotifyJob.findOne())?.dueAt.getTime();
    setNow('2026-11-18T07:10:00Z');
    await w.set(w.student, 'absent_unexcused'); // takror
    expect(await ParentNotifyJob.countDocuments()).toBe(1);
    expect((await ParentNotifyJob.findOne())?.dueAt.getTime()).toBe(due);
    await w.flush('2026-11-18T07:16:00Z');
    expect(fake.sent).toHaveLength(1);
    // yuborilgandan keyin takroriy saqlash: job done, notified -> hech narsa
    await w.set(w.student, 'absent_unexcused');
    await w.flush('2026-11-18T07:30:00Z');
    expect(fake.sent).toHaveLength(1);
    // kategoriya o'zgardi
    await w.set(w.student, 'late', { minutes: 3 });
    await w.flush('2026-11-18T07:20:00Z'); // yangi dueAt = 07:25
    expect(fake.sent).toHaveLength(1);
    await w.flush('2026-11-18T09:00:00Z');
    expect(fake.sent).toHaveLength(2);
    expect(sentTexts()[1]).toContain('3 daqiqa kechikdi');
  });
});

describe('guruhlash va matn', () => {
  it('dars rejimi: bir o‘quvchining bir nechta darsi BITTA xabar (fan nomi bilan va fansiz)', async () => {
    const w = await notifyWorld({ mode: 'immediate' });
    await w.set(w.student, 'absent_unexcused', { lessonNo: 1 });
    await w.set(w.student, 'absent_unexcused', { lessonNo: 2 });
    await w.flush();
    expect(sentTexts()).toEqual(['Karimov Aziz (5-A) bugun 1, 2-darslarga kelmadi.']);

    const kid2 = await w.extraChild('Valiyev Vali');
    await w.set(kid2, 'absent_unexcused', { lessonNo: 1, subjectId: w.math.id });
    await w.set(kid2, 'absent_unexcused', { lessonNo: 2, subjectId: w.phys.id });
    await w.set(kid2, 'late', { lessonNo: 3, minutes: 10 });
    await w.flush();
    const t = sentTexts()[1] as string;
    expect(t).toContain('Valiyev Vali (5-A) bugun darslarga kelmadi: 1-dars (Matematika), 2-dars (Fizika).');
    expect(t).toContain('bugun 3-darsga 10 daqiqa kechikdi.');
  });

  it('3 til: uz-Cyrl va ru', async () => {
    const w = await notifyWorld({ mode: 'immediate' });
    await Parent.updateOne({ _id: w.parent.id }, { locale: 'uz-Cyrl' });
    await w.set(w.student, 'absent_unexcused');
    await w.flush();
    expect(sentTexts()[0]).toBe('Karimov Aziz (5-A) бугун мактабга келмади.');
    await Parent.updateOne({ _id: w.parent.id }, { locale: 'ru' });
    await w.set(w.student, 'present');
    await w.flush();
    expect(sentTexts()[1]).toBe('Исправление: Karimov Aziz (5-A) сегодня был(а) в школе.');
    await w.set(w.student, 'late', { minutes: 12 });
    await w.flush();
    expect(sentTexts()[2]).toBe('Karimov Aziz (5-A) сегодня опоздал(а) в школу на 12 мин.');
  });

  it('matn faqat farzand/sinf/holat; HTML escape; o‘qituvchi/izoh yo‘q', async () => {
    const w = await notifyWorld({ mode: 'immediate' });
    await w.student.updateOne({ fullName: 'A<b>&Z' });
    await w.set(w.student, 'absent_unexcused');
    await w.flush();
    expect(sentTexts()[0]).toBe('A&lt;b&gt;&amp;Z (5-A) bugun maktabga kelmadi.');
  });

  it('boshqa sanadagi yozuv: sana ko‘rsatiladi', async () => {
    const w = await notifyWorld({ mode: 'immediate' });
    await w.set(w.student, 'absent_unexcused', { date: '2026-11-16' });
    await w.flush();
    expect(sentTexts()[0]).toBe('Karimov Aziz (5-A) 16.11.2026 maktabga kelmadi.');
  });
});

describe('tungi soat va limit', () => {
  it('tunda va dam olish kuniga suriladi; dueAt va outbox.sendAfter', async () => {
    const w = await notifyWorld({ mode: 'immediate' });
    setNow('2026-11-18T17:30:00Z'); // 22:30 Toshkent
    await w.set(w.student, 'absent_unexcused', { date: DAY });
    const job = await ParentNotifyJob.findOne();
    expect(job?.dueAt.toISOString()).toBe('2026-11-19T02:00:00.000Z'); // payshanba 07:00
    await w.flush('2026-11-18T17:40:00Z');
    expect(await ParentTelegramOutbox.countDocuments()).toBe(0);
    await w.flush('2026-11-19T02:01:00Z');
    expect(fake.sent).toHaveLength(1);
    const row = await ParentTelegramOutbox.findOne();
    expect(row?.sendAfter.toISOString()).toBe('2026-11-19T02:01:00.000Z');

    // yakshanba (dam olish) 12:00 -> dushanba 07:00
    await ParentNotifyJob.deleteMany();
    await ParentTelegramOutbox.deleteMany();
    setNow('2026-11-22T07:00:00Z');
    await w.set(w.student, 'absent_unexcused', { date: '2026-11-22' });
    expect((await ParentNotifyJob.findOne())?.dueAt.toISOString()).toBe('2026-11-23T02:00:00.000Z');
  });

  it('worker ishlash paytida tungi soat bo‘lsa xabar sendAfter bilan suriladi', async () => {
    const w = await notifyWorld({ mode: 'immediate' });
    await w.set(w.student, 'absent_unexcused');
    await ParentNotifyJob.updateOne({}, { dueAt: at('2026-11-18T07:00:00Z') });
    await processParentNotifyOnce(at('2026-11-18T17:30:00Z'));
    const row = await ParentTelegramOutbox.findOne();
    expect(row?.sendAfter.toISOString()).toBe('2026-11-19T02:00:00.000Z');
  });

  it('kunlik limit: oshsa bitta yig‘ma xabar (kuniga bir marta), keyingilari tashlanadi', async () => {
    const w = await notifyWorld({ mode: 'immediate' });
    const docs = Array.from({ length: MAX_MESSAGES_PER_STUDENT_DAY }, (_, i) => ({
      parentId: w.parent.id,
      chatId: 111,
      text: 'x',
      kind: 'attendance',
      status: 'sent',
      dedupeKey: `pabs:${w.student.id}:${DAY}:${i + 1}:late:${w.parent.id}`,
      cleanupAt: new Date(Date.now() + 1e9),
    }));
    await ParentTelegramOutbox.insertMany(docs);
    await w.set(w.student, 'absent_unexcused');
    await w.flush();
    expect(sentTexts()).toEqual([expect.stringContaining('yana o‘zgardi')]);
    await w.set(w.student, 'present');
    await w.flush();
    expect(fake.sent).toHaveLength(1); // yig'ma xabar takror emas
    expect(await ParentTelegramOutbox.countDocuments({ kind: 'attendance_more' })).toBe(1);
  });
});

describe('worker', () => {
  it('bot ishlamasa tegmaydi; 48 soatdan eski ish tashlanadi; JOBS xatosi ishni qayta urinadi', async () => {
    const w = await notifyWorld({ mode: 'immediate' });
    await w.set(w.student, 'absent_unexcused');
    await parentTelegramManager.stop();
    await processParentNotifyOnce(at('2026-11-18T08:00:00Z'));
    expect((await ParentNotifyJob.findOne())?.status).toBe('pending');
    await parentTelegramManager.reload();
    await processParentNotifyOnce(at('2026-11-21T08:00:00Z'));
    expect((await ParentNotifyJob.findOne())?.status).toBe('dropped');
  });

  it('rejim o‘chirilsa navbatdagi ishlar tashlanadi', async () => {
    const w = await notifyWorld({ mode: 'delayed', delayMinutes: 15 });
    await w.set(w.student, 'absent_unexcused');
    await Setting.updateOne(
      { scope: 'school', schoolId: w.school.id, key: 'parents' },
      { value: { enabled: true, absenceNotify: { mode: 'off' } } },
    );
    await w.flush('2026-11-18T08:00:00Z');
    expect(fake.sent).toHaveLength(0);
    expect((await ParentNotifyJob.findOne())?.status).toBe('dropped');
  });
});
