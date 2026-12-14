import { logger } from '../../core/logger';
import { School } from '../../models/School';
import { TeacherActivityRun } from '../../models/TeacherActivityRun';
import { addDaysStr, clock, todayTashkent } from '../../utils/clock';
import { recomputeSchool } from './activity.compute';

export const NIGHTLY_DAYS = 14;
/** Backfill: bitta so'rovda hisoblanadigan kunlar (xotira va yuklamani cheklash) */
export const CHUNK_DAYS = 31;

/** Hisoblanadigan davr: oxirgi `days` kun, BUGUN kirmaydi */
export const nightlyRange = (days = NIGHTLY_DAYS) => {
  const to = addDaysStr(todayTashkent(), -1);
  return { from: addDaysStr(to, -(days - 1)), to };
};

export interface RunOptions {
  from?: string;
  to?: string;
  schoolIds?: string[];
  kind?: 'nightly' | 'backfill';
  /** maktablar orasida kutish (ms) */
  pauseMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Har faol maktab KETMA-KET; bitta maktab xatosi boshqalarni to'xtatmaydi. Har ishga tushish TeacherActivityRun ga yoziladi.
 */
export async function runTeacherActivity(opts: RunOptions = {}) {
  const range = nightlyRange();
  const from = opts.from ?? range.from;
  const to = opts.to ?? range.to;
  const run = await TeacherActivityRun.create({
    kind: opts.kind ?? 'nightly',
    from,
    to,
    startedAt: clock.now(),
  });
  const filter: Record<string, unknown> = { isActive: true, deletingAt: null };
  if (opts.schoolIds) filter._id = { $in: opts.schoolIds };
  const schools = await School.find(filter).select('_id').sort({ _id: 1 }).lean();
  let done = 0;
  const errors: { school: string; message: string }[] = [];
  for (const [i, sch] of schools.entries()) {
    const schoolId = String(sch._id);
    try {
      for (let a = from; a <= to; a = addDaysStr(a, CHUNK_DAYS)) {
        const b = addDaysStr(a, CHUNK_DAYS - 1);
        await recomputeSchool(schoolId, a, b < to ? b : to);
      }
      done++;
    } catch (err) {
      logger.error({ err, schoolId }, "O'qituvchilar faolligi hisobi xatosi");
      if (errors.length < 50)
        errors.push({
          school: schoolId,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        });
    }
    if (opts.pauseMs && i < schools.length - 1) await sleep(opts.pauseMs);
  }
  run.schools = done;
  run.set('errors', errors);
  run.finishedAt = clock.now();
  await run.save();
  return { runId: String(run._id), from, to, schools: done, errors };
}
