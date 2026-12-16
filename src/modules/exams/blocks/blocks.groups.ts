import { Types } from 'mongoose';
import { z } from 'zod';
import type { Ctx } from '../../../core/context';
import { AppError } from '../../../core/errors';
import { objectIdSchema } from '../../../core/validators';
import { ExamAttempt } from '../../../models/ExamAttempt';
import { ExamAttemptArchive } from '../../../models/ExamAttemptArchive';
import { ExamSession, type ExamSessionDoc } from '../../../models/ExamSession';
import { User } from '../../../models/User';
import { clock } from '../../../utils/clock';
import { uniq } from '../../../utils/helpers';
import { cleanText, nameKeyOf } from '../../../utils/text';
import { resolveExamScope } from '../exams.scope';
import { findSession, isCreator } from '../sessions/sessions.service';
import {
  blockHasBank,
  blockQuestionCount,
  groupContentOf,
  groupHasFileTest,
  normalizeBlocks,
  type NBlock,
  type NGroup,
} from './blocks.core';
import { nextFileCode } from '../filetest/filetest.core';
import {
  assertUnlocked,
  audit,
  contribAccess,
  lockOf,
  writeGuard,
  type Role,
} from './blocks.service';

/**
 * Blok ichidagi guruhlar (imtihon bloki o'quvchilarini o'qituvchi o'tayotgan mavzu bo'yicha bo'lish).
 * Guruh FAQAT blok ichida yashaydi (`block.groups`); global guruh yo'q. A'zolik `memberKeys` =
 * ExamSession.participants[].key (sessiya ichida barqaror; ishtirokchi olib tashlansa guruhdan ham chiqariladi).
 *
 * Ruxsat: sozlama (groupsEnabled/groupsEqual) va guruhlar orasida ko'chirish: tuzuvchi (ma'muriyat yoki muallif);
 * biriktirilgan o'qituvchi: faqat O'Z guruhini yaratadi/tahrirlaydi/o'chiradi, boshqa guruhdagi o'quvchini ola olmaydi.
 * Qulf (holat/muddat/tayyorlik) savol qo'shish qulfi bilan bir xil (assertUnlocked). Yozuvlar `groupsRev` bo'yicha
 * optimistik: bir vaqtdagi ikki tahrir bir-birini bosib yubormaydi.
 */
export const MAX_GROUPS = 20;
const MAX_NAME = 60;
const keyStr = z.string().trim().min(1).max(64);
const nameField = z
  .string()
  .trim()
  .min(1, "Guruh nomi bo'sh bo'lmasin")
  .max(MAX_NAME, `Guruh nomi ${MAX_NAME} belgidan oshmasin`);

export const groupCreateBody = z
  .object({
    name: nameField,
    /** Tuzuvchi: guruh o'qituvchisi (blok o'qituvchilaridan) yoki null. O'qituvchi: berilsa o'zi bo'lishi shart */
    teacherId: objectIdSchema.nullish(),
    memberKeys: z.array(keyStr).max(5000).default([]),
  })
  .strict();
export const groupPatchBody = z
  .object({
    name: nameField.optional(),
    teacherId: objectIdSchema.nullish(),
    /** Guruh a'zolarining TO'LIQ ro'yxati (almashtiradi) */
    memberKeys: z.array(keyStr).max(5000).optional(),
  })
  .strict()
  .refine((v) => v.name !== undefined || v.teacherId !== undefined || v.memberKeys !== undefined, {
    message: 'Kamida bitta maydon bering',
  });
export const groupsSettingsBody = z
  .object({ groupsEnabled: z.boolean().optional(), groupsEqual: z.boolean().optional() })
  .strict()
  .refine((v) => v.groupsEnabled !== undefined || v.groupsEqual !== undefined, {
    message: 'Kamida bitta sozlamani bering',
  });
/**
 * Guruh usulini almashtirish: `from` = mijoz ko'rgan joriy (samarali) usul; boshqa foydalanuvchi allaqachon
 * almashtirgan bo'lsa 409.
 */
