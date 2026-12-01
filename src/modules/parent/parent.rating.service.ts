import { Types } from 'mongoose';
import { Rating } from '../../models/Rating';
import { RatingResult } from '../../models/RatingResult';
import { rankChange } from '../ratings/rating.calc';
import { getSnapshot } from '../ratings/ratings.service';
import { requireSection, type ResolvedChild } from './parent.access';

const oid = (s: string) => new Types.ObjectId(s);
const HISTORY_LIMIT = 6;

/**
 * Farzandning joriy reyting o'rni. Faqat sanoqlar (`countDocuments`): boshqa o'quvchilar ro'yxati/ismlari
 * hech qachon o'qilmaydi. Indeks {schoolId,scope,calcId,eligible,rank}.
 */
export async function currentRating(child: ResolvedChild) {
  const snap = await getSnapshot(child.schoolId);
  const mine = await Rating.findOne({
    schoolId: oid(child.schoolId),
    scope: 'student',
    refId: oid(child.studentId),
    calcId: snap.calcId,
  })
    .select('score rank previousRank eligible classId')
    .lean();
  const base = {
    period: {
      type: snap.period.type,
      label: snap.period.label,
      from: snap.period.from,
      to: snap.period.to,
    },
    calculatedAt: snap.calculatedAt,
  };
  if (!mine) {
    return {
      ...base,
      rated: false,
      score: null,
      schoolRank: null,
      classRank: null,
      schoolTotal: 0,
      classTotal: 0,
      change: null,
    };
  }
  const common = {
    schoolId: oid(child.schoolId),
    scope: 'student' as const,
    calcId: snap.calcId,
    eligible: true,
  };
  const classFilter = mine.classId ? { ...common, classId: mine.classId } : null;
  const [schoolTotal, classTotal, ahead] = await Promise.all([
    Rating.countDocuments(common),
    classFilter ? Rating.countDocuments(classFilter) : 0,
    classFilter && mine.eligible && mine.rank !== null
      ? Rating.countDocuments({ ...classFilter, rank: { $lt: mine.rank } })
      : 0,
  ]);
  const rated = mine.eligible && mine.rank !== null;
  return {
    ...base,
    rated,
    score: rated ? mine.score : null,
    schoolRank: rated ? mine.rank : null,
    classRank: rated && classFilter ? ahead + 1 : null,
    schoolTotal,
    classTotal,
    change: rated ? rankChange(mine.rank, mine.previousRank) : null,
  };
}

/** Oxirgi e'lon qilingan davrlardagi o'rni (RatingResult). Boshqa o'quvchilar kesilib tashlanadi ($elemMatch) */
export async function ratingHistory(child: ResolvedChild) {
  const rows = await RatingResult.find({
    schoolId: child.schoolId,
    deletedAt: null,
  })
    .select({
      label: 1,
      periodKey: 1,
      from: 1,
      to: 1,
      announcedAt: 1,
      studentsCount: 1,
      students: { $elemMatch: { studentId: oid(child.studentId) } },
    })
    .sort({ announcedAt: -1 })
    .limit(HISTORY_LIMIT)
    .lean();
  // Farzand reytingga kirmagan davrlar ko'rsatilmaydi
  return rows
    .filter((r) => !!r.students?.[0])
    .map((r) => {
      const me = r.students?.[0];
      return {
        label: r.label,
        from: r.from,
        to: r.to,
        announcedAt: r.announcedAt,
        rank: me?.rank ?? null,
        score: me?.score ?? null,
        total: r.studentsCount,
      };
    });
}

export async function ratingOverview(child: ResolvedChild) {
  requireSection(child, 'showRating');
  const [current, history] = await Promise.all([currentRating(child), ratingHistory(child)]);
  return { ...current, history };
}
