import { Types } from 'mongoose';
import { z } from 'zod';
import type { Ctx } from '../../../core/context';
import { AppError } from '../../../core/errors';
import { objectIdSchema } from '../../../core/validators';
import { ExamSession, type ExamSessionDoc } from '../../../models/ExamSession';
import { ExamTopic } from '../../../models/ExamTopic';
import { Question } from '../../../models/Question';
import { Subject } from '../../../models/Subject';
import { User } from '../../../models/User';
import { clock } from '../../../utils/clock';
import { isId, uniq } from '../../../utils/helpers';
import { cleanText, nameKeyOf } from '../../../utils/text';
import { auditService } from '../../audit/audit.service';
import { resolveExamScope } from '../exams.scope';
import { visibilityFilter } from '../exams.visibility';
import { pasteService, type PasteCommitBody } from '../import/import.paste.service';
import { importService, type CommitBody } from '../import/import.service';
import { questionsService } from '../questions.service';
import { loadTopic, topicsService } from '../topics.service';
import { findSession, isCreator } from '../sessions/sessions.service';
import {
  blockHasBank,
  blockMaxQuestionCount,
  blockQuestionCount,
  effectiveItems,
  groupContentOf,
  groupHasFileTest,
  normalizeBlocks,
  type NBlock,
} from './blocks.core';
import { MAX_POOL } from '../sessions/templates.service';
import { examManualIds, rulePoolSize } from './blocks.pool';
import { notifyAllBlocksReady, remindBlocksNow } from '../../telegram/telegram.exams';
import { assertFileBlockReady } from '../filetest/filetest.guard';
import { fileTestSummary } from '../filetest/filetest.core';

type Actor = Ctx['actor'];
const oid = (s: string) => new Types.ObjectId(s);

/** Guruhli blokda savol/qoida qaysi guruhga qo'shilishi (null/yo'q = butun blok yoki o'qituvchining o'z guruhi) */
export const groupIdField = z
  .string()
  .regex(/^[0-9a-f]{24}$/)
  .nullish();
export const addQuestionsBody = z
  .object({ questionIds: z.array(objectIdSchema).min(1).max(100), groupId: groupIdField })
  .strict();
export const readyBody = z.object({ ready: z.boolean() }).strict();

const notFoundBlock = () => AppError.notFound('Blok topilmadi');

export type LockReason = 'status' | 'ready' | 'deadline' | null;

export type Role = 'contributor' | 'composer';

/**
 * Blok qulfi. Tuzuvchi: faqat imtihon qoralamadan chiqqach. Biriktirilgan o'qituvchi: qoralama, muddat o'tmagan va
 * tayyor belgisini TUZUVCHI qo'ymagan bo'lsa ochiq (o'qituvchining o'z "tayyor" belgisi tahrirni qulflamaydi).
 */
export function lockOf(
  s: Pick<ExamSessionDoc, 'status' | 'contribDeadline'>,
  b: Pick<NBlock, 'status' | 'readyBy'>,
  now: Date = clock.now(),
  role: Role = 'contributor',
): LockReason {
  if (s.status !== 'draft') return 'status';
  if (role === 'composer') return null;
  if (b.status === 'ready' && b.readyBy !== 'contributor') return 'ready';
  if (s.contribDeadline && now.getTime() > s.contribDeadline.getTime()) return 'deadline';
  return null;
}

const LOCK_MSG: Record<Exclude<LockReason, null>, string> = {
  status: 'Imtihon qoralama holatidan chiqqan: blok faqat o‘qish uchun',
  ready: 'Blok tuzuvchi tomonidan "tayyor" deb belgilangan: faqat o‘qish uchun',
  deadline: 'Savol topshirish muddati tugagan: blok faqat o‘qish uchun',
};

async function loadSession(schoolId: string, id: string): Promise<ExamSessionDoc> {
  const s = isId(id)
    ? await ExamSession.findOne({ _id: id, schoolId, isDeleted: { $ne: true } })
    : null;
  if (!s) throw notFoundBlock();
  return s;
}

/**
 * Biriktirilgan o'qituvchi kirishi: faqat O'Z bloki. Boshqa blok, eski (blokisiz) imtihon, boshqa maktab yoki
 * biriktirilmagan foydalanuvchi: 404 (mavjudligi oshkor qilinmaydi).
 */
export async function contribAccess(
  ctx: Ctx,
  schoolId: string,
  sessionId: string,
  blockId: string,
) {
  const s = await loadSession(schoolId, sessionId);
  const b = normalizeBlocks(s).find((x) => x.blockId === blockId && !x.legacy);
  if (!b) throw notFoundBlock();
  // Tuzuvchi (ma'muriyat) istalgan fanga kiradi; o'qituvchi faqat biriktirilgan fanga
  const scope = await resolveExamScope(ctx.actor, schoolId);
  const role: Role = scope.all ? 'composer' : 'contributor';
  if (role === 'contributor' && !b.contributors.includes(ctx.actor.id)) throw notFoundBlock();
  return { s, b, role };
}

export function assertUnlocked(s: ExamSessionDoc, b: NBlock, role: Role = 'contributor') {
  const r = lockOf(s, b, clock.now(), role);
  if (r) throw AppError.forbidden(LOCK_MSG[r]);
}

export const audit = (
  ctx: Ctx,
  schoolId: string,
  action: string,
  id: string,
  before: unknown,
  after: unknown,
) =>
  auditService.log({
    userId: ctx.actor.id,
    schoolId,
    action,
    entity: 'exam_session',
    entityId: id,
    before,
    after,
    ip: ctx.ip,
  });

