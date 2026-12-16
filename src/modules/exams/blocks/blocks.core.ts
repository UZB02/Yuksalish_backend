/**
 * Blokli imtihon: sof (DB siz) yordamchilar.
 *
 * ORQAGA MOSLIK: eski ExamSession/ExamTemplate hujjatlarida `blocks` yo'q. `normalizeBlocks` ularni
 * `sections` (barcha bo'limlar elementlari ketma-ket) + `subjectId` dan BITTA blok (`blockId = 'main'`) qilib
 * o'qiydi. Migratsiya yo'q: hujjatlar o'zgarmaydi, faqat kod shunday talqin qiladi.
 */
import type { BlockContent, ScoringMode, TimingMode } from '../../../models/ExamTemplate';
import { fileTestCount, fileTestOf, type Delivery, type FileTest } from '../filetest/filetest.core';

export const LEGACY_BLOCK_ID = 'main';
export const MAX_BLOCKS = 10;

export interface StoredItem {
  kind: 'manual' | 'rule';
  questionIds?: unknown[];
  count?: number;
  poolIds?: unknown[];
  topicId?: unknown;
  /**
   * Qoida: bir nechta mavzu (E8). Bo'lsa mavzular birlashmasi, yo'q bo'lsa [topicId] (eski hujjatlar).
   * `allTopics`: blok fanidagi BARCHA mavzular (keyin qo'shilganlari ham); topicIds bo'sh.
   */
  topicIds?: unknown[];
  allTopics?: boolean;
  difficulty?: number | null;
  type?: string | null;
}

/** Tasodifiy tanlash qoidasi (rejim 2), biriktirilgan o'qituvchi/tuzuvchi qo'shgan: egasi `addedBy` */
export interface NBlockRule {
  ruleId: string;
  topicIds: string[];
  allTopics: boolean;
  difficulty: number | null;
  type: string | null;
  count: number;
  addedBy: string;
  addedAt: Date | null;
  /** Rejalashtirilganda muzlatilgan savol id lari (bo'lmasa: hali muzlatilmagan) */
  poolIds?: unknown[];
  /** Guruhli blok: qoida shu guruhniki (null/yo'q = butun blok) */
  groupId?: string | null;
}

export interface NBlockContrib {
  questionId: string;
  addedBy: string;
  addedAt: Date | null;
  /** Guruhli blok: savol shu guruhniki (null/yo'q = butun blok, hamma guruhga umumiy) */
  groupId?: string | null;
}

/** Blok guruhi (FAQAT blok ichida). memberKeys = ExamSession.participants[].key */
export interface NGroup {
  groupId: string;
  name: string;
  teacherId: string | null;
  memberKeys: string[];
  /** "Fayl + kalit" bloki: guruh variantlari/fayllari/kaliti (yetkazish blok darajasida: `b.fileTest.delivery`) */
  fileTest: FileTest | null;
  /** Savol id sidagi guruh kodi ('g1'...): blok ichida takrorlanmaydi; null = hali berilmagan */
  fileCode: string | null;
  /**
   * Guruhning O'Z usuli (null = blok usuli `NBlock.content`). Samarali usul faqat `groupContentOf` orqali olinadi.
   * Eski hujjatlarda yo'q = null: xatti-harakat avvalgidek.
   */
  content: BlockContent | null;
}

/**
 * Guruhning samarali usuli: guruhli blokda guruhning o'z usuli, yo'q bo'lsa blok usuli; guruhsiz blokda blok usuli.
 * Eski hujjatlarda guruh usuli yo'q, shuning uchun natija `b.content` ga teng.
 */
export const groupContentOf = (
  b: { groupsEnabled?: boolean; content?: BlockContent },
  g: { content?: BlockContent | null },
): BlockContent => (b.groupsEnabled ? (g.content ?? b.content ?? 'bank') : (b.content ?? 'bank'));

