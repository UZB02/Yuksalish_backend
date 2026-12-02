import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AttendanceRecord } from '../src/models/AttendanceRecord';
import { Parent } from '../src/models/Parent';
import { ParentGradeJob } from '../src/models/ParentGradeJob';
import { ParentLink } from '../src/models/ParentLink';
import { ParentTelegramOutbox } from '../src/models/ParentTelegramOutbox';
import { School } from '../src/models/School';
import { Setting } from '../src/models/Setting';
import { TelegramOutbox } from '../src/models/TelegramOutbox';
import { parentEvents } from '../src/modules/parent-notify/parent-notify.events';
import {
  processParentGradeJobsOnce,
  MAX_GRADE_MESSAGES_PER_STUDENT_DAY,
} from '../src/modules/parent-notify/parent-notify.grades';
import { resetDigestMemory, runParentDigests } from '../src/modules/parent-notify/parent-notify.digest';
import { gradeText, digestText } from '../src/modules/parent-notify/parent-notify.texts.grades';
import { settingsService } from '../src/modules/settings/settings.service';
import { telegramManager } from '../src/modules/telegram/telegram.manager';
import { handleParentCallback } from '../src/modules/telegram/telegram.parent-settings';
import { processParentOutboxOnce } from '../src/modules/telegram/telegram.parent-outbox';
import { clock } from '../src/utils/clock';
import {
  SubjectGrade,
  app,
  assignSubject,
  bearer,
  login,
  makeBehaviorType,
  makeUser,
  Score,
  useTestDb,
} from './helpers';
import { at, DAY, notifyWorld, setNow, T0 } from './helpers/parent-notify';
import { say, startParentBot, textMsg } from './helpers/parent-telegram';
import {
  enableParents,
  linkParent,
  makeParent,
  parentBearer,
  parentLogin,
  setupSchool,
} from './helpers/parents';
import { FakeTelegram, uninstallTelegram } from './helpers/telegram';

useTestDb();

let fake: FakeTelegram;
beforeEach(async () => {
  setNow();
  resetDigestMemory();
  await telegramManager.reload();
  fake = await startParentBot();
});
afterEach(() => clock.reset());
afterAll(uninstallTelegram);

type World = Awaited<ReturnType<typeof notifyWorld>>;
/** Chorshanba 2026-11-18 19:00 Toshkent */
const EVENING = '2026-11-18T14:00:00Z';

async function world(cfg: Record<string, unknown> = {}, chatId = 111, phone = '+998901234567') {
  const w = await notifyWorld({ mode: 'off' }, chatId, phone);
  await w.setCfg({ enabled: true, absenceNotify: { mode: 'off' }, ...cfg });
  return w;
}

type GW = {
  school: { id: string };
  cls: { id: string };
  year: { id: string };
  admin: { id: string };
  math: { id: string };
  phys?: { id: string };
};

/** Ikkinchi maktab (statuslar global: notifyWorld ikki marta chaqirilmaydi) */
async function otherSchool(
  w: World,
  slug: string,
  cfg: Record<string, unknown>,
  chatId: number,
  phone: string,
) {
  const o = await setupSchool(slug, { enabled: false });
  await enableParents(o.school.id, { absenceNotify: { mode: 'off' }, ...cfg });
  const parent = await makeParent({ phone, password: null });
  await Parent.updateOne({ _id: parent.id }, { 'telegram.chatId': chatId, phoneVerifiedAt: new Date() });
  const link = await linkParent(parent.id, o.student);
  return { ...o, parent, link, math: w.math };
}

async function grade(
  w: GW,
  student: { id: string },
  value: number,
  opts: { subject?: { id: string }; date?: string; lessonNo?: number; event?: boolean } = {},
) {
  const doc = await SubjectGrade.create({
    schoolId: w.school.id,
    studentId: student.id,
    classId: w.cls.id,
    subjectId: (opts.subject ?? w.math).id,
    teacherId: w.admin.id,
    academicYearId: w.year.id,
    value,
    date: opts.date ?? DAY,
    lessonNo: opts.lessonNo ?? 0,
  });
  if (opts.event !== false) {
    await parentEvents.gradeChanged({ schoolId: w.school.id, gradeIds: [doc.id as string] });
  }
  return doc;
}

