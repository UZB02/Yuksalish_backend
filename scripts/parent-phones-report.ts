/**
 * Ota-ona telefonlari sifati hisoboti (docs/OTA_ONA_REJA.md, P0). FAQAT O'QIYDI.
 *
 * Lokal:  npx tsx scripts/parent-phones-report.ts [--school=<slug>] [--details] [--json]
 * Server: docker compose -f docker-compose.prod.yml exec api node dist/scripts/parent-phones-report.js [...]
 *
 * --details  o'quvchi ismlari bilan (shubhali va tuzatish kerak bo'lgan raqamlar); raqamlar baribir yashiriladi
 * --json     mashina o'qiydigan JSON
 */
import { connectDb, disconnectDb } from '../src/config/db';
import { formatPhoneReport, loadPhoneReport } from '../src/modules/parents/phone-report';

async function main() {
  const args = process.argv.slice(2);
  const details = args.includes('--details');
  const json = args.includes('--json');
  const schoolSlug = args.find((a) => a.startsWith('--school='))?.slice('--school='.length);

  // autoIndex/autoCreate o'chiq: skript kolleksiya yoki indeks yaratmaydi, migratsiya ishlamaydi
  await connectDb(undefined, { autoIndex: false, maxPoolSize: 1 });
  const report = await loadPhoneReport({ schoolSlug });
  if (!report.schools.length) {
    console.log(schoolSlug ? `Maktab topilmadi: ${schoolSlug}` : 'Maktablar topilmadi');
    return;
  }
  console.log(json ? JSON.stringify(report, null, 2) : formatPhoneReport(report, { details }));
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => disconnectDb());
