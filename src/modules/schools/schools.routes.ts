import { Router } from 'express';
import { authenticate } from '../../middlewares/authenticate';
import { authorize } from '../../middlewares/authorize';
import { validate } from '../../middlewares/validate';
import { uploadLogo } from '../branding/branding.upload';
import * as c from './schools.controller';
import {
  createBody,
  deleteBody,
  listQuery,
  restoreBody,
  trashBody,
  updateBody,
} from './schools.schema';

export const schoolsRouter = Router();

schoolsRouter.use(authenticate);

// Maktab logosi: superadmin istalgan maktab, school_admin faqat o'z maktabi (controllerda tekshiriladi)
const logoAccess = authorize('superadmin', 'school_admin');
// school_admin o'z maktabi ma'lumotini (logo holatini) o'qiy oladi
schoolsRouter.get('/:id', logoAccess, c.ownSchoolOnly, c.get);
schoolsRouter.post('/:id/logo', logoAccess, c.ownSchoolOnly, uploadLogo, c.setLogo);
schoolsRouter.delete('/:id/logo', logoAccess, c.ownSchoolOnly, c.deleteLogo);

schoolsRouter.use(authorize('superadmin'));

schoolsRouter.get('/', validate({ query: listQuery }), c.list);
schoolsRouter.post('/', validate({ body: createBody }), c.create);
schoolsRouter.patch('/:id', validate({ body: updateBody }), c.update);

// Xavfli: maktabni o'chirish (faqat superadmin). /delete — chiqindonga (24 soat nofaol + nom + parol),
// muddat tugagach fon jarayoni butunlay o'chiradi; /restore — tiklash; /purge — muddatidan oldin o'chirish
schoolsRouter.get('/:id/delete-preview', c.deletePreview);
schoolsRouter.post('/:id/delete', validate({ body: trashBody }), c.trash);
schoolsRouter.post('/:id/restore', validate({ body: restoreBody }), c.restore);
schoolsRouter.post('/:id/purge', validate({ body: deleteBody }), c.purge);
