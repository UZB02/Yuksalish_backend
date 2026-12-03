import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../core/asyncHandler';
import { getCtx } from '../../core/context';
import { ok } from '../../core/response';
import { authenticate } from '../../middlewares/authenticate';
import { authorize } from '../../middlewares/authorize';
import { telegramLinkLimiter } from '../../middlewares/rateLimiters';
import { validate } from '../../middlewares/validate';
import { telegramBackupRouter } from './telegram.backup-routes';
import { telegramParentConfigService } from './telegram.parent-config';
import { telegramService } from './telegram.service';

export const telegramRouter = Router();

telegramRouter.use(authenticate);

const configBody = z
  .object({
    token: z.string().trim().min(1).max(200).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((b) => b.token !== undefined || b.enabled !== undefined, {
    message: 'token yoki enabled berilishi kerak',
  });

// ---- Platforma sozlamasi (faqat superadmin) ----
telegramRouter.get(
  '/config',
  authorize('superadmin'),
  asyncHandler(async (_req, res) => ok(res, await telegramService.getConfig())),
);
telegramRouter.put(
  '/config',
  authorize('superadmin'),
  validate({ body: configBody }),
  asyncHandler(async (req, res) =>
    ok(res, await telegramService.updateConfig(getCtx(req), req.body)),
  ),
);
telegramRouter.delete(
  '/config',
  authorize('superadmin'),
  asyncHandler(async (req, res) => ok(res, await telegramService.deleteConfig(getCtx(req)))),
);

// ---- Ota-onalar boti sozlamasi (faqat superadmin; xodim boti sozlamasidan mustaqil) ----
telegramRouter.get(
  '/parents-config',
  authorize('superadmin'),
  asyncHandler(async (_req, res) => ok(res, await telegramParentConfigService.get())),
);
telegramRouter.put(
  '/parents-config',
  authorize('superadmin'),
  validate({ body: configBody }),
  asyncHandler(async (req, res) =>
    ok(res, await telegramParentConfigService.update(getCtx(req), req.body)),
  ),
);
telegramRouter.delete(
  '/parents-config',
  authorize('superadmin'),
  asyncHandler(async (req, res) => ok(res, await telegramParentConfigService.remove(getCtx(req)))),
);

// ---- Zaxira boti (uchinchi bot; faqat superadmin) ----
telegramRouter.use('/backup', telegramBackupRouter);

// ---- Joriy foydalanuvchi ----
telegramRouter.get(
  '/me',
  asyncHandler(async (req, res) => ok(res, await telegramService.me(getCtx(req).actor.id))),
);
telegramRouter.post(
  '/me/link',
  telegramLinkLimiter,
  asyncHandler(async (req, res) => ok(res, await telegramService.issueLink(getCtx(req).actor.id))),
);
telegramRouter.delete(
  '/me/link',
  asyncHandler(async (req, res) => ok(res, await telegramService.unlinkMe(getCtx(req)))),
);
