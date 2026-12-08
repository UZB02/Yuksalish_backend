import { todayTashkent } from '../../utils/clock';
import type { ResolvedChild } from './parent.access';
import {
  toAttendanceTodayDto,
  toChildDto,
  toConductTodayDto,
  toGradesSummaryDto,
  toTodayGradesDto,
  toTomorrowDto,
} from './parent.dto';
import { financeBrief, financeOverview, financeVisible } from './parent.finance.service';
import { currentGradesSummary, todayGrades } from './parent.grades.service';
import { loadYears, mondayOf, monthWindow } from './parent.period';
import { addDaysStr } from '../../utils/clock';
import { currentRating } from './parent.rating.service';
import { attendanceRange, attendanceToday, conductRange } from './parent.records.service';
import { tomorrowChanges } from './parent.timetable.service';

/** Bo'limni xatoga chidamli qiladi: bitta bo'lim yiqilsa bosh sahifa to'xtamasin (null) */
async function safe<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch {
    return null;
  }
}

/**
 * Bosh sahifa. `parents.show*` o'chiq bo'lim javobdan butunlay olib tashlanadi (kalit ham yo'q).
 * Har bo'lim 1-2 indeksli so'rov; ketgan o'quvchi uchun "bugun" ketgan sanagacha kesiladi.
 */
export async function childSummary(child: ResolvedChild) {
  const s = child.settings;
  const real = todayTashkent();
  const today = child.dataUntil && child.dataUntil < real ? child.dataUntil : real;
  const month = today.slice(0, 7);

  // Joriy hafta Du–Sh (bugungacha): kunlik holat tasmasi uchun, bitta indeksli so'rov
  const weekFrom = mondayOf(today);
  const weekTo = addDaysStr(weekFrom, 5);

  const withFinance = await financeVisible(child).catch(() => false);

  const [grades, todayGr, attToday, attMonth, attWeek, conduct, rating, tomorrow, finance] =
    await Promise.all([
      s.showGrades ? safe(() => currentGradesSummary(child)) : null,
      s.showGrades ? todayGrades(child, today) : null,
      s.showAttendance ? attendanceToday(child, today) : null,
      s.showAttendance
        ? safe(async () => {
            const { range } = monthWindow(child, await loadYears(child), month);
            return { month, ...(await attendanceRange(child, range)) };
          })
        : null,
      s.showAttendance
        ? safe(() =>
            attendanceRange(child, { from: weekFrom, to: today < weekTo ? today : weekTo }),
          )
        : null,
      s.showConduct ? conductRange(child, { from: today, to: today }) : null,
      s.showRating ? safe(() => currentRating(child)) : null,
      s.showTimetable && !child.dataUntil ? tomorrowChanges(child, real) : null,
      withFinance ? safe(async () => financeBrief(await financeOverview(child))) : null,
    ]);

  return {
    child: toChildDto(child),
    date: today,
    ...(s.showGrades
      ? {
          grades: {
            current: toGradesSummaryDto(grades),
            today: toTodayGradesDto(todayGr ?? [], s),
          },
        }
      : {}),
    ...(s.showAttendance
      ? {
          attendance: {
            today: attToday ? toAttendanceTodayDto(attToday) : null,
            month: attMonth
              ? { month: attMonth.month, rate: attMonth.rate, counts: attMonth.counts }
              : null,
            week: attWeek
              ? {
                  from: weekFrom,
                  to: weekTo,
                  days: attWeek.days.map((d) => ({ date: d.date, status: d.status })),
                }
              : null,
          },
        }
      : {}),
    ...(s.showConduct && conduct ? { conduct: { today: toConductTodayDto(conduct, s) } } : {}),
    ...(s.showRating
      ? {
          rating: rating
            ? {
                rated: rating.rated,
                schoolRank: rating.schoolRank,
                classRank: rating.classRank,
                classTotal: rating.classTotal,
                change: rating.change,
              }
            : null,
        }
      : {}),
    ...(s.showTimetable && tomorrow ? { tomorrow: toTomorrowDto(tomorrow) } : {}),
    // Moliya o'chiq bo'lsa kalit umuman yo'q; xato bo'lsa null (bosh sahifa yiqilmaydi)
    ...(withFinance ? { finance } : {}),
  };
}
