import { Types } from 'mongoose';
import type { Ctx } from '../../core/context';
import { AppError } from '../../core/errors';
import { TeacherActivityDaily } from '../../models/TeacherActivityDaily';
import {
  TeacherWarning,
  type ITeacherWarning,
  type WarningReason,
  type WarningStatus,
} from '../../models/TeacherWarning';
import { TeacherWarningEval } from '../../models/TeacherWarningEval';
import { User } from '../../models/User';
import { addDaysStr, clock, todayTashkent } from '../../utils/clock';
import { isoWeekday } from '../../utils/dates';
import { isId } from '../../utils/helpers';
import { auditService } from '../audit/audit.service';
import { settingsService } from '../settings/settings.service';
import {
  TEACHER_ACTIVITY_KEY,
  type TeacherActivitySettings,
} from '../settings/teacherActivity.settings';
import { recomputeSchool } from './activity.compute';
import { notifyTeacherOfWarning, sendAdminSummary } from './activity.warnings.notify';
import { pendingFromOf, summarize } from './activity.read.service';

type Level = 1 | 2 | 3;

/** Berilgan sana qaysi haftada bo'lsa, shu haftaning dushanbasi */
export const mondayOf = (date: string): string => addDaysStr(date, -(isoWeekday(date) - 1));
/** Bugundan oldingi (tugagan) haftaning dushanbasi */
export const lastWeekKey = (today = todayTashkent()): string => addDaysStr(mondayOf(today), -7);

export interface EvaluateResult {
  /** baholanmadi: sababi */
  skipped: 'disabled' | 'not_finished' | 'pending' | null;
  weekKey: string;
  /** shu chaqiruvda yangi yaratilganlar */
  created: number;
  candidates: number;
  sent: number;
}

const isDup = (e: unknown) => (e as { code?: number })?.code === 11000;

/**
 * Bitta maktab x hafta (weekKey = dushanba) baholash. Tayyor kunlik qatorlardan o'qiydi (qayta hisoblamaydi).
 * - `enabled=false` yoki `warnMode=off`: hech narsa; hafta tugamagan yoki pending (backdate oynasi yopilmagan) kun bo'lsa: baholanmaydi.
 * - Idempotent: mavjud yozuvga (candidate/sent/dismissed) tegilmaydi.
 */