const lateRecord = (w: World, category: 'late' | 'absent_unexcused' = 'late') =>
  AttendanceRecord.create({
    schoolId: w.school.id,
    studentId: w.student.id,
    classId: w.cls.id,
    academicYearId: w.year.id,
    statusId: category === 'late' ? w.statuses.late.id : w.statuses.absent.id,
    category,
    date: DAY,
    lessonNo: 0,
    markedBy: w.admin.id,
    updatedBy: w.admin.id,
  });

const flushGrades = async (nowIso: string) => {
  await processParentGradeJobsOnce(at(nowIso));
  return processParentOutboxOnce(new Date(at(nowIso).getTime() + 1000));
};
const flushDigest = async (nowIso: string) => {
  const stats = await runParentDigests(at(nowIso));
  await processParentOutboxOnce(new Date(at(nowIso).getTime() + 1000));
  return stats;
};
const texts = () => fake.sent.map((s) => s.text);
const resetSent = async () => {
  fake.sent.length = 0;
  await ParentTelegramOutbox.deleteMany();
};

describe('darhol baho (instant / low_instant)', () => {
  it('instant: 5 daqiqa kutiladi, baho qayta o‘qilib yuboriladi; bir marta; keyingi o‘zgarish jim', async () => {
    const w = await world({ gradeNotify: 'instant' });
    const g = await grade(w, w.student, 4);
    const job = await ParentGradeJob.findOne();
    expect(job).toMatchObject({ status: 'pending' });
    expect(job?.dueAt.getTime()).toBe(at(T0).getTime() + 5 * 60_000);
    await flushGrades('2026-11-18T07:04:00Z');
    expect(fake.sent).toHaveLength(0);
    await flushGrades('2026-11-18T07:06:00Z');
    expect(texts()).toEqual(['Karimov Aziz (5-A) bugun Matematika fanidan 4 baho oldi.']);
    expect(fake.sent[0]?.opts?.parseMode).toBe('HTML');
    const row = await ParentTelegramOutbox.findOne();
    expect(row).toMatchObject({ kind: 'grade', priority: 5 });
    expect(row?.dedupeKey).toBe(`pgr:${w.student.id}:${DAY}:${g.id}:${w.parent.id}`);
    expect((await ParentGradeJob.findOne())?.status).toBe('done');
    await SubjectGrade.updateOne({ _id: g._id }, { value: 2 });
    await parentEvents.gradeChanged({ schoolId: w.school.id, gradeIds: [g.id as string] });
    await flushGrades('2026-11-18T07:30:00Z');
    expect(fake.sent).toHaveLength(1);
    expect(await TelegramOutbox.countDocuments()).toBe(0);
  });

  it('tuzatish oynasida o‘chirilgan baho: jim', async () => {
    const w = await world({ gradeNotify: 'instant' });
    const g = await grade(w, w.student, 3);
    await SubjectGrade.updateOne({ _id: g._id }, { isDeleted: true });
    await flushGrades('2026-11-18T07:10:00Z');
    expect(fake.sent).toHaveLength(0);
    expect((await ParentGradeJob.findOne())?.status).toBe('dropped');
  });

  it('tuzatish oynasida o‘zgargan baho: joriy qiymat yuboriladi', async () => {
    const w = await world({ gradeNotify: 'instant' });
    const g = await grade(w, w.student, 3);
    await SubjectGrade.updateOne({ _id: g._id }, { value: 5 });
    await parentEvents.gradeChanged({ schoolId: w.school.id, gradeIds: [g.id as string] });
    expect(await ParentGradeJob.countDocuments()).toBe(1);
    await flushGrades('2026-11-18T07:10:00Z');
    expect(texts()).toEqual(['Karimov Aziz (5-A) bugun Matematika fanidan 5 baho oldi.']);
  });

  it('low_instant: faqat 2; 4 job yaratmaydi; 4 -> 2 yuboriladi; 2 -> 4 oynada jim', async () => {
    const w = await world({ gradeNotify: 'low_instant' });
    const g4 = await grade(w, w.student, 4);
    expect(await ParentGradeJob.countDocuments()).toBe(0);
    await SubjectGrade.updateOne({ _id: g4._id }, { value: 2 });
    await parentEvents.gradeChanged({ schoolId: w.school.id, gradeIds: [g4.id as string] });
    expect(await ParentGradeJob.countDocuments()).toBe(1);
    await flushGrades('2026-11-18T07:10:00Z');
    expect(texts()).toEqual(['Karimov Aziz (5-A) bugun Matematika fanidan 2 baho oldi.']);

    const g2 = await grade(w, w.student, 2, { subject: w.phys });
    await SubjectGrade.updateOne({ _id: g2._id }, { value: 4 });
    await flushGrades('2026-11-18T07:20:00Z');
    expect(fake.sent).toHaveLength(1);
    expect((await ParentGradeJob.findOne({ gradeId: g2._id }))?.status).toBe('dropped');
  });

  it('digest va off rejimlarida darhol xabar (job) yo‘q', async () => {
    const w = await world({ gradeNotify: 'digest' });
    await grade(w, w.student, 2);
    await w.setCfg({ enabled: true, gradeNotify: 'off' });
    await grade(w, w.student, 2, { lessonNo: 3 });
    expect(await ParentGradeJob.countDocuments()).toBe(0);
  });

  it('tungi soat: 22:00 da qo‘yilgan baho ertasi 07:00 dan keyin ketadi (sana bilan)', async () => {
    const w = await world({ gradeNotify: 'instant' });
    setNow('2026-11-18T17:00:00Z');
    await grade(w, w.student, 3);
    expect((await ParentGradeJob.findOne())?.dueAt.toISOString()).toBe('2026-11-19T02:00:00.000Z');
    await flushGrades('2026-11-18T17:30:00Z');
    expect(fake.sent).toHaveLength(0);
    await flushGrades('2026-11-19T02:01:00Z');
    expect(texts()[0]).toContain('18.11.2026');
  });

  it('kunlik limit: bir o‘quvchi/kun uchun ortiqcha xabar yuborilmaydi', async () => {
    const w = await world({ gradeNotify: 'instant' });
    for (let i = 0; i < MAX_GRADE_MESSAGES_PER_STUDENT_DAY + 2; i++) {
      await grade(w, w.student, 5, { subject: i % 2 ? w.phys : w.math, lessonNo: i + 1 });
    }
    await flushGrades('2026-11-18T07:10:00Z');
    expect(fake.sent).toHaveLength(MAX_GRADE_MESSAGES_PER_STUDENT_DAY);
  });

  it('baho API: javob o‘zgarmagan; create/PATCH/bulk hodisa yozadi; DELETE da xato yo‘q', async () => {
    const w = await world({ gradeNotify: 'instant' });
    const teacher = await makeUser({ username: 'tg', role: 'teacher', schoolId: w.school.id });
    await assignSubject(w.school.id, w.cls, w.math.id, teacher.id);
    const { token } = await login('tg');
    const post = await request(app)
      .post('/api/v1/grades')
      .set(bearer(token))
      .send({ studentId: w.student.id, subjectId: w.math.id, value: 4 });
    expect(post.status).toBe(201);
    expect(post.body.data).toMatchObject({ value: 4 });
    await parentEvents.idle();
    expect(await ParentGradeJob.countDocuments()).toBe(1);
    const id = post.body.data.id as string;
    const patch = await request(app).patch(`/api/v1/grades/${id}`).set(bearer(token)).send({ value: 5 });
    expect(patch.status).toBe(200);
    await parentEvents.idle();
    expect(await ParentGradeJob.countDocuments()).toBe(1);
    await flushGrades('2026-11-18T07:10:00Z');
    expect(texts()).toEqual(['Karimov Aziz (5-A) bugun Matematika fanidan 5 baho oldi.']);
    const del = await request(app).delete(`/api/v1/grades/${id}`).set(bearer(token));
    expect(del.status).toBe(200);

    const s2 = await w.extraChild('Aliyev Vali');
    const bulk = await request(app)
      .post('/api/v1/grades/bulk')
      .set(bearer(token))
      .send({
        classId: w.cls.id,
        subjectId: w.math.id,
        items: [
          { studentId: w.student.id, value: 3 },
          { studentId: s2.id, value: 2 },
        ],
      });
    expect(bulk.status).toBe(200);
    expect(bulk.body.data).toMatchObject({ failed: [] });
    await parentEvents.idle();
    expect(await ParentGradeJob.countDocuments()).toBeGreaterThanOrEqual(2);
  });
});

