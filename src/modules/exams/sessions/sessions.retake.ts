import { z } from 'zod';
import type { Ctx } from '../../../core/context';
import { AppError } from '../../../core/errors';
import { ExamAttempt, type ExamAttemptDoc } from '../../../models/ExamAttempt';
import { ExamAttemptArchive } from '../../../models/ExamAttemptArchive';
import { ExamSession, type IParticipantRetake } from '../../../models/ExamSession';
import { clock } from '../../../utils/clock';
import { ensureScored } from '../../exam-client/exam-client.service';
import { resolveExamScope } from '../exams.scope';
import { audit, findSession, isCreator, isSupervisor } from './sessions.service';
import { projectedDeadline, type BlockStateLike } from './timing';

/**
 * Topshirgan yoki to'xtatilgan ishtirokchiga qayta ruxsat (egasi qarori).
 *  - continue: o'sha urinish qayta `in_progress` bo'ladi; javoblar/tartib saqlanadi, ball qayta hisoblanadi,
 *    deadline = hozir + minutes (sessiya umumiy tugashidan keyin ham; sessiya vaqti o'zgarsa `retakeUntil` himoyalaydi).
 *    Blokma-blok: joriy (oxirgi ochilgan) blok qayta ochiladi: uning deadline i = hozir + minutes, keyingi bloklar
 *    o'z tartibida ochiladi, hammasi qattiq chegara (hard = hozir + minutes) bilan cheklanadi.
 *  - restart: eski urinish ExamAttemptArchive ga ko'chiriladi (avval upsert, keyin asl o'chiriladi), ishtirokchi
 *    oddiy yangi urinish bilan kiradi (to'liq vaqt: fullTimeGranted, minutes bo'lsa extraMinutes).
 * Ikkalasida ham atomik shart: urinish hozir topshirilgan (submitted/auto_submitted); poygada bittasi yutadi, qolgani 409.
 */
// eslint-disable-next-line no-control-regex
const NOCTRL = /^[^\u0000-\u001F\u007F]*$/;
export const retakeBody = z
  .object({
    mode: z.enum(['continue', 'restart']),
    reason: z
      .string()
      .trim()
      .min(3, 'Sabab kamida 3 belgi bo‘lishi kerak')
      .max(300, 'Sabab 300 belgidan oshmasligi kerak')
      .regex(NOCTRL, 'Sababda boshqaruv belgilari bo‘lmasligi kerak'),
    minutes: z.number().int().min(1).max(240).optional(),
  })
  .strict()
  .superRefine((b, c) => {
    if (b.mode === 'continue' && b.minutes === undefined) {
      c.addIssue({
        code: 'custom',
        path: ['minutes'],
        message: 'Davom ettirish uchun daqiqa majburiy',
      });
    }
  });

const FINISHED = ['submitted', 'auto_submitted'] as const;
const MIN = 60_000;

async function prevScoreOf(a: ExamAttemptDoc) {
  try {
    const score = a.score ?? (await ensureScored(a)).score;
    return { earned: score.earned, max: score.max };
  } catch {
    return null;
  }
}