export async function evaluateWeek(schoolId: string, weekKey: string): Promise<EvaluateResult> {
  const res: EvaluateResult = { skipped: null, weekKey, created: 0, candidates: 0, sent: 0 };
  const s = await settingsService.getEffective<TeacherActivitySettings>(
    TEACHER_ACTIVITY_KEY,
    schoolId,
  );
  if (!s.enabled || s.warnMode === 'off') return { ...res, skipped: 'disabled' };
  const weekEnd = addDaysStr(weekKey, 6);
  if (weekEnd >= todayTashkent()) return { ...res, skipped: 'not_finished' };

  const sid = new Types.ObjectId(schoolId);
  const { pendingFrom, mode } = await pendingFromOf(schoolId);
  const rows = await TeacherActivityDaily.find({
    schoolId: sid,
    date: { $gte: weekKey, $lte: weekEnd },
  })
    .select('-schoolId -computedAt -_id')
    .lean();
  if (rows.some((r) => r.date >= pendingFrom)) return { ...res, skipped: 'pending' };

  const teachers = await User.find({ schoolId: sid, role: 'teacher', isActive: true })
    .select('_id')
    .lean();
  const active = new Set(teachers.map((t) => String(t._id)));
  const byTeacher = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = String(r.teacherId);
    if (!active.has(k)) continue;
    const arr = byTeacher.get(k) ?? [];
    arr.push(r);
    byTeacher.set(k, arr);
  }

  const now = clock.now();
  const toNotify: (ITeacherWarning & { _id: Types.ObjectId })[] = [];
  for (const [teacherId, trs] of byTeacher) {
    const sum = summarize(trs, pendingFrom, 7);
    if (sum.noTimetable || sum.planned < s.minPlannedLessons) continue;
    const reasons: WarningReason[] = [];
    if (sum.gradedPct !== null && sum.gradedPct < s.minGradedPct) reasons.push('graded');
    if (mode === 'lesson' && sum.attendedPct !== null && sum.attendedPct < s.minAttendancePct)
      reasons.push('attendance');
    if (sum.avgLateDays !== null && sum.avgLateDays > s.maxAvgLateDays) reasons.push('late');
    if (!reasons.length) continue;

    const tid = new Types.ObjectId(teacherId);
    const prev = await TeacherWarning.findOne({
      schoolId: sid,
      teacherId: tid,
      weekKey: addDaysStr(weekKey, -7),
      status: { $in: ['candidate', 'sent'] },
    })
      .select('level')
      .lean();
    let level = Math.min(3, (prev ? prev.level : 0) + 1);
    if (level >= s.consecutiveWeeksToEscalate) level = 3;

    const auto = s.warnMode === 'auto';
    const doc = {
      level: level as Level,
      reasons,
      metrics: {
        planned: sum.planned,
        graded: sum.graded,
        gradedPct: sum.gradedPct,
        attendedPct: mode === 'lesson' ? sum.attendedPct : null,
        avgLateDays: sum.avgLateDays,
      },
      status: (auto ? 'sent' : 'candidate') as WarningStatus,
      decidedBy: null,
      decidedAt: auto ? now : null,
      dismissReason: null,
      sentAt: auto ? now : null,
      seenAt: null,
      createdAt: now,
    };
    try {
      const up = await TeacherWarning.updateOne(
        { schoolId: sid, teacherId: tid, weekKey },
        { $setOnInsert: doc },
        { upsert: true },
      );
      if (up.upsertedCount > 0 && up.upsertedId) {
        res.created++;
        if (auto)
          toNotify.push({
            ...doc,
            schoolId: sid,
            teacherId: tid,
            weekKey,
            _id: up.upsertedId as Types.ObjectId,
          });
      }
    } catch (err) {
      if (!isDup(err)) throw err; // parallel baholash: boshqasi yaratib bo'lgan
    }
  }

  await TeacherWarningEval.updateOne(
    { schoolId: sid, weekKey },
    { $set: { evaluatedAt: now, created: res.created } },
    { upsert: true },
  );
  for (const w of toNotify) await notifyTeacherOfWarning(w);
  const counts = await TeacherWarning.aggregate<{ _id: WarningStatus; n: number }>([
    { $match: { schoolId: sid, weekKey } },
    { $group: { _id: '$status', n: { $sum: 1 } } },
  ]);
  res.candidates = counts.find((c) => c._id === 'candidate')?.n ?? 0;
  res.sent = counts.find((c) => c._id === 'sent')?.n ?? 0;
  await sendAdminSummary(schoolId, weekKey);
  return res;
}

/**
 * Job va qo'lda ishga tushirish uchun: avval shu haftaning kunlik qatorlari yangilanadi (eskirgan hisob bilan
 * soxta ogohlantirish chiqmasligi uchun), keyin baholanadi.
 */
export async function evaluateSchoolWeek(
  schoolId: string,
  weekKey: string,
): Promise<EvaluateResult> {
  const s = await settingsService.getEffective<TeacherActivitySettings>(
    TEACHER_ACTIVITY_KEY,
    schoolId,
  );
  if (!s.enabled || s.warnMode === 'off')
    return { skipped: 'disabled', weekKey, created: 0, candidates: 0, sent: 0 };
  const weekEnd = addDaysStr(weekKey, 6);
  if (weekEnd < todayTashkent()) await recomputeSchool(schoolId, weekKey, weekEnd);
  return evaluateWeek(schoolId, weekKey);
}

// ---------------- Ro'yxat va qarorlar ----------------

export interface WarningDto {
  id: string;
  teacherId: string;
  teacherName: string | null;
  weekKey: string;
  level: Level;
  reasons: WarningReason[];
  metrics: ITeacherWarning['metrics'];
  status: WarningStatus;
  decidedBy: string | null;
  decidedAt: Date | null;
  dismissReason: string | null;
  sentAt: Date | null;
  seenAt: Date | null;
  createdAt: Date;
}

type Lean = ITeacherWarning & { _id: Types.ObjectId };

const toDto = (w: Lean, names: Map<string, string>): WarningDto => ({
  id: String(w._id),
  teacherId: String(w.teacherId),
  teacherName: names.get(String(w.teacherId)) ?? null,
  weekKey: w.weekKey,
  level: w.level,
  reasons: w.reasons,
  metrics: w.metrics,
  status: w.status,
  decidedBy: w.decidedBy ? String(w.decidedBy) : null,
  decidedAt: w.decidedAt,
  dismissReason: w.dismissReason,
  sentAt: w.sentAt,
  seenAt: w.seenAt,
  createdAt: w.createdAt,
});

const namesOf = async (ids: Types.ObjectId[]) =>
  new Map(
    (
      await User.find({ _id: { $in: ids } })
        .select('fullName')
        .lean()
    ).map((u) => [String(u._id), u.fullName]),
  );

