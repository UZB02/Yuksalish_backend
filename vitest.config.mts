import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['./tests/global-setup.mts'],
    include: ['tests/**/*.test.ts'],
    testTimeout: 30000,
    hookTimeout: 120000,
    env: {
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      JWT_ACCESS_SECRET: 'test-secret-test-secret-test-secret-123',
      EXAM_PIN_SECRET: 'exam-pin-secret-exam-pin-secret-12345678',
      MONGODB_URI: 'mongodb://127.0.0.1:27017/placeholder',
      BCRYPT_COST: '4',
      RATE_LIMIT_ENABLED: 'false',
      JOBS_ENABLED: 'false',
      PUBLIC_RATE_LIMIT_PER_MIN: '5',
      RATING_DEBOUNCE_MS: '60000',
      // Fayl+kalit sinovlari: bo'sh joy chegarasi o'chiq (alohida testda yoqiladi)
      EXAM_FILES_MIN_FREE_MB: '0',
      CORS_ORIGINS: 'http://localhost:5173',
      PARENT_CORS_ORIGINS: 'http://localhost:5180',
    },
  },
});