export const groupContentBody = z
  .object({ content: z.enum(['bank', 'file']), from: z.enum(['bank', 'file']) })
  .strict();
export const groupAssignBody = z
  .object({
    assignments: z
      .array(
        z
          .object({
            key: keyStr,
            groupId: z
              .string()
              .regex(/^[0-9a-f]{24}$/)
              .nullable(),
          })
          .strict(),
      )
      .min(1)
      .max(5000),
  })
  .strict();

type Via = 'my' | 'session';
interface Access {
  s: ExamSessionDoc;
  b: NBlock;
  role: Role;
  /** Tuzuvchi (ma'muriyat yoki imtihon muallifi): sozlama va hamma guruhlar ustidan */
  composer: boolean;
}

const oid = (s: string) => new Types.ObjectId(s);
const notFoundBlock = () => AppError.notFound('Blok topilmadi');

/**
 * Kirish: `my` = /my-blocks (biriktirilgan o'qituvchi yoki ma'muriyat), `session` = /sessions/:id/blocks (tuzuvchi:
 * ma'muriyat yoki muallif). Boshqa maktab/biriktirilmagan o'qituvchi: 404.
 */
async function access(
  ctx: Ctx,
  schoolId: string,
  sessionId: string,
  blockId: string,
  via: Via,
): Promise<Access> {
  if (via === 'my') {
    const a = await contribAccess(ctx, schoolId, sessionId, blockId);
    return { ...a, composer: a.role === 'composer' };
  }
  const scope = await resolveExamScope(ctx.actor, schoolId);
  const s = await findSession(ctx, schoolId, scope, sessionId);
  if (!scope.all && !isCreator(s, ctx.actor)) throw AppError.forbidden();
  const b = normalizeBlocks(s).find((x) => x.blockId === blockId && !x.legacy);
  if (!b) throw notFoundBlock();
  return { s, b, role: 'composer', composer: true };
}

const assertGroupsOn = (b: NBlock) => {
  if (!b.groupsEnabled) throw AppError.conflict('Bu blokda guruhlar yoqilmagan');
};

const storeGroup = (g: NGroup) => ({
  groupId: g.groupId,
  name: g.name,
  teacherId: g.teacherId ? oid(g.teacherId) : null,
  memberKeys: g.memberKeys,
  // "Fayl + kalit": guruh testi va kodi guruhlar tahririda yo'qolmaydi (faqat variantlar saqlanadi, yetkazish blokda)
  fileTest: g.fileTest ? { variants: g.fileTest.variants } : null,
  fileCode: g.fileCode,
  // Guruhning o'z usuli: guruhlar tahririda yo'qolmasin (yo'q = blok usuli, maydon yozilmaydi)
  ...(g.content ? { content: g.content } : {}),
});

/** Urinishi boshlangan (yoki arxivlangan) ishtirokchilar: ularning guruhi o'zgarmaydi */
async function startedKeys(s: ExamSessionDoc, keys: string[]): Promise<Set<string>> {
  if (!keys.length) return new Set();
  const [live, old] = await Promise.all([
    ExamAttempt.find({ sessionId: s._id, participantKey: { $in: keys }, status: { $ne: 'joined' } })
      .select('participantKey')
      .lean(),
    ExamAttemptArchive.find({ sessionId: s._id, participantKey: { $in: keys } })
      .select('participantKey')
      .lean(),
  ]);
  return new Set([...live, ...old].map((r) => r.participantKey));
}

interface Plan {
  groups: NGroup[];
  /** Qo'shimcha $set (blocks.$. prefiksi bilan) */
  set?: Record<string, unknown>;
  /** Qo'shimcha $pull (blocks.$. prefiksi bilan) */
  pull?: Record<string, unknown>;
  action: string;
  after: Record<string, unknown>;
}

