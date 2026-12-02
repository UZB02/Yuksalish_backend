import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExamAttempt } from '../src/models/ExamAttempt';
import { ExamSession } from '../src/models/ExamSession';
import { Parent } from '../src/models/Parent';
import { ParentLink } from '../src/models/ParentLink';
import { ParentTelegramOutbox } from '../src/models/ParentTelegramOutbox';
import { TelegramOutbox } from '../src/models/TelegramOutbox';
import { parentEvents } from '../src/modules/parent-notify/parent-notify.events';
import { examText } from '../src/modules/parent-notify/parent-notify.texts.grades';
import { telegramManager } from '../src/modules/telegram/telegram.manager';
import { processParentOutboxOnce } from '../src/modules/telegram/telegram.parent-outbox';
import { clock } from '../src/utils/clock';
import { useTestDb } from './helpers';
import { notifyWorld, setNow } from './helpers/parent-notify';
import { startParentBot } from './helpers/parent-telegram';
import { linkParent, makeParent } from './helpers/parents';
import { FakeTelegram, uninstallTelegram } from './helpers/telegram';

useTestDb();

let fake: FakeTelegram;
beforeEach(async () => {
  setNow();
  await telegramManager.reload();
  fake = await startParentBot();
});
afterEach(() => clock.reset());
afterAll(uninstallTelegram);

type World = Awaited<ReturnType<typeof notifyWorld>>;

async function world(cfg: Record<string, unknown> = {}) {
  const w = await notifyWorld({ mode: 'off' });
  await w.setCfg({ enabled: true, absenceNotify: { mode: 'off' }, ...cfg });
  return w;
}

/** Yopilgan sessiya; ishtirokchilar: berilgan o'quvchilar. Har biriga urinish (ball bilan) */
async function exam(
  w: World,
  students: { id: string; fullName: string }[],
  opts: {
    resultsMode?: string;
    published?: boolean;
    status?: string;
    score?: object | null;
    title?: string;
  } = {},
) {
  const title = opts.title ?? 'Matematika <yakuniy>';
  const session = await ExamSession.create({
    schoolId: w.school.id,
    title,
    type: 'quiz',
    academicYearId: w.year.id,
    scheduledStart: new Date('2026-11-18T05:00:00Z'),
    durationMin: 30,
    status: (opts.status ?? 'closed') as 'closed',
    resultsMode: (opts.resultsMode ?? 'score') as 'score',
    resultsPublished: opts.published ?? false,
    passPercent: 60,
    pinSalt: 'salt',
    createdBy: w.admin.id,
    participants: students.map((s, i) => ({
      key: `k${i}`,
      kind: 'student',
      refId: s.id,
      fullName: s.fullName,
      pinHash: 'x',
      pinEnc: 'x',
    })),
  });
  const attempts = await Promise.all(
    students.map((s, i) =>
      ExamAttempt.create({
        schoolId: w.school.id,
        sessionId: session.id,
        participantKey: `k${i}`,
        participantKind: 'student',
        fullName: s.fullName,
        tokenHash: `${title}-h${i}`,
        tokenExpiresAt: new Date('2027-01-01'),
        deviceId: 'd',
        status: 'submitted',
        startedAt: new Date('2026-11-18T05:00:00Z'),
        submittedAt: new Date('2026-11-18T05:20:00Z'),
        score:
          opts.score === undefined
            ? { earned: 42, max: 50, percent: 84, essayPending: 0, items: [] }
            : opts.score,
      }),
    ),
  );
  return { session, attempts };
}

const fire = async (sessionId: string) => {
  await parentEvents.examResultsReady({ sessionId });
  await parentEvents.idle();
  await processParentOutboxOnce(new Date(clock.now().getTime() + 1000));
};
const texts = () => fake.sent.map((s) => s.text);

