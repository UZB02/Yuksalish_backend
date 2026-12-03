import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../core/asyncHandler';
import { getCtx } from '../../core/context';
import { ok } from '../../core/response';
import { objectIdSchema } from '../../core/validators';
import { authorize } from '../../middlewares/authorize';
import { telegramLinkLimiter } from '../../middlewares/rateLimiters';
import { validate } from '../../middlewares/validate';
import { telegramBackupService } from './telegram.backup-config';
import { AGE_RECIPIENT_MAX } from './telegram.backup-crypto';

/** /api/v1/telegram/backup/* — hammasi faqat superadmin (authenticate telegramRouter da) */
export const telegramBackupRouter = Router();

telegramBackupRouter.use(authorize('superadmin'));

const configBody = z
  .object({
    token: z.string().trim().min(1).max(200).optional(),
    enabled: z.boolean().optional(),
    publicKey: z.string().trim().min(10).max(AGE_RECIPIENT_MAX).optional(),
    sendTime: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Vaqt HH:MM ko‘rinishida bo‘lishi kerak')
      .optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: 'Kamida bitta maydon berilishi kerak',
  });

telegramBackupRouter.get(
  '/config',
  asyncHandler(async (_req, res) => ok(res, await telegramBackupService.get())),
);
telegramBackupRouter.put(
  '/config',
  validate({ body: configBody }),
  asyncHandler(async (req, res) =>
    ok(res, await telegramBackupService.update(getCtx(req), req.body)),
  ),
);
telegramBackupRouter.delete(
  '/config',
  asyncHandler(async (req, res) => ok(res, await telegramBackupService.remove(getCtx(req)))),
);
telegramBackupRouter.post(
  '/link',
  telegramLinkLimiter,
  asyncHandler(async (req, res) => ok(res, await telegramBackupService.issueLink(getCtx(req)))),
);
telegramBackupRouter.delete(
  '/recipients/:userId',
  validate({ params: z.object({ userId: objectIdSchema }) }),
  asyncHandler(async (req, res) => {
    await telegramBackupService.removeRecipient(getCtx(req), String(req.params.userId));
    ok(res, { removed: true });
  }),
);
telegramBackupRouter.get(
  '/deliveries',
  asyncHandler(async (_req, res) => ok(res, await telegramBackupService.deliveries())),
);
telegramBackupRouter.post(
  '/send-now',
  asyncHandler(async (req, res) => {
    const { deliveryId, done } = await telegramBackupService.sendNow(getCtx(req));
    // Fonda davom etadi; natija GET /deliveries da. Kutilmagan xato jarayonni yiqitmasin
    void done.catch(() => undefined);
    ok(res, { deliveryId, status: 'sending' }, undefined, 202);
  }),
);
