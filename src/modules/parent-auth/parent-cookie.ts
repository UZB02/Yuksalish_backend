import type { CookieOptions, Response } from 'express';
import { env } from '../../config/env';

export const PARENT_REFRESH_COOKIE = 'parentRefresh';

const cookieBase: CookieOptions = {
  httpOnly: true,
  sameSite: 'lax',
  secure: env.isProd,
  path: '/api/v1/parent-auth',
};

export const setParentRefreshCookie = (res: Response, token: string) =>
  res.cookie(PARENT_REFRESH_COOKIE, token, {
    ...cookieBase,
    maxAge: env.PARENT_REFRESH_TOKEN_TTL_DAYS * 86_400_000,
  });

export const clearParentRefreshCookie = (res: Response) =>
  res.clearCookie(PARENT_REFRESH_COOKIE, cookieBase);