describe('kunlik yakun', () => {
  it('digest: baho + xulq + davomat bitta xabarda, yuborish paytidagi holat bo‘yicha; takror yo‘q', async () => {
    const w = await world({ gradeNotify: 'digest' });
    const g = await grade(w, w.student, 3);
    await grade(w, w.student, 5, { subject: w.phys });
    await SubjectGrade.updateOne({ _id: g._id }, { value: 4 });
    const deleted = await grade(w, w.student, 2, { lessonNo: 2 });
    await SubjectGrade.updateOne({ _id: deleted._id }, { isDeleted: true });
    const bt = await makeBehaviorType('Intizom');
    await Score.create({
      schoolId: w.school.id,
      studentId: w.student.id,
      classId: w.cls.id,
      teacherId: w.admin.id,
      academicYearId: w.year.id,
      behaviorTypeId: bt.id,
      value: 90,
      comment: 'MAXFIY-IZOH',
      date: DAY,
    });
    await lateRecord(w);
    expect(await ParentGradeJob.countDocuments()).toBe(0);
    expect((await runParentDigests(at('2026-11-18T13:59:00Z'))).schools).toBe(0);
    const stats = await flushDigest(EVENING);
    expect(stats).toMatchObject({ schools: 1, messages: 1 });
    expect(texts()).toEqual([
      '<b>Kunlik yakun, 18.11.2026</b>\n\n<b>Karimov Aziz (5-A)</b>\nBaholar: Matematika — 4; Fizika — 5\nXulq: Intizom — 90\nDavomat: kechikdi',
    ]);
    expect(texts()[0]).not.toContain('MAXFIY');
    const row = await ParentTelegramOutbox.findOne();
    expect(row).toMatchObject({ kind: 'digest', priority: 3 });
    expect(row?.dedupeKey).toBe(`pdig:${w.parent.id}:${DAY}`);
    resetDigestMemory();
    await flushDigest('2026-11-18T14:02:00Z');
    expect(fake.sent).toHaveLength(1);
    expect(await TelegramOutbox.countDocuments()).toBe(0);
  });

  it('digestInclude* o‘chiq: xulq va davomat chiqmaydi; faqat ular bo‘lsa xabar yo‘q', async () => {
    const w = await world({
      gradeNotify: 'digest',
      digestIncludeConduct: false,
      digestIncludeAttendance: false,
    });
    await lateRecord(w, 'absent_unexcused');
    expect((await flushDigest(EVENING)).messages).toBe(0);
    expect(fake.sent).toHaveLength(0);
    resetDigestMemory();
    await grade(w, w.student, 5, { event: false });
    await flushDigest('2026-11-18T14:01:00Z');
    expect(texts()[0]).toContain('Baholar: Matematika — 5');
    expect(texts()[0]).not.toContain('Davomat');
  });

  it('bo‘sh kun: xabar yo‘q (boshqa kun bahosi bugungi yakunda emas)', async () => {
    const w = await world({ gradeNotify: 'digest' });
    await grade(w, w.student, 5, { date: '2026-11-17', event: false });
    await flushDigest(EVENING);
    expect(fake.sent).toHaveLength(0);
    expect(await ParentTelegramOutbox.countDocuments()).toBe(0);
  });

  it('bir ota-ona ko‘p farzand: bitta xabar; boshqa ota-ona faqat o‘z farzandini oladi', async () => {
    const w = await world({ gradeNotify: 'digest' });
    const kid2 = await w.extraChild('Aliyev Vali');
    const other = await makeParent({ phone: '+998935551111', password: null });
    await Parent.updateOne({ _id: other.id }, { 'telegram.chatId': 222, phoneVerifiedAt: new Date() });
    await linkParent(other.id, kid2);
    await grade(w, w.student, 5);
    await grade(w, kid2, 3, { subject: w.phys });
    await flushDigest(EVENING);
    expect(fake.sent).toHaveLength(2);
    const mine = fake.sent.find((s) => s.chatId === 111)?.text as string;
    expect(mine).toContain('Karimov Aziz (5-A)');
    expect(mine).toContain('Aliyev Vali (5-A)');
    const theirs = fake.sent.find((s) => s.chatId === 222)?.text as string;
    expect(theirs).toContain('Aliyev Vali');
    expect(theirs).not.toContain('Karimov');
    expect(theirs).not.toContain('Matematika');
  });

  it('low_instant: yakun ham ketadi; instant va off: yakun yo‘q', async () => {
    const lo = await world({ gradeNotify: 'low_instant' }, 111, '+998901110001');
    await grade(lo, lo.student, 4, { event: false });
    await flushDigest(EVENING);
    expect(fake.sent.filter((s) => s.chatId === 111)).toHaveLength(1);
    await resetSent();
    for (const mode of ['instant', 'off']) {
      resetDigestMemory();
      await lo.setCfg({ enabled: true, gradeNotify: mode, absenceNotify: { mode: 'off' } });
      await flushDigest(EVENING);
    }
    expect(fake.sent).toHaveLength(0);
  });

  it('ish kuni emas (yakshanba): yuborilmaydi', async () => {
    const w = await world({ gradeNotify: 'digest' });
    await grade(w, w.student, 5, { date: '2026-11-22', event: false });
    await flushDigest('2026-11-22T14:00:00Z');
    expect(fake.sent).toHaveLength(0);
  });

  it('tungi soat: digestTime 21:30 bo‘lsa shu kun yuborilmaydi (ertasiga surilmaydi)', async () => {
    const w = await world({ gradeNotify: 'digest', digestTime: '21:30' });
    await grade(w, w.student, 5, { event: false });
    await flushDigest('2026-11-18T16:30:00Z');
    await flushDigest('2026-11-19T02:30:00Z');
    expect(fake.sent).toHaveLength(0);
    expect(await ParentTelegramOutbox.countDocuments()).toBe(0);
  });

  it('digestTime ishlaydi (20:15); 30 daqiqa ichida kechikib ishga tushsa ham yuboriladi', async () => {
    const w = await world({ gradeNotify: 'digest', digestTime: '20:15' });
    await grade(w, w.student, 5, { event: false });
    expect((await flushDigest('2026-11-18T14:00:00Z')).schools).toBe(0);
    await flushDigest('2026-11-18T15:20:00Z');
    expect(fake.sent).toHaveLength(1);
  });

  it('ko‘p maktab: maktab nomi chiqadi, har maktab o‘z yakunini alohida oladi', async () => {
    const w = await world({ gradeNotify: 'digest' });
    const w2 = await otherSchool(w, 'm2', { gradeNotify: 'digest', digestTime: '19:05' }, 999, '+998907770000');
    await linkParent(w.parent.id, w2.student);
    await grade(w, w.student, 5, { event: false });
    await grade(w2, w2.student, 4, { event: false });
    await flushDigest(EVENING);
    await flushDigest('2026-11-18T14:05:00Z');
    const mine = fake.sent.filter((s) => s.chatId === 111).map((s) => s.text);
    expect(mine).toHaveLength(2);
    expect(mine.some((t) => t.includes(w.school.name))).toBe(true);
    expect(mine.some((t) => t.includes(w2.school.name))).toBe(true);
  });
});