type ContentView = {
  groupsEnabled?: boolean;
  content?: BlockContent;
  groups?: { content?: BlockContent | null }[];
};
/**
 * Blokda savollar banki usulidagi guruh bormi (guruhli blokda guruhlardan birortasi; guruhlar hali yo'q yoki guruhsiz
 * blokda: blok usuli). Bank elementlari (items/contribQuestions/contribRules) faqat shunda o'quvchiga chiqadi.
 */
export const blockHasBank = (b: ContentView): boolean =>
  b.groupsEnabled && b.groups?.length
    ? b.groups.some((g) => groupContentOf(b, g) === 'bank')
    : (b.content ?? 'bank') !== 'file';
/** Blokda fayl + kalit usulidagi guruh bormi (blockHasBank ning ikkinchi tomoni) */
export const blockHasFile = (b: ContentView): boolean =>
  b.groupsEnabled && b.groups?.length
    ? b.groups.some((g) => groupContentOf(b, g) === 'file')
    : b.content === 'file';

/**
 * Urinish boshlanganda saqlangan usul (`blockContent` snapshot), bo'lmasa o'quvchi guruhining (blockGroups snapshot)
 * joriy samarali usuli, bo'lmasa blok usuli. Guruhsiz blokda: blok usuli.
 */
export function attemptContentOf(
  b: Pick<NBlock, 'blockId' | 'content' | 'groupsEnabled' | 'groups'>,
  a: {
    blockGroups?: Record<string, string> | null;
    blockContent?: Record<string, string> | null;
  },
): BlockContent {
  if (!b.groupsEnabled) return b.content;
  const snap = a.blockContent?.[b.blockId];
  if (snap === 'bank' || snap === 'file') return snap;
  const g = b.groups.find((x) => x.groupId === a.blockGroups?.[b.blockId]);
  return g ? groupContentOf(b, g) : b.content;
}

/**
 * Tekshiruv (inspectBlocks) va muzlatish uchun ko'rinadigan blok: boshqa (yashirin) usuldagi guruhlarning qo'shilgan
 * savollari/qoidalari tushib qoladi. Elementlar obyekti o'zgarmaydi (indeks moslashuvi uchun havola bilan solishtiring).
 */
export function visibleForInspect<
  T extends Pick<NBlock, 'groupsEnabled' | 'groups' | 'content'> & {
    contribQuestions: NBlockContrib[];
    contribRules: NBlockRule[];
  },
>(b: T): T {
  if (!b.groupsEnabled) return b;
  const hidden = (gid: string | null | undefined) => {
    const g = gid ? b.groups.find((x) => x.groupId === gid) : undefined;
    return !!g && groupContentOf(b, g) === 'file';
  };
  if (![...b.contribQuestions, ...b.contribRules].some((x) => hidden(x.groupId))) return b;
  return {
    ...b,
    contribQuestions: b.contribQuestions.filter((c) => !hidden(c.groupId)),
    contribRules: b.contribRules.filter((r) => !hidden(r.groupId)),
  };
}

/** Guruhli fayl blokida guruhning to'liq fayl testi (yetkazish blokdan); yo'q: null */
export const groupFileTestOf = (
  b: Pick<NBlock, 'fileTest'>,
  g: Pick<NGroup, 'fileTest'>,
): FileTest | null =>
  g.fileTest
    ? { delivery: (b.fileTest?.delivery ?? 'screen') as Delivery, variants: g.fileTest.variants }
    : null;

/** Guruhda fayl yoki kalit bormi (o'chirishni to'sish uchun) */
export const groupHasFileTest = (g: Pick<NGroup, 'fileTest'>): boolean =>
  (g.fileTest?.variants ?? []).some((v) => v.key.length > 0 || v.files.length > 0);