/**
 * Yagona yozuv yo'li: o'qish -> qoida tekshiruvi (build) -> shartli yozish (qulf + groupsRev). Poygada qayta urinadi.
 */
async function mutate<T>(
  ctx: Ctx,
  schoolId: string,
  sessionId: string,
  blockId: string,
  via: Via,
  build: (a: Access) => Promise<{ plan: Plan; result: T }>,
  /** true: tuzuvchi uchun scheduled/open holatida ham ruxsat (faqat a'zolikni belgilash) */
  live = false,
): Promise<T> {
  for (let i = 0; i < 4; i++) {
    const a = await access(ctx, schoolId, sessionId, blockId, via);
    const liveOk = live && a.composer && (a.s.status === 'scheduled' || a.s.status === 'open');
    if (!liveOk) assertUnlocked(a.s, a.b, a.role);
    const { plan, result } = await build(a);
    const rev = a.b.groupsRev;
    // Rejim atomik shartda (bank / fayl + kalit): guruhlar ikkala rejimda ham tahrirlanadi
    const guard = writeGuard(ctx, a.role, blockId, clock.now(), a.b.content) as {
      blocks: { $elemMatch: Record<string, unknown> };
    };
    guard.blocks.$elemMatch.groupsRev = rev ? rev : { $in: [0, null] };
    const r = await ExamSession.updateOne(
      {
        _id: a.s._id,
        schoolId,
        status: liveOk ? a.s.status : 'draft',
        isDeleted: { $ne: true },
        ...guard,
      },
      {
        $set: {
          'blocks.$.groups': plan.groups.map(storeGroup),
          'blocks.$.groupsRev': rev + 1,
          ...plan.set,
        },
        ...(plan.pull ? { $pull: plan.pull } : {}),
      } as never,
    );
    if (r.matchedCount) {
      await audit(ctx, schoolId, plan.action, String(a.s._id), null, {
        blockId,
        ...plan.after,
      });
      return result;
    }
  }
  throw AppError.conflict(
    'Guruhlar boshqa foydalanuvchi tomonidan o‘zgartirilgan: sahifani yangilang',
  );
}

const groupLabel = (g: NGroup) => `«${g.name}»`;

/**
 * A'zolikni o'zgartirish (key -> guruh yoki null). O'qituvchi: faqat o'z guruhiga olish/chiqarish, boshqa guruhdagi
 * o'quvchini ola olmaydi. Urinishi boshlangan o'quvchi ko'chirilmaydi. Eskirgan kalitlar (ishtirokchi yo'q) tozalanadi.
 */
async function reassign(
  ctx: Ctx,
  a: Access,
  groups: NGroup[],
  changes: Map<string, string | null>,
): Promise<NGroup[]> {
  const people = new Map(a.s.participants.map((p) => [p.key, p]));
  const cur = new Map<string, NGroup>();
  for (const g of groups) for (const k of g.memberKeys) if (!cur.has(k)) cur.set(k, g);
  const byId = new Map(groups.map((g) => [g.groupId, g]));
  const moved: string[] = [];
  const unknown: string[] = [];
  for (const [key, target] of changes) {
    const p = people.get(key);
    if (!p) {
      unknown.push(key);
      continue;
    }
    const from = cur.get(key) ?? null;
    const to = target ? (byId.get(target) ?? null) : null;
    if (target && !to) throw AppError.notFound('Guruh topilmadi');
    if ((from?.groupId ?? null) === (to?.groupId ?? null)) continue;
    if (!a.composer) {
      if (from && from.teacherId !== ctx.actor.id) {
        throw AppError.forbidden(
          `${p.fullName} boshqa guruhda (${groupLabel(from)}): uni o‘z guruhingizga ola olmaysiz`,
        );
      }
      if (to && to.teacherId !== ctx.actor.id) {
        throw AppError.forbidden('O‘quvchini faqat o‘z guruhingizga qo‘sha olasiz');
      }
    }
    moved.push(key);
  }
  if (unknown.length) {
    throw AppError.validation('Ishtirokchi topilmadi', [
      { path: 'memberKeys', message: `Bu imtihon ishtirokchisi emas: ${unknown.length} ta kalit` },
    ]);
  }
  const started = await startedKeys(a.s, moved);
  if (started.size) {
    const names = [...started].map((k) => people.get(k)?.fullName ?? k).slice(0, 5);
    throw AppError.conflict(
      `Imtihonni boshlagan o‘quvchining guruhini o‘zgartirib bo‘lmaydi: ${names.join(', ')}`,
    );
  }
  const movedSet = new Set(moved);
  return groups.map((g) => {
    const keep = g.memberKeys.filter((k) => people.has(k) && !movedSet.has(k));
    const add = moved.filter((k) => changes.get(k) === g.groupId);
    return { ...g, memberKeys: uniq([...keep, ...add]) };
  });
}

