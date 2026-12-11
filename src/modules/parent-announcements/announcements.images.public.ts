import { Router } from 'express';
import { asyncHandler } from '../../core/asyncHandler';
import { parentLimiters } from '../../middlewares/parentLimiters';
import { ParentAnnouncementImage } from '../../models/ParentAnnouncementImage';
import { clock } from '../../utils/clock';
import { isId } from '../../utils/helpers';
import { childNotFound } from '../parent/parent.access';
import { verifyImageSig } from './announcements.images.signed';
import { sendImageBytes } from './announcements.images.storage';
import { findVisible } from './parent-announcements.service';

/**
 * GET /api/v1/parent/announcements/:annId/images/:imageId?v=full|thumb&exp=&sig=
 * `authenticateParent` SIZ (`<img>` tegi token yubormaydi): shaxs imzodan olinadi. Shuning uchun `parentRouter`
 * dan OLDIN ulanadi (app.ts); boshqa yo'llar `next()` bilan parentRouter ga tushadi.
 * Har so'rovda izolyatsiya qoidasi qayta tekshiriladi (receipt egasi, ko'rinadigan farzand, withdrawn emas, rasm shu
 * e'lonniki va ready). Har qanday xato: bir xil 404.
 */
export const parentImageRouter = Router();

parentImageRouter.get(
  '/:annId/images/:imageId',
  parentLimiters.apiIp,
  asyncHandler(async (req, res) => {
    const annId = String(req.params.annId);
    const imageId = String(req.params.imageId);
    if (!isId(annId) || !isId(imageId)) throw childNotFound();
    const sig = verifyImageSig(req.query, annId, imageId, clock.now());
    if (!sig) throw childNotFound();
    const visible = await findVisible(sig.parentId, annId);
    if (!visible) throw childNotFound();
    const img = await ParentAnnouncementImage.findOne({
      _id: imageId,
      announcementId: annId,
      schoolId: visible.announcement.schoolId,
      status: 'ready',
    });
    if (!img) throw childNotFound();
    await sendImageBytes(res, img, sig.v, 'private, max-age=600').catch(() => {
      throw childNotFound();
    });
  }),
);
