/**
 * O'qituvchilar faolligini o'tgan davr uchun hisoblash (bir martalik / qayta ishga tushirsa bo'ladi: IDEMPOTENT).
 * docs/OQITUVCHI_FAOLLIGI_REJA.md 2, 11.5. Faqat TeacherActivityDaily va TeacherActivityRun ga yozadi.
 *
 * Lokal:  npx tsx scripts/teacher-activity-backfill.ts [--from=YYYY-MM-DD] [--to=YYYY-MM-DD] [--school=<slug>] [--pause=2000]
 * Server: docker compose -f docker-compose.prod.yml exec api node dist/scripts/teacher-activity-backfill.js [...]
 *
 * --from  standart: joriy o'quv yili boshi (1-sentabr). --to standart: kecha (bugun kirmaydi).
 * --pause maktablar orasidagi kutish, ms (standart 2000). Tunda ishga tushirish tavsiya etiladi.
 * Yangi kolleksiyalarning indekslari API ishga tushganda yaratiladi: skript indekslarni O'ZI yaratmaydi.
 */
import { connectDb, disconnectDb } from '../src/config/db';
import { School } from '../src/models/School';
import { addDaysStr, todayTashkent } from '../src/utils/clock';
import { runTeacherActivity } from '../src/modules/teacher-activity/activity.job';

const arg = (name: string) =>
  process.argv
    .slice(2)
    .find((a) => a.startsWith(`--${name}=`))
    ?.slice(name.length + 3);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

async function main() {
  const today = todayTashkent();
  const year = Number(today.slice(0, 4));
  const defFrom = `${Number(today.slice(5, 7)) >= 9 ? year : year - 1}-09-01`;
  const from = arg('from') ?? defFrom;
  const to = arg('to') ?? addDaysStr(today, -1);
  const pauseMs = Number(arg('pause') ?? 2000);
  const slug = arg('school');
  if (!DATE.test(from) || !DATE.test(to) || from > to || to >= today) {
    console.error("Sana noto'g'ri: from <= to < bugun, format YYYY-MM-DD");
    process.exitCode = 1;
    return;
  }

  await connectDb(undefined, { autoIndex: false, maxPoolSize: 2 });
  let schoolIds: string[] | undefined;
  if (slug) {
    const s = await School.findOne({ slug }).select('_id').lean();
    if (!s) {
      console.error(`Maktab topilmadi: ${slug}`);
      process.exitCode = 1;
      return;
    }
    schoolIds = [String(s._id)];
  }
  const r = await runTeacherActivity({ from, to, schoolIds, kind: 'backfill', pauseMs });
  console.log(`Tayyor: ${r.from}..${r.to}, maktablar: ${r.schools}, xatolar: ${r.errors.length}`);
  for (const e of r.errors) console.error(`  ${e.school}: ${e.message}`);
  if (r.errors.length) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => disconnectDb());
