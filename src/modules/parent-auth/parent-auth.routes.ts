import { Router } from 'express';
import { asyncHandler } from '../../core/asyncHandler';
import { reqMeta } from '../../core/context';
import { ok } from '../../core/response';
import { authenticateParent } from '../../middlewares/authenticateParent';
import { parentLimiters as limiters } from '../../middlewares/parentLimiters';
import { validate } from '../../middlewares/validate';
import {
  PARENT_REFRESH_COOKIE,
  clearParentRefreshCookie,
  setParentRefreshCookie,
} from './parent-cookie';
import { activateBody, changePasswordBody, loginBody, tokenLoginBody } from './parent-auth.schema';
import { parentAuthService } from './parent-auth.service';

/**
 * /api/v1/parent-auth/*: ochiq yo'llar (login, faollashtirish, refresh, chiqish) + parol o'zgartirish.
 * `apiLimiter` DAN OLDIN ulanadi (app.ts), o'z limiterlari bilan.
 */
export const parentAuthRouter = Router();

parentAuthRouter.post(
  '/activate',
  limiters.activateIp,
  validate({ body: activateBody }),
  asyncHandler(async (req, res) => {
    const { accessToken, refreshToken, parent } = await parentAuthService.activate(
      req.body,
      reqMeta(req),
    );
    setParentRefreshCookie(res, refreshToken);
    ok(res, { accessToken, parent });
  }),
);

parentAuthRouter.post(
  '/login',
  limiters.loginIp,
  validate({ body: loginBody }),
  limiters.loginPhone,
  asyncHandler(async (req, res) => {
    const { accessToken, refreshToken, parent } = await parentAuthService.login(
      req.body,
      reqMeta(req),
    );
    setParentRefreshCookie(res, refreshToken);
    ok(res, { accessToken, parent });
  }),
);

// Telegram bot `/kirish` havolasidagi bir martalik token bilan kirish
parentAuthRouter.post(
  '/token-login',
  limiters.tokenLoginIp,
  validate({ body: tokenLoginBody }),
  asyncHandler(async (req, res) => {
    const { accessToken, refreshToken, parent } = await parentAuthService.tokenLogin(
      req.body.token,
      reqMeta(req),
    );
    setParentRefreshCookie(res, refreshToken);
    ok(res, { accessToken, parent });
  }),
);

parentAuthRouter.post(
  '/refresh',
  limiters.refreshIp,
  limiters.refreshToken,
  asyncHandler(async (req, res) => {
    try {
      const { accessToken, refreshToken, parent } = await parentAuthService.refresh(
        req.cookies?.[PARENT_REFRESH_COOKIE],
        reqMeta(req),
      );
      setParentRefreshCookie(res, refreshToken);
      ok(res, { accessToken, parent });
    } catch (e) {
      clearParentRefreshCookie(res);
      throw e;
    }
  }),
);

parentAuthRouter.post(
  '/logout',
  limiters.refreshIp,
  asyncHandler(async (req, res) => {
    await parentAuthService.logout(req.cookies?.[PARENT_REFRESH_COOKIE]);
    clearParentRefreshCookie(res);
    ok(res, { loggedOut: true });
  }),
);

parentAuthRouter.patch(
  '/password',
  limiters.apiIp,
  authenticateParent,
  limiters.password,
  validate({ body: changePasswordBody }),
  asyncHandler(async (req, res) => {
    const parent = req.parent as NonNullable<typeof req.parent>;
    ok(
      res,
      await parentAuthService.changePassword(
        parent.id,
        req.body,
        req.cookies?.[PARENT_REFRESH_COOKIE],
        reqMeta(req),
      ),
    );
  }),
);
