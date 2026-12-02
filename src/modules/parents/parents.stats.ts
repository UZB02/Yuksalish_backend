import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { buildMeta, skipOf } from '../../core/pagination';
import { ClassModel } from '../../models/Class';
import { ParentInvite } from '../../models/ParentInvite';
import { ParentLink, PARENT_LINK_SOURCES, type ParentLinkSource } from '../../models/ParentLink';
import { Student } from '../../models/Student';
import { clock } from '../../utils/clock';

export type CoverageFilter = 'no_parent' | 'not_activated' | 'no_telegram' | 'no_phone';
export type CoverageStatus = 'no_parent' | 'not_activated' | 'activated';

export interface CoverageStudent {
  id: string;
  fullName: string;
  classId: string;
  className: string;
  grade: number;
  /** Faqat bor-yo'qligi (raqam ro'yxat JSON ida chiqmaydi); Excel uchun `parentPhone` alohida */
  hasParentPhone: boolean;
  parentPhone: string | null;
  /** no_parent: faol ota-ona yo'q; not_activated: faol link bor, lekin hech kim kabinetga kirmagan; activated */
  status: CoverageStatus;
  activeParents: number;
  telegramLinked: boolean;
  pendingLinks: number;
  unusedInvites: number;
}

interface LinkRow {
  studentId: Types.ObjectId;
  status: 'active' | 'pending';
  source: ParentLinkSource;
  p?: { isActive?: boolean; activatedAt?: Date | null; phoneVerifiedAt?: Date | null; chat?: boolean };
}

const pct = (n: number, total: number) => (total > 0 ? Math.round((n / total) * 1000) / 10 : 0);

/**
 * Maktabning FAOL o'quvchilari bo'yicha qamrov. Hammasi to'rt oqim: o'quvchilar, linklar (+ota-ona
 * $lookup, N+1 yo'q), amaldagi kodlar, sinflar. Indekslar: ParentLink {schoolId,status}, ParentInvite {schoolId,studentId}.
 * Ota-ona boshqa maktabdagi farzandlari bu yerga kirmaydi: link `schoolId` bilan cheklangan.
 */
async function loadCoverage(schoolId: string) {
  const sid = new Types.ObjectId(schoolId);
  const students = await Student.find({ schoolId: sid, isDeleted: false, status: 'active' })
    .select('fullName classId parentPhone')
    .lean();
  const [links, invites, classes] = await Promise.all([
    ParentLink.aggregate<LinkRow>([
      { $match: { schoolId: sid, status: { $in: ['active', 'pending'] } } },
      {
        $lookup: {
          from: 'parents',
          localField: 'parentId',
          foreignField: '_id',
          pipeline: [
            {
              $project: {
                isActive: 1,
                activatedAt: 1,
                phoneVerifiedAt: 1,
                chat: { $isNumber: '$telegram.chatId' },
              },
            },
          ],
          as: 'p',
        },
      },
      { $project: { studentId: 1, status: 1, source: 1, p: { $first: '$p' } } },
    ]),
    ParentInvite.aggregate<{ _id: Types.ObjectId; n: number }>([
      {
        $match: {
          schoolId: sid,
          usedAt: null,
          revokedAt: null,
          expiresAt: { $gt: clock.now() },
        },
      },
      { $group: { _id: '$studentId', n: { $sum: 1 } } },
    ]),
    ClassModel.find({ schoolId: sid }).select('name grade').lean(),
  ]);

  const classOf = new Map(classes.map((c) => [String(c._id), c]));
  const inviteOf = new Map(invites.map((i) => [String(i._id), i.n]));
  const byStudent = new Map<string, LinkRow[]>();
  for (const l of links) {
    const k = String(l.studentId);
    const arr = byStudent.get(k);
    if (arr) arr.push(l);
    else byStudent.set(k, [l]);
  }

  const bySource = Object.fromEntries(PARENT_LINK_SOURCES.map((s) => [s, 0])) as Record<
    ParentLinkSource,
    number
  >;
  const rows: CoverageStudent[] = students.map((s) => {
    const id = String(s._id);
    const mine = byStudent.get(id) ?? [];
    let activeParents = 0;
    let activated = false;
    let telegram = false;
    let pending = 0;
    for (const l of mine) {
      bySource[l.source] += 1;
      if (l.status === 'pending') {
        pending += 1;
        continue;
      }
      if (!l.p || l.p.isActive === false) continue;
      activeParents += 1;
      if (l.p.activatedAt || l.p.phoneVerifiedAt) activated = true;
      if (l.p.chat) telegram = true;
    }
    const cls = classOf.get(String(s.classId));
    return {
      id,
      fullName: s.fullName,
      classId: String(s.classId),
      className: cls?.name ?? '',
      grade: cls?.grade ?? 0,
      hasParentPhone: !!s.parentPhone && s.parentPhone.trim() !== '',
      parentPhone: s.parentPhone?.trim() ? s.parentPhone.trim() : null,
      status: activeParents === 0 ? 'no_parent' : activated ? 'activated' : 'not_activated',
      activeParents,
      telegramLinked: telegram,
      pendingLinks: pending,
      unusedInvites: inviteOf.get(id) ?? 0,
    };
  });
  rows.sort(
    (a, b) =>
      a.grade - b.grade ||
      a.className.localeCompare(b.className, 'uz') ||
      a.fullName.localeCompare(b.fullName, 'uz'),
  );
  return { rows, bySource };
}

