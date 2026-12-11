import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Parent } from '../src/models/Parent';
import { ParentAnnouncement } from '../src/models/ParentAnnouncement';
import { ParentAnnouncementImage } from '../src/models/ParentAnnouncementImage';
import { ParentAnnouncementReceipt } from '../src/models/ParentAnnouncementReceipt';
import { ParentTelegramOutbox } from '../src/models/ParentTelegramOutbox';
import {
  newStorageName,
  setImagesDir,
} from '../src/modules/parent-announcements/announcements.images.storage';
import { processAnnouncementsOnce } from '../src/modules/parent-announcements/announcements.worker';
import { TelegramApiError } from '../src/modules/telegram/telegram.client';
import {
  parentTelegramNotify,
  processParentOutboxOnce,
} from '../src/modules/telegram/telegram.parent-outbox';
import { clock } from '../src/utils/clock';
import { app, bearer, login, makeSchool, makeUser, useTestDb } from './helpers';
import { startParentBot } from './helpers/parent-telegram';
import { linkParent, makeParent, setupSchool } from './helpers/parents';
import { FakeTelegram, uninstallTelegram } from './helpers/telegram';

useTestDb();

const T0 = '2026-11-18T07:00:00Z';
const FAR = new Date('2027-06-01T00:00:00Z');
let dir: string;
let fake: FakeTelegram;
let schoolId: Types.ObjectId;
let annId: Types.ObjectId;
let pid: string;
let pid2: string;
let seq = 0;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ann-img-tg-'));
  setImagesDir(dir);
});
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
  await uninstallTelegram();
});
beforeEach(async () => {
  clock.set(() => new Date(T0));
  fake = await startParentBot();
  pid = (await makeParent({ phone: '+998901234567', password: null })).id;
  pid2 = (await makeParent({ phone: '+998931112233', password: null })).id;
  for (const [id, chat] of [
    [pid, 111],
    [pid2, 222],
  ] as const) {
    await Parent.updateOne(
      { _id: id },
      { 'telegram.chatId': chat, 'telegram.linkedAt': new Date(), phoneVerifiedAt: new Date() },
    );
  }
  schoolId = (await makeSchool(`img${++seq}`))._id;
  annId = (
    await ParentAnnouncement.create({
      schoolId,
      authorId: new Types.ObjectId(),
      authorRole: 'school_admin',
      audience: { type: 'school' },
      title: 'T',
      body: 'B',
      status: 'sent',
    })
  )._id;
});
afterEach(() => clock.reset());

/** Rasm yozuvi + (ixtiyoriy) diskdagi fayl */
async function addImage(
  order: number,
  o: { file?: boolean; tgFileId?: string | null; announcementId?: Types.ObjectId } = {},
) {
  const storageName = newStorageName();
  if (o.file !== false) await fs.writeFile(path.join(dir, storageName), Buffer.from([0xff, 0xd8]));
  return ParentAnnouncementImage.create({
    schoolId,
    announcementId: o.announcementId ?? annId,
    status: 'ready',
    order,
    storageName,
    thumbName: newStorageName(),
    tgFileId: o.tgFileId ?? null,
    createdBy: new Types.ObjectId(),
  });
}

const KB = [[{ text: 'Tanishdim', data: 'ann_ack:x' }]];
const enqueue = (parentId: string, text: string, extra: Record<string, unknown> = {}) =>
  parentTelegramNotify.enqueue({
    parentId,
    text,
    kind: 'announcement',
    parseMode: 'HTML',
    replyMarkup: KB,
    mediaAnnId: annId,
    ...extra,
  });
const flush = () => processParentOutboxOnce(FAR);
const LONG = 'u'.repeat(1500);

