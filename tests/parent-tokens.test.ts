import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { signParentAccessToken } from '../src/modules/parent-auth/parent-tokens';
import { app, bearer, login, makeSchool, makeUser, useTestDb } from './helpers';
import { makeParent, parentBearer, parentLogin } from './helpers/parents';

useTestDb();

interface RouteInfo {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  path: string;
}

interface Layer {
  route?: { path: string | RegExp; methods: Record<string, boolean> };
  name?: string;
  regexp?: RegExp & { fast_slash?: boolean };
  handle?: { stack?: Layer[] };
}

/** Express 4: o'rnatilgan routerlarni aylanib, to'liq yo'llar ro'yxatini yig'adi (yangi route avtomatik qamraladi) */
function listRoutes(): RouteInfo[] {
  const out: RouteInfo[] = [];
  const mountOf = (l: Layer) =>
    l.regexp?.fast_slash
      ? ''
      : (l.regexp?.source ?? '')
          .replace('^', '')
          .replace('\\/?(?=\\/|$)', '')
          .replace(/\\\//g, '/');
  const walk = (stack: Layer[], prefix: string) => {
    for (const l of stack) {
      if (l.route && typeof l.route.path === 'string') {
        for (const m of Object.keys(l.route.methods)) {
          if (['get', 'post', 'put', 'patch', 'delete'].includes(m)) {
            out.push({
              method: m as RouteInfo['method'],
              path: (prefix + l.route.path).replace(/(.)\/$/, '$1'),
            });
          }
        }
      } else if (l.name === 'router' && l.handle?.stack) {
        walk(l.handle.stack, prefix + mountOf(l));
      }
    }
  };
  walk((app as unknown as { _router: { stack: Layer[] } })._router.stack, '');
  return out;
}

const OID = '64b64c4f1c9d440000a1b2c3';
const concrete = (p: string) => p.replace(/:\w+/g, OID).replace(/\*/g, 'x');

const fire = (r: RouteInfo, headers: Record<string, string> = {}) =>
  request(app)[r.method](concrete(r.path)).set(headers).send({});

/** Ochiq bo'lishi KUTILGAN yo'llar (tokensiz 401 bermaydi). Yangi ochiq route qo'shilsa shu yerda ko'rib chiqiladi */
const PUBLIC =
  /^\/(health|api\/v1\/(health|public\/|auth\/(login|refresh|logout|password-reset\/)|branding|photos\/|exam-client|parent-auth\/(activate|login|refresh|logout)$))/;

describe('ota-ona va admin tokenlari bir-birini rad etadi', () => {
  const routes = listRoutes();

  it('route ro‘yxati yig‘ildi (admin, ota-ona, ota-ona-auth)', () => {
    expect(routes.length).toBeGreaterThan(150);
    expect(routes.some((r) => r.path === '/api/v1/students')).toBe(true);
    expect(routes.some((r) => r.path === '/api/v1/parents')).toBe(true);
    expect(routes.some((r) => r.path === '/api/v1/parent/me')).toBe(true);
    expect(routes.some((r) => r.path === '/api/v1/parent-auth/password')).toBe(true);
  });

  it('ota-ona tokeni bilan HAR BIR himoyalangan admin route 401', async () => {
    await makeParent({ phone: '+998901234567' });
    const { token } = await parentLogin('+998901234567');
    expect(token).toBeTruthy();

    const admin = routes.filter(
      (r) => !r.path.startsWith('/api/v1/parent/') && !r.path.startsWith('/api/v1/parent-auth/'),
    );
    const unexpectedPublic: string[] = [];
    const leaked: string[] = [];
    let protectedCount = 0;
    for (const r of admin) {
      const anon = await fire(r);
      if (anon.status !== 401) {
        if (!PUBLIC.test(r.path))
          unexpectedPublic.push(`${r.method.toUpperCase()} ${r.path} -> ${anon.status}`);
        continue;
      }
      protectedCount++;
      const withParent = await fire(r, parentBearer(token));
      if (withParent.status !== 401)
        leaked.push(`${r.method.toUpperCase()} ${r.path} -> ${withParent.status}`);
    }
    expect(unexpectedPublic).toEqual([]);
    expect(leaked).toEqual([]);
    expect(protectedCount).toBeGreaterThan(100);
  }, 120_000);

  it('admin tokeni bilan HAR BIR /parent/* va parent-auth/password 401', async () => {
    const school = await makeSchool('tok');
    await makeUser({ username: 'sa', role: 'superadmin' });
    await makeUser({
      username: 'sch',
      role: 'school_admin',
      schoolId: school.id,
      permissions: ['parents.manage'],
    });
    const sa = await login('sa');
    const sch = await login('sch');

    // Imzoli e'lon rasmi QASDDAN tokensiz (img tegi token yubormaydi): imzo bo'yicha, har xatoda 404. Admin tokeni
    // bu yo'lda hech narsa bermaydi (to'liq IDOR sinovlari: parent-announcement-images.test.ts)
    const SIGNED_IMAGE = /^\/api\/v1\/parent\/announcements\/:annId\/images\/:imageId$/;
    const signed = routes.filter((r) => SIGNED_IMAGE.test(r.path));
    expect(signed).toHaveLength(1);
    for (const h of [{}, bearer(sa.token), bearer(sch.token)]) {
      expect((await fire(signed[0] as RouteInfo, h)).status).toBe(404);
    }
    const parentRoutes = routes.filter(
      (r) =>
        (r.path.startsWith('/api/v1/parent/') || r.path === '/api/v1/parent-auth/password') &&
        !SIGNED_IMAGE.test(r.path),
    );
    expect(parentRoutes.length).toBeGreaterThanOrEqual(3);
    for (const r of parentRoutes) {
      for (const t of [sa.token, sch.token]) {
        const res = await fire(r, { ...bearer(t), 'X-School-Id': school.id });
        expect(res.status, `${r.method} ${r.path}`).toBe(401);
      }
      expect((await fire(r)).status, `anon ${r.method} ${r.path}`).toBe(401);
    }
    // /parent-auth ochiq yo'llari admin tokenini e'tiborsiz qoldiradi, lekin admin sessiya bermaydi
    const l = await request(app)
      .post('/api/v1/parent-auth/login')
      .set(bearer(sa.token))
      .send({ phone: '+998901234567', password: 'Parent123' });
    expect(l.status).toBe(401);
  });

  it('kalitlar: ota-ona tokeni admin kaliti bilan tekshirilmaydi va aksincha; aud=parent', () => {
    const secret = process.env.JWT_ACCESS_SECRET as string;
    const token = signParentAccessToken({ id: OID, tokenVersion: 3 });
    expect(() => jwt.verify(token, secret)).toThrow();
    const key = crypto.createHmac('sha256', secret).update('parent-access-v1').digest();
    const payload = jwt.verify(token, key) as jwt.JwtPayload;
    expect(payload).toMatchObject({ aud: 'parent', sub: OID, tv: 3 });

    // Admin kaliti bilan imzolangan, lekin aud=parent da'vo qilingan token ham o'tmaydi
    const forged = jwt.sign({ tv: 0 }, secret, { subject: OID, audience: 'parent' });
    expect(() => jwt.verify(forged, key)).toThrow();
  });

  it('parent kaliti bilan imzolangan, lekin aud siz yoki boshqa aud li token /parent/* da 401', async () => {
    const p = await makeParent({ phone: '+998901234567' });
    const key = crypto
      .createHmac('sha256', process.env.JWT_ACCESS_SECRET as string)
      .update('parent-access-v1')
      .digest();
    const noAud = jwt.sign({ tv: 0 }, key, { subject: p.id, expiresIn: 60 });
    const wrongAud = jwt.sign({ tv: 0 }, key, { subject: p.id, audience: 'admin', expiresIn: 60 });
    for (const t of [noAud, wrongAud]) {
      expect((await request(app).get('/api/v1/parent/me').set(parentBearer(t))).status).toBe(401);
    }
    const good = signParentAccessToken({ id: p.id, tokenVersion: 0 });
    expect((await request(app).get('/api/v1/parent/me').set(parentBearer(good))).status).toBe(200);
    // tokenVersion mos kelmasa 401
    const stale = signParentAccessToken({ id: p.id, tokenVersion: 7 });
    expect((await request(app).get('/api/v1/parent/me').set(parentBearer(stale))).status).toBe(401);
  });
});
