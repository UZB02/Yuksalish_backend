import 'dotenv/config';
import { z } from 'zod';
import { productionEnvProblems, resolveEnableDocs } from './env-guard';

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  LOG_LEVEL: z.string().default('info'),
  MONGODB_URI: z.string().min(1),
  JWT_ACCESS_SECRET: z.string().min(32, "JWT_ACCESS_SECRET kamida 32 belgi bo'lishi kerak"),
  ACCESS_TOKEN_TTL_MINUTES: z.coerce.number().positive().default(15),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().positive().default(7),
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  BCRYPT_COST: z.coerce.number().int().min(4).max(15).default(10),
  LOGIN_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  LOGIN_LOCK_MINUTES: z.coerce.number().positive().default(15),
  RATE_LIMIT_ENABLED: bool.default(true),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  // Berilmasa: productionda false, boshqa muhitda true (env-guard.ts)
  ENABLE_DOCS: z.string().optional(),
  // Ochiq (public) frontend originlari; bo'sh bo'lsa CORS_ORIGINS ishlatiladi
  PUBLIC_CORS_ORIGINS: z.string().default(''),
  // Ota-ona kabineti originlari (/api/v1/parent*). Bo'sh = hech qaysi origin ruxsat etilmaydi. Admin CORS_ORIGINS ga qo'shilmaydi
  PARENT_CORS_ORIGINS: z.string().default(''),
  // Ota-ona ilovasining ochiq manzili (https://parents.example.uz): botdagi /kirish havolasi uchun. Bo'sh = faqat kod matni
  PARENT_PUBLIC_URL: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().trim().url().optional(),
  ),
  PARENT_REFRESH_TOKEN_TTL_DAYS: z.coerce.number().positive().default(30),
  PUBLIC_RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(120),
  // Rejalashtirilgan vazifalar (reytingni kechasi qayta hisoblash)
  JOBS_ENABLED: bool.default(true),
  // Hisobotda bir martada max qator soni
  REPORTS_MAX_ROWS: z.coerce.number().int().min(1).default(5000),
  // Audit loglarni saqlash muddati (kun). Bo'sh = abadiy
  AUDIT_RETENTION_DAYS: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.coerce.number().int().min(1).optional(),
  ),
  // Telegram bot tokeni (ixtiyoriy zaxira; asosiy token bazada, superadmin kiritadi)
  TELEGRAM_BOT_TOKEN: z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().optional()),
  // Imtihon PIN kodlarini shifrlash kaliti (chop etish uchun qayta o'qiladi). JWT_ACCESS_SECRET DAN ALOHIDA.
  // Bo'sh bo'lsa PIN yaratadigan imtihon amallari 503 qaytaradi (modul qolgan qismi ishlaydi)
  EXAM_PIN_SECRET: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().min(32, 'EXAM_PIN_SECRET kamida 32 belgi').optional(),
  ),
  // Imtihon sahifasining ochiq manzili (kartochkada chop etiladi), masalan https://imtihon.example.uz. Bo'sh bo'lsa chop etilmaydi
  EXAM_PUBLIC_URL: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().trim().max(200).optional(),
  ),
  // Zaxira boti: mongodump arxivlari papkasi (api konteynerida FAQAT o'qish uchun ulanadi)
  BACKUP_DIR_RO: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().trim().min(1).max(500).default('/data/backups'),
  ),
  RATING_DEBOUNCE_MS: z.coerce.number().int().min(0).default(5000),
  // "Fayl + kalit" (§23): test fayllari (PDF/rasm) MongoDB'da EMAS, shu papkada (docker: alohida volume). Bo'sh bo'lsa: ./data/exam-files
  EXAM_FILES_DIR: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().trim().max(500).optional(),
  ),
  // Papka jami hajmi (MB) va diskda qolishi shart bo'lgan bo'sh joy (MB): kam bo'lsa yuklash rad etiladi
  EXAM_FILES_MAX_TOTAL_MB: z.coerce.number().int().min(1).default(2048),
  EXAM_FILES_MIN_FREE_MB: z.coerce.number().int().min(0).default(5120),
  // E'lon rasmlari (docs/ELON_RASM_REJA.md): baytlar MongoDB'da emas, shu papkada (docker: parent-images volume). Bo'sh bo'lsa: ./data/parent-images
  PARENT_IMAGES_DIR: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().trim().max(500).optional(),
  ),
  // Papka jami (MB), diskda qolishi shart bo'lgan bo'sh joy (MB) va maktab uchun oylik (Toshkent oyi) yuklash hajmi (MB)
  PARENT_IMAGES_MAX_TOTAL_MB: z.coerce.number().int().min(1).default(10240),
  PARENT_IMAGES_MIN_FREE_MB: z.coerce.number().int().min(0).default(5120),
  PARENT_IMAGES_SCHOOL_MONTHLY_MB: z.coerce.number().int().min(1).default(500),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error("Muhit o'zgaruvchilari noto'g'ri:");
  for (const i of parsed.error.issues) console.error(` - ${i.path.join('.')}: ${i.message}`);
  process.exit(1);
}

const problems = productionEnvProblems(parsed.data);
if (problems.length) {
  console.error('Production sozlamalari xavfsiz emas:');
  for (const p of problems) console.error(` - ${p}`);
  process.exit(1);
}

export const env = {
  ...parsed.data,
  ENABLE_DOCS: resolveEnableDocs(parsed.data.ENABLE_DOCS, parsed.data.NODE_ENV),
  isProd: parsed.data.NODE_ENV === 'production',
  isTest: parsed.data.NODE_ENV === 'test',
  publicCorsOrigins: (parsed.data.PUBLIC_CORS_ORIGINS || parsed.data.CORS_ORIGINS)
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean),
  parentCorsOrigins: parsed.data.PARENT_CORS_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  corsOrigins: parsed.data.CORS_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter(Boolean),
};