describe('imtihon natijasi', () => {
  it('score rejimi: yopilganda bir marta; matn HTML-escape; dedupe; qayta chaqiruv takror yubormaydi', async () => {
    const w = await world();
    const { session, attempts } = await exam(w, [w.student]);
    await fire(session.id);
    expect(texts()).toEqual(['Karimov Aziz (5-A): «Matematika &lt;yakuniy&gt;» imtihoni natijasi: 42/50 (84%).']);
    expect(fake.sent[0]?.opts?.parseMode).toBe('HTML');
    const row = await ParentTelegramOutbox.findOne();
    expect(row).toMatchObject({ kind: 'exam', priority: 4 });
    expect(row?.dedupeKey).toBe(`pexam:${attempts[0]?.id}:${w.parent.id}`);
    await fire(session.id);
    await fire(session.id);
    expect(fake.sent).toHaveLength(1);
    expect(await TelegramOutbox.countDocuments()).toBe(0);
  });

  it('score_answers rejimi ham yuboriladi', async () => {
    const w = await world();
    const { session } = await exam(w, [w.student], { resultsMode: 'score_answers' });
    await fire(session.id);
    expect(fake.sent).toHaveLength(1);
  });

  it('after_publish: e’londan oldin yo‘q, e’londan keyin bir marta (qayta e’lon takror emas); never: hech qachon', async () => {
    const w = await world();
    const { session } = await exam(w, [w.student], { resultsMode: 'after_publish' });
    await fire(session.id);
    expect(fake.sent).toHaveLength(0);
    await ExamSession.updateOne({ _id: session._id }, { resultsPublished: true });
    await fire(session.id);
    expect(fake.sent).toHaveLength(1);
    await ExamSession.updateOne({ _id: session._id }, { resultsPublished: false });
    await ExamSession.updateOne({ _id: session._id }, { resultsPublished: true });
    await fire(session.id);
    expect(fake.sent).toHaveLength(1);

    const never = await exam(w, [w.student], { resultsMode: 'never', published: true, title: 'Never' });
    await fire(never.session.id);
    expect(fake.sent).toHaveLength(1);
  });

  it('sessiya yopilmagan / o‘chirilgan: yo‘q; esse tekshirilmagan yoki ball yo‘q urinish: yo‘q', async () => {
    const w = await world();
    const open = await exam(w, [w.student], { status: 'open', title: 'A' });
    await fire(open.session.id);
    const del = await exam(w, [w.student], { title: 'B' });
    await ExamSession.updateOne({ _id: del.session._id }, { isDeleted: true });
    await fire(del.session.id);
    const essay = await exam(w, [w.student], {
      title: 'C',
      score: { earned: 10, max: 50, percent: 20, essayPending: 2, items: [] },
    });
    await fire(essay.session.id);
    const noScore = await exam(w, [w.student], { title: 'D', score: null });
    await fire(noScore.session.id);
    expect(fake.sent).toHaveLength(0);
  });

  it('examNotify=false, showExams=false, enabled=false: yo‘q', async () => {
    const w = await world();
    const { session } = await exam(w, [w.student]);
    for (const cfg of [{ examNotify: false }, { showExams: false }, { enabled: false }]) {
      await w.setCfg({ enabled: true, absenceNotify: { mode: 'off' }, ...cfg });
      await fire(session.id);
    }
    expect(fake.sent).toHaveLength(0);
    expect(await ParentTelegramOutbox.countDocuments()).toBe(0);
  });

  it('izolyatsiya: blocked/pending link, Telegram ulanmagan, nofaol, sozlama o‘chiq — xabar yo‘q', async () => {
    const w = await world();
    const { session } = await exam(w, [w.student]);
    for (const status of ['blocked', 'pending']) {
      await ParentLink.updateOne({ _id: w.link.id }, { status });
      await fire(session.id);
    }
    await ParentLink.updateOne({ _id: w.link.id }, { status: 'active' });
    await Parent.updateOne({ _id: w.parent.id }, { 'telegram.chatId': null });
    await fire(session.id);
    await Parent.updateOne({ _id: w.parent.id }, { 'telegram.chatId': 111, isActive: false });
    await fire(session.id);
    await Parent.updateOne({ _id: w.parent.id }, { isActive: true, 'notifyPrefs.exams': false });
    await fire(session.id);
    await Parent.updateOne({ _id: w.parent.id }, { 'notifyPrefs.exams': true });
    await ParentLink.updateOne({ _id: w.link.id }, { 'notify.exams': false });
    await fire(session.id);
    expect(fake.sent).toHaveLength(0);
    await ParentLink.updateOne({ _id: w.link.id }, { 'notify.exams': true });
    await fire(session.id);
    expect(fake.sent).toHaveLength(1);
  });

  it('boshqa bola: faqat o‘z farzandining natijasi; ishtirokchi bo‘lmagan farzand uchun xabar yo‘q', async () => {
    const w = await world();
    const kid2 = await w.extraChild('Aliyev Vali');
    const other = await makeParent({ phone: '+998935551234', password: null });
    await Parent.updateOne({ _id: other.id }, { 'telegram.chatId': 222, phoneVerifiedAt: new Date() });
    await linkParent(other.id, kid2);
    const { session } = await exam(w, [kid2]); // faqat kid2 ishtirokchi
    await fire(session.id);
    expect(fake.sent.map((s) => s.chatId).sort()).toEqual([111, 222]);
    const byChat = new Map(fake.sent.map((s) => [s.chatId, s.text]));
    expect(byChat.get(111)).toContain('Aliyev Vali'); // ota-ona ikkala farzandning ota-onasi
    expect(byChat.get(222)).toContain('Aliyev Vali');
    expect(byChat.get(222)).not.toContain('Karimov');
    expect([...byChat.values()].every((t) => !t.includes('Karimov'))).toBe(true);
  });

  it('boshqa maktab ota-onasi ko‘rmaydi', async () => {
    const w = await world();
    const { session } = await exam(w, [w.student]);
    const stranger = await makeParent({ phone: '+998935559999', password: null });
    await Parent.updateOne({ _id: stranger.id }, { 'telegram.chatId': 333, phoneVerifiedAt: new Date() });
    await fire(session.id);
    expect(fake.sent.map((s) => s.chatId)).toEqual([111]);
  });

  it('tungi soat: 22:00 da yopilsa ertasi 07:00 ga suriladi', async () => {
    const w = await world();
    const { session } = await exam(w, [w.student]);
    setNow('2026-11-18T17:00:00Z');
    await parentEvents.examResultsReady({ sessionId: session.id });
    await parentEvents.idle();
    expect((await ParentTelegramOutbox.findOne())?.sendAfter.toISOString()).toBe('2026-11-19T02:00:00.000Z');
  });

  it('matn: uz-Cyrl va ru', () => {
    const e = {
      child: { fullName: 'Aziz', className: '5-A', schoolName: null },
      title: 'Mat',
      earned: 42.5,
      max: 50,
      percent: 85,
    };
    expect(examText('uz-Latn', e)).toBe('Aziz (5-A): «Mat» imtihoni natijasi: 42.5/50 (85%).');
    expect(examText('uz-Cyrl', e)).toContain('имтиҳони натижаси');
    expect(examText('ru', e)).toBe('Aziz (5-A): результат экзамена «Mat»: 42.5/50 (85%).');
  });
});
