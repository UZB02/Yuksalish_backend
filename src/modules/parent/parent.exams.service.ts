import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { ExamAttempt, type ExamAttemptDoc } from '../../models/ExamAttempt';
import { ExamSession } from '../../models/ExamSession';
import { isId } from '../../utils/helpers';
import { requireSection, type ResolvedChild } from './parent.access';

const FINISHED = ['submitted', 'auto_submitted'] as const;
const MAX_ITEMS = 50;
const round1 = (n: number) => Math.round(n * 10) / 10;

type SessionLite = {
  _id: unknown;
  title: string;
  type: string;
  scheduledStart: Date;
  passPercent: number | null;
  resultsMode: string;
  resultsPublished: boolean;
  participants: { key: string }[];
};

/** Natija ko'rinishi: faqat 'score' | 'score_answers' yoki 'after_publish' + e'lon qilingan. 'never' -> e'lon qilinmagan */
const resultsVisible = (s: Pick<SessionLite, 'resultsMode' | 'resultsPublished'>) =>
  s.resultsMode === 'score' ||
  s.resultsMode === 'score_answers' ||
  (s.resultsMode === 'after_publish' && s.resultsPublished);

/**
 * Farzandning imtihon urinishlari. Bog'lash: sessiya ishtirokchisi `kind:'student'` + `refId = studentId`,
 * urinish `participantKey` = ishtirokchi `key` (ikkalasi ham tekshiriladi). Faqat yopilgan, o'chirilmagan imtihonlar.
 * Savollar nusxasi (javob kaliti) hech qachon o'qilmaydi.
 */
async function loadSessions(child: ResolvedChild, filter: Record<string, unknown> = {}) {
  return (await ExamSession.find({
    schoolId: child.schoolId,
    status: 'closed',
    isDeleted: { $ne: true },
    participants: { $elemMatch: { kind: 'student', refId: child.studentId } },
    ...filter,
  })
    .select({
      title: 1,
      type: 1,
      scheduledStart: 1,
      passPercent: 1,
      resultsMode: 1,
      resultsPublished: 1,
      participants: { $elemMatch: { kind: 'student', refId: new Types.ObjectId(child.studentId) } },
    })
    .sort({ scheduledStart: -1 })
    .limit(MAX_ITEMS)
    .lean()) as unknown as SessionLite[];
}

function resultOf(a: ExamAttemptDoc, s: SessionLite) {
  const base = {
    attemptId: String(a._id),
    title: s.title,
    type: s.type,
    date: s.scheduledStart,
  };
  if (!resultsVisible(s)) return { ...base, resultStatus: 'unpublished' as const };
  if (!a.score) return { ...base, resultStatus: 'pending' as const };
  const earned = a.score.earned;
  const max = a.score.max;
  const percent = max > 0 ? round1((earned / max) * 100) : 0;
  return {
    ...base,
    resultStatus: 'available' as const,
    earned,
    max,
    percent,
    passed: s.passPercent !== null ? percent >= s.passPercent : null,
    essayPending: a.score.essayPending ?? 0,
  };
}

export async function examsList(child: ResolvedChild) {
  requireSection(child, 'showExams');
  const sessions = await loadSessions(child);
  if (!sessions.length) return { items: [] };
  const attempts = await ExamAttempt.find({
    schoolId: child.schoolId,
    sessionId: { $in: sessions.map((s) => String(s._id)) },
    participantKind: 'student',
    status: { $in: FINISHED },
  })
    .select('sessionId participantKey status score submittedAt startedAt')
    .lean();
  const byKey = new Map(attempts.map((a) => [`${String(a.sessionId)}:${a.participantKey}`, a]));
  const items = [];
  for (const s of sessions) {
    const a = byKey.get(`${String(s._id)}:${s.participants[0]?.key}`);
    if (a) items.push(resultOf(a as unknown as ExamAttemptDoc, s));
  }
  return { items };
}

export async function examDetail(child: ResolvedChild, attemptId: string) {
  requireSection(child, 'showExams');
  const notFound = AppError.notFound('Imtihon topilmadi');
  if (!isId(attemptId)) throw notFound;
  const attempt = await ExamAttempt.findOne({
    _id: attemptId,
    schoolId: child.schoolId,
    participantKind: 'student',
    status: { $in: FINISHED },
  })
    .select('sessionId participantKey status score startedAt submittedAt order')
    .lean();
  if (!attempt) throw notFound;
  // Urinish haqiqatan shu o'quvchiniki: sessiya ishtirokchisi (key + refId) bilan tasdiqlanadi
  const [session] = await loadSessions(child, {
    _id: attempt.sessionId,
    participants: {
      $elemMatch: { kind: 'student', refId: child.studentId, key: attempt.participantKey },
    },
  });
  if (!session) throw notFound;

  const base = resultOf(attempt as unknown as ExamAttemptDoc, session);
  if (base.resultStatus !== 'available' || !attempt.score) return base;
  const items = attempt.score.items ?? [];
  const spent =
    attempt.startedAt && attempt.submittedAt
      ? Math.max(0, Math.round((+attempt.submittedAt - +attempt.startedAt) / 1000))
      : null;
  return {
    ...base,
    questions: attempt.order?.length ?? items.length,
    correct: items.filter((i) => i.ok === true).length,
    wrong: items.filter((i) => i.ok === false).length,
    spentSeconds: spent,
  };
}
