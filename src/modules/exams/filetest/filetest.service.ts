import { Types } from 'mongoose';
import { z } from 'zod';
import type { Ctx } from '../../../core/context';
import { AppError } from '../../../core/errors';
import { objectIdSchema } from '../../../core/validators';
import { ExamAttempt } from '../../../models/ExamAttempt';
import { ExamFile, type ExamFileDoc } from '../../../models/ExamFile';
import { ExamSession, type ExamSessionDoc } from '../../../models/ExamSession';
import { clock } from '../../../utils/clock';
import { isId } from '../../../utils/helpers';
import { resolveExamScope } from '../exams.scope';
import { isCreator, isSupervisor } from '../sessions/sessions.service';
import {
  blockHasBank,
  blockHasFile,
  attemptContentOf,
  blockQuestionCount,
  groupContentOf,
  groupFileTestOf,
  normalizeBlocks,
  type NBlock,
  type NGroup,
} from '../blocks/blocks.core';
import {
  assertUnlocked,
  audit,
  lockOf,
  resolveGroupFor,
  writeGuard,
  type Role,
} from '../blocks/blocks.service';
import {
  DEFAULT_OPTIONS,
  MAX_ACCEPTED,
  MAX_ACCEPTED_LEN,
  MAX_FILES_PER_VARIANT,
  MAX_KEY_ITEMS,
  MAX_POINTS,
  MIN_POINTS,
  OPTION_LETTERS,
  VARIANT_LETTERS,
  fileQid,
  fileTestCount,
  fileTestSummary,
  insertBlockItems,
  nextFileCode,
  orderOfVariant,
  parseFileQid,
  parseKeyText,
  validateFileTest,
  type FileTest,
  type ValidationIssue,
} from './filetest.core';
import { assertFilesExist } from './filetest.guard';
import {
  commitFile,
  deleteFiles,
  expireFiles,
  inspectUpload,
  recommitFile,
} from './filetest.storage';

const oid = (s: string) => new Types.ObjectId(s);
const notFoundBlock = () => AppError.notFound('Blok topilmadi');

// ---------- Kirish sxemalari ----------
const points = z.number().min(MIN_POINTS).max(MAX_POINTS);
const no = z.number().int().min(1).max(MAX_KEY_ITEMS);
const keyItem = z.discriminatedUnion('type', [
  z
    .object({
      no,
      type: z.literal('choice'),
      options: z.number().int().min(2).max(6).default(DEFAULT_OPTIONS),
      correct: z.array(z.enum(OPTION_LETTERS)).max(6),
      points: points.default(1),
    })
    .strict(),
  z
    .object({
      no,
      type: z.literal('short'),
      accepted: z.array(z.string().max(MAX_ACCEPTED_LEN)).max(MAX_ACCEPTED),
      points: points.default(1),
    })
    .strict(),
]);
const variant = z
  .object({
    letter: z.enum(VARIANT_LETTERS),
    kind: z.enum(['pdf', 'image']),
    files: z.array(objectIdSchema).max(MAX_FILES_PER_VARIANT),
    key: z.array(keyItem).max(MAX_KEY_ITEMS),
  })
  .strict();
export const fileTestBody = z
  .object({
    delivery: z.enum(['screen', 'paper']).default('screen'),
    variants: z.array(variant).max(VARIANT_LETTERS.length),
  })
  .strict();
export type FileTestBody = z.output<typeof fileTestBody>;

export const parseKeyBody = z
  .object({
    text: z.string().max(20_000),
    options: z.number().int().min(2).max(6).optional(),
    points: points.optional(),
  })
  .strict();

/** Rejimni almashtirish: `from` - mijoz ko'rgan joriy rejim (boshqa o'qituvchi allaqachon almashtirgan bo'lsa 409) */
export const contentBody = z
  .object({ content: z.enum(['bank', 'file']), from: z.enum(['bank', 'file']) })
  .strict();
export type ContentBody = z.output<typeof contentBody>;

/**
 * Guruhli fayl blokida endpointlar guruhni QUERY da oladi: `?groupId=<guruh id>` (guruhli blokda majburiy, guruhsiz blokda
 * taqiqlangan; yagona istisno: GET file-test guruhsiz so'ralsa guruhlar xulosasi qaytadi).
 */
