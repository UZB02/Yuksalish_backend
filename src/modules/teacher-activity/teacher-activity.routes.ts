import { Router } from 'express';
import { asyncHandler } from '../../core/asyncHandler';
import { getCtx } from '../../core/context';
import { AppError } from '../../core/errors';
import { created, ok } from '../../core/response';
import { School } from '../../models/School';
import { authenticate } from '../../middlewares/authenticate';
import { authorize, requirePermission } from '../../middlewares/authorize';
import { tenant, tenantOptional } from '../../middlewares/tenant';
import { validate } from '../../middlewares/validate';
import { auditService } from '../audit/audit.service';
import { contentDisposition, contentTypeOf, safeFileName } from '../reports/reports.files';
import { calendarService, leavesService } from './activity.calendar.service';
import { renderTeachersExcel } from './activity.export';
import { activityReadService } from './activity.read.service';
import { evaluateSchoolWeek, lastWeekKey, warningsService } from './activity.warnings.service';
import {
  calendarCreateBody,
  calendarQuery,
  calendarUpdateBody,
  dismissBody,
  evaluateBody,
  idParams,
  leaveCreateBody,
  leaveQuery,
  leaveUpdateBody,
  rangeQuery,
  teacherIdParams,
  teachersQuery,
  warningsQuery,
  weeksQuery,
} from './activity.schema';

/**
 * O'qituvchilar faolligi (docs/OQITUVCHI_FAOLLIGI_REJA.md). Ko'rish/yuritish: superadmin yoki `teachers.activity`
 * ruxsatli school_admin (o'z maktabi). `/me` — o'qituvchi faqat o'zini. `/network` — faqat superadmin, tenantsiz.
 */
export const teacherActivityRouter = Router();
teacherActivityRouter.use(authenticate);

const staff = [authorize('superadmin', 'school_admin'), requirePermission('teachers.activity')];
const sid = (req: { schoolId?: string }) => req.schoolId as string;
const idOf = (req: { params: Record<string, unknown> }) => String(req.params.id);

// ---- Tarmoq (faqat superadmin; tenant YO'Q, X-School-Id e'tiborga olinmaydi) ----
teacherActivityRouter.get(
  '/network',
  authorize('superadmin'),
  validate({ query: rangeQuery }),
  asyncHandler(async (req, res) => {
    ok(res, await activityReadService.network(req.query as never));
  }),
);

// ---- O'qituvchi o'zi ----
teacherActivityRouter.get(
  '/me',
  authorize('teacher'),
  tenant,
  validate({ query: rangeQuery }),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await activityReadService.teacherDetail(sid(req), getCtx(req).actor.id, req.query as never),
    );
  }),
);

teacherActivityRouter.get(
  '/me/warnings',
  authorize('teacher'),
  tenant,
  asyncHandler(async (req, res) => {
    ok(res, await warningsService.mine(sid(req), getCtx(req).actor.id));
  }),
);
teacherActivityRouter.post(
  '/me/warnings/:id/seen',
  authorize('teacher'),
  tenant,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    ok(res, await warningsService.markSeen(sid(req), getCtx(req).actor.id, idOf(req)));
  }),
);

// ---- Ogohlantirishlar (haftalik baholash natijasi) ----
teacherActivityRouter.get(
  '/warnings',
  ...staff,
  tenant,
  validate({ query: warningsQuery }),
  asyncHandler(async (req, res) => {
    ok(res, await warningsService.list(sid(req), req.query as never));
  }),
);
// Qo'lda baholash: faqat superadmin (tanlangan maktab uchun, X-School-Id)
teacherActivityRouter.post(
  '/warnings/evaluate',
  authorize('superadmin'),
  tenant,
  validate({ body: evaluateBody }),
  asyncHandler(async (req, res) => {
    const weekKey = (req.body as { weekKey?: string }).weekKey ?? lastWeekKey();
    ok(res, await evaluateSchoolWeek(sid(req), weekKey));
  }),
);
teacherActivityRouter.post(
  '/warnings/:id/send',
  ...staff,
  tenant,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    ok(res, await warningsService.send(getCtx(req), sid(req), idOf(req)));
  }),
);
teacherActivityRouter.post(
  '/warnings/:id/dismiss',
  ...staff,
  tenant,
  validate({ params: idParams, body: dismissBody }),
  asyncHandler(async (req, res) => {
    ok(res, await warningsService.dismiss(getCtx(req), sid(req), idOf(req), req.body.reason));
  }),
);