export interface NBlock {
  blockId: string;
  subjectId: string | null;
  title: string;
  targetCount: number;
  coefficient: number;
  durationMin: number | null;
  contributors: string[];
  items: StoredItem[];
  contribQuestions: NBlockContrib[];
  /** Tasodifiy tanlash qoidalari (E8): items dagi qoidalar kabi ishlaydi */
  contribRules: NBlockRule[];
  status: 'open' | 'ready';
  /** tayyor belgisini qo'ygan: 'contributor' | 'composer' (eski tayyor ma'lumot = composer) | null (tayyor emas) */
  readyBy: 'contributor' | 'composer' | null;
  /** oxirgi "Eslatma" yuborilgan vaqt (yo'q = hech qachon) */
  remindedAt: Date | null;
  /** true: eski (blokisiz) hujjatdan sun'iy yasalgan blok */
  legacy: boolean;
  /** Blok mazmuni (§22): 'bank' (odatiy, eski hujjatlarda yo'q) yoki 'file' (fayl + kalit) */
  content: BlockContent;
  /** Fayl va kalit (faqat content='file' da ishlatiladi; rejim almashtirilganda saqlanib qoladi) */
  fileTest: FileTest | null;
  /** Savollar banki mazmuni (qo'lda+qoidalar) soni: faol rejim fayl bo'lsa ham hisoblanadi (almashtirish tasdig'i uchun) */
  bankCount: number;
  bankTarget: number | null;
  /** Guruhlar (eski hujjatlarda yo'q: false / true / []) */
  groupsEnabled: boolean;
  groupsEqual: boolean;
  groups: NGroup[];
  /** groups yozuvlari optimistik versiyasi */
  groupsRev: number;
}

interface BlocksSource {
  blocks?: unknown[] | null;
  sections?: unknown[] | null;
  subjectId?: unknown;
}

const str = (v: unknown): string => String(v);

export function normalizeBlocks(doc: BlocksSource): NBlock[] {
  const raw = (doc.blocks ?? []) as Record<string, unknown>[];
  if (raw.length) {
    return raw.map((b) => {
      const nb = normalizeStoredBlock(b);
      // Bank usulidagi guruh bor (yoki guruhsiz bank bloki): bank maydonlari ishlaydi, o'zgarishsiz
      const hasBank = blockHasBank(nb);
      if (nb.content !== 'file' && hasBank) return nb;
      // Faqat fayl guruhlari / fayl bloki: savollar banki maydonlari e'tiborga olinmaydi (usul almashtirilganda ma'lumot
      // saqlanadi, lekin ishlatilmaydi). Bank guruhi bor aralash blokda bank elementlari qoladi
      const bankCount = bankItemsCount(nb);
      return hasBank
        ? { ...nb, bankCount }
        : { ...nb, bankCount, items: [], contribQuestions: [], contribRules: [] };
    });
  }
  const sections = (doc.sections ?? []) as { items?: StoredItem[] }[];
  return [
    {
      blockId: LEGACY_BLOCK_ID,
      subjectId: doc.subjectId ? str(doc.subjectId) : null,
      title: '',
      targetCount: 0,
      coefficient: 1,
      durationMin: null,
      contributors: [],
      items: sections.flatMap((s) => s.items ?? []),
      contribQuestions: [],
      contribRules: [],
      status: 'ready',
      readyBy: 'composer',
      remindedAt: null,
      legacy: true,
      content: 'bank',
      fileTest: null,
      bankCount: 0,
      bankTarget: null,
      groupsEnabled: false,
      groupsEqual: true,
      groups: [],
      groupsRev: 0,
    },
  ];
}