export const groupQuery = z
  .object({
    groupId: z
      .string()
      .regex(/^[0-9a-f]{24}$/)
      .optional(),
  })
  .strip();
export type GroupQuery = z.output<typeof groupQuery>;

export const variantCorrectBody = z
  .object({ blockId: z.string().regex(/^[0-9a-f]{24}$/), variant: z.enum(VARIANT_LETTERS) })
  .strict();

/**
 * Guruhni aniqlaydi va ruxsatni tekshiradi (bank savollaridagi guruh ruxsati bilan bir xil mantiq: resolveGroupFor).
 * Guruhsiz blok: groupId taqiqlangan (null qaytadi). Guruhli blok: groupId majburiy; tuzuvchi hammasi, o'qituvchi
 * faqat teacherId = o'zi bo'lgan guruh (aks holda 403), guruh yo'q: 404.
 */
function fileGroupOf(
  b: NBlock,
  role: Role,
  actorId: string,
  groupId?: string | null,
): NGroup | null {
  if (b.groupsEnabled && !groupId) {
    throw AppError.validation('Guruhni tanlang', [
      { path: 'groupId', message: 'Guruhli blokda groupId berilishi shart' },
    ]);
  }
  const gid = resolveGroupFor(b, role, actorId, groupId);
  return gid ? (b.groups.find((g) => g.groupId === gid) ?? null) : null;
}

/** Faol fayl testi: guruhli blokda guruhniki (yetkazish blokdan), aks holda blokniki */
const activeFileTest = (b: NBlock, g: NGroup | null): FileTest | null =>
  g ? groupFileTestOf(b, g) : b.fileTest;

const toValidation = (issues: ValidationIssue[]) =>
  AppError.validation(
    issues[0]!.message,
    issues.map((i) => ({ path: i.path, message: i.message })),
  );

// ---------- Kirish ----------
/** Tuzuvchi (ma'muriyat yoki imtihon yaratuvchisi) yoki shu blokka biriktirilgan o'qituvchi; aks holda 404 */
export async function fileBlockAccess(
  ctx: Ctx,
  schoolId: string,
  sessionId: string,
  blockId: string,
) {
  const scope = await resolveExamScope(ctx.actor, schoolId);
  const s: ExamSessionDoc | null = isId(sessionId)
    ? await ExamSession.findOne({ _id: sessionId, schoolId, isDeleted: { $ne: true } })
    : null;
  if (!s) throw notFoundBlock();
  const b = normalizeBlocks(s).find((x) => x.blockId === blockId && !x.legacy);
  if (!b) throw notFoundBlock();
  const manager = scope.all || isCreator(s, ctx.actor);
  if (!manager && !b.contributors.includes(ctx.actor.id)) throw notFoundBlock();
  const role: Role = manager ? 'composer' : 'contributor';
  return { s, b, role };
}

/**
 * Fayl + kalit usulini talab qiladi. Guruhli blokda `g` berilsa shu guruhning samarali usuli, berilmasa kamida bitta
 * fayl guruhi; guruhsiz blokda blok usuli.
 */
function assertFileMode(b: NBlock, g?: NGroup | null) {
  const file = b.groupsEnabled
    ? g
      ? groupContentOf(b, g) === 'file'
      : blockHasFile(b)
    : b.content === 'file';
  if (!file) {
    throw AppError.conflict('Blok "Fayl + kalit" rejimida emas: avval shu rejimni tanlang');
  }
}

// ---------- Ko'rinish ----------
const fileDto = (
  f: Pick<ExamFileDoc, 'kind' | 'contentType' | 'size' | 'width' | 'height' | 'pages' | 'state'> & {
    id: string;
  },
) => ({
  id: f.id,
  kind: f.kind,
  contentType: f.contentType,
  size: f.size,
  width: f.width,
  height: f.height,
  pages: f.pages,
  /** 'ready': diskda; 'expired': muddati tugagan (kalit saqlangan); 'pending': yuklanmoqda */
  state: f.state,
});