describe('izolyatsiya (baho/yakun)', () => {
  it('link blocked/pending: xabar yo‘q', async () => {
    const w = await world({ gradeNotify: 'digest' });
    await grade(w, w.student, 5, { event: false });
    for (const status of ['blocked', 'pending']) {
      await ParentLink.updateOne({ _id: w.link.id }, { status });
      resetDigestMemory();
      await flushDigest(EVENING);
    }
    expect(fake.sent).toHaveLength(0);
  });

  it('parents.enabled=false: darhol ham yakun ham yo‘q', async () => {
    const w = await world({ gradeNotify: 'instant' });
    await grade(w, w.student, 5);
    await w.setCfg({ enabled: false, gradeNotify: 'instant' });
    await flushGrades('2026-11-18T07:10:00Z');
    await w.setCfg({ enabled: false, gradeNotify: 'digest' });
    await flushDigest(EVENING);
    expect(fake.sent).toHaveLength(0);
  });

  it('show* o‘chiq: o‘sha bo‘lim chiqmaydi; hammasi o‘chiq bo‘lsa xabar yo‘q', async () => {
    const w = await world({ gradeNotify: 'digest', showGrades: false, showConduct: false });
    await grade(w, w.student, 5, { event: false });
    await lateRecord(w);
    await flushDigest(EVENING);
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain('Davomat: kechikdi');
    expect(texts()[0]).not.toContain('Baholar');
    await resetSent();
    resetDigestMemory();
    await w.setCfg({ enabled: true, gradeNotify: 'digest', showGrades: false, showAttendance: false });
    await flushDigest('2026-11-18T14:03:00Z');
    expect(fake.sent).toHaveLength(0);
    await w.setCfg({ enabled: true, gradeNotify: 'instant', showGrades: false });
    await parentEvents.gradeChanged({
      schoolId: w.school.id,
      gradeIds: [String((await SubjectGrade.findOne())?._id)],
    });
    expect(await ParentGradeJob.countDocuments()).toBe(0);
  });

  it('Telegram ulanmagan / nofaol ota-ona: xabar yo‘q', async () => {
    const w = await world({ gradeNotify: 'instant' });
    await grade(w, w.student, 5);
    await Parent.updateOne({ _id: w.parent.id }, { 'telegram.chatId': null });
    await flushGrades('2026-11-18T07:10:00Z');
    expect(fake.sent).toHaveLength(0);
    await Parent.updateOne({ _id: w.parent.id }, { 'telegram.chatId': 111, isActive: false });
    await ParentGradeJob.updateMany({}, { status: 'pending' });
    await flushGrades('2026-11-18T07:10:00Z');
    expect(fake.sent).toHaveLength(0);
  });

  it('ota-ona yoki farzand sozlamasi o‘chiq (grades/digest): xabar yo‘q', async () => {
    const w = await world({ gradeNotify: 'instant' });
    await grade(w, w.student, 5);
    await Parent.updateOne({ _id: w.parent.id }, { 'notifyPrefs.grades': false });
    await flushGrades('2026-11-18T07:10:00Z');
    expect(fake.sent).toHaveLength(0);
    await Parent.updateOne({ _id: w.parent.id }, { 'notifyPrefs.grades': true });
    await ParentLink.updateOne({ _id: w.link.id }, { 'notify.grades': false });
    await ParentGradeJob.updateMany({}, { status: 'pending' });
    await flushGrades('2026-11-18T07:10:00Z');
    expect(fake.sent).toHaveLength(0);
    await ParentLink.updateOne({ _id: w.link.id }, { 'notify.grades': true });
    await ParentGradeJob.updateMany({}, { status: 'pending' });
    await flushGrades('2026-11-18T07:10:00Z');
    expect(fake.sent).toHaveLength(1);

    await resetSent();
    await w.setCfg({ enabled: true, gradeNotify: 'digest', absenceNotify: { mode: 'off' } });
    await ParentLink.updateOne({ _id: w.link.id }, { 'notify.digest': false });
    await flushDigest(EVENING);
    expect(fake.sent).toHaveLength(0);
    resetDigestMemory();
    await ParentLink.updateOne({ _id: w.link.id }, { 'notify.digest': true });
    await Parent.updateOne({ _id: w.parent.id }, { 'notifyPrefs.digest': false });
    await flushDigest('2026-11-18T14:01:00Z');
    expect(fake.sent).toHaveLength(0);
  });

  it('o‘chirilgan maktab (isActive=false): yakun yo‘q', async () => {
    const w = await world({ gradeNotify: 'digest' });
    await grade(w, w.student, 5, { event: false });
    await School.updateOne({ _id: w.school.id }, { isActive: false });
    await flushDigest(EVENING);
    expect(fake.sent).toHaveLength(0);
  });

  it('boshqa maktab ma‘lumoti ko‘rinmaydi; xodim outbox’iga hech narsa yozilmaydi', async () => {
    const w = await world({ gradeNotify: 'digest' });
    const w2 = await otherSchool(w, 'm3', { gradeNotify: 'digest' }, 555, '+998908880000');
    await grade(w2, w2.student, 2, { event: false });
    await flushDigest(EVENING);
    expect(fake.sent.map((s) => s.chatId)).toEqual([555]);
    expect(await TelegramOutbox.countDocuments()).toBe(0);
  });
});