const snap = (w: {
  weekKey: string;
  teacherId: Types.ObjectId;
  level: number;
  status: string;
}) => ({
  weekKey: w.weekKey,
  teacherId: String(w.teacherId),
  level: w.level,
  status: w.status,
});

export const warningsService = {
  async list(schoolId: string, q: { status?: string; weekKey?: string; teacherId?: string }) {
    const filter: Record<string, unknown> = { schoolId: new Types.ObjectId(schoolId) };
    if (q.status) filter.status = q.status;
    if (q.weekKey) filter.weekKey = q.weekKey;
    if (q.teacherId) filter.teacherId = new Types.ObjectId(q.teacherId);
    const rows = await TeacherWarning.find(filter)
      .sort({ weekKey: -1, level: -1, _id: 1 })
      .limit(500)
      .lean<Lean[]>();
    const names = await namesOf(rows.map((r) => r.teacherId));
    return { warnings: rows.map((r) => toDto(r, names)) };
  },

  /** candidate -> sent (atomik: parallel ikki so'rovda faqat bittasi o'tadi) */
  async send(ctx: Ctx, schoolId: string, id: string): Promise<WarningDto> {
    const w = await this.decide(schoolId, id, { status: 'sent', sentAt: clock.now() }, ctx);
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'teacher_activity.warning_sent',
      entity: 'teacher_warning',
      entityId: id,
      after: snap(w),
      ip: ctx.ip,
    });
    await notifyTeacherOfWarning(w);
    return toDto(w, await namesOf([w.teacherId]));
  },

  async dismiss(ctx: Ctx, schoolId: string, id: string, reason: string): Promise<WarningDto> {
    const w = await this.decide(schoolId, id, { status: 'dismissed', dismissReason: reason }, ctx);
    await auditService.log({
      userId: ctx.actor.id,
      schoolId,
      action: 'teacher_activity.warning_dismissed',
      entity: 'teacher_warning',
      entityId: id,
      after: { ...snap(w), reason },
      ip: ctx.ip,
    });
    return toDto(w, await namesOf([w.teacherId]));
  },

  async decide(
    schoolId: string,
    id: string,
    set: Record<string, unknown>,
    ctx: Ctx,
  ): Promise<Lean> {
    if (!isId(id)) throw AppError.notFound('Ogohlantirish topilmadi');
    const w = await TeacherWarning.findOneAndUpdate(
      { _id: id, schoolId: new Types.ObjectId(schoolId), status: 'candidate' },
      { $set: { ...set, decidedBy: new Types.ObjectId(ctx.actor.id), decidedAt: clock.now() } },
      { new: true },
    ).lean<Lean | null>();
    if (w) return w;
    const exists = await TeacherWarning.exists({ _id: id, schoolId: new Types.ObjectId(schoolId) });
    if (!exists) throw AppError.notFound('Ogohlantirish topilmadi');
    throw AppError.conflict('Ogohlantirish allaqachon hal qilingan');
  },

  /** O'qituvchi: faqat o'zining yuborilgan (sent) ogohlantirishlari; qaror/rad sababi ko'rinmaydi */
  async mine(schoolId: string, teacherId: string) {
    const rows = await TeacherWarning.find({
      schoolId: new Types.ObjectId(schoolId),
      teacherId: new Types.ObjectId(teacherId),
      status: 'sent',
    })
      .sort({ weekKey: -1 })
      .limit(100)
      .lean<Lean[]>();
    return {
      warnings: rows.map((w) => ({
        id: String(w._id),
        weekKey: w.weekKey,
        level: w.level,
        reasons: w.reasons,
        metrics: w.metrics,
        sentAt: w.sentAt,
        seenAt: w.seenAt,
      })),
    };
  },

  async markSeen(schoolId: string, teacherId: string, id: string) {
    const filter = {
      _id: isId(id) ? id : new Types.ObjectId(),
      schoolId: new Types.ObjectId(schoolId),
      teacherId: new Types.ObjectId(teacherId),
      status: 'sent' as const,
    };
    const w = await TeacherWarning.findOne(filter).select('seenAt').lean();
    if (!w) throw AppError.notFound('Ogohlantirish topilmadi');
    const seenAt = w.seenAt ?? clock.now();
    if (!w.seenAt)
      await TeacherWarning.updateOne({ ...filter, seenAt: null }, { $set: { seenAt } });
    return { id, seenAt };
  },
};
