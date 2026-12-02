import crypto from 'crypto';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { Request } from 'express';
import { env } from '../config/env';
import { AppError } from '../core/errors';
import { PARENT_REFRESH_COOKIE } from '../modules/parent-auth/parent-cookie';
import { normalizeUzPhone } from '../utils/phone';

const sha256 = (v: string) => crypto.createHash('sha256').update(v).digest('hex');
const MSG = "Urinishlar juda ko'p. Keyinroq urinib ko'ring";

export interface ParentLimiterOptions {
  enabled?: () => boolean;
  loginPhoneLimit?: number;
  loginIpLimit?: number;
  activateIpLimit?: number;
  tokenLoginIpLimit?: number;
  refreshIpLimit?: number;
  refreshTokenLimit?: number;
  apiIpLimit?: number;
  claimLimit?: number;
  windowMs?: number;
}

/**
 * Ota-ona limiterlari (admin limiterlaridan ALOHIDA xotira omborlari).
 * Hammasi `apiLimiter` DAN OLDIN ulanadi (app.ts), shuning uchun umumiy 300/daq chegarasiga tushmaydi.
 */
export function createParentLimiters(o: ParentLimiterOptions = {}) {
  const enabled = o.enabled ?? (() => env.RATE_LIMIT_ENABLED);
  const windowMs = o.windowMs ?? 15 * 60_000;
  const ipKey = (req: Request) => ipKeyGenerator(req.ip ?? '');
  const make = (limit: number, keyGenerator: (req: Request) => string, ms = windowMs) =>
    rateLimit({
      windowMs: ms,
      limit,
      standardHeaders: true,
      legacyHeaders: false,
      skip: () => !enabled(),
      keyGenerator,
      handler: (_req, _res, next) => next(AppError.rateLimited(MSG)),
    });

  return {
    /** Login: telefon bo'yicha 10/15 daq (validate dan keyin; yaroqsiz raqam IP kalitiga tushadi) */
    loginPhone: make(o.loginPhoneLimit ?? 10, (req) => {
      const phone = normalizeUzPhone(String(req.body?.phone ?? ''));
      return phone ? `pl:${phone}` : `pl-ip:${ipKey(req)}`;
    }),
    /** Login: IP bo'yicha 30/15 daq */
    loginIp: make(o.loginIpLimit ?? 30, (req) => `pli:${ipKey(req)}`),
    /** Faollashtirish: IP bo'yicha 5/15 daq (kodni taxmin qilishga qarshi) */
    activateIp: make(o.activateIpLimit ?? 5, (req) => `pa:${ipKey(req)}`),
    /** Telegram /kirish tokeni bilan kirish: IP bo'yicha 20/15 daq */
    tokenLoginIp: make(o.tokenLoginIpLimit ?? 20, (req) => `ptl:${ipKey(req)}`),
    refreshIp: make(o.refreshIpLimit ?? 300, (req) => `pri:${ipKey(req)}`),
    /** Refresh: cookie xeshi bo'yicha 20/daq; cookie yo'q so'rov faqat IP limiterga tushadi */
    refreshToken: rateLimit({
      windowMs: 60_000,
      limit: o.refreshTokenLimit ?? 20,
      standardHeaders: true,
      legacyHeaders: false,
      skip: (req) => !enabled() || typeof req.cookies?.[PARENT_REFRESH_COOKIE] !== 'string',
      keyGenerator: (req) => 'prt:' + sha256(String(req.cookies?.[PARENT_REFRESH_COOKIE])),
      handler: (_req, _res, next) => next(AppError.rateLimited(MSG)),
    }),
    /** /parent/* uchun umumiy IP chegarasi (authenticateParent dan OLDIN), daqiqasiga */
    apiIp: make(o.apiIpLimit ?? 300, (req) => `pai:${ipKey(req)}`, 60_000),
    /** /parent/* uchun ota-ona bo'yicha chegara (authenticateParent dan KEYIN), daqiqasiga 120 */
    apiParent: make(120, (req) => `pap:${req.parent?.id ?? ipKey(req)}`, 60_000),
    /** Taklif kodi bilan farzand qo'shish: ota-ona bo'yicha 10/15 daq */
    claim: make(o.claimLimit ?? 10, (req) => `pc:${req.parent?.id ?? ipKey(req)}`),
    /** Parol o'zgartirish: ota-ona bo'yicha 10/15 daq */
    password: make(10, (req) => `pp:${req.parent?.id ?? ipKey(req)}`),
  };
}

export const parentLimiters = createParentLimiters();
