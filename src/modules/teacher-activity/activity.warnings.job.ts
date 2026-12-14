import { logger } from '../../core/logger';
import { School } from '../../models/School';
import { TeacherWarningEval } from '../../models/TeacherWarningEval';
import { clock, tashkentDate } from '../../utils/clock';
import { isoWeekday } from '../../utils/dates';
import { settingsService } from '../settings/settings.service';
import {
  TEACHER_ACTIVITY_KEY,
  type TeacherActivitySettings,
} from '../settings/teacherActivity.settings';
import { hhmmTashkent } from '../telegram/telegram.format';
import { evaluateSchoolWeek, lastWeekKey } from './activity.warnings.service';

export interface WarningJobResult {
  weekKey: string;
  checked: number;
  evaluated: number;
  errors: number;
}

/**
 * Soatlik job: maktabning `evaluateWeekday`/`evaluateTime` vaqti kelgan (yoki o'tgan, shu hafta ichida) va
 * o'tgan hafta hali baholanmagan bo'lsa baholaydi. Maktablar ketma-ket, bitta maktab xatosi boshqasini to'xtatmaydi.
 */
export async function runWarningEvaluations(now: Date = clock.now()): Promise<WarningJobResult> {
  const today = tashkentDate(now);
  const weekday = isoWeekday(today);
  const hhmm = hhmmTashkent(now);
  const weekKey = lastWeekKey(today);
  const out: WarningJobResult = { weekKey, checked: 0, evaluated: 0, errors: 0 };
  const schools = await School.find({ isActive: true, deletingAt: null })
    .select('_id')
    .sort({ _id: 1 })
    .lean();
  for (const sch of schools) {
    const schoolId = String(sch._id);
    try {
      const s = await settingsService.getEffective<TeacherActivitySettings>(
        TEACHER_ACTIVITY_KEY,
        schoolId,
      );
      if (!s.enabled || s.warnMode === 'off') continue;
      const due =
        weekday > s.evaluateWeekday || (weekday === s.evaluateWeekday && hhmm >= s.evaluateTime);
      if (!due) continue;
      if (await TeacherWarningEval.exists({ schoolId: sch._id, weekKey })) continue;
      out.checked++;
      const r = await evaluateSchoolWeek(schoolId, weekKey);
      if (!r.skipped) out.evaluated++;
    } catch (err) {
      out.errors++;
      logger.error({ err, schoolId }, "O'qituvchilar ogohlantirishlarini baholash xatosi");
    }
  }
  return out;
}
