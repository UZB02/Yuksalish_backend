/**
 * Mavjud o'quvchilarga onlayn to'lov hisob raqami (FinanceAccount) berish — bir martalik, IDEMPOTENT
 * (docs/F5_PAYME_REJA.md 4-bo'lim). Yangi o'quvchilar uchun raqam baribir lazy yaratiladi.
 *
 * Lokal:  npx tsx scripts/finance-accounts-backfill.ts [--school=<slug>] [--dry-run]
 * Server: docker compose -f docker-compose.prod.yml exec api node dist/scripts/finance-accounts-backfill.js [...]
 *
 * XAVFSIZLIK: unique indekslar bo'lmasa (yangi API hali ishga tushmagan) skript HECH NARSA YOZMAYDI —
 * aks holda takror raqamlar paydo bo'lishi mumkin edi.
 */
import { connectDb, disconnectDb } from '../src/config/db';
import { FinanceAccount } from '../src/models/FinanceAccount';
import { School } from '../src/models/School';
import { backfillFinanceAccounts } from '../src/modules/finance/finance-account.service';

const REQUIRED_INDEXES = ['finance_account_no_unique', 'finance_account_student_unique'];

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const slug = args.find((a) => a.startsWith('--school='))?.slice('--school='.length);

  await connectDb(undefined, { autoIndex: false, maxPoolSize: 2 });
  const names = await FinanceAccount.collection
    .listIndexes()
    .toArray()
    .then((l) => l.map((i) => String(i.name)))
    .catch(() => [] as string[]);
  const missing = REQUIRED_INDEXES.filter((n) => !names.includes(n));
  // dry-run hech narsa yozmaydi: indekslarsiz ham hisobot beradi
  if (missing.length && !dryRun) {
    console.error(
      `To'xtatildi: unique indekslar yo'q (${missing.join(', ')}). Avval yangi API versiyasini ishga tushiring.`,
    );
    process.exitCode = 1;
    return;
  }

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
  const r = await backfillFinanceAccounts({ schoolIds, dryRun });
  console.log(
    `${dryRun ? '[dry-run] ' : ''}O'quvchilar: ${r.scanned}, ${dryRun ? 'yaratiladigan' : 'yaratilgan'} raqamlar: ${r.created}`,
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => disconnectDb());