function summarize(rows: CoverageStudent[]) {
  const n = rows.length;
  const withParent = rows.filter((r) => r.activeParents > 0).length;
  const activated = rows.filter((r) => r.status === 'activated').length;
  const telegram = rows.filter((r) => r.telegramLinked).length;
  return {
    students: n,
    withParent,
    activated,
    telegram,
    noPhone: rows.filter((r) => !r.hasParentPhone).length,
    pendingLinks: rows.reduce((s, r) => s + r.pendingLinks, 0),
    unusedInvites: rows.reduce((s, r) => s + r.unusedInvites, 0),
    withParentPct: pct(withParent, n),
    activatedPct: pct(activated, n),
    telegramPct: pct(telegram, n),
  };
}

const FILTERS: Record<CoverageFilter, (r: CoverageStudent) => boolean> = {
  no_parent: (r) => r.status === 'no_parent',
  not_activated: (r) => r.status !== 'activated',
  no_telegram: (r) => !r.telegramLinked,
  no_phone: (r) => !r.hasParentPhone,
};

export const parentsStatsService = {
  loadCoverage,

  async stats(schoolId: string) {
    const { rows, bySource } = await loadCoverage(schoolId);
    const perClass = new Map<string, CoverageStudent[]>();
    for (const r of rows) {
      const arr = perClass.get(r.classId);
      if (arr) arr.push(r);
      else perClass.set(r.classId, [r]);
    }
    const classes = [...perClass.entries()].map(([classId, list]) => ({
      classId,
      className: list[0].className,
      grade: list[0].grade,
      ...summarize(list),
    }));
    return { ...summarize(rows), linksBySource: bySource, classes };
  },

  async students(
    schoolId: string,
    q: { classId?: string; filter?: CoverageFilter; page: number; limit: number },
  ) {
    if (q.classId) {
      const c = await ClassModel.exists({ _id: q.classId, schoolId });
      if (!c) throw AppError.notFound('Sinf topilmadi');
    }
    const { rows } = await loadCoverage(schoolId);
    const list = rows.filter(
      (r) => (!q.classId || r.classId === q.classId) && (!q.filter || FILTERS[q.filter](r)),
    );
    const items = list.slice(skipOf(q.page, q.limit), skipOf(q.page, q.limit) + q.limit).map(
      // Telefon raqami JSON ro'yxatda yo'q: faqat bor-yo'qligi
      ({ parentPhone: _p, grade: _g, ...rest }) => rest,
    );
    return { items, meta: buildMeta(q.page, q.limit, list.length) };
  },
};