function checkName(groups: NGroup[], name: string, exceptId?: string) {
  const key = nameKeyOf(name);
  if (groups.some((g) => g.groupId !== exceptId && nameKeyOf(g.name) === key)) {
    throw AppError.conflict('Bunday nomli guruh allaqachon bor');
  }
}

function checkTeacher(b: NBlock, teacherId: string) {
  if (!b.contributors.includes(teacherId)) {
    throw AppError.validation('O‘qituvchi topilmadi', [
      { path: 'teacherId', message: 'O‘qituvchi shu blokka biriktirilgan bo‘lishi kerak' },
    ]);
  }
}

async function namesOf(ids: string[]) {
  const users = await User.find({ _id: { $in: uniq(ids).filter(Boolean) } })
    .select('fullName')
    .lean();
  return new Map(users.map((u) => [String(u._id), u.fullName]));
}

/** GET javobi: guruhlar, ishtirokchilar (kim qaysi guruhda), huquqlar */
async function view(ctx: Ctx, a: Access) {
  const { s, b } = a;
  const lock = lockOf(s, b, clock.now(), a.role);
  const base = {
    role: a.role,
    exam: { id: s.id as string, title: s.title, status: s.status },
    block: {
      id: b.blockId,
      title: b.title,
      subjectId: b.subjectId,
      targetCount: b.targetCount,
      content: b.content,
      groupsEnabled: b.groupsEnabled,
      groupsEqual: b.groupsEqual,
    },
    /** Sozlamani (yoqish / teng savol soni) faqat tuzuvchi o'zgartiradi */
    canConfigure: a.composer && lock === null,
    /** A'zolikni belgilash: tuzuvchi uchun scheduled/open da ham (faqat boshlamagan o'quvchi) */
    canAssign: lock === null || (a.composer && (s.status === 'scheduled' || s.status === 'open')),
    locked: lock !== null,
    lockReason: lock,
  };
  if (!b.groupsEnabled) {
    return { ...base, groups: [], participants: [], ungrouped: 0, contributors: [] };
  }
  const people = new Map(s.participants.map((p) => [p.key, p]));
  const groupOf = new Map<string, NGroup>();
  for (const g of b.groups)
    for (const k of g.memberKeys) if (people.has(k) && !groupOf.has(k)) groupOf.set(k, g);
  const started = await startedKeys(s, [...groupOf.keys()]);
  const names = await namesOf([...b.groups.map((g) => g.teacherId ?? ''), ...b.contributors]);
  const editable = lock === null;
  const groups = b.groups.map((g) => ({
    id: g.groupId,
    name: g.name,
    teacherId: g.teacherId,
    teacherName: g.teacherId ? (names.get(g.teacherId) ?? null) : null,
    memberKeys: g.memberKeys.filter((k) => people.has(k)),
    memberCount: g.memberKeys.filter((k) => people.has(k)).length,
    questionCount: blockQuestionCount(b, g.groupId),
    /** SAMARALI usul (guruhning o'zi yoki blokniki) va guruhning o'z usuli (null = blok usuliga ergashadi) */
    content: groupContentOf(b, g),
    ownContent: g.content,
    /** Fayl + kalit: guruhda kalit yoki fayl bor */
    hasFileTest: groupHasFileTest(g),
    mine: g.teacherId === ctx.actor.id,
    canEdit: editable && (a.composer || g.teacherId === ctx.actor.id),
  }));
  const participants = s.participants.map((p) => ({
    key: p.key,
    kind: p.kind,
    fullName: p.fullName,
    className: p.className ?? p.origin ?? null,
    grade: p.grade,
    groupId: groupOf.get(p.key)?.groupId ?? null,
    groupName: groupOf.get(p.key)?.name ?? null,
    started: started.has(p.key),
  }));
  return {
    ...base,
    groups,
    participants,
    ungrouped: participants.filter((p) => !p.groupId).length,
    contributors: b.contributors.map((id) => ({ id, fullName: names.get(id) ?? '' })),
  };
}