const previewOf = (blocks: { type: string; text?: string; tex?: string }[]): string => {
  const t = blocks.find((x) => x.type === 'text' && x.text)?.text;
  if (t) return t.length > 200 ? `${t.slice(0, 200)}…` : t;
  const f = blocks[0];
  return f?.type === 'math' ? (f.tex ?? '').slice(0, 200) : '';
};

/** Blok savollari ro'yxati: javob kalitisiz (preview), kim qo'shgani va olib tashlash huquqi bilan */
async function questionList(
  schoolId: string,
  b: NBlock,
  canRemoveOf: (addedBy: string | null) => boolean,
  /** Guruhli blok: ko'rinadigan guruhlar (o'qituvchi faqat o'zinikini ko'radi); yo'q = hammasi */
  groupVisible?: (groupId: string | null) => boolean,
) {
  const owner = new Map<string, string | null>(); // qid -> contributor id | null (tuzuvchi)
  const qgroup = new Map<string, string | null>();
  const gname = new Map(b.groups.map((g) => [g.groupId, g.name]));
  for (const it of b.items) {
    if (it.kind === 'manual') for (const q of it.questionIds ?? []) owner.set(String(q), null);
  }
  for (const c of b.contribQuestions) {
    if (groupVisible && !groupVisible(c.groupId ?? null)) continue;
    owner.set(c.questionId, c.addedBy);
    qgroup.set(c.questionId, c.groupId ?? null);
  }
  const crules = groupVisible
    ? b.contribRules.filter((r) => groupVisible(r.groupId ?? null))
    : b.contribRules;
  const ids = [...owner.keys()];
  const docs = ids.length
    ? await Question.find({
        _id: { $in: ids.map(oid) },
        schoolId,
        isDeleted: { $ne: true },
      }).select('-answer')
    : [];
  const users = await User.find({
    _id: {
      $in: uniq([
        ...[...owner.values()].filter(Boolean),
        ...crules.map((r) => r.addedBy),
        ...docs.map((d) => String(d.authorId)),
      ] as string[]),
    },
  })
    .select('fullName')
    .lean();
  const names = new Map(users.map((u) => [String(u._id), u.fullName]));
  const byId = new Map(docs.map((d) => [d.id as string, d]));
  const topics = await ExamTopic.find({
    _id: {
      $in: [
        ...b.items.flatMap((i) =>
          i.kind === 'rule'
            ? ((i.topicIds as unknown[] | undefined)?.length
                ? (i.topicIds as unknown[])
                : [i.topicId]
              ).map(String)
            : [],
        ),
        ...crules.flatMap((r) => r.topicIds),
      ].filter((x) => x && x !== 'undefined' && x !== 'null'),
    },
  })
    .select('name')
    .lean();
  const tn = new Map(topics.map((t) => [String(t._id), t.name]));
  return {
    questions: ids
      .map((id) => {
        const d = byId.get(id);
        const addedBy = owner.get(id) ?? null;
        return {
          id,
          missing: !d,
          type: d?.type ?? null,
          difficulty: d?.difficulty ?? null,
          points: d?.points ?? null,
          status: d?.status ?? null,
          preview: d ? previewOf(d.content as never) : '',
          hasMath: !!d?.content.some((x) => x.type === 'math'),
          hasImage: !!d?.content.some((x) => x.type === 'image'),
          authorName: d ? (names.get(String(d.authorId)) ?? null) : null,
          source: addedBy ? ('contributor' as const) : ('composer' as const),
          addedByName: addedBy ? (names.get(addedBy) ?? null) : null,
          canRemove: canRemoveOf(addedBy),
          ...(b.groupsEnabled
            ? {
                groupId: qgroup.get(id) ?? null,
                groupName: qgroup.get(id) ? (gname.get(qgroup.get(id)!) ?? null) : null,
              }
            : {}),
        };
      })
      .sort((x, y) => Number(x.missing) - Number(y.missing)),
    rules: [
      ...b.items
        .filter((i) => i.kind === 'rule')
        .map((i) => {
          const tids = (
            (i.topicIds as unknown[] | undefined)?.length ? (i.topicIds as unknown[]) : [i.topicId]
          ).map(String);
          return {
            ruleId: null as string | null,
            topicId: tids[0] ?? '',
            topicIds: tids,
            allTopics: i.allTopics === true,
            topicName: i.allTopics
              ? null
              : tids
                  .map((t) => tn.get(t))
                  .filter(Boolean)
                  .join(', ') || null,
            count: i.count ?? 0,
            difficulty: i.difficulty ?? null,
            type: i.type ?? null,
            addedByName: null as string | null,
            canRemove: false,
          };
        }),
      ...crules.map((r) => ({
        ruleId: r.ruleId as string | null,
        topicId: r.topicIds[0] ?? '',
        topicIds: r.topicIds,
        allTopics: r.allTopics,
        topicName: r.allTopics
          ? null
          : r.topicIds
              .map((t) => tn.get(t))
              .filter(Boolean)
              .join(', ') || null,
        count: r.count,
        difficulty: r.difficulty,
        type: r.type,
        addedByName: names.get(r.addedBy) ?? null,
        canRemove: canRemoveOf(r.addedBy),
        ...(b.groupsEnabled
          ? {
              groupId: r.groupId ?? null,
              groupName: r.groupId ? (gname.get(r.groupId) ?? null) : null,
            }
          : {}),
      })),
    ],
  };
}