function normalizeStoredBlock(b: Record<string, unknown>): NBlock {
  return {
    blockId: str(b.blockId),
    subjectId: b.subjectId ? str(b.subjectId) : null,
    title: typeof b.title === 'string' ? b.title : '',
    targetCount: Number(b.targetCount ?? 0),
    coefficient: Number(b.coefficient ?? 1),
    durationMin:
      b.durationMin === null || b.durationMin === undefined ? null : Number(b.durationMin),
    contributors: ((b.contributors as unknown[]) ?? []).map(str),
    items: ((b.items as StoredItem[]) ?? []).map((i) => i),
    contribQuestions: ((b.contribQuestions as Record<string, unknown>[]) ?? []).map((c) => ({
      questionId: str(c.questionId),
      addedBy: str(c.addedBy),
      addedAt: (c.addedAt as Date | null) ?? null,
      ...(c.groupId ? { groupId: str(c.groupId) } : {}),
    })),
    contribRules: ((b.contribRules as Record<string, unknown>[]) ?? []).map((r) => ({
      ruleId: str(r.ruleId),
      topicIds: ((r.topicIds as unknown[]) ?? []).map(str),
      allTopics: r.allTopics === true,
      difficulty: typeof r.difficulty === 'number' ? r.difficulty : null,
      type: typeof r.type === 'string' ? r.type : null,
      count: Number(r.count ?? 0),
      addedBy: str(r.addedBy),
      addedAt: (r.addedAt as Date | null) ?? null,
      ...(r.poolIds ? { poolIds: r.poolIds as unknown[] } : {}),
      ...(r.groupId ? { groupId: str(r.groupId) } : {}),
    })),
    status: b.status === 'ready' ? 'ready' : 'open',
    readyBy:
      b.status === 'ready' ? (b.readyBy === 'contributor' ? 'contributor' : 'composer') : null,
    remindedAt: (b.remindedAt as Date | null | undefined) ?? null,
    legacy: false,
    content: b.content === 'file' ? 'file' : 'bank',
    fileTest: fileTestOf(b.fileTest),
    bankCount: 0,
    bankTarget: typeof b.bankTarget === 'number' ? b.bankTarget : null,
    groupsEnabled: b.groupsEnabled === true,
    groupsEqual: b.groupsEqual !== false,
    groups: ((b.groups as Record<string, unknown>[] | undefined) ?? []).map((g) => ({
      groupId: str(g.groupId),
      name: typeof g.name === 'string' ? g.name : '',
      teacherId: g.teacherId ? str(g.teacherId) : null,
      memberKeys: ((g.memberKeys as unknown[] | undefined) ?? []).map(str),
      fileTest: fileTestOf(g.fileTest),
      fileCode: typeof g.fileCode === 'string' && g.fileCode ? g.fileCode : null,
      content: g.content === 'bank' || g.content === 'file' ? g.content : null,
    })),
    groupsRev: Number(b.groupsRev ?? 0),
  };
}

export const scoringModeOf = (d: { scoringMode?: string | null }): ScoringMode =>
  d.scoringMode === 'coefficient' ? 'coefficient' : 'points';
export const timingModeOf = (d: { timingMode?: string | null }): TimingMode =>
  d.timingMode === 'per_block' ? 'per_block' : 'common';

/** Blokning savol elementlari: tuzuvchi elementlari + biriktirilgan o'qituvchilar qo'shgan savollar */
export function effectiveItems(
  b: Pick<NBlock, 'items' | 'contribQuestions'> & { contribRules?: NBlockRule[] },
): StoredItem[] {
  const out: StoredItem[] = b.contribQuestions.length
    ? [...b.items, { kind: 'manual', questionIds: b.contribQuestions.map((c) => c.questionId) }]
    : [...b.items];
  // Tasodifiy tanlash qoidalari oxirida: rejalashtirishda poolIds shu tartib bo'yicha muzlatiladi (contribRuleOffset)
  for (const r of b.contribRules ?? []) out.push(ruleItemOf(r));
  return out;
}

/** Elementning guruhga tegishliligi: groupId yo'q = butun blok (hamma guruhga umumiy) */
const inGroup = (itemGroup: string | null | undefined, groupId: string | null): boolean =>
  !itemGroup || itemGroup === groupId;

/**
 * Guruhli blokda BITTA guruh ishtirokchisi oladigan elementlar: tuzuvchi elementlari (hammaga umumiy) + butun blokka
 * qo'shilgan savollar/qoidalar + shu guruhning o'z savollari/qoidalari. Tartib effectiveItems bilan bir xil
 * (qo'lda savollar bitta element, so'ng qoidalar). `groupId=null`: faqat umumiylar.
 */
