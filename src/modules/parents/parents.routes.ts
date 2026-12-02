import { Router, type Response } from 'express';
import { AppError } from '../../core/errors';
import { asyncHandler } from '../../core/asyncHandler';
import { getCtx } from '../../core/context';
import { created, ok } from '../../core/response';
import { authenticate } from '../../middlewares/authenticate';
import { authorize, requirePermission } from '../../middlewares/authorize';
import { parentPhoneChangeLimiter } from '../../middlewares/rateLimiters';
import { tenant } from '../../middlewares/tenant';
import { validate } from '../../middlewares/validate';
import { fromPhoneService } from './from-phone';
import { uploadXlsx } from '../students/students.upload';
import { buildParentsTemplate } from './parents-import.excel';
import { parentsImportService } from './parents-import.service';
import {
  addBody,
  bulkInviteBody,
  classParams,
  fromPhoneConfirmBody,
  fromPhonePreviewBody,
  importConfirmBody,
  importParams,
  inviteBody,
  linkParams,
  listQuery,
  parentParams,
  phoneChangeBody,
  statsStudentsQuery,
  studentParams,
  updateLinkBody,
} from './parents.schema';
import { parentPhoneService } from './parent-phone.service';
import { parentsAdminService as svc } from './parents.service';
import { parentsStatsService } from './parents.stats';

/**
 * Admin: ota-onalar hisobi va bog'lash (/api/v1/parents). Faqat superadmin / `parents.manage` li maktab admini,
 * o'qituvchi 403. Har servis `schoolId` bilan cheklaydi: boshqa maktab hujjati 404.
 */
export const parentsRouter = Router();

// Ota-ona telefonini o'zgartirish: FAQAT superadmin (maktab kesimi yo'q: Parent global hisob), parol bilan.
// Quyidagi umumiy `use(...)` dan OLDIN ulanadi (u maktab admini va X-School-Id talab qiladi)
parentsRouter.patch(
  '/:parentId/phone',
  authenticate,
  authorize('superadmin'),
  parentPhoneChangeLimiter,
  validate({ params: parentParams, body: phoneChangeBody }),
  asyncHandler(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    ok(res, await parentPhoneService.change(getCtx(req), req.params.parentId as string, req.body));
  }),
);

parentsRouter.use(
  authenticate,
  authorize('superadmin', 'school_admin'),
  requirePermission('parents.manage'),
  tenant,
);

// Kodlar javobda bir marta qaytadi: oraliq keshlar saqlamasin
parentsRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

const schoolOf = (req: { schoolId?: string }) => req.schoolId as string;

// Qamrov hisoboti (faol o'quvchilar bo'yicha). '/stats' pastdagi parametrli yo'llar bilan to'qnashmaydi
parentsRouter.get(
  '/stats',
  asyncHandler(async (req, res) => {
    ok(res, await parentsStatsService.stats(schoolOf(req)));
  }),
);
parentsRouter.get(
  '/stats/students',
  validate({ query: statsStudentsQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await parentsStatsService.students(schoolOf(req), req.query as never);
    ok(res, items, meta);
  }),
);

// Maktab linklari ro'yxati (eng yangi birinchi)
parentsRouter.get(
  '/',
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await svc.listLinks(schoolOf(req), req.query as never);
    ok(res, items, meta);
  }),
);

// Excel import (preview/confirm): statik yo'llar parametrli yo'llardan oldin
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const sendXlsx = (res: Response, filename: string, buf: Buffer) => {
  res.set({
    'Content-Type': XLSX_MIME,
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store',
  });
  res.send(buf);
};
parentsRouter.get(
  '/import/template',
  asyncHandler(async (_req, res) => {
    sendXlsx(res, 'ota-onalar-shablon.xlsx', await buildParentsTemplate());
  }),
);
parentsRouter.post(
  '/import/preview',
  uploadXlsx,
  asyncHandler(async (req, res) => {
    if (!req.file) {
      throw AppError.validation('Fayl yuklanmagan', [
        { path: 'file', message: "'file' maydoni majburiy" },
      ]);
    }
    ok(res, await parentsImportService.preview(getCtx(req), schoolOf(req), req.file));
  }),
);
parentsRouter.post(
  '/import/confirm',
  validate({ body: importConfirmBody }),
  asyncHandler(async (req, res) => {
    ok(res, await parentsImportService.confirm(getCtx(req), schoolOf(req), req.body.importId));
  }),
);
parentsRouter.get(
  '/import/:importId/errors',
  validate({ params: importParams }),
  asyncHandler(async (req, res) => {
    const buf = await parentsImportService.errorsFile(
      getCtx(req),
      schoolOf(req),
      req.params.importId as string,
    );
    sendXlsx(res, 'ota-onalar-import-xatolar.xlsx', buf);
  }),
);

// parentPhone dan yaratish (dry-run + tasdiqlash)
parentsRouter.post(
  '/from-phone/preview',
  validate({ body: fromPhonePreviewBody }),
  asyncHandler(async (req, res) => {
    ok(res, await fromPhoneService.preview(schoolOf(req), req.body.classId));
  }),
);
parentsRouter.post(
  '/from-phone/confirm',
  validate({ body: fromPhoneConfirmBody }),
  asyncHandler(async (req, res) => {
    const ctx = getCtx(req);
    ok(
      res,
      await fromPhoneService.confirm({ id: ctx.actor.id, ip: ctx.ip }, schoolOf(req), req.body),
    );
  }),
);

// Sinf bo'yicha ommaviy taklif kodlari
parentsRouter.post(
  '/classes/:classId/invites',
  validate({ params: classParams, body: bulkInviteBody }),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await svc.inviteClass(getCtx(req), schoolOf(req), req.params.classId as string, req.body),
    );
  }),
);

// O'quvchi bo'yicha
parentsRouter.get(
  '/students/:studentId',
  validate({ params: studentParams }),
  asyncHandler(async (req, res) => {
    ok(res, await svc.listForStudent(schoolOf(req), req.params.studentId as string));
  }),
);
parentsRouter.post(
  '/students/:studentId',
  validate({ params: studentParams, body: addBody }),
  asyncHandler(async (req, res) => {
    created(
      res,
      await svc.add(getCtx(req), schoolOf(req), req.params.studentId as string, req.body),
    );
  }),
);
parentsRouter.post(
  '/students/:studentId/invite',
  validate({ params: studentParams, body: inviteBody }),
  asyncHandler(async (req, res) => {
    created(
      res,
      await svc.inviteStudent(getCtx(req), schoolOf(req), req.params.studentId as string, req.body),
    );
  }),
);

// Link
parentsRouter.patch(
  '/links/:linkId',
  validate({ params: linkParams, body: updateLinkBody }),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await svc.updateLink(getCtx(req), schoolOf(req), req.params.linkId as string, req.body),
    );
  }),
);
parentsRouter.delete(
  '/links/:linkId',
  validate({ params: linkParams }),
  asyncHandler(async (req, res) => {
    ok(res, await svc.removeLink(getCtx(req), schoolOf(req), req.params.linkId as string));
  }),
);