describe('matnlar (3 til)', () => {
  const child = { fullName: 'Karimov <Aziz>', className: '5-A', schoolName: null };
  it('baho: uz-Latn, uz-Cyrl, ru; HTML escape', () => {
    const g = { child, date: DAY, today: DAY, subject: 'Fan & <b>', value: 5 };
    expect(gradeText('uz-Latn', g)).toBe(
      'Karimov &lt;Aziz&gt; (5-A) bugun Fan &amp; &lt;b&gt; fanidan 5 baho oldi.',
    );
    expect(gradeText('uz-Cyrl', g)).toContain('баҳо олди');
    expect(gradeText('ru', { ...g, today: '2026-11-19' })).toBe(
      'Karimov &lt;Aziz&gt; (5-A) 18.11.2026 получил(а) оценку 5 по предмету Fan &amp; &lt;b&gt;.',
    );
  });

  it('yakun: har tilda sarlavha, bo‘limlar va dars raqamlari', () => {
    const c = {
      child,
      grades: [{ subject: 'Matematika', values: [5, 4] }],
      conduct: [{ type: null, value: null }],
      attendance: { absent: [1, 2], late: [3], excused: [] },
    };
    const uz = digestText('uz-Latn', DAY, [c]);
    expect(uz).toContain('Kunlik yakun, 18.11.2026');
    expect(uz).toContain('Matematika — 5, 4');
    expect(uz).toContain('kelmadi (1, 2-darslar); kechikdi (3-dars)');
    const cy = digestText('uz-Cyrl', DAY, [c]);
    expect(cy).toContain('Кунлик якун');
    expect(cy).toContain('келмади (1, 2-дарслар)');
    const ru = digestText('ru', DAY, [c]);
    expect(ru).toContain('Итоги дня');
    expect(ru).toContain('Оценки: Matematika — 5, 4');
    expect(ru).toContain('отсутствовал(а) (уроки 1, 2)');
  });

  it('ota-ona tili (ru) bo‘yicha yuboriladi', async () => {
    const w = await world({ gradeNotify: 'instant' });
    await Parent.updateOne({ _id: w.parent.id }, { locale: 'ru' });
    await grade(w, w.student, 4);
    await flushGrades('2026-11-18T07:10:00Z');
    expect(texts()[0]).toContain('получил(а) оценку 4');
  });
});