export function effectiveItemsForGroup(
  b: Pick<NBlock, 'items' | 'contribQuestions'> & { contribRules?: NBlockRule[] },
  groupId: string | null,
): StoredItem[] {
  const qs = b.contribQuestions.filter((c) => inGroup(c.groupId, groupId));
  const out: StoredItem[] = qs.length
    ? [...b.items, { kind: 'manual', questionIds: qs.map((c) => c.questionId) }]
    : [...b.items];
  for (const r of b.contribRules ?? []) if (inGroup(r.groupId, groupId)) out.push(ruleItemOf(r));
  return out;
}

/** Ishtirokchi kaliti bo'yicha uning guruhi (guruhli blokda); yo'q: null */
export const groupOfMember = (b: Pick<NBlock, 'groups'>, key: string): NGroup | null =>
  b.groups.find((g) => g.memberKeys.includes(key)) ?? null;

/** Qoida (rejim 2) ni oddiy qoida elementi shaklida beradi (selection/inspect shu bilan ishlaydi) */
export const ruleItemOf = (r: NBlockRule): StoredItem => ({
  kind: 'rule',
  topicId: r.topicIds[0] ?? null,
  topicIds: r.topicIds,
  allTopics: r.allTopics,
  count: r.count,
  difficulty: r.difficulty,
  type: r.type,
  ...(r.poolIds ? { poolIds: r.poolIds } : {}),
});

/** effectiveItems ichida contribRules boshlanadigan indeks */
export const contribRuleOffset = (b: Pick<NBlock, 'items' | 'contribQuestions'>): number =>
  b.items.length + (b.contribQuestions.length ? 1 : 0);

/** Har ishtirokchi blokdan oladigan savollar soni: qo'lda (takrorsiz) + qoidalar */
export function blockQuestionCount(
  b: Pick<NBlock, 'items' | 'contribQuestions'> & {
    contribRules?: NBlockRule[];
    content?: BlockContent;
    fileTest?: FileTest | null;
    groupsEnabled?: boolean;
    groups?: NGroup[];
  },
  /**
   * Guruhli blokda: shu guruh ishtirokchisi oladigan savollar soni (null: faqat umumiylar). Berilmasa: eng kam
   * to'ldirilgan guruh (tugallanganlik tekshiruvlari uchun). Guruhsiz blokda e'tiborga olinmaydi.
   */
  groupId?: string | null,
): number {
  if (!b.groupsEnabled) {
    return b.content === 'file' ? fileTestCount(b.fileTest ?? null) : countItems(effectiveItems(b));
  }
  const gs = b.groups ?? [];
  if (groupId !== undefined) return groupCountOf(b, groupId);
  // Guruhlar yo'q: guruhsiz ishtirokchi (null). Fayl bloki: 0; bank: faqat umumiylar
  if (!gs.length) return groupCountOf(b, null);
  return Math.min(...gs.map((g) => groupCountOf(b, g.groupId)));
}

/**
 * Guruhli blokda BITTA guruh ishtirokchisi oladigan savollar soni: guruhning samarali usuli bo'yicha (fayl: guruh kaliti;
 * bank: umumiylar + guruhning o'z savollari). Guruhsiz ishtirokchi (null) yoki topilmagan guruh: blok usuli
 * (fayl bloki: 0, bank: umumiylar).
 */
function groupCountOf(
  b: Pick<NBlock, 'items' | 'contribQuestions'> & {
    contribRules?: NBlockRule[];
    content?: BlockContent;
    groupsEnabled?: boolean;
    groups?: NGroup[];
  },
  groupId: string | null,
): number {
  const g = groupId ? (b.groups ?? []).find((x) => x.groupId === groupId) : undefined;
  const c = g ? groupContentOf(b, g) : (b.content ?? 'bank');
  if (c === 'file') return g ? fileTestCount(g.fileTest) : 0;
  return countItems(effectiveItemsForGroup(b, groupId));
}