/** "Imtihon: ‹nomi›" mavzusi (fan ichida); yo'q bo'lsa yaratiladi (poyga: dublikat bo'lsa topiladi) */
async function ensureExamTopic(ctx: Ctx, schoolId: string, subjectId: string, examTitle: string) {
  const name = cleanText(`Imtihon: ${examTitle}`).slice(0, 150);
  const find = () =>
    ExamTopic.findOne({
      schoolId,
      subjectId,
      nameKey: nameKeyOf(name),
      isDeleted: { $ne: true },
    });
  const have = await find();
  if (have) return have;
  try {
    await topicsService.create(ctx, schoolId, subjectId, { name });
  } catch (e) {
    const t = await find();
    if (t) return t;
    throw e;
  }
  const t = await find();
  if (!t) throw AppError.unavailable('Mavzuni qo‘shib bo‘lmadi');
  return t;
}

/**
 * Yozuv sharti (atomik): tuzuvchi - blok mavjud; o'qituvchi - muddat, tayyorlik va biriktirilganlik shartlari.
 *
 * Guruhli blokda usul GURUH darajasida ham bo'lishi mumkin (`groups[].content`, yo'q = blok usuli). `groupId`:
 * - `undefined`: blok usuli shart (guruhsiz blok va blok darajasidagi yozuvlar: AYNAN eskicha);
 * - guruh id si: shu guruhning samarali usuli `content` bo'lishi shart (atomik, `$and` ichida: `g.content` null/yo'q
 *   bo'lsa blok usuli); chaqiruvchi `blocks.$elemMatch.groups` ni o'zi qo'shsa ham to'qnashmaydi;
 * - `null` (faqat bank): guruhli blokda umumiy yozuv: kamida bitta bank guruh (yoki guruhlar yo'q va blok usuli bank).
 */
export function writeGuard(
  ctx: Ctx,
  role: Role,
  blockId: string,
  now: Date,
  /**
   * Yozuv qaysi rejimga tegishli: savollar banki ('bank', odatiy: eski hujjatda `content` yo'q) yoki fayl+kalit
   * ('file'). Rejim atomik shartda: bir o'qituvchi rejimni almashtirgan bo'lsa, ikkinchisining eski rejimdagi
   * yozuvi o'tmaydi (poyga).
   */
  content: 'bank' | 'file' = 'bank',
  groupId?: string | null,
) {
  const grouped = groupId !== undefined && (typeof groupId === 'string' || content === 'bank');
  const mode = grouped
    ? {}
    : content === 'file'
      ? { content: 'file' }
      : { content: { $ne: 'file' } };
  const and = grouped ? [groupModeCondition(content, groupId ?? null)] : [];
  const extra = and.length ? { $and: and } : {};
  return role === 'composer'
    ? { blocks: { $elemMatch: { blockId, ...mode, ...extra } } }
    : {
        $or: [{ contribDeadline: null }, { contribDeadline: { $gt: now } }],
        blocks: {
          $elemMatch: {
            blockId,
            ...mode,
            ...extra,
            contributors: oid(ctx.actor.id),
            $or: [{ status: { $ne: 'ready' } }, { readyBy: 'contributor' }],
          },
        },
      };
}

/** writeGuard: guruh (yoki umumiy yozuv) samarali usuli `content` ekanini Mongo da tekshiradigan shart */
function groupModeCondition(content: 'bank' | 'file', groupId: string | null) {
  if (groupId === null) {
    return {
      $or: [
        { groups: { $elemMatch: { content: 'bank' } } },
        { content: { $ne: 'file' }, groups: { $elemMatch: { content: { $ne: 'file' } } } },
        { content: { $ne: 'file' }, groups: { $size: 0 } },
        { content: { $ne: 'file' }, groups: { $exists: false } },
      ],
    };
  }
  const other = content === 'file' ? 'bank' : 'file';
  return {
    $or: [
      // Guruh o'z usuliga ega emas (null/yo'q): blok usuli; yoki guruh o'z usulini aynan shu usulga qo'ygan
      content === 'file'
        ? { content: 'file', groups: { $elemMatch: { groupId, content: { $ne: other } } } }
        : {
            content: { $ne: 'file' },
            groups: { $elemMatch: { groupId, content: { $ne: other } } },
          },
      content === 'file'
        ? { content: { $ne: 'file' }, groups: { $elemMatch: { groupId, content: 'file' } } }
        : { content: 'file', groups: { $elemMatch: { groupId, content: 'bank' } } },
    ],
  };
}

/** writeGuard `groupId` argumenti: guruhsiz blokda yo'q (eskicha shart), guruhli blokda guruh yoki null (umumiy) */
export const guardGroupOf = (
  b: Pick<NBlock, 'groupsEnabled'>,
  groupId: string | null | undefined,
) => (b.groupsEnabled ? (groupId ?? null) : undefined);

/**
 * Savol/qoida qaysi guruhga qo'shiladi. Guruhsiz blokda groupId berilmasligi shart (400). Guruhli blokda:
 * o'qituvchi faqat O'Z guruhiga (berilmasa va bitta guruhi bo'lsa shunga); tuzuvchi istalgan guruhga yoki butun blokka (null).
 */
export function resolveGroupFor(
  b: NBlock,
  role: Role,
  actorId: string,
  groupId: string | null | undefined,
): string | null {
  if (!b.groupsEnabled) {
    if (groupId) {
      throw AppError.validation('Guruh yoqilmagan', [
        { path: 'groupId', message: 'Bu blokda guruhlar yoqilmagan' },
      ]);
    }
    return null;
  }
  if (groupId) {
    const g = b.groups.find((x) => x.groupId === groupId);
    if (!g) throw AppError.notFound('Guruh topilmadi');
    if (role !== 'composer' && g.teacherId !== actorId) {
      throw AppError.forbidden('Savolni faqat o‘z guruhingizga qo‘sha olasiz');
    }
    return g.groupId;
  }
  if (role === 'composer') return null;
  const own = b.groups.filter((g) => g.teacherId === actorId);
  if (own.length === 1) return own[0]!.groupId;
  if (!own.length) throw AppError.conflict('Avval o‘z guruhingizni yarating');
  throw AppError.validation('Guruhni tanlang', [
    { path: 'groupId', message: 'Bir nechta guruhingiz bor: guruhni tanlang' },
  ]);
}