async function viewOf(schoolId: string, sessionId: string, b: NBlock, g: NGroup | null) {
  const ft = activeFileTest(b, g);
  const ids = (ft?.variants ?? []).flatMap((v) => v.files);
  const files = ids.length
    ? await ExamFile.find({ schoolId, sessionId, _id: { $in: ids.map(oid) } }).lean()
    : [];
  const byId = new Map(files.map((f) => [String(f._id), f]));
  return {
    delivery: ft?.delivery ?? b.fileTest?.delivery ?? 'screen',
    variants: (ft?.variants ?? []).map((v) => ({
      letter: v.letter,
      kind: v.kind,
      files: v.files.map((id) => {
        const f = byId.get(id);
        return f
          ? fileDto({ ...f, id })
          : {
              id,
              kind: v.kind,
              contentType: '',
              size: 0,
              width: 0,
              height: 0,
              pages: 0,
              state: 'expired' as const,
            };
      }),
      key: v.key,
    })),
    questions: fileTestCount(ft),
  };
}

/** Guruhli blokda guruhlar xulosasi (kalitsiz): har guruh qancha savol/variant/fayl, to'liqmi, tahrir qila oladimi */
function groupsOverview(b: NBlock, role: Role, actorId: string, locked: boolean) {
  const delivery = b.fileTest?.delivery ?? 'screen';
  return b.groups.map((g) => {
    const ft = groupFileTestOf(b, g);
    const content = groupContentOf(b, g);
    return {
      id: g.groupId,
      name: g.name,
      teacherId: g.teacherId,
      mine: g.teacherId === actorId,
      canEdit: !locked && (role === 'composer' || g.teacherId === actorId),
      /** SAMARALI usul (guruhning o'zi yoki blokniki) va guruhning o'z usuli (null = blok usuliga ergashadi) */
      content,
      ownContent: g.content,
      ...fileTestSummary(ft ?? { delivery, variants: [] }),
      /** Guruh testi rejalashtirishga tayyormi (strict tekshiruvdan o'tadimi); bank guruhida fayl talab qilinmaydi */
      complete: content === 'file' ? validateFileTest(ft, true).length === 0 : true,
    };
  });
}

/**
 * Guruh testini atomik yozadi: filtrda `groupsRev` (guruhlar tahriri bilan poyga: biri o'tadi, ikkinchisi qayta
 * o'qib urinadi), guruh mavjudligi va (o'qituvchi uchun) guruh egasi. Yozilgani: guruh `fileTest`i (faqat variantlar),
 * guruh kodi (birinchi marta atomik beriladi), blok yetkazish usuli va maqsad (eng kam to'ldirilgan guruh kaliti).
 * Qaytadi: guruhning oldingi testi (olib tashlangan fayllarni o'chirish uchun).
 */
async function putGroupTest(
  ctx: Ctx,
  schoolId: string,
  s0: ExamSessionDoc,
  b0: NBlock,
  role: Role,
  g0: NGroup,
  ft: FileTest,
): Promise<FileTest | null> {
  let s = s0;
  let b = b0;
  let g = g0;
  for (let i = 0; i < 4; i++) {
    if (i > 0) {
      // Poyga: yangi holatni o'qib, qulf va ruxsatni qayta tekshiramiz
      const a = await fileBlockAccess(ctx, schoolId, String(s0._id), b0.blockId);
      s = a.s;
      b = a.b;
      assertFileMode(b);
      assertUnlocked(s, b, a.role);
      g = fileGroupOf(b, a.role, ctx.actor.id, g0.groupId)!;
      assertFileMode(b, g);
    }
    const code = g.fileCode ?? nextFileCode(b.groups.map((x) => x.fileCode));
    const after = b.groups.map((x) =>
      x.groupId === g.groupId
        ? { ...x, fileTest: { delivery: ft.delivery, variants: ft.variants } }
        : x,
    );
    // Maqsad = eng kam to'ldirilgan guruh kaliti (faqat fayl guruhlari bo'lsa; aralash blokda bank maqsadi tegilmaydi)
    const afterBlock = { ...b, groups: after.map((x) => ({ ...x, content: x.content })) };
    const target = blockHasBank(afterBlock)
      ? null
      : Math.min(...after.map((x) => fileTestCount(x.fileTest)));
    const guard = writeGuard(ctx, role, b.blockId, clock.now(), 'file', g.groupId) as {
      blocks: { $elemMatch: Record<string, unknown> };
    };
    const em = guard.blocks.$elemMatch;
    em.groupsEnabled = true;
    em.groupsRev = b.groupsRev ? b.groupsRev : { $in: [0, null] };
    em.groups = {
      $elemMatch: {
        groupId: g.groupId,
        ...(role === 'composer' ? {} : { teacherId: oid(ctx.actor.id) }),
      },
    };
    const r = await ExamSession.updateOne(
      { _id: s._id, schoolId, status: 'draft', isDeleted: { $ne: true }, ...guard },
      {
        $set: {
          'blocks.$.groups.$[g].fileTest': { variants: ft.variants } as never,
          'blocks.$.groups.$[g].fileCode': code,
          // Yetkazish butun blok uchun bitta; blokning o'z (yashirin) variantlari tegilmaydi
          'blocks.$.fileTest': {
            delivery: ft.delivery,
            variants: b.fileTest?.variants ?? [],
          } as never,
          ...(target === null ? {} : { 'blocks.$.targetCount': target }),
          'blocks.$.groupsRev': (b.groupsRev ?? 0) + 1,
        },
      },
      { arrayFilters: [{ 'g.groupId': g.groupId }] },
    );
    if (r.matchedCount) return g.fileTest;
  }
  throw AppError.conflict(
    'Guruhlar boshqa foydalanuvchi tomonidan o‘zgartirilgan: sahifani yangilang',
  );
}