describe('sozlamalar va ota-ona sozlamalari', () => {
  it('parents sozlamasi: yangi maydonlar, \\d regex (1d:30 -> 400), faqat superadmin; eski override buzilmaydi', async () => {
    const w = await world();
    await makeUser({ username: 'sa2', role: 'superadmin' });
    await makeUser({
      username: 'adm2',
      role: 'school_admin',
      schoolId: w.school.id,
      permissions: ['parents.manage'],
    });
    const sa = (await login('sa2')).token;
    const adm = (await login('adm2')).token;
    const put = (token: string, values: unknown) =>
      request(app)
        .put('/api/v1/settings/parents')
        .set(bearer(token))
        .send({ scope: 'school', schoolId: w.school.id, values });
    for (const bad of ['1d:30', '0d:00', '24:00', '19:60', '7:00', '19-00', 'ab:cd']) {
      expect((await put(sa, { digestTime: bad })).status, bad).toBe(400);
    }
    expect((await put(sa, { gradeNotify: 'sometimes' })).status).toBe(400);
    expect((await put(sa, { examNotify: 'yes' })).status).toBe(400);
    const ok = await put(sa, {
      enabled: true,
      gradeNotify: 'low_instant',
      digestTime: '20:30',
      digestIncludeConduct: false,
      digestIncludeAttendance: false,
      examNotify: false,
    });
    expect(ok.status).toBe(200);
    expect(await settingsService.getEffectiveParents(w.school.id)).toMatchObject({
      gradeNotify: 'low_instant',
      digestTime: '20:30',
      digestIncludeConduct: false,
      digestIncludeAttendance: false,
      examNotify: false,
    });
    expect([401, 403]).toContain((await put(adm, { gradeNotify: 'off' })).status);
    await Setting.updateOne(
      { scope: 'school', schoolId: w.school.id, key: 'parents' },
      { value: { enabled: true, absenceNotify: { mode: 'immediate' } } },
    );
    expect(await settingsService.getEffectiveParents(w.school.id)).toMatchObject({
      gradeNotify: 'digest',
      digestTime: '19:00',
      digestIncludeConduct: true,
      digestIncludeAttendance: true,
      examNotify: true,
    });
  });

  it('GET|PATCH /parent/notify-prefs: yangi maydonlar va available; begona link 404', async () => {
    const w = await world({ gradeNotify: 'low_instant' });
    const p = await makeParent({ phone: '+998935550001' });
    await Parent.updateOne({ _id: p.id }, { 'telegram.chatId': 777, phoneVerifiedAt: new Date() });
    const link = await linkParent(p.id, w.student);
    const { token } = await parentLogin('+998935550001');
    const g = await request(app).get('/api/v1/parent/notify-prefs').set(parentBearer(token));
    expect(g.body.data).toMatchObject({
      telegramLinked: true,
      attendance: true,
      grades: true,
      digest: true,
      exams: true,
      available: { attendance: false, grades: true, digest: true, exams: true },
    });
    expect(g.body.data.children[0]).toMatchObject({
      linkId: link.id,
      grades: true,
      digest: true,
      exams: true,
      available: { grades: true, digest: true },
    });
    const pr = await request(app)
      .patch('/api/v1/parent/notify-prefs')
      .set(parentBearer(token))
      .send({ grades: false, digest: false, exams: false, children: [{ linkId: link.id, grades: false }] });
    expect(pr.status).toBe(200);
    expect(pr.body.data).toMatchObject({ grades: false, digest: false, exams: false, attendance: true });
    expect(pr.body.data.children[0]).toMatchObject({ grades: false, digest: true, attendance: true });
    expect((await Parent.findById(p.id))?.notifyPrefs).toMatchObject({ grades: false, digest: false });
    expect((await ParentLink.findById(link.id))?.notify).toMatchObject({ grades: false, digest: true });
    const foreign = await request(app)
      .patch('/api/v1/parent/notify-prefs')
      .set(parentBearer(token))
      .send({ children: [{ linkId: w.link.id, digest: false }] });
    expect(foreign.status).toBe(404);
    expect((await ParentLink.findById(w.link.id))?.notify?.digest).toBe(true);
    for (const body of [
      { children: [{ linkId: link.id }] },
      { grades: 'x' },
      { children: [{ linkId: link.id, foo: 1 }] },
    ]) {
      const r = await request(app).patch('/api/v1/parent/notify-prefs').set(parentBearer(token)).send(body);
      expect(r.status).toBe(400);
    }
  });

  it('eski hujjat (notifyPrefs/notify da yangi kalit yo‘q) = yoqilgan', async () => {
    const w = await world({ gradeNotify: 'instant' });
    await Parent.collection.updateOne({ _id: w.parent._id as never }, { $set: { notifyPrefs: { attendance: true } } });
    await ParentLink.collection.updateOne({ _id: w.link._id as never }, { $set: { notify: { attendance: true } } });
    await grade(w, w.student, 3);
    await flushGrades('2026-11-18T07:10:00Z');
    expect(fake.sent).toHaveLength(1);
  });

  it('botda /sozlamalar yangi tugmalar va callback', async () => {
    const w = await world({ gradeNotify: 'low_instant' });
    const r = (await say(textMsg(111, '/sozlamalar'))) as { text: string; keyboard: { data: string }[][] };
    expect(r.text).toContain('Baho xabarlari (darhol)');
    expect(r.text).toContain('Kunlik yakun');
    expect(r.text).not.toContain('Davomat xabarlari');
    const datas = r.keyboard.flat().map((b) => b.data);
    expect(datas).toEqual(
      expect.arrayContaining(['pn:g', 'pn:d', 'pn:e', `pn:cg:${w.link.id}`, `pn:cd:${w.link.id}`, `pn:ce:${w.link.id}`]),
    );
    for (const d of datas) expect(Buffer.byteLength(d)).toBeLessThanOrEqual(64);
    const a = await handleParentCallback({ chatId: 111, chatType: 'private', data: 'pn:g' });
    expect(a?.answer).toBe('Saqlandi');
    expect((await Parent.findById(w.parent.id))?.notifyPrefs?.grades).toBe(false);
    await handleParentCallback({ chatId: 111, chatType: 'private', data: `pn:cd:${w.link.id}` });
    expect((await ParentLink.findById(w.link.id))?.notify?.digest).toBe(false);
    expect(await handleParentCallback({ chatId: 111, chatType: 'private', data: 'pn:zz' })).toBeNull();
  });
});