/** Yozuv sharti (atomik) guruhga: guruhli blok va guruh mavjud (o'qituvchi: o'zinikimi) */
export function withGroupGuard<G extends { blocks: { $elemMatch: Record<string, unknown> } }>(
  guard: G,
  groupId: string | null,
  teacherId: string | null,
): G {
  if (!groupId) return guard;
  const em = guard.blocks.$elemMatch;
  em.groupsEnabled = true;
  em.groups = {
    $elemMatch: { groupId, ...(teacherId ? { teacherId: oid(teacherId) } : {}) },
  };
  return guard;
}

/**
 * Bank yozuvi o'tmaganda sababni aniqlaydi: guruh (yoki umumiy yozuvda hamma guruh / guruhsiz blok) fayl + kalit
 * usuliga o'tgan bo'lsa 409; aks holda chaqiruvchi o'zi 403 (qulf) beradi.
 */
export async function throwIfFileMode(
  sessionId: unknown,
  blockId: string,
  groupId: string | null | undefined,
) {
  const fresh = await ExamSession.findById(sessionId).select('blocks').lean();
  const cur = fresh ? normalizeBlocks(fresh as never).find((x) => x.blockId === blockId) : null;
  const g = groupId ? cur?.groups.find((x) => x.groupId === groupId) : undefined;
  // Usul almashgan: guruhli blokda shu guruh (yoki umumiy yozuvda hamma guruh) fayl usulida
  const fileMode = cur?.groupsEnabled
    ? groupId
      ? !!g && groupContentOf(cur, g) === 'file'
      : !blockHasBank(cur)
    : cur?.content === 'file';
  if (fileMode) {
    throw AppError.conflict(
      'Blok "Fayl + kalit" rejimida: savol qo‘shish uchun avval savollar banki rejimiga o‘ting',
    );
  }
}

/** Savollarni blokka atomik qo'shadi (qulf shartlari filtrda: muddat/tayyorlik/holat poygasiga chidamli) */
async function pushContrib(
  ctx: Ctx,
  schoolId: string,
  s: ExamSessionDoc,
  b: NBlock,
  ids: string[],
  role: Role = 'contributor',
  groupId: string | null = null,
) {
  const now = clock.now();
  const have = new Set(
    normalizeBlocks(s).flatMap((x) =>
      effectiveItems(x).flatMap((it) =>
        it.kind === 'manual' ? (it.questionIds ?? []).map(String) : [],
      ),
    ),
  );
  const fresh = uniq(ids).filter((id) => !have.has(id));
  if (
    (groupId ? blockQuestionCount(b, groupId) : blockMaxQuestionCount(b)) + fresh.length >
    MAX_POOL
  ) {
    throw AppError.validation('Savollar juda ko‘p', [
      { path: 'questionIds', message: `Blokda ${MAX_POOL} tadan ortiq savol bo'lmasin` },
    ]);
  }
  if (!fresh.length) return { added: 0, skipped: ids.length };
  const guard = withGroupGuard(
    writeGuard(ctx, role, b.blockId, now, 'bank', guardGroupOf(b, groupId)) as {
      blocks: { $elemMatch: Record<string, unknown> };
    },
    groupId,
    role === 'composer' ? null : ctx.actor.id,
  );
  const r = await ExamSession.updateOne(
    {
      _id: s._id,
      schoolId,
      status: 'draft',
      isDeleted: { $ne: true },
      ...guard,
    },
    {
      $push: {
        'blocks.$.contribQuestions': {
          $each: fresh.map((id) => ({
            questionId: oid(id),
            addedBy: oid(ctx.actor.id),
            addedAt: now,
            ...(groupId ? { groupId } : {}),
          })),
        },
      },
    },
  );
  if (!r.matchedCount) {
    await throwIfFileMode(s._id, b.blockId, groupId);
    throw AppError.forbidden('Blok hozir tahrirlash uchun yopiq');
  }
  await audit(ctx, schoolId, 'exam.block.question_add', String(s._id), null, {
    blockId: b.blockId,
    added: fresh.length,
    ...(groupId ? { groupId } : {}),
  });
  return { added: fresh.length, skipped: ids.length - fresh.length };
}

export async function blockSummary(
  schoolId: string,
  sessionId: string,
  blockId: string,
  /** Guruhli blokda: shu guruh bo'yicha son (berilmasa eng kam to'ldirilgan guruh) */
  groupId?: string | null,
) {
  const s = await loadSession(schoolId, sessionId);
  const b = normalizeBlocks(s).find((x) => x.blockId === blockId)!;
  return { count: blockQuestionCount(b, groupId), target: b.targetCount };
}

/**
 * Ko'ruvchi uchun blok savollari soni: guruhsiz blok - umumiy son; guruhli blokda o'qituvchi o'z guruhi bo'yicha
 * (guruhi yo'q bo'lsa faqat umumiylar), tuzuvchi uchun eng kam to'ldirilgan guruh.
 */
export function countFor(b: NBlock, role: Role, actorId: string): number {
  if (!b.groupsEnabled || role === 'composer') return blockQuestionCount(b);
  const own = b.groups.filter((g) => g.teacherId === actorId);
  return blockQuestionCount(b, own.length === 1 ? own[0]!.groupId : null);
}

/** Qoidalarga "bankda mos savollar soni" (har o'quvchi shundan tanlaydi) qo'shadi: ko'ruvchi ko'rinishida */
async function withPoolSizes<
  T extends {
    rules: {
      topicIds: string[];
      allTopics: boolean;
      difficulty: number | null;
      type: string | null;
    }[];
  },
