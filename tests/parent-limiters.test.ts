import cookieParser from 'cookie-parser';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { errorHandler } from '../src/middlewares/errorHandler';
import { createParentLimiters } from '../src/middlewares/parentLimiters';

/** Test muhitida RATE_LIMIT_ENABLED=false: limiterlarni alohida yoqilgan holda sinaymiz */
function miniApp(opts: Parameters<typeof createParentLimiters>[0]) {
  const l = createParentLimiters({ enabled: () => true, ...opts });
  const a = express();
  a.use(express.json());
  a.use(cookieParser());
  a.post('/login', l.loginIp, l.loginPhone, (_req, res) => void res.json({ ok: true }));
  a.post('/activate', l.activateIp, (_req, res) => void res.json({ ok: true }));
  a.post('/refresh', l.refreshIp, l.refreshToken, (_req, res) => void res.json({ ok: true }));
  a.use(errorHandler);
  return a;
}

describe('ota-ona limiterlari', () => {
  it('login: telefon bo‘yicha chegara (boshqa telefon ta’sirlanmaydi), format farqi hisobga olinmaydi', async () => {
    const a = miniApp({ loginPhoneLimit: 3, loginIpLimit: 100 });
    const post = (phone: string) => request(a).post('/login').send({ phone, password: 'x' });
    expect((await post('+998901234567')).status).toBe(200);
    expect((await post('90 123 45 67')).status).toBe(200);
    expect((await post('+998 90 123-45-67')).status).toBe(200);
    expect((await post('901234567')).status).toBe(429);
    expect((await post('+998939999999')).status).toBe(200);
  });

  it('login: IP bo‘yicha chegara', async () => {
    const a = miniApp({ loginPhoneLimit: 100, loginIpLimit: 2 });
    const post = (phone: string) => request(a).post('/login').send({ phone, password: 'x' });
    expect((await post('+998901111111')).status).toBe(200);
    expect((await post('+998902222222')).status).toBe(200);
    expect((await post('+998903333333')).status).toBe(429);
  });

  it('activate: IP bo‘yicha 5 ta (standart)', async () => {
    const a = miniApp({});
    for (let i = 0; i < 5; i++) {
      expect((await request(a).post('/activate').send({})).status).toBe(200);
    }
    const res = await request(a).post('/activate').send({});
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
  });

  it('refresh: cookie xeshi bo‘yicha chegara; cookie yo‘q so‘rov faqat IP chegarasiga tushadi', async () => {
    const a = miniApp({ refreshTokenLimit: 2, refreshIpLimit: 100 });
    const post = (cookie?: string) => {
      const r = request(a).post('/refresh');
      return (cookie ? r.set('Cookie', cookie) : r).send({});
    };
    expect((await post('parentRefresh=aaa')).status).toBe(200);
    expect((await post('parentRefresh=aaa')).status).toBe(200);
    expect((await post('parentRefresh=aaa')).status).toBe(429);
    expect((await post('parentRefresh=bbb')).status).toBe(200);
    for (let i = 0; i < 5; i++) expect((await post()).status).toBe(200);
  });
});