/** Saqlangan bank elementlari soni (usuldan qat'i nazar): almashtirish tasdig'i uchun */
function bankItemsCount(b: NBlock): number {
  if (!b.groupsEnabled) return countItems(effectiveItems(b));
  const ids: (string | null)[] = b.groups.length ? b.groups.map((g) => g.groupId) : [null];
  return Math.min(...ids.map((g) => countItems(effectiveItemsForGroup(b, g))));
}

/** Elementlardagi savollar soni: qo'lda (takrorsiz) + qoidalar */
function countItems(items: StoredItem[]): number {
  const manual = new Set<string>();
  let rules = 0;
  for (const it of items) {
    if (it.kind === 'manual') for (const q of it.questionIds ?? []) manual.add(str(q));
    else rules += it.count ?? 0;
  }
  return manual.size + rules;
}

/** Guruhli blokda eng ko'p savolli guruh (blokka sig'ish chegarasi uchun); guruhsiz blokda blockQuestionCount */
export function blockMaxQuestionCount(
  b: Pick<NBlock, 'items' | 'contribQuestions'> & {
    contribRules?: NBlockRule[];
    content?: BlockContent;
    fileTest?: FileTest | null;
    groupsEnabled?: boolean;
    groups?: NGroup[];
  },
): number {
  // Bank guruhi yo'q (fayl bloki, faqat fayl guruhlari) yoki guruhsiz blok: blockQuestionCount (eskicha)
  if (!b.groupsEnabled || !blockHasBank(b)) return blockQuestionCount(b);
  const ids: (string | null)[] = b.groups?.length ? b.groups.map((g) => g.groupId) : [null];
  return Math.max(...ids.map((g) => groupCountOf(b, g)));
}

/**
 * Imtihonning umumiy savollar soni (har ishtirokchiga). `groupOf`: guruhli blokda ishtirokchining guruhi
 * (berilmasa guruhli blok uchun eng kam to'ldirilgan guruh).
 */
export const totalQuestionCount = (
  blocks: NBlock[],
  groupOf?: (b: NBlock) => string | null | undefined,
): number =>
  blocks.reduce(
    (n, b) =>
      n +
      (groupOf && b.groupsEnabled
        ? blockQuestionCount(b, groupOf(b) ?? null)
        : blockQuestionCount(b)),
    0,
  );

/** Qo'lda tanlangan barcha savol id lari (blokma-blok), takrorlar uchun */
export function manualIdsByBlock(blocks: NBlock[]): Map<string, Set<string>> {
  const m = new Map<string, Set<string>>();
  for (const b of blocks) {
    const set = new Set<string>();
    for (const it of effectiveItems(b)) {
      if (it.kind === 'manual') for (const q of it.questionIds ?? []) set.add(str(q));
    }
    m.set(b.blockId, set);
  }
  return m;
}

/** per_block: bloklar davomiyliklari yig'indisi (daqiqa) */
export const sumBlockDurations = (blocks: Pick<NBlock, 'durationMin'>[]): number =>
  blocks.reduce((n, b) => n + (b.durationMin ?? 0), 0);

/**
 * Hisoblash sozlamasi (grading.ts ScoringOpts). Eski (blokisiz) hujjat uchun undefined: natija eski shaklda
 * (bloklarsiz) saqlanadi va o'qiladi, ya'ni eski imtihonlar natijasi o'zgarmaydi.
 */
export function scoringOf(d: BlocksSource & { scoringMode?: string | null }) {
  const blocks = normalizeBlocks(d);
  if (blocks[0]!.legacy) return undefined;
  return {
    mode: scoringModeOf(d),
    blocks: blocks.map((b) => ({ blockId: b.blockId, coefficient: b.coefficient })),
  };
}