>(ctx: Ctx, schoolId: string, s: ExamSessionDoc, b: NBlock, list: T) {
  const scope = await resolveExamScope(ctx.actor, schoolId);
  const manual = examManualIds(s);
  const rules = await Promise.all(
    list.rules.map(async (r) => ({
      ...r,
      poolSize: await rulePoolSize(ctx, schoolId, scope, b, r, manual),
    })),
  );
  return { ...list, rules };
}

export const blocksService = {
  /** Menga biriktirilgan bloklar ro'yxati (boshqa bloklar va imtihon sozlamalari chiqmaydi) */
  async myBlocks(ctx: Ctx, schoolId: string) {
    const sessions = await ExamSession.find({
      schoolId,
      isDeleted: { $ne: true },
      status: { $in: ['draft', 'pending_approval', 'scheduled', 'open'] },
      'blocks.contributors': oid(ctx.actor.id),
    })
      .select('title status blocks contribDeadline')
      .sort({ createdAt: -1 })
      .limit(100);
    const subjectIds = uniq(
      sessions
        .flatMap((s) =>
          normalizeBlocks(s)
            .filter((b) => b.contributors.includes(ctx.actor.id))
            .map((b) => b.subjectId ?? ''),
        )
        .filter(Boolean),
    );
    const subs = await Subject.find({ _id: { $in: subjectIds } })
      .select('name')
      .lean();
    const sn = new Map(subs.map((x) => [String(x._id), x.name]));
    const now = clock.now();
    return sessions.flatMap((s) =>
      normalizeBlocks(s)
        .filter((b) => !b.legacy && b.contributors.includes(ctx.actor.id))
        .map((b) => {
          const lock = lockOf(s, b, now);
          return {
            readyBy: b.readyBy,
            sessionId: s.id as string,
            blockId: b.blockId,
            examTitle: s.title,
            examStatus: s.status,
            subjectId: b.subjectId,
            subjectName: b.subjectId ? (sn.get(b.subjectId) ?? null) : null,
            title: b.title,
            targetCount: b.targetCount,
            count: countFor(b, 'contributor', ctx.actor.id),
            blockStatus: b.status,
            content: b.content,
            contribDeadline: s.contribDeadline ?? null,
            locked: lock !== null,
            lockReason: lock,
          };
        }),
    );
  },

  /** Blok sahifasi (biriktirilgan o'qituvchi): imtihon nomi, fan, maqsad, muddat va hozirgi savollar */
  async myBlock(ctx: Ctx, schoolId: string, sessionId: string, blockId: string) {
    const { s, b, role } = await contribAccess(ctx, schoolId, sessionId, blockId);
    const subject = b.subjectId ? await Subject.findById(b.subjectId).select('name').lean() : null;
    const lock = lockOf(s, b, clock.now(), role);
    const list = await withPoolSizes(
      ctx,
      schoolId,
      s,
      b,
      await questionList(
        schoolId,
        b,
        (addedBy) => lock === null && (role === 'composer' || addedBy === ctx.actor.id),
        // Fayl usulidagi guruhning (yashirin) savollari/qoidalari ko'rinmaydi; o'qituvchi faqat o'z guruhinikini ko'radi
        b.groupsEnabled
          ? (gid) => {
              const g = gid ? b.groups.find((x) => x.groupId === gid) : undefined;
              if (g && groupContentOf(b, g) === 'file') return false;
              return role === 'composer' || !gid || (!!g && g.teacherId === ctx.actor.id);
            }
          : undefined,
      ),
    );
    return {
      role,
      exam: { id: s.id as string, title: s.title, contribDeadline: s.contribDeadline ?? null },
      block: {
        readyBy: b.readyBy,
        /** "Tayyor" belgisini qo'yish/qaytarish mumkinmi */
        canMarkReady:
          lock === null ||
          (b.status === 'ready' &&
            b.readyBy === 'contributor' &&
            s.status === 'draft' &&
            (role === 'composer' || !s.contribDeadline || clock.now() <= s.contribDeadline)),
        id: b.blockId,
        subjectId: b.subjectId,
        subjectName: subject?.name ?? null,
        title: b.title,
        targetCount: b.targetCount,
        count: countFor(b, role, ctx.actor.id),
        status: b.status,
        groupsEnabled: b.groupsEnabled,
        groupsEqual: b.groupsEqual,
        ...(b.groupsEnabled
          ? {
              /** O'qituvchining o'z guruhi (bitta bo'lsa) */
              myGroupId:
                b.groups.filter((g) => g.teacherId === ctx.actor.id).length === 1
                  ? b.groups.find((g) => g.teacherId === ctx.actor.id)!.groupId
                  : null,
              /**
               * Guruhlar va ularning usuli: `content` = SAMARALI usul (guruhning o'zi yoki blokniki), `ownContent` =
               * guruhning o'z usuli (null = blok usuliga ergashadi)
               */
              groups: b.groups.map((g) => ({
                id: g.groupId,
                name: g.name,
                teacherId: g.teacherId,
                mine: g.teacherId === ctx.actor.id,
                content: groupContentOf(b, g),
                ownContent: g.content,
              })),
            }
          : {}),
        /** 'file': fayl + kalit (savollar banki o'rniga fayl testi tahrirlanadi) */
        content: b.content,
        fileTest: b.content === 'file' ? fileTestSummary(b.fileTest) : null,
        /** Almashtirish tasdig'i uchun: ikkala rejimda mazmun bormi */
        hasBank: b.content === 'file' ? b.bankCount > 0 : countFor(b, role, ctx.actor.id) > 0,
        hasFile:
          (b.fileTest?.variants ?? []).some((v) => v.key.length > 0 || v.files.length > 0) ||
          b.groups.some(groupHasFileTest),
        locked: lock !== null,
        lockReason: lock,
      },
      ...list,
    };
  },

  /** Bankdan tanlab qo'shish: faqat shu blok fanidagi, o'ziga ko'rinadigan FAOL savollar */
  async addFromBank(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    body: z.output<typeof addQuestionsBody>,
  ) {
    const { s, b, role } = await contribAccess(ctx, schoolId, sessionId, blockId);
    assertUnlocked(s, b, role);
    const groupId = resolveGroupFor(b, role, ctx.actor.id, body.groupId);
    const scope = await resolveExamScope(ctx.actor, schoolId);
    const ids = uniq(body.questionIds);
    const found = await Question.find({
      $and: [
        ...visibilityFilter(ctx.actor, schoolId, scope),
        { _id: { $in: ids.map(oid) } },
        { subjectId: oid(b.subjectId!) },
        { status: 'active' },
      ],
    })
      .select('_id')
      .lean();
    if (found.length !== ids.length) {
      throw AppError.validation('Savol topilmadi', [
        {
          path: 'questionIds',
          message: "Savollar blok fanidagi, sizga ko'rinadigan FAOL savollar bo'lishi kerak",
        },
      ]);
    }
    const r = await pushContrib(ctx, schoolId, s, b, ids, role, groupId);
    return { ...r, ...(await blockSummary(schoolId, sessionId, blockId, groupId ?? undefined)) };
  },

  /** Blok ichida yangi savol yozish: bankka ham tushadi (fan -> "Imtihon: ‹nomi›" mavzusi, faol, yopiq) */
  async createInBlock(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    body: Record<string, unknown>,
  ) {
    const { s, b, role } = await contribAccess(ctx, schoolId, sessionId, blockId);
    assertUnlocked(s, b, role);
    // groupId savol maydoni emas: ajratib olinadi (savol bankka groupId bilan yozilmaydi)
    const { groupId: rawGroup, ...raw } = body;
    const gp = groupIdField.safeParse(rawGroup ?? null);
    if (!gp.success) {
      throw AppError.validation('Guruh noto‘g‘ri', [
        { path: 'groupId', message: 'Guruh identifikatori noto‘g‘ri' },
      ]);
    }
    const groupId = resolveGroupFor(b, role, ctx.actor.id, gp.data);
    const topic = await ensureExamTopic(ctx, schoolId, b.subjectId!, s.title);
    const q = await questionsService.create(ctx, schoolId, {
      ...raw,
      topicId: topic.id as string,
      subjectId: undefined,
      status: 'active',
      sharing: { mode: 'private', userIds: [] },
    });
    await pushContrib(ctx, schoolId, s, b, [q.id], role, groupId);
    return {
      question: q,
      ...(await blockSummary(schoolId, sessionId, blockId, groupId ?? undefined)),
    };
  },

  /** Word/Excel importi oldindan ko'rish: mavzu avtomatik ("Imtihon: ‹nomi›") */
  async importPreview(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    kind: 'word' | 'excel',
    file: Express.Multer.File | undefined,
  ) {
    const { s, b, role } = await contribAccess(ctx, schoolId, sessionId, blockId);
    assertUnlocked(s, b, role);
    const topic = await ensureExamTopic(ctx, schoolId, b.subjectId!, s.title);
    return importService.preview(ctx, schoolId, kind, file, topic.id as string);
  },

  /** Importni tasdiqlash: savollar FAOL holatda bankka tushadi va blokka qo'shiladi */
  async importCommit(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    importId: string,
    body: CommitBody & { groupId?: string | null },
  ) {
    const { s, b, role } = await contribAccess(ctx, schoolId, sessionId, blockId);
    assertUnlocked(s, b, role);
    const { groupId: rawGroup, ...commit } = body;
    const groupId = resolveGroupFor(b, role, ctx.actor.id, rawGroup);
    const r = (await importService.commit(ctx, schoolId, importId, {
      ...commit,
      status: 'active',
    })) as { created: number; ids?: string[] };
    let added = 0;
    if (r.ids?.length) {
      // Qulf import paytida o'zgargan bo'lsa pushContrib rad etadi; savollar bankda qoladi
      added = (await pushContrib(ctx, schoolId, s, b, r.ids, role, groupId)).added;
    }
    return {
      ...r,
      addedToBlock: added,
      ...(await blockSummary(schoolId, sessionId, blockId, groupId ?? undefined)),
    };
  },

  /** "Matnni joylash": jonli ko'rish (DB yozilmaydi). Kirish va qulf import bilan bir xil */
  async pastePreview(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    body: { text: string },
  ) {
    const { s, b, role } = await contribAccess(ctx, schoolId, sessionId, blockId);
    assertUnlocked(s, b, role);
    return pasteService.preview(body.text);
  },

  /**
   * "Matnni joylash" saqlash: savollar FAOL holatda bankka (mavzu: tanlangan yoki avtomatik "Imtihon: ‹nomi›")
   * yoziladi va blokka qo'shiladi. Blokka sig'maydigan hajm bankka yozishdan OLDIN rad etiladi.
   */
  async pasteCommit(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    body: PasteCommitBody & { groupId?: string | null },
  ) {
    const { s, b, role } = await contribAccess(ctx, schoolId, sessionId, blockId);
    assertUnlocked(s, b, role);
    const { groupId: rawGroup, ...pasteBody } = body;
    const groupId = resolveGroupFor(b, role, ctx.actor.id, rawGroup);
    let topic: { id: string; subjectId: string };
    if (body.topicId) {
      const scope = await resolveExamScope(ctx.actor, schoolId);
      const t = await loadTopic(schoolId, scope, body.topicId);
      // Mavzu shu blok fanidan bo'lishi shart (aks holda savol boshqa fanga tushib qoladi)
      if (String(t.subjectId) !== b.subjectId) throw AppError.notFound('Mavzu topilmadi');
      topic = { id: t.id as string, subjectId: String(t.subjectId) };
    } else {
      const t = await ensureExamTopic(ctx, schoolId, b.subjectId!, s.title);
      topic = { id: t.id as string, subjectId: String(t.subjectId) };
    }
    const r = await pasteService.commit(ctx, schoolId, topic, pasteBody, {
      status: 'active',
      maxCreate: MAX_POOL - (groupId ? blockQuestionCount(b, groupId) : blockMaxQuestionCount(b)),
      auditTag: 'block',
    });
    let added = 0;
    if (r.ids.length) {
      // Qulf yozish paytida o'zgargan bo'lsa pushContrib rad etadi; savollar bankda qoladi
      added = (await pushContrib(ctx, schoolId, s, b, r.ids, role, groupId)).added;
    }
    return {
      ...r,
      addedToBlock: added,
      ...(await blockSummary(schoolId, sessionId, blockId, groupId ?? undefined)),
    };
  },

  /** O'qituvchi faqat O'Z qo'shgan savolini blokdan olib tashlaydi (bankdan o'chirmaydi) */
  async removeOwn(ctx: Ctx, schoolId: string, sessionId: string, blockId: string, qid: string) {
    const { s, b, role } = await contribAccess(ctx, schoolId, sessionId, blockId);
    assertUnlocked(s, b, role);
    // Tuzuvchi istalgan savolni olib tashlaydi (o'qituvchi qo'shganini ham)
    if (role === 'composer')
      return blocksService.composerRemove(ctx, schoolId, sessionId, blockId, qid);
    const mine = b.contribQuestions.find((c) => c.questionId === qid && c.addedBy === ctx.actor.id);
    if (!mine) throw AppError.notFound('Savol topilmadi');
    const now = clock.now();
    const r = await ExamSession.updateOne(
      {
        _id: s._id,
        schoolId,
        status: 'draft',
        $or: [{ contribDeadline: null }, { contribDeadline: { $gt: now } }],
        blocks: {
          $elemMatch: {
            blockId,
            contributors: oid(ctx.actor.id),
            $or: [{ status: { $ne: 'ready' } }, { readyBy: 'contributor' }],
          },
        },
      },
      {
        $pull: {
          'blocks.$.contribQuestions': { questionId: oid(qid), addedBy: oid(ctx.actor.id) },
        },
      },
    );
    if (!r.matchedCount) throw AppError.forbidden('Blok hozir tahrirlash uchun yopiq');
    await audit(ctx, schoolId, 'exam.block.question_remove', sessionId, null, { blockId });
    return { removed: true, ...(await blockSummary(schoolId, sessionId, blockId)) };
  },

  // ---------------- Tuzuvchi ----------------
  async composerBlock(ctx: Ctx, schoolId: string, sessionId: string, blockId: string) {
    const scope = await resolveExamScope(ctx.actor, schoolId);
    const s = await findSession(ctx, schoolId, scope, sessionId);
    if (!scope.all && !isCreator(s, ctx.actor)) throw AppError.forbidden();
    const b = normalizeBlocks(s).find((x) => x.blockId === blockId && !x.legacy);
    if (!b) throw notFoundBlock();
    return withPoolSizes(
      ctx,
      schoolId,
      s,
      b,
      await questionList(schoolId, b, () => s.status === 'draft'),
    );
  },

  /** Tuzuvchi: istalgan blokdan istalgan savolni olib tashlaydi (tuzuvchi elementidan yoki o'qituvchi qo'shganidan) */
  async composerRemove(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    qid: string,
  ) {
    const scope = await resolveExamScope(ctx.actor, schoolId);
    const s = await findSession(ctx, schoolId, scope, sessionId);
    if (!scope.all && !isCreator(s, ctx.actor)) throw AppError.forbidden();
    if (s.status !== 'draft') throw AppError.conflict('Faqat qoralamani tahrirlash mumkin');
    const blocks = s.blocks as unknown as Record<string, unknown>[];
    const raw = blocks.find((x) => x.blockId === blockId);
    if (!raw) throw notFoundBlock();
    const b = normalizeBlocks(s).find((x) => x.blockId === blockId)!;
    let removed = false;
    const items = (b.items as { kind: string; questionIds?: unknown[] }[])
      .map((it) => {
        if (it.kind !== 'manual') return it;
        const left = (it.questionIds ?? []).filter((q) => String(q) !== qid);
        if (left.length !== (it.questionIds ?? []).length) removed = true;
        return { ...it, questionIds: left.map((q) => oid(String(q))) };
      })
      .filter((it) => it.kind !== 'manual' || (it.questionIds?.length ?? 0) > 0);
    const contrib = b.contribQuestions.filter((c) => c.questionId !== qid);
    if (contrib.length !== b.contribQuestions.length) removed = true;
    if (!removed) throw AppError.notFound('Savol bu blokda emas');
    await ExamSession.updateOne(
      { _id: s._id, schoolId, status: 'draft' },
      {
        $set: {
          'blocks.$[b].items': items,
          'blocks.$[b].contribQuestions': contrib.map((c) => ({
            questionId: oid(c.questionId),
            addedBy: oid(c.addedBy),
            addedAt: c.addedAt,
            ...(c.groupId ? { groupId: c.groupId } : {}),
          })),
        },
      },
      { arrayFilters: [{ 'b.blockId': blockId }] },
    );
    await audit(ctx, schoolId, 'exam.block.question_remove', sessionId, null, {
      blockId,
      by: 'composer',
    });
    return { removed: true, ...(await blockSummary(schoolId, sessionId, blockId)) };
  },

  /** Tuzuvchi: blokni "tayyor" deb belgilash / qayta ochish */
  async setReady(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    body: z.output<typeof readyBody>,
  ) {
    const scope = await resolveExamScope(ctx.actor, schoolId);
    const s = await findSession(ctx, schoolId, scope, sessionId);
    if (!scope.all && !isCreator(s, ctx.actor)) throw AppError.forbidden();
    if (s.status !== 'draft') throw AppError.conflict('Faqat qoralamani tahrirlash mumkin');
    const b = normalizeBlocks(s).find((x) => x.blockId === blockId && !x.legacy);
    if (!b) throw notFoundBlock();
    // Fayl bloki: "tayyor" faqat to'liq fayl+kalit bo'lsa (aks holda rejalashtirib bo'lmaydi)
    if (body.ready) await assertFileBlockReady(schoolId, sessionId, b);
    await ExamSession.updateOne(
      { _id: s._id, schoolId, status: 'draft' },
      {
        $set: {
          'blocks.$[b].status': body.ready ? 'ready' : 'open',
          'blocks.$[b].readyBy': body.ready ? 'composer' : null,
        },
      },
      { arrayFilters: [{ 'b.blockId': blockId }] },
    );
    await audit(
      ctx,
      schoolId,
      'exam.block.ready',
      sessionId,
      { status: b.status },
      {
        blockId,
        status: body.ready ? 'ready' : 'open',
        by: 'composer',
      },
    );
    if (body.ready) void notifyAllBlocksReady(sessionId);
    return { blockId, status: body.ready ? ('ready' as const) : ('open' as const) };
  },

  /**
   * "Tayyor" belgisi (o'qituvchi YOKI tuzuvchi, bitta oqim). O'qituvchi: faqat o'z fani, imtihon qoralama va muddat
   * o'tmagan bo'lsa qo'yadi/qaytaradi; tuzuvchi qo'ygan belgini o'qituvchi qaytara olmaydi. Belgini kim qo'ygani
   * `readyBy` da saqlanadi: o'qituvchining belgisi tahrirni qulflamaydi, tuzuvchinikisi qulflaydi.
   */
  async markReady(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    body: z.output<typeof readyBody>,
  ) {
    const { s, b, role } = await contribAccess(ctx, schoolId, sessionId, blockId);
    if (s.status !== 'draft') throw AppError.forbidden(LOCK_MSG.status);
    if (role === 'composer') {
      return blocksService.setReady(ctx, schoolId, sessionId, blockId, body);
    }
    if (s.contribDeadline && clock.now().getTime() > s.contribDeadline.getTime()) {
      throw AppError.forbidden(LOCK_MSG.deadline);
    }
    if (b.status === 'ready' && b.readyBy !== 'contributor') {
      throw AppError.forbidden(LOCK_MSG.ready);
    }
    if (body.ready) await assertFileBlockReady(schoolId, sessionId, b);
    const r = await ExamSession.updateOne(
      {
        _id: s._id,
        schoolId,
        status: 'draft',
        isDeleted: { $ne: true },
        $or: [{ contribDeadline: null }, { contribDeadline: { $gt: clock.now() } }],
        blocks: {
          $elemMatch: {
            blockId,
            contributors: oid(ctx.actor.id),
            $or: [{ status: { $ne: 'ready' } }, { readyBy: 'contributor' }],
          },
        },
      },
      {
        $set: {
          'blocks.$.status': body.ready ? 'ready' : 'open',
          'blocks.$.readyBy': body.ready ? 'contributor' : null,
        },
      },
    );
    if (!r.matchedCount) throw AppError.forbidden('Blok hozir tahrirlash uchun yopiq');
    await audit(
      ctx,
      schoolId,
      'exam.block.ready',
      sessionId,
      { status: b.status },
      {
        blockId,
        status: body.ready ? 'ready' : 'open',
        by: 'contributor',
      },
    );
    if (body.ready) void notifyAllBlocksReady(sessionId);
    return { blockId, status: body.ready ? ('ready' as const) : ('open' as const) };
  },

  /** Yon menyu nishoni uchun: menga biriktirilgan, qulflanmagan va hali to'lmagan yoki tayyor emas fanlar soni */
  /**
   * "Eslatma": tugallanmagan fanlarning o'qituvchilariga Telegram eslatmasi (faqat tuzuvchi, faqat qoralama).
   * Har fanga soatiga bir marta; sozlama o'chiq yoki bot ulanmagan bo'lsa tushuntirish qaytadi.
   */
  async remind(ctx: Ctx, schoolId: string, sessionId: string) {
    const scope = await resolveExamScope(ctx.actor, schoolId);
    if (!scope.all) throw AppError.forbidden("Eslatmani faqat ma'muriyat yuboradi");
    const s = await loadSession(schoolId, sessionId);
    if (s.status !== 'draft') throw AppError.conflict('Eslatma faqat qoralama imtihon uchun');
    const r = await remindBlocksNow(sessionId, clock.now());
    await audit(ctx, schoolId, 'exam.block.remind', sessionId, null, {
      sent: r.sent,
      blocks: r.blocks.length,
    });
    return r;
  },

  async mySummary(ctx: Ctx, schoolId: string) {
    const list = await blocksService.myBlocks(ctx, schoolId);
    // Ochiq vazifa: qulflanmagan va "Tugatdim" (tayyor) belgisi qo'yilmagan
    const pending = list.filter((x) => !x.locked && x.blockStatus !== 'ready').length;
    return { pending, total: list.length };
  },
};

export type { Actor };