// ---- Kalendar (global yozuvlarni faqat superadmin yuritadi) ----
teacherActivityRouter.get(
  '/calendar',
  ...staff,
  tenantOptional,
  validate({ query: calendarQuery }),
  asyncHandler(async (req, res) => {
    ok(res, await calendarService.list(req.schoolId, req.query as never));
  }),
);
teacherActivityRouter.post(
  '/calendar',
  ...staff,
  tenantOptional,
  validate({ body: calendarCreateBody }),
  asyncHandler(async (req, res) => {
    created(res, await calendarService.create(getCtx(req), req.schoolId, req.body));
  }),
);
teacherActivityRouter.patch(
  '/calendar/:id',
  ...staff,
  tenantOptional,
  validate({ params: idParams, body: calendarUpdateBody }),
  asyncHandler(async (req, res) => {
    ok(res, await calendarService.update(getCtx(req), req.schoolId, idOf(req), req.body));
  }),
);
teacherActivityRouter.delete(
  '/calendar/:id',
  ...staff,
  tenantOptional,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    await calendarService.remove(getCtx(req), req.schoolId, idOf(req));
    ok(res, { id: idOf(req) });
  }),
);

// ---- O'qituvchi ta'tillari ----
teacherActivityRouter.get(
  '/leaves',
  ...staff,
  tenant,
  validate({ query: leaveQuery }),
  asyncHandler(async (req, res) => {
    ok(res, await leavesService.list(sid(req), req.query as never));
  }),
);
teacherActivityRouter.post(
  '/leaves',
  ...staff,
  tenant,
  validate({ body: leaveCreateBody }),
  asyncHandler(async (req, res) => {
    created(res, await leavesService.create(getCtx(req), sid(req), req.body));
  }),
);
teacherActivityRouter.patch(
  '/leaves/:id',
  ...staff,
  tenant,
  validate({ params: idParams, body: leaveUpdateBody }),
  asyncHandler(async (req, res) => {
    ok(res, await leavesService.update(getCtx(req), sid(req), idOf(req), req.body));
  }),
);
teacherActivityRouter.delete(
  '/leaves/:id',
  ...staff,
  tenant,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    await leavesService.remove(getCtx(req), sid(req), idOf(req));
    ok(res, { id: idOf(req) });
  }),
);

// ---- O'qituvchilar yig'masi ----
teacherActivityRouter.get(
  '/teachers',
  ...staff,
  tenant,
  validate({ query: teachersQuery }),
  asyncHandler(async (req, res) => {
    ok(res, await activityReadService.teachers(sid(req), req.query as never));
  }),
);
// Haftalik issiqlik xaritasi: o'qituvchi x hafta
teacherActivityRouter.get(
  '/weeks',
  ...staff,
  tenant,
  validate({ query: weeksQuery }),
  asyncHandler(async (req, res) => {
    ok(res, await activityReadService.weeks(sid(req), req.query as never));
  }),
);
// Eslatma: '/teachers/export.xlsx' '/teachers/:id' dan OLDIN
teacherActivityRouter.get(
  '/teachers/export.xlsx',
  ...staff,
  tenant,
  validate({ query: teachersQuery }),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as { from: string; to: string };
    const ctx = getCtx(req);
    const report = await activityReadService.teachers(sid(req), req.query as never);
    const school = await School.findById(sid(req)).select('name').lean();
    if (!school) throw AppError.notFound('Maktab topilmadi');
    const buf = await renderTeachersExcel(school.name, q.from, q.to, report.teachers);
    await auditService.log({
      userId: ctx.actor.id,
      schoolId: sid(req),
      action: 'reports.export',
      entity: 'report',
      entityId: 'teacher_activity',
      after: {
        type: 'teacher_activity',
        format: 'xlsx',
        params: q,
        rowCount: report.teachers.length,
      },
      ip: ctx.ip,
    });
    res.set({
      'Content-Type': contentTypeOf('xlsx'),
      'Content-Disposition': contentDisposition(
        safeFileName('oqituvchilar-faolligi', q.from, q.to, 'xlsx'),
      ),
      'Content-Length': String(buf.length),
      'Cache-Control': 'no-store',
    });
    res.status(200).send(buf);
  }),
);
teacherActivityRouter.get(
  '/teachers/:id',
  ...staff,
  tenant,
  validate({ params: teacherIdParams, query: rangeQuery }),
  asyncHandler(async (req, res) => {
    ok(res, await activityReadService.teacherDetail(sid(req), idOf(req), req.query as never));
  }),
);