export const groupsService = {
  async get(ctx: Ctx, schoolId: string, sessionId: string, blockId: string, via: Via) {
    return view(ctx, await access(ctx, schoolId, sessionId, blockId, via));
  },

  /** groupsEnabled / groupsEqual: faqat tuzuvchi. Guruhlar bor bo'lsa o'chirib bo'lmaydi (fayl + kalit blokida ham yoqiladi) */
  async settings(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    via: Via,
    body: z.output<typeof groupsSettingsBody>,
  ) {
    await mutate(ctx, schoolId, sessionId, blockId, via, async (a) => {
      if (!a.composer) throw AppError.forbidden('Guruh sozlamasini faqat tuzuvchi o‘zgartiradi');
      if (body.groupsEnabled === false && a.b.groups.length) {
        throw AppError.conflict('Avval blokdagi guruhlarni o‘chiring');
      }
      return {
        plan: {
          groups: a.b.groups,
          set: {
            ...(body.groupsEnabled !== undefined
              ? { 'blocks.$.groupsEnabled': body.groupsEnabled }
              : {}),
            ...(body.groupsEqual !== undefined ? { 'blocks.$.groupsEqual': body.groupsEqual } : {}),
          },
          action: 'exam.block.groups_settings',
          after: { ...body },
        },
        result: null,
      };
    });
    return groupsService.get(ctx, schoolId, sessionId, blockId, via);
  },

  async create(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    via: Via,
    body: z.output<typeof groupCreateBody>,
  ) {
    const gid = await mutate(ctx, schoolId, sessionId, blockId, via, async (a) => {
      assertGroupsOn(a.b);
      if (a.b.groups.length >= MAX_GROUPS) {
        throw AppError.validation('Guruhlar juda ko‘p', [
          { path: 'name', message: `Blokda ${MAX_GROUPS} tadan ortiq guruh bo'lmasin` },
        ]);
      }
      const name = cleanText(body.name);
      checkName(a.b.groups, name);
      let teacherId: string | null;
      if (a.composer) {
        teacherId = body.teacherId ?? null;
        if (teacherId) checkTeacher(a.b, teacherId);
      } else {
        if (body.teacherId && body.teacherId !== ctx.actor.id) {
          throw AppError.forbidden('Guruhni faqat o‘zingiz uchun yarata olasiz');
        }
        teacherId = ctx.actor.id;
        if (a.b.groups.some((g) => g.teacherId === teacherId)) {
          throw AppError.conflict('Sizning guruhingiz allaqachon bor');
        }
      }
      const group: NGroup = {
        groupId: new Types.ObjectId().toHexString(),
        name,
        teacherId,
        memberKeys: [],
        fileTest: null,
        // Savol id sidagi kod: blok ichida takrorlanmaydi (fayl + kalit rejimida ishlatiladi)
        fileCode: nextFileCode(a.b.groups.map((x) => x.fileCode)),
        content: null,
      };
      let groups = [...a.b.groups, group];
      const keys = uniq(body.memberKeys);
      if (keys.length) {
        groups = await reassign(ctx, a, groups, new Map(keys.map((k) => [k, group.groupId])));
      }
      return {
        plan: {
          groups,
          action: 'exam.block.group_create',
          after: { groupId: group.groupId, name, teacherId, members: keys.length },
        },
        result: group.groupId,
      };
    });
    return {
      id: gid,
      ...(await groupsService.get(ctx, schoolId, sessionId, blockId, via)),
    };
  },

  /**
   * Guruh usulini almashtirish (savollar banki <-> fayl + kalit). Ruxsat: tuzuvchi hammasiga, o'qituvchi faqat o'z
   * guruhiga. Qulf qoidalari blok usulini almashtirish (setContent) bilan bir xil. Yozuv atomik (`groupsRev`). Boshqa
   * usul mazmuni O'CHMAYDI (yashirin saqlanadi). Fayl usuliga o'tganda guruh kodi bo'lmasa beriladi.
   */
  async setContent(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    via: Via,
    groupId: string,
    body: z.output<typeof groupContentBody>,
  ) {
    const check = (a: Access) => {
      assertGroupsOn(a.b);
      const g = a.b.groups.find((x) => x.groupId === groupId);
      if (!g) throw AppError.notFound('Guruh topilmadi');
      if (!a.composer && g.teacherId !== ctx.actor.id) {
        throw AppError.forbidden('Bu guruh sizniki emas');
      }
      if (body.from !== groupContentOf(a.b, g)) {
        throw AppError.conflict(
          'Guruh usuli boshqa foydalanuvchi tomonidan o‘zgartirilgan: sahifani yangilang',
        );
      }
      return g;
    };
    const a0 = await access(ctx, schoolId, sessionId, blockId, via);
    assertUnlocked(a0.s, a0.b, a0.role);
    const g0 = check(a0);
    if (body.content === groupContentOf(a0.b, g0)) {
      return groupsService.get(ctx, schoolId, sessionId, blockId, via);
    }
    await mutate(ctx, schoolId, sessionId, blockId, via, async (a) => {
      const g = check(a);
      const groups = a.b.groups.map((x) =>
        x.groupId === groupId
          ? {
              ...x,
              content: body.content,
              fileCode:
                body.content === 'file' && !x.fileCode
                  ? nextFileCode(a.b.groups.map((y) => y.fileCode))
                  : x.fileCode,
            }
          : x,
      );
      const set: Record<string, unknown> = {
        // Usul o'zgardi: eski "tayyor" belgisi yangi mazmunga taalluqli emas (blok usuli almashtirgandagidek)
        'blocks.$.status': 'open',
        'blocks.$.readyBy': null,
      };
      // Maqsad (blok usulini almashtirishdagidek): bank guruhi qolmasa bank maqsadi `bankTarget` ga saqlanadi va
      // maqsad = eng kam to'ldirilgan guruh kaliti; bank guruhi qaytsa bank maqsadi tiklanadi. Aralash blokda
      // (bank guruhi bor) maqsad bank maqsadi bo'lib tegilmaydi
      const after = { ...a.b, groups };
      const had = blockHasBank(a.b);
      const has = blockHasBank(after);
      if (had && !has) {
        set['blocks.$.bankTarget'] = a.b.bankTarget ?? a.b.targetCount;
        const have = blockQuestionCount(after);
        if (have > 0) set['blocks.$.targetCount'] = have;
      } else if (!had && has) {
        set['blocks.$.targetCount'] = a.b.bankTarget ?? a.b.targetCount;
      }
      return {
        plan: {
          groups,
          set,
          action: 'exam.block.group_content',
          after: { groupId, name: g.name, content: body.content, from: body.from },
        },
        result: null,
      };
    });
    return groupsService.get(ctx, schoolId, sessionId, blockId, via);
  },

  async update(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    via: Via,
    groupId: string,
    body: z.output<typeof groupPatchBody>,
  ) {
    await mutate(ctx, schoolId, sessionId, blockId, via, async (a) => {
      assertGroupsOn(a.b);
      const g = a.b.groups.find((x) => x.groupId === groupId);
      if (!g) throw AppError.notFound('Guruh topilmadi');
      if (!a.composer && g.teacherId !== ctx.actor.id) {
        throw AppError.forbidden('Bu guruh sizniki emas');
      }
      let groups = a.b.groups;
      let next: NGroup = { ...g };
      if (body.name !== undefined) {
        next.name = cleanText(body.name);
        checkName(groups, next.name, g.groupId);
      }
      if (body.teacherId !== undefined && (body.teacherId ?? null) !== g.teacherId) {
        if (!a.composer)
          throw AppError.forbidden('Guruh o‘qituvchisini faqat tuzuvchi o‘zgartiradi');
        if (body.teacherId) checkTeacher(a.b, body.teacherId);
        next.teacherId = body.teacherId ?? null;
      }
      groups = groups.map((x) => (x.groupId === groupId ? next : x));
      if (body.memberKeys) {
        const want = new Set(body.memberKeys);
        const changes = new Map<string, string | null>();
        for (const k of want) if (!g.memberKeys.includes(k)) changes.set(k, groupId);
        for (const k of g.memberKeys) if (!want.has(k)) changes.set(k, null);
        groups = await reassign(ctx, a, groups, changes);
        next = groups.find((x) => x.groupId === groupId)!;
      }
      return {
        plan: {
          groups,
          action: 'exam.block.group_update',
          after: {
            groupId,
            ...(body.name !== undefined ? { name: next.name } : {}),
            ...(body.teacherId !== undefined ? { teacherId: next.teacherId } : {}),
            ...(body.memberKeys ? { members: next.memberKeys.length } : {}),
          },
        },
        result: null,
      };
    });
    return groupsService.get(ctx, schoolId, sessionId, blockId, via);
  },

  /** A'zolikni ommaviy belgilash: [{key, groupId|null}] (tuzuvchi: ko'chirish; o'qituvchi: faqat o'z guruhi) */
  async assign(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    via: Via,
    body: z.output<typeof groupAssignBody>,
  ) {
    await mutate(
      ctx,
      schoolId,
      sessionId,
      blockId,
      via,
      async (a) => {
        assertGroupsOn(a.b);
        const changes = new Map<string, string | null>(
          body.assignments.map((x) => [x.key, x.groupId]),
        );
        const groups = await reassign(ctx, a, a.b.groups, changes);
        return {
          plan: {
            groups,
            action: 'exam.block.group_members',
            after: { changed: changes.size },
          },
          result: null,
        };
      },
      true,
    );
    return groupsService.get(ctx, schoolId, sessionId, blockId, via);
  },

  /** O'chirish: a'zolar guruhsiz bo'ladi; guruhning o'z savollari/qoidalari blokdan olib tashlanadi (bankdan emas) */
  async remove(
    ctx: Ctx,
    schoolId: string,
    sessionId: string,
    blockId: string,
    via: Via,
    groupId: string,
  ) {
    const removed = await mutate(ctx, schoolId, sessionId, blockId, via, async (a) => {
      assertGroupsOn(a.b);
      const g = a.b.groups.find((x) => x.groupId === groupId);
      if (!g) throw AppError.notFound('Guruh topilmadi');
      if (!a.composer && g.teacherId !== ctx.actor.id) {
        throw AppError.forbidden('Bu guruh sizniki emas');
      }
      const started = await startedKeys(a.s, g.memberKeys);
      if (started.size) {
        throw AppError.conflict('Guruh a‘zolari imtihonni boshlagan: guruhni o‘chirib bo‘lmaydi');
      }
      if (groupHasFileTest(g)) {
        throw AppError.conflict(
          'Guruhda fayl testi (kalit yoki fayl) bor: avval uni bo‘shating, keyin guruhni o‘chiring',
        );
      }
      const questions = a.b.contribQuestions.filter((c) => c.groupId === groupId).length;
      const rules = a.b.contribRules.filter((r) => r.groupId === groupId).length;
      return {
        plan: {
          groups: a.b.groups.filter((x) => x.groupId !== groupId),
          pull: {
            'blocks.$.contribQuestions': { groupId },
            'blocks.$.contribRules': { groupId },
          },
          action: 'exam.block.group_delete',
          after: { groupId, name: g.name, questions, rules },
        },
        result: { questions, rules },
      };
    });
    return {
      removed: true,
      removedQuestions: removed.questions,
      removedRules: removed.rules,
      ...(await groupsService.get(ctx, schoolId, sessionId, blockId, via)),
    };
  },

  /**
   * "Oldingi imtihondan olish": shu fan (va o'qituvchi uchun: shu o'qituvchi guruhi bor) oxirgi guruhli blokdagi
   * a'zolik refId orqali hozirgi ishtirokchilarga moslanadi. TAKLIF: hech narsa yozilmaydi.
   */
  async suggestPrevious(ctx: Ctx, schoolId: string, sessionId: string, blockId: string, via: Via) {
    const a = await access(ctx, schoolId, sessionId, blockId, via);
    assertGroupsOn(a.b);
    if (!a.b.subjectId) return { source: null, groups: [] };
    const mine = !a.composer;
    const prev = await ExamSession.find({
      schoolId,
      isDeleted: { $ne: true },
      _id: { $ne: a.s._id },
      blocks: {
        $elemMatch: {
          subjectId: oid(a.b.subjectId),
          groupsEnabled: true,
          ...(mine ? { groups: { $elemMatch: { teacherId: oid(ctx.actor.id) } } } : {}),
        },
      },
    })
      .sort({ scheduledStart: -1, _id: -1 })
      .limit(5);
    for (const ps of prev) {
      const pb = normalizeBlocks(ps).find(
        (x) =>
          x.subjectId === a.b.subjectId &&
          x.groupsEnabled &&
          x.groups.some((g) => !mine || g.teacherId === ctx.actor.id),
      );
      if (!pb) continue;
      const prevPeople = new Map(ps.participants.map((p) => [p.key, p]));
      const nowByRef = new Map(
        a.s.participants.filter((p) => p.refId).map((p) => [String(p.refId), p]),
      );
      const current = new Map<string, NGroup>();
      for (const g of a.b.groups) for (const k of g.memberKeys) current.set(k, g);
      const groups = pb.groups
        .filter((g) => !mine || g.teacherId === ctx.actor.id)
        .map((g) => {
          const matched: {
            key: string;
            fullName: string;
            className: string | null;
            currentGroupId: string | null;
          }[] = [];
          const missing: { fullName: string; className: string | null }[] = [];
          for (const k of g.memberKeys) {
            const old = prevPeople.get(k);
            if (!old) continue;
            const now = old.refId ? nowByRef.get(String(old.refId)) : undefined;
            if (now) {
              matched.push({
                key: now.key,
                fullName: now.fullName,
                className: now.className ?? now.origin ?? null,
                currentGroupId: current.get(now.key)?.groupId ?? null,
              });
            } else {
              missing.push({
                fullName: old.fullName,
                className: old.className ?? old.origin ?? null,
              });
            }
          }
          return {
            name: g.name,
            teacherId: g.teacherId,
            /** Hozirgi blokda shu o'qituvchi biriktirilganmi (tuzuvchi uchun) */
            teacherAvailable: !!g.teacherId && a.b.contributors.includes(g.teacherId),
            matched,
            missing,
          };
        });
      return {
        source: {
          sessionId: ps.id as string,
          title: ps.title,
          blockId: pb.blockId,
          scheduledStart: ps.scheduledStart,
        },
        groups,
      };
    }
    return { source: null, groups: [] };
  },
};