export const fileTestService = {
  /**
   * Blok fayl testi: variantlar, fayllar va KALIT (faqat tuzuvchi/biriktirilgan o'qituvchi). Guruhli blokda
   * `groupId` bilan shu guruh testi; groupId siz: faqat guruhlar xulosasi (variantlar bo'sh, kalit yo'q).
   */
  async get(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    groupId?: string | null,
  ) {
    const { s, b, role } = await fileBlockAccess(ctx, schoolId, sessionId, blockId);
    const lock = lockOf(s, b, clock.now(), role);
    const overview = b.groupsEnabled && !groupId;
    const g = overview ? null : fileGroupOf(b, role, ctx.actor.id, groupId);
    return {
      role,
      content: b.content,
      locked: lock !== null,
      lockReason: lock,
      status: b.status,
      readyBy: b.readyBy,
      hasBank:
        b.bankCount > 0 || b.items.length + b.contribQuestions.length + b.contribRules.length > 0,
      hasFile: b.groupsEnabled
        ? b.groups.some((x) =>
            (x.fileTest?.variants ?? []).some((v) => v.key.length || v.files.length),
          )
        : (b.fileTest?.variants ?? []).some((v) => v.key.length > 0 || v.files.length > 0),
      groupsEnabled: b.groupsEnabled,
      groupsEqual: b.groupsEqual,
      groupId: g?.groupId ?? null,
      /** Tanlangan guruhning SAMARALI usuli va o'z usuli (guruhsiz yoki xulosa: yo'q) */
      ...(g ? { groupContent: groupContentOf(b, g), groupOwnContent: g.content } : {}),
      ...(b.groupsEnabled ? { groups: groupsOverview(b, role, ctx.actor.id, lock !== null) } : {}),
      ...(overview
        ? {
            delivery: b.fileTest?.delivery ?? 'screen',
            variants: [],
            questions: 0,
          }
        : await viewOf(schoolId, sessionId, b, g)),
    };
  },

  /**
   * Blok usulini almashtirish (savollar banki <-> fayl+kalit). Faqat blok tahrirga ochiq bo'lganda (savollar bilan
   * bir xil qulflar). Boshqa usul mazmuni O'CHMAYDI (yashirin saqlanadi, qaytganda tiklanadi). Atomik: filtrda
   * joriy rejim bor, shuning uchun bir fanning ikki o'qituvchisi bir vaqtda almashtirsa faqat biri o'tadi.
   */
  async setContent(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    body: ContentBody,
  ) {
    const { s, b, role } = await fileBlockAccess(ctx, schoolId, sessionId, blockId);
    assertUnlocked(s, b, role);
    if (body.from !== b.content) {
      throw AppError.conflict(
        'Blok usuli boshqa foydalanuvchi tomonidan o‘zgartirilgan: sahifani yangilang',
      );
    }
    if (body.content === b.content) return fileTestService.get(ctx, schoolId, sessionId, blockId);
    // Guruhli blokda blok usuli = o'z usuli yo'q guruhlar uchun standart (o'z usulli guruhlar o'zgarmaydi)
    const ownUsul = b.groupsEnabled && b.groups.some((g) => g.content !== null);
    const set: Record<string, unknown> = {
      'blocks.$.content': body.content,
      // Usul o'zgardi: eski "tayyor" belgisi yangi mazmunga taalluqli emas
      'blocks.$.status': 'open',
      'blocks.$.readyBy': null,
    };
    if (body.content === 'file') {
      set['blocks.$.bankTarget'] = b.bankTarget ?? b.targetCount;
      // Guruhli blokda maqsad = eng kam to'ldirilgan guruh kaliti (guruhsiz: blok kaliti). O'z usuli bor guruhlar
      // (aralash blok) bo'lsa maqsad tegilmaydi: u bank maqsadi
      const have = blockQuestionCount({ ...b, content: 'file' });
      if (have > 0 && !ownUsul) set['blocks.$.targetCount'] = have;
    } else if (!ownUsul) {
      set['blocks.$.targetCount'] = b.bankTarget ?? b.targetCount;
    }
    const r = await ExamSession.updateOne(
      {
        _id: s._id,
        schoolId,
        status: 'draft',
        isDeleted: { $ne: true },
        ...writeGuard(ctx, role, blockId, clock.now(), body.from),
      },
      { $set: set },
    );
    if (!r.matchedCount) {
      const fresh = await ExamSession.findById(s._id).select('blocks').lean();
      const cur = (fresh?.blocks as { blockId: string; content?: string }[] | undefined)?.find(
        (x) => x.blockId === blockId,
      );
      if ((cur?.content ?? 'bank') !== body.from) {
        throw AppError.conflict(
          'Blok usuli boshqa foydalanuvchi tomonidan o‘zgartirilgan: sahifani yangilang',
        );
      }
      throw AppError.forbidden('Blok hozir tahrirlash uchun yopiq');
    }
    await audit(
      ctx,
      schoolId,
      'exam.block.content',
      sessionId,
      { content: body.from },
      {
        blockId,
        content: body.content,
      },
    );
    return fileTestService.get(ctx, schoolId, sessionId, blockId);
  },

  /**
   * Yetkazish, variantlar va kalitni TO'LIQ almashtiradi (qoralama; qulf qoidalari savollar banki bilan bir xil).
   * Guruhli blokda (`groupId`) faqat shu guruhning variantlari/kaliti/fayllari almashadi, yetkazish esa butun blok
   * uchun bitta (`block.fileTest.delivery`). Yozuv atomik: `groupsRev` bo'yicha optimistik (guruhlar tahriri bilan poyga).
   */
  async put(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    body: FileTestBody,
    groupId?: string | null,
  ) {
    const { s, b, role } = await fileBlockAccess(ctx, schoolId, sessionId, blockId);
    assertFileMode(b);
    assertUnlocked(s, b, role);
    const g0 = fileGroupOf(b, role, ctx.actor.id, groupId);
    assertFileMode(b, g0);
    const paper = body.delivery === 'paper';
    const ft: FileTest = {
      delivery: body.delivery,
      variants: body.variants.map((v) => ({
        letter: v.letter,
        kind: v.kind,
        // Qog'ozda fayl yuklanmaydi
        files: paper ? [] : v.files,
        key: v.key.map((k) =>
          k.type === 'short'
            ? {
                no: k.no,
                type: 'short' as const,
                accepted: k.accepted.map((a) => a.trim()),
                points: k.points,
              }
            : {
                no: k.no,
                type: 'choice' as const,
                options: k.options,
                correct: [...new Set(k.correct)].sort(),
                points: k.points,
              },
        ),
      })),
    };
    const issues = validateFileTest(ft, false);
    if (issues.length) throw toValidation(issues);
    const ids = ft.variants.flatMap((v) => v.files);
    await assertFilesExist(schoolId, sessionId, blockId, ids, g0?.groupId ?? null);
    let prev: FileTest | null;
    if (!g0) {
      prev = b.fileTest;
      const guard = writeGuard(ctx, role, blockId, clock.now(), 'file') as {
        blocks: { $elemMatch: Record<string, unknown> };
      };
      // Guruhli bo'lib qolgan blok: guruhsiz yozuv o'tmaydi (poyga)
      guard.blocks.$elemMatch.groupsEnabled = { $ne: true };
      const r = await ExamSession.updateOne(
        {
          _id: s._id,
          schoolId,
          status: 'draft',
          isDeleted: { $ne: true },
          ...guard,
        },
        {
          $set: {
            'blocks.$.fileTest': ft as never,
            // Maqsad = savollar soni (fayl rejimida alohida maqsad yo'q)
            'blocks.$.targetCount': fileTestCount(ft),
          },
        },
      );
      if (!r.matchedCount) {
        throw AppError.forbidden('Blok hozir tahrirlash uchun yopiq yoki usuli o‘zgartirilgan');
      }
    } else {
      prev = await putGroupTest(ctx, schoolId, s, b, role, g0, ft);
    }
    if (ids.length) {
      await ExamFile.updateMany(
        { schoolId, sessionId, blockId, groupId: g0?.groupId ?? null, _id: { $in: ids.map(oid) } },
        { $set: { bound: true } },
      );
    }
    // Olib tashlangan/almashtirilgan fayllar darhol o'chiriladi (yozuv va baytlar)
    const before = (prev?.variants ?? []).flatMap((v) => v.files);
    const removed = before.filter((id) => !ids.includes(id));
    if (removed.length) {
      const docs = await ExamFile.find({
        schoolId,
        sessionId,
        _id: { $in: removed.map(oid) },
      }).select('storageName');
      await deleteFiles(docs);
    }
    // Kalit auditga YOZILMAYDI (faqat tuzilma): audit jurnalini ko'radiganlarga javoblar chiqib ketmasin
    await audit(ctx, schoolId, 'exam.block.file_test_save', sessionId, fileTestSummary(prev), {
      blockId,
      ...(g0 ? { groupId: g0.groupId } : {}),
      ...fileTestSummary(ft),
    });
    return fileTestService.get(ctx, schoolId, sessionId, blockId, g0?.groupId ?? null);
  },

  /** Fayl yuklash (PDF/JPG/PNG), diskka. Faol rejim `file`, yetkazish `screen` va tahrir ochiq bo'lishi shart */
  async upload(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    uploadPath: string | undefined,
    groupId?: string | null,
  ) {
    const { s, b, role } = await fileBlockAccess(ctx, schoolId, sessionId, blockId);
    assertFileMode(b);
    const g = fileGroupOf(b, role, ctx.actor.id, groupId);
    assertFileMode(b, g);
    if (b.fileTest?.delivery === 'paper') {
      throw AppError.conflict('Qog‘ozda yetkazishda fayl yuklanmaydi: faqat kalit kiritiladi');
    }
    assertUnlocked(s, b, role);
    if (!uploadPath) {
      throw AppError.validation('Fayl yuborilmadi', [
        { path: 'file', message: 'Fayl yuborilmadi' },
      ]);
    }
    const insp = await inspectUpload(uploadPath).catch((e) => {
      throw e;
    });
    const doc = await commitFile(insp, {
      schoolId,
      sessionId,
      blockId,
      createdBy: ctx.actor.id,
      groupId: g?.groupId ?? null,
    });
    await audit(ctx, schoolId, 'exam.block.file_upload', sessionId, null, {
      blockId,
      ...(g ? { groupId: g.groupId } : {}),
      kind: doc.kind,
      size: doc.size,
    });
    return { file: fileDto({ ...doc.toObject(), id: doc.id as string }) };
  },

  /**
   * Muddati tugagan faylni qayta yuklash: yozuv id si o'zgarmaydi, kalit va variantlar tegilmaydi. Faqat tuzuvchi;
   * har qanday imtihon holatida (yopilgan imtihonni qayta ochish uchun ham kerak), o'chirilgan/bekor qilinmagan bo'lsa.
   * Guruhli blokda fayl `groupId` dagi guruhniki bo'lishi shart.
   */
  async replaceExpired(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    fileId: string,
    uploadPath: string | undefined,
    groupId?: string | null,
  ) {
    const { s, b, role } = await fileBlockAccess(ctx, schoolId, sessionId, blockId);
    if (role !== 'composer')
      throw AppError.forbidden('Faylni qayta yuklashni faqat tuzuvchi bajaradi');
    if (s.status === 'cancelled') throw AppError.conflict('Bekor qilingan imtihon');
    assertFileMode(b);
    const g = fileGroupOf(b, role, ctx.actor.id, groupId);
    assertFileMode(b, g);
    if (!uploadPath)
      throw AppError.validation('Fayl yuborilmadi', [
        { path: 'file', message: 'Fayl yuborilmadi' },
      ]);
    if (!isId(fileId)) throw AppError.notFound('Fayl topilmadi');
    const doc = await ExamFile.findOne({
      _id: fileId,
      schoolId,
      sessionId,
      blockId,
      groupId: g?.groupId ?? null,
    });
    const ft = activeFileTest(b, g);
    const inBlock = (ft?.variants ?? []).some((v) => v.files.includes(fileId));
    if (!doc || !inBlock) throw AppError.notFound('Fayl topilmadi');
    if (doc.state === 'ready') throw AppError.conflict('Fayl hali amalda: almashtirish kerak emas');
    const insp = await inspectUpload(uploadPath);
    const variantKind = ft!.variants.find((v) => v.files.includes(fileId))!.kind;
    if (insp.kind !== variantKind) {
      throw AppError.validation('Fayl turi variantga mos emas', [
        { path: 'file', message: variantKind === 'pdf' ? 'PDF yuklang' : 'Rasm yuklang' },
      ]);
    }
    await recommitFile(doc, insp);
    await audit(ctx, schoolId, 'exam.block.file_replace', sessionId, null, {
      blockId,
      ...(g ? { groupId: g.groupId } : {}),
      size: insp.size,
    });
    return fileTestService.get(ctx, schoolId, sessionId, blockId, g?.groupId ?? null);
  },

  /**
   * Ko'rish uchun fayl yozuvi: blok kalitida bor yoki shu foydalanuvchi yuklagan va hali hech qayerga bog'lanmagan.
   * Guruhli blokda: `groupId` berilmasa fayl yozuvidagi guruh olinadi; ruxsat shu guruh bo'yicha (o'qituvchi faqat o'z
   * guruhi faylini ko'radi), boshqa guruh faylini so'rash 404.
   */
  async fileFor(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    fileId: string,
    groupId?: string | null,
  ) {
    const { b, role } = await fileBlockAccess(ctx, schoolId, sessionId, blockId);
    if (!isId(fileId)) throw AppError.notFound('Fayl topilmadi');
    const doc = await ExamFile.findOne({ _id: fileId, schoolId, sessionId, blockId });
    if (!doc) throw AppError.notFound('Fayl topilmadi');
    let g: NGroup | null = null;
    if (b.groupsEnabled) {
      const gid = groupId ?? doc.groupId ?? null;
      if (!gid || (doc.groupId ?? null) !== gid) throw AppError.notFound('Fayl topilmadi');
      g = fileGroupOf(b, role, ctx.actor.id, gid);
    } else if (groupId || doc.groupId) {
      throw AppError.notFound('Fayl topilmadi');
    }
    const inBlock = (activeFileTest(b, g)?.variants ?? []).some((v) => v.files.includes(fileId));
    if (!inBlock && !(String(doc.createdBy) === ctx.actor.id && !doc.bound)) {
      throw AppError.notFound('Fayl topilmadi');
    }
    return doc;
  },

  /** Kalit matnini o'qish ("1-C 2-A 3-25 4-B,D"): ko'rib chiqish uchun, hech narsa saqlanmaydi */
  async parseKey(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    body: z.output<typeof parseKeyBody>,
    groupId?: string | null,
  ) {
    const { b, role } = await fileBlockAccess(ctx, schoolId, sessionId, blockId);
    assertFileMode(b);
    assertFileMode(b, fileGroupOf(b, role, ctx.actor.id, groupId));
    return parseKeyText(body.text, { options: body.options, points: body.points });
  },

  /**
   * Qog'oz yetkazish: o'quvchi tanlagan variant xato bo'lsa tuzuvchi/yaratuvchi/nazoratchi tuzatadi (auditga yoziladi).
   * Urinishdagi savollar va saqlangan javoblar SAVOL RAQAMI bo'yicha yangi variantga ko'chiriladi, ball qayta hisoblanadi.
   * Parallel javob saqlash bilan to'qnashmaslik uchun clientSeq bo'yicha optimistik (3 marta qayta urinish).
   */
  async correctVariant(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    participantKey: string,
    body: z.output<typeof variantCorrectBody>,
  ) {
    const scope = await resolveExamScope(ctx.actor, schoolId);
    const s: ExamSessionDoc | null = isId(sessionId)
      ? await ExamSession.findOne({ _id: sessionId, schoolId, isDeleted: { $ne: true } })
      : null;
    if (!s) throw AppError.notFound('Imtihon topilmadi');
    if (!scope.all && !isCreator(s, ctx.actor) && !isSupervisor(s, ctx.actor)) {
      throw AppError.notFound('Imtihon topilmadi');
    }
    const blk = normalizeBlocks(s).find((x) => x.blockId === body.blockId);
    if (!blk || !blockHasFile(blk) || blk.fileTest?.delivery !== 'paper') {
      throw AppError.conflict('Bu blokda qog‘oz variantini tuzatib bo‘lmaydi');
    }
    for (let attemptNo = 0; attemptNo < 3; attemptNo++) {
      const a = await ExamAttempt.findOne({ sessionId: s._id, participantKey, schoolId });
      if (!a) throw AppError.notFound('Urinish topilmadi');
      if (a.status === 'joined') throw AppError.conflict('O‘quvchi hali boshlamagan');
      // Guruhli blok: variantlar urinish snapshotidagi (blockGroups) guruhniki; boshqa guruh harfi rad etiladi
      let code: string | null = null;
      let source: FileTest | null = blk.fileTest;
      if (blk.groupsEnabled) {
        const g = blk.groups.find((x) => x.groupId === a.blockGroups?.[body.blockId]);
        if (!g) throw AppError.conflict('O‘quvchining guruhi aniqlanmadi');
        // Aralash blok: o'quvchi guruhi savollar banki usulida bo'lsa tuzatiladigan variant yo'q
        if (attemptContentOf(blk, a) !== 'file') {
          throw AppError.conflict('Bu o‘quvchining guruhida qog‘oz varianti yo‘q');
        }
        code = g.fileCode;
        source = groupFileTestOf(blk, g);
      }
      const target = source?.variants.find((v) => v.letter === body.variant);
      if (!target)
        throw AppError.validation('Variant topilmadi', [
          { path: 'variant', message: 'Bunday variant yo‘q' },
        ]);
      const before = a.fileVariants?.[body.blockId] ?? null;
      const lastIdx = a.order.reduce((acc, o, i) => (o.blockId === body.blockId ? i : acc), -1);
      const firstIdx = a.order.findIndex((o) => o.blockId === body.blockId);
      const fresh = orderOfVariant(body.blockId, target, code);
      const order =
        firstIdx < 0
          ? // tanlanmagan edi: blok o'rniga (blok tartibi bo'yicha) qo'yiladi
            insertBlockItems(a.order as never, normalizeBlocks(s), body.blockId, fresh)
          : [...a.order.slice(0, firstIdx), ...fresh, ...a.order.slice(lastIdx + 1)];
      const nos = new Set(target.key.map((k) => k.no));
      // Ikkala qid formati (guruhsiz va guruhli) taniladi; guruh kodi saqlanadi
      const remap = (qid: string) => {
        const m = parseFileQid(qid);
        return m && m.blockId === body.blockId
          ? fileQid(body.blockId, body.variant, m.no, m.code)
          : qid;
      };
      const saved = (a.saved as { qid: string }[])
        .filter((x) => {
          const m = parseFileQid(x.qid);
          return !(m && m.blockId === body.blockId && !nos.has(m.no));
        })
        .map((x) => ({ ...x, qid: remap(x.qid) }));
      const answeredCount = saved.filter((x) => (x as { answered?: boolean }).answered).length;
      const upd = await ExamAttempt.updateOne(
        { _id: a._id, clientSeq: a.clientSeq },
        {
          $set: {
            order,
            saved,
            answeredCount,
            [`fileVariants.${body.blockId}`]: body.variant,
            score: null,
            scoredAt: null,
          },
        },
      );
      if (!upd.matchedCount) continue;
      await audit(
        ctx,
        schoolId,
        'exam.attempt.variant_correct',
        sessionId,
        { variant: before },
        {
          participantKey,
          blockId: body.blockId,
          variant: body.variant,
        },
      );
      return { variant: body.variant, previous: before };
    }
    throw AppError.conflict('Javoblar o‘zgarmoqda: qayta urinib ko‘ring');
  },
};

export { deleteFiles, expireFiles };