export const retakeService = {
  async retake(
    ctx: Ctx,
    schoolId: string,
    id: string,
    key: string,
    body: z.output<typeof retakeBody>,
  ) {
    const scope = await resolveExamScope(ctx.actor, schoolId);
    // Boshqa maktab / begona o'qituvchi: 404 (findSession)
    const s = await findSession(ctx, schoolId, scope, id);
    if (!scope.all && !isCreator(s, ctx.actor) && !isSupervisor(s, ctx.actor)) {
      throw AppError.forbidden();
    }
    if (s.status !== 'open') {
      throw AppError.conflict('Faqat ochiq imtihonda qayta ruxsat berish mumkin');
    }
    const p = s.participants.find((x) => x.key === key);
    if (!p) throw AppError.notFound('Ishtirokchi topilmadi');
    const attempt = await ExamAttempt.findOne({
      sessionId: s._id,
      schoolId: s.schoolId,
      participantKey: key,
    });
    if (!attempt) throw AppError.conflict('O‘quvchi hali imtihonga kirmagan');
    if (!FINISHED.includes(attempt.status as (typeof FINISHED)[number])) {
      throw AppError.conflict(
        'O‘quvchi imtihonni hali topshirmagan yoki to‘xtatilmagan: qayta ruxsat kerak emas',
      );
    }
    const now = clock.now();
    const prevScore = await prevScoreOf(attempt);
    const wasTerminated = !!attempt.terminated;

    if (body.mode === 'continue') {
      const until = new Date(now.getTime() + body.minutes! * MIN);
      const set: Record<string, unknown> = {
        status: 'in_progress',
        submittedAt: null,
        terminated: null,
        score: null,
        scoredAt: null,
        deadline: until,
        retakeUntil: until,
        lastSeenAt: now,
      };
      const filter: Record<string, unknown> = {
        _id: attempt._id,
        status: { $in: FINISHED },
      };
      const st = (attempt.blockState ?? []) as BlockStateLike[];
      if (st.length) {
        // Blokma-blok: joriy (oxirgi ochilgan) blokni qayta ochamiz; oldingi bloklar yopiq qoladi
        const idx = Math.min(Math.max(attempt.blockIndex ?? 0, 0), st.length - 1);
        const state = st.map((b) => ({ ...b }));
        const cur = state[idx]!;
        cur.closedAt = null;
        cur.startedAt = now;
        cur.extraMin = Math.max(0, body.minutes! - cur.durationMin);
        cur.deadline = until;
        set.blockState = state;
        set.blockIndex = idx;
        set.hardDeadline = until;
        set.deadline = projectedDeadline(state, idx, until);
        filter.blockIndex = attempt.blockIndex ?? 0;
      }
      const upd = await ExamAttempt.findOneAndUpdate(
        filter,
        { $set: set as never },
        { returnDocument: 'after' },
      );
      if (!upd) throw AppError.conflict('Urinish holati o‘zgargan: qayta urinib ko‘ring');
    } else {
      // restart: avval arxivga (asl _id bo'yicha idempotent), keyin asl o'chiriladi
      const raw = attempt.toObject() as unknown as Record<string, unknown>;
      delete raw._id;
      delete raw.__v;
      await ExamAttemptArchive.updateOne(
        { _id: attempt._id },
        {
          $setOnInsert: {
            ...raw,
            archivedAt: now,
            archivedBy: ctx.actor.id,
            archivedByName: ctx.actor.fullName,
            reason: body.reason,
            mode: body.mode,
          },
        },
        { upsert: true },
      );
      const del = await ExamAttempt.deleteOne({ _id: attempt._id, status: { $in: FINISHED } });
      if (!del.deletedCount) {
        // Boshqa so'rov yutdi. Agar urinish hamon bor bo'lsa (continue yutgan), ortiqcha arxiv nusxasi olib tashlanadi
        if (await ExamAttempt.exists({ _id: attempt._id })) {
          await ExamAttemptArchive.deleteOne({ _id: attempt._id });
        }
        throw AppError.conflict('Urinish holati o‘zgargan: qayta urinib ko‘ring');
      }
    }

    const entry: IParticipantRetake = {
      at: now,
      by: ctx.actor.id,
      byName: ctx.actor.fullName,
      mode: body.mode,
      reason: body.reason,
      prevScore,
    };
    const $set: Record<string, unknown> =
      body.mode === 'continue'
        ? { 'participants.$.allowReentry': true }
        : {
            'participants.$.fullTimeGranted': true,
            ...(body.minutes !== undefined ? { 'participants.$.extraMinutes': body.minutes } : {}),
          };
    await ExamSession.updateOne({ _id: s._id, 'participants.key': key }, {
      $push: { 'participants.$.retakes': entry },
      $set,
    } as never);
    await audit(
      ctx,
      schoolId,
      'exam.session.retake',
      s.id,
      { status: attempt.status },
      {
        participantKey: key,
        kind: p.kind,
        mode: body.mode,
        reason: body.reason,
        minutes: body.minutes ?? null,
        prevScore,
        wasTerminated,
      },
    );
    return {
      mode: body.mode,
      retakes: (p.retakes?.length ?? 0) + 1,
      prevScore,
    };
  },
};