describe("e'lon rasmlari Telegramga", () => {
  it('rasmsiz e’lon: eski xatti-harakat (faqat sendMessage, rasm chaqiruvi yo‘q)', async () => {
    await parentTelegramNotify.enqueue({
      parentId: pid,
      text: 'salom',
      kind: 'announcement',
      parseMode: 'HTML',
      replyMarkup: KB,
    });
    expect(await flush()).toMatchObject({ sent: 1 });
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0].opts?.replyMarkup).toEqual(KB);
    expect(fake.photos).toHaveLength(0);
    expect(fake.albums).toHaveLength(0);
  });

  it('mediaAnnId bor, lekin e’londa rasm yo‘q: oddiy matn', async () => {
    await enqueue(pid, 'salom');
    await flush();
    expect(fake.sent).toHaveLength(1);
    expect(fake.photos).toHaveLength(0);
  });

  it('1 rasm + qisqa matn: bitta sendPhoto (caption + tugmalar), matn xabari yo‘q; file_id saqlanadi', async () => {
    const img = await addImage(0);
    await enqueue(pid, 'qisqa <b>matn</b>');
    expect(await flush()).toMatchObject({ sent: 1 });
    expect(fake.sent).toHaveLength(0);
    expect(fake.photos).toHaveLength(1);
    const p = fake.photos[0];
    expect(p.chatId).toBe(111);
    expect('path' in p.photo).toBe(true);
    expect(p.opts).toMatchObject({
      caption: 'qisqa <b>matn</b>',
      parseMode: 'HTML',
      replyMarkup: KB,
    });
    expect((await ParentAnnouncementImage.findById(img._id))?.tgFileId).toBe('tgfile-1');
    expect((await ParentTelegramOutbox.findOne())?.status).toBe('sent');
  });

  it('1 rasm + uzun matn: tugmasiz sendPhoto, keyin tugmali matn', async () => {
    await addImage(0);
    await enqueue(pid, LONG);
    await flush();
    expect(fake.photos).toHaveLength(1);
    expect(fake.photos[0].opts?.caption).toBeUndefined();
    expect(fake.photos[0].opts?.replyMarkup).toBeUndefined();
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0].opts?.replyMarkup).toEqual(KB);
    expect(fake.sent[0].text).toBe(LONG);
  });

  it('3 rasm: sendMediaGroup (order tartibida), keyin tugmali matn', async () => {
    const b = await addImage(1);
    const a = await addImage(0);
    const c = await addImage(2);
    await enqueue(pid, 'qisqa');
    await flush();
    expect(fake.albums).toHaveLength(1);
    expect(fake.photos).toHaveLength(0);
    expect(fake.albums[0].items).toHaveLength(3);
    const names = fake.albums[0].items.map((i) => ('path' in i ? path.basename(i.path) : ''));
    expect(names).toEqual([a, b, c].map((x) => x.storageName));
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0].opts?.replyMarkup).toEqual(KB);
    const ids = (await ParentAnnouncementImage.find().sort({ order: 1 })).map((i) => i.tgFileId);
    expect(ids).toEqual(['tgfile-1', 'tgfile-2', 'tgfile-3']);
  });

  it('matn xatosidan keyin retry albomni takrorlamaydi', async () => {
    await addImage(0);
    await addImage(1);
    await enqueue(pid, 'qisqa');
    fake.sendErrors.push(new TelegramApiError('boom', { code: 500 }));
    expect(await flush()).toMatchObject({ sent: 0, retried: 1 });
    expect(fake.albums).toHaveLength(1);
    const row = await ParentTelegramOutbox.findOne();
    expect(row?.status).toBe('pending');
    expect(row?.mediaSentAt).toBeTruthy();
    expect(await processParentOutboxOnce(new Date(FAR.getTime() + 3_600_000))).toMatchObject({
      sent: 1,
    });
    expect(fake.albums).toHaveLength(1);
    expect(fake.sent).toHaveLength(1);
  });

  it('ikkinchi ota-onaga file_id bilan yuboriladi (diskdan emas)', async () => {
    const img = await addImage(0);
    await enqueue(pid, 'bir');
    await flush();
    await enqueue(pid2, 'ikki');
    await flush();
    expect(fake.photos).toHaveLength(2);
    expect('path' in fake.photos[0].photo).toBe(true);
    expect(fake.photos[1].photo).toEqual({ fileId: 'tgfile-1' });
    expect(fake.photos[1].chatId).toBe(222);
    expect((await ParentAnnouncementImage.findById(img._id))?.tgFileId).toBe('tgfile-1');
  });

  it('mavjud file_id ustiga yozilmaydi (faqat bo‘sh bo‘lsa saqlanadi)', async () => {
    const img = await addImage(0, { tgFileId: 'OLD' });
    await enqueue(pid, 'bir');
    await flush();
    expect(fake.photos[0].photo).toEqual({ fileId: 'OLD' });
    expect((await ParentAnnouncementImage.findById(img._id))?.tgFileId).toBe('OLD');
  });

  it('noto‘g‘ri file_id: bir marta diskdan qayta yuboriladi va yangilanadi', async () => {
    const img = await addImage(0, { tgFileId: 'BAD' });
    fake.badFileIds.add('BAD');
    await enqueue(pid, 'bir');
    expect(await flush()).toMatchObject({ sent: 1 });
    expect(fake.photos).toHaveLength(1);
    expect('path' in fake.photos[0].photo).toBe(true);
    expect((await ParentAnnouncementImage.findById(img._id))?.tgFileId).toBe('tgfile-1');
  });

  it('albomda noto‘g‘ri file_id: butun albom diskdan qayta yuboriladi', async () => {
    const a = await addImage(0, { tgFileId: 'BAD' });
    const b = await addImage(1, { tgFileId: 'GOOD' });
    fake.badFileIds.add('BAD');
    await enqueue(pid, 'bir');
    await flush();
    expect(fake.albums).toHaveLength(1);
    expect(fake.albums[0].items.every((i) => 'path' in i)).toBe(true);
    expect((await ParentAnnouncementImage.findById(a._id))?.tgFileId).toBe('tgfile-1');
    expect((await ParentAnnouncementImage.findById(b._id))?.tgFileId).toBe('tgfile-2');
  });

  it('fayl yo‘q va file_id yo‘q: faqat matn (xabar yo‘qolmaydi)', async () => {
    await addImage(0, { file: false });
    await enqueue(pid, 'qisqa');
    expect(await flush()).toMatchObject({ sent: 1 });
    expect(fake.photos).toHaveLength(0);
    expect(fake.albums).toHaveLength(0);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0].opts?.replyMarkup).toEqual(KB);
  });

  it('withdrawn e’lon: hech narsa yuborilmaydi, qator failed/withdrawn', async () => {
    await addImage(0);
    await enqueue(pid, 'qisqa');
    await ParentAnnouncement.updateOne({ _id: annId }, { status: 'withdrawn' });
    expect(await flush()).toMatchObject({ sent: 0, failed: 1 });
    expect(fake.photos).toHaveLength(0);
    expect(fake.sent).toHaveLength(0);
    expect(await ParentTelegramOutbox.findOne()).toMatchObject({
      status: 'failed',
      lastError: 'withdrawn',
    });
  });

  it('recordAnnouncementDelivery: receipt rasm yuborilgach sent bo‘ladi', async () => {
    await addImage(0);
    const rc = await ParentAnnouncementReceipt.create({
      announcementId: annId,
      schoolId,
      parentId: pid,
      linkIds: [],
      tg: 'queued',
    });
    await enqueue(pid, 'qisqa', { refId: rc._id });
    await flush();
    expect((await ParentAnnouncementReceipt.findById(rc._id))?.tg).toBe('sent');
  });

  it('fon ishi: rasmli e’lon outbox qatoriga mediaAnnId yozadi, rasmsizga yozmaydi', async () => {
    const w = await setupSchool(`imgw${++seq}`);
    const adm = await makeUser({
      username: `imgadm${seq}`,
      role: 'school_admin',
      schoolId: w.school.id,
      permissions: ['parents.announce'],
    });
    const tok = (await login(adm.username)).token;
    const p = await makeParent({ phone: '+998909998877' });
    await Parent.updateOne(
      { _id: p.id },
      { 'telegram.chatId': 333, 'telegram.linkedAt': new Date(), phoneVerifiedAt: new Date() },
    );
    await linkParent(p.id, w.student);
    const post = () =>
      request(app)
        .post('/api/v1/parent-announcements')
        .set(bearer(tok))
        .send({ title: 'Sarlavha', body: 'Matn', audience: { type: 'school' } });
    const r1 = await post();
    expect(r1.status).toBe(201);
    await ParentAnnouncementImage.create({
      schoolId: w.school._id,
      announcementId: r1.body.data.id,
      status: 'ready',
      storageName: newStorageName(),
      thumbName: newStorageName(),
      createdBy: adm._id,
    });
    await processAnnouncementsOnce();
    const row = await ParentTelegramOutbox.findOne({ chatId: 333 });
    expect(String(row?.mediaAnnId)).toBe(r1.body.data.id);
    await ParentTelegramOutbox.deleteMany({});
    const r2 = await post();
    await processAnnouncementsOnce();
    const row2 = await ParentTelegramOutbox.findOne({
      dedupeKey: new RegExp(`^ann:${r2.body.data.id}:`),
    });
    expect(row2).toBeTruthy();
    expect(row2?.mediaAnnId).toBeUndefined();
  });
});
