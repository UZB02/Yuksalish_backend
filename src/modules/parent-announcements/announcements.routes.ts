import { Router } from 'express';
import { asyncHandler } from '../../core/asyncHandler';
import { getCtx } from '../../core/context';
import { created, ok } from '../../core/response';
import { authenticate } from '../../middlewares/authenticate';
import { authorize, requireAnyPermission } from '../../middlewares/authorize';
import { tenant } from '../../middlewares/tenant';
import { validate } from '../../middlewares/validate';
import { announcementImagesService as images } from './announcements.images.service';
import { sendImageBytes, uploadImage } from './announcements.images.storage';
import { createBody, idParams, listQuery, recipientsQuery } from './announcements.schema';
import { announcementsService as svc } from './announcements.service';

/**
 * Admin: ota-onalarga e'lonlar (/api/v1/parent-announcements). Ruxsat: `parents.announce` (maktab admini,
 * butun maktab/sinf/o'quvchi) yoki `parents.announce.class` (sinf rahbari: faqat o'z sinflari va o'z e'lonlari).
 * Superadmin X-School-Id bilan. Tahrirlash YO'Q (faqat qaytarib olish).
 */
export const parentAnnouncementsRouter = Router();

parentAnnouncementsRouter.use(
  authenticate,
  authorize('superadmin', 'school_admin', 'teacher'),
  requireAnyPermission('parents.announce', 'parents.announce.class'),
  tenant,
);
parentAnnouncementsRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

const schoolOf = (req: { schoolId?: string }) => req.schoolId as string;

// ---------- Rasmlar (`/:id` yo'llaridan OLDIN) ----------
parentAnnouncementsRouter.post(
  '/images',
  uploadImage,
  asyncHandler(async (req, res) => {
    const f = (req as { file?: { path: string } }).file;
    created(res, await images.upload(getCtx(req), schoolOf(req), f?.path));
  }),
);
for (const [suffix, variant] of [
  ['', 'full'],
  ['/thumb', 'thumb'],
] as const) {
  parentAnnouncementsRouter.get(
    `/images/:id${suffix}`,
    validate({ params: idParams }),
    asyncHandler(async (req, res) => {
      const img = await images.getForAdmin(getCtx(req), schoolOf(req), req.params.id as string);
      await sendImageBytes(res, img, variant, 'private, no-store');
    }),
  );
}
parentAnnouncementsRouter.delete(
  '/images/:id',
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    await images.deletePending(getCtx(req), schoolOf(req), req.params.id as string);
    ok(res, { deleted: true });
  }),
);

parentAnnouncementsRouter.post(
  '/',
  validate({ body: createBody }),
  asyncHandler(async (req, res) => {
    const r = await svc.create(getCtx(req), schoolOf(req), req.body);
    if (r.preview) ok(res, r.data);
    else created(res, r.data);
  }),
);

parentAnnouncementsRouter.get(
  '/',
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await svc.list(getCtx(req), schoolOf(req), req.query as never);
    ok(res, items, meta);
  }),
);

parentAnnouncementsRouter.get(
  '/:id',
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    ok(res, await svc.get(getCtx(req), schoolOf(req), req.params.id as string));
  }),
);

parentAnnouncementsRouter.get(
  '/:id/recipients',
  validate({ params: idParams, query: recipientsQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await svc.recipients(
      getCtx(req),
      schoolOf(req),
      req.params.id as string,
      req.query as never,
    );
    ok(res, items, meta);
  }),
);

parentAnnouncementsRouter.post(
  '/:id/withdraw',
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    ok(res, await svc.withdraw(getCtx(req), schoolOf(req), req.params.id as string));
  }),
);
