import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { app } from './helpers';
import { PARENT_ORIGIN } from './helpers/parents';

const ADMIN_ORIGIN = 'http://localhost:5173';

const preflight = (path: string, origin: string) =>
  request(app)
    .options(path)
    .set('Origin', origin)
    .set('Access-Control-Request-Method', 'POST')
    .set('Access-Control-Request-Headers', 'content-type,authorization');

describe('ota-ona CORS (PARENT_CORS_ORIGINS)', () => {
  it('/parent-auth va /parent: ota-ona origini credentials bilan ruxsat etiladi', async () => {
    for (const path of [
      '/api/v1/parent-auth/login',
      '/api/v1/parent/me',
      '/api/v1/parent/children/claim',
    ]) {
      const res = await preflight(path, PARENT_ORIGIN);
      expect(res.headers['access-control-allow-origin'], path).toBe(PARENT_ORIGIN);
      expect(res.headers['access-control-allow-credentials'], path).toBe('true');
    }
    const real = await request(app)
      .post('/api/v1/parent-auth/login')
      .set('Origin', PARENT_ORIGIN)
      .send({ phone: '+998901234567', password: 'x' });
    expect(real.headers['access-control-allow-origin']).toBe(PARENT_ORIGIN);
    expect(real.headers['access-control-allow-credentials']).toBe('true');
  });

  it("admin origini ota-ona yo'llarida ruxsat etilmaydi", async () => {
    for (const path of ['/api/v1/parent-auth/login', '/api/v1/parent/me']) {
      const res = await preflight(path, ADMIN_ORIGIN);
      expect(res.headers['access-control-allow-origin'], path).toBeUndefined();
    }
  });

  it("ota-ona origini admin yo'llarida (jumladan /api/v1/parents) ruxsat etilmaydi; admin origini ishlaydi", async () => {
    for (const path of [
      '/api/v1/auth/login',
      '/api/v1/auth/refresh',
      '/api/v1/students',
      '/api/v1/parents',
      '/api/v1/parents/students/abc',
    ]) {
      const res = await preflight(path, PARENT_ORIGIN);
      expect(res.headers['access-control-allow-origin'], path).toBeUndefined();
    }
    for (const path of ['/api/v1/auth/login', '/api/v1/parents']) {
      const res = await preflight(path, ADMIN_ORIGIN);
      expect(res.headers['access-control-allow-origin'], path).toBe(ADMIN_ORIGIN);
      expect(res.headers['access-control-allow-credentials'], path).toBe('true');
    }
  });

  it("ota-ona origini public / branding yo'llariga ta'sir qilmaydi", async () => {
    const pub = await request(app).get('/api/v1/public/schools').set('Origin', PARENT_ORIGIN);
    expect(pub.headers['access-control-allow-origin']).not.toBe(PARENT_ORIGIN);
  });
});
