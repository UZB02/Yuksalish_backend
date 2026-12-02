import { logger } from '../../core/logger';
import { ClassModel } from '../../models/Class';
import { ExamAttempt } from '../../models/ExamAttempt';
import { ExamSession } from '../../models/ExamSession';
import { Student } from '../../models/Student';
import { clock } from '../../utils/clock';
import { settingsService } from '../settings/settings.service';
import { enqueueParentMessages, type ParentEnqueueItem } from '../telegram/telegram.parent-outbox';
import { quietAwareSendAfter } from '../telegram/telegram.parent-quiet';
import { getTelegramSettings } from '../telegram/telegram.schedule';
import { loadRecipients, VisibleCache } from './parent-notify.recipients';
import { examText } from './parent-notify.texts.grades';

/** Imtihon natijasi tartibi: davomat (10), baho (5), yakun (3) orasida */
export const EXAM_PRIORITY = 4;
const round1 = (n: number) => Math.round(n * 10) / 10;

/** P2 (`parent.exams.service`) qoidasi bilan bir xil: natija ko'rsatish ruxsat etilganmi */
export const examResultsVisible = (s: { resultsMode: string; resultsPublished?: boolean }) =>
  s.resultsMode === 'score' ||
  s.resultsMode === 'score_answers' ||
  (s.resultsMode === 'after_publish' && !!s.resultsPublished);

/**
 * Sessiya yopilganda va (after_publish) natija e'lon qilinganda. Har ishtirokchi-o'quvchining ota-onasiga bir marta
 * (dedupe `pexam:<attemptId>:<parentId>`: qayta e'lon/qayta chaqiruv takror yubormaydi). Esse hali tekshirilmagan
 * (`essayPending > 0`) urinish o'tkazib yuboriladi: to'liq bo'lmagan ball xabar qilinmaydi.
 */
export async function handleExamResultsReady(sessionId: string): Promise<number> {
  const s = await ExamSession.findOne({ _id: sessionId, status: 'closed', isDeleted: { $ne: true } })
    .select('schoolId title resultsMode resultsPublished participants')
    .lean();
  if (!s || !examResultsVisible(s)) return 0;
  const schoolId = String(s.schoolId);
  const settings = await settingsService.getEffectiveParents(schoolId);
  if (!settings.enabled || !settings.showExams || !settings.examNotify) return 0;

  const keyToStudent = new Map<string, string>();
  for (const p of s.participants ?? []) {
    if (p.kind === 'student' && p.refId) keyToStudent.set(p.key, String(p.refId));
  }
  if (!keyToStudent.size) return 0;
  const attempts = await ExamAttempt.find({
    schoolId,
    sessionId: s._id,
    participantKind: 'student',
    participantKey: { $in: [...keyToStudent.keys()] },
    status: { $in: ['submitted', 'auto_submitted'] },
  })
    .select('participantKey score')
    .lean();
  const scored = attempts.filter((a) => {
    const sc = a.score as { earned?: number; max?: number; essayPending?: number } | null;
    return sc && typeof sc.earned === 'number' && typeof sc.max === 'number' && !(sc.essayPending ?? 0);
  });
  if (!scored.length) return 0;

  const studentIds = [...new Set(scored.map((a) => keyToStudent.get(a.participantKey) as string))];
  const recipients = await loadRecipients(schoolId, studentIds, 'exams');
  if (!recipients.length) return 0;
  const students = await Student.find({ _id: { $in: studentIds }, schoolId, isDeleted: false })
    .select('fullName classId')
    .lean();
  const studentBy = new Map(students.map((x) => [String(x._id), x]));
  const classes = await ClassModel.find({ _id: { $in: students.map((x) => x.classId) } })
    .select('name')
    .lean();
  const className = new Map(classes.map((c) => [String(c._id), c.name]));
  const tg = await getTelegramSettings(schoolId);
  const sendAfter = quietAwareSendAfter(clock.now(), tg.workdays);

  const cache = new VisibleCache();
  const items: ParentEnqueueItem[] = [];
  for (const a of scored) {
    const sid = keyToStudent.get(a.participantKey) as string;
    const st = studentBy.get(sid);
    if (!st) continue;
    const sc = a.score as { earned: number; max: number };
    const percent = sc.max > 0 ? round1((sc.earned / sc.max) * 100) : 0;
    for (const r of recipients.filter((x) => x.studentId === sid)) {
      const kid = await cache.kid(r.parentId, r.linkId);
      if (!kid || !kid.settings.showExams) continue;
      items.push({
        parentId: r.parentId,
        kind: 'exam',
        parseMode: 'HTML',
        priority: EXAM_PRIORITY,
        sendAfter,
        text: examText(r.locale, {
          child: {
            fullName: st.fullName,
            className: className.get(String(st.classId)) ?? null,
            schoolName: (await cache.multiSchool(r.parentId)) ? kid.schoolName : null,
          },
          title: s.title,
          earned: sc.earned,
          max: sc.max,
          percent,
        }),
        dedupeKey: `pexam:${String(a._id)}:${r.parentId}`,
      });
    }
  }
  return enqueueParentMessages(items);
}

export const safeExamResultsReady = (sessionId: string) =>
  handleExamResultsReady(sessionId).catch((err) => {
    logger.error({ err }, 'Ota-ona imtihon natijasi hodisasi xatosi');
    return 0;
  });
