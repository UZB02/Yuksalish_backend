import { Router } from 'express';
import { asyncHandler } from '../../core/asyncHandler';
import { created, ok } from '../../core/response';
import { authenticate } from '../../middlewares/authenticate';
import { requirePermission } from '../../middlewares/authorize';
import { tenant } from '../../middlewares/tenant';
import { validate } from '../../middlewares/validate';
import type { LeadTaskStatus } from '../../models/LeadTask';
import { leadActivityService } from './leads.activity.service';
import { leadAdmissionService } from './leads.admission.service';
import { leadConvertService } from './leads.convert.service';
import { leadExamService } from './leads.exam.service';
import { leadCtxOf, requireLeadsEnabled } from './leads.gate';
import {
  activitiesQuery,
  activityBody,
  boardQuery,
  completeBody,
  convertContractBody,
  convertParentBody,
  convertStudentBody,
  createBody,
  documentBody,
  documentParams,
  duplicatesQuery,
  examCandidateBody,
  idParams,
  interviewBody,
  listQuery,
  myTasksQuery,
  stageBody,
  taskCreateBody,
  taskListQuery,
  taskParams,
  taskUpdateBody,
  updateBody,
  waitlistBody,
} from './leads.schema';
import { leadsService } from './leads.service';
import { leadTasksService } from './leads.tasks.service';

/**
 * Lidlar (qabul CRM): /api/v1/leads/* va /api/v1/lead-tasks/* (docs/LIDLAR_REJA.md).
 * Zanjir: authenticate -> tenant -> requireLeadsEnabled (maktabda yoqilgan bo'lsa) -> ruxsat (view | manage)
 * -> validate -> servis. schoolId faqat tenant dan (tanadagi schoolId e'tiborga olinmaydi).
 */
export const leadsRouter = Router();
leadsRouter.use(authenticate, tenant, requireLeadsEnabled);

export const leadTasksRouter = Router();
leadTasksRouter.use(authenticate, tenant, requireLeadsEnabled);

const view = requirePermission('leads.view');
const manage = requirePermission('leads.manage');
const convert = requirePermission('leads.convert');
const idOf = (req: { params: Record<string, unknown> }) => String(req.params.id);

// ---------- Lidlar (statik yo'llar /:id dan OLDIN) ----------
leadsRouter.get(
  '/board',
  view,
  validate({ query: boardQuery }),
  asyncHandler(async (req, res) => {
    ok(res, await leadsService.board(leadCtxOf(req, res), req.query as never));
  }),
);

leadsRouter.get(
  '/duplicates',
  view,
  validate({ query: duplicatesQuery }),
  asyncHandler(async (req, res) => {
    ok(res, await leadsService.duplicates(leadCtxOf(req, res), req.query as never));
  }),
);

leadsRouter.get(
  '/',
  view,
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await leadsService.list(leadCtxOf(req, res), req.query as never);
    ok(res, items, meta);
  }),
);

leadsRouter.post(
  '/',
  manage,
  validate({ body: createBody }),
  asyncHandler(async (req, res) => {
    created(res, await leadsService.create(leadCtxOf(req, res), req.body));
  }),
);

leadsRouter.get(
  '/:id',
  view,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    ok(res, await leadsService.get(leadCtxOf(req, res), idOf(req)));
  }),
);

leadsRouter.patch(
  '/:id',
  manage,
  validate({ params: idParams, body: updateBody }),
  asyncHandler(async (req, res) => {
    ok(res, await leadsService.update(leadCtxOf(req, res), idOf(req), req.body));
  }),
);

leadsRouter.delete(
  '/:id',
  manage,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    ok(res, await leadsService.remove(leadCtxOf(req, res), idOf(req)));
  }),
);

leadsRouter.patch(
  '/:id/stage',
  manage,
  validate({ params: idParams, body: stageBody }),
  asyncHandler(async (req, res) => {
    ok(res, await leadsService.changeStage(leadCtxOf(req, res), idOf(req), req.body));
  }),
);

// ---------- Faoliyat (faqat o'qish va qo'shish) ----------
leadsRouter.get(
  '/:id/activities',
  view,
  validate({ params: idParams, query: activitiesQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await leadActivityService.list(
      leadCtxOf(req, res),
      idOf(req),
      req.query as never,
    );
    ok(res, items, meta);
  }),
);

leadsRouter.post(
  '/:id/activities',
  manage,
  validate({ params: idParams, body: activityBody }),
  asyncHandler(async (req, res) => {
    created(res, await leadActivityService.add(leadCtxOf(req, res), idOf(req), req.body));
  }),
);

// ---------- Vazifalar ----------
leadsRouter.get(
  '/:id/tasks',
  view,
  validate({ params: idParams, query: taskListQuery }),
  asyncHandler(async (req, res) => {
    const q = req.query as { status?: LeadTaskStatus };
    ok(res, await leadTasksService.list(leadCtxOf(req, res), idOf(req), q.status));
  }),
);

leadsRouter.post(
  '/:id/tasks',
  manage,
  validate({ params: idParams, body: taskCreateBody }),
  asyncHandler(async (req, res) => {
    created(res, await leadTasksService.create(leadCtxOf(req, res), idOf(req), req.body));
  }),
);

leadsRouter.patch(
  '/:id/tasks/:taskId',
  manage,
  validate({ params: taskParams, body: taskUpdateBody }),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await leadTasksService.update(
        leadCtxOf(req, res),
        idOf(req),
        String(req.params.taskId),
        req.body,
      ),
    );
  }),
);

leadsRouter.delete(
  '/:id/tasks/:taskId',
  manage,
  validate({ params: taskParams }),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await leadTasksService.cancel(leadCtxOf(req, res), idOf(req), String(req.params.taskId)),
    );
  }),
);

// ---------- /lead-tasks ( /my :id dan OLDIN) ----------
leadTasksRouter.get(
  '/my',
  view,
  validate({ query: myTasksQuery }),
  asyncHandler(async (req, res) => {
    const q = req.query as { bucket?: 'overdue' | 'today' | 'tomorrow' | 'week' };
    ok(res, await leadTasksService.my(leadCtxOf(req, res), q.bucket));
  }),
);

leadTasksRouter.post(
  '/:id/complete',
  manage,
  validate({ params: idParams, body: completeBody }),
  asyncHandler(async (req, res) => {
    ok(res, await leadTasksService.complete(leadCtxOf(req, res), idOf(req), req.body));
  }),
);

// ---------- L2: imtihon nomzodi, hujjatlar, suhbat, kutish ro'yxati ----------
leadsRouter.post(
  '/:id/exam-candidate',
  manage,
  validate({ params: idParams, body: examCandidateBody }),
  asyncHandler(async (req, res) => {
    ok(res, await leadExamService.link(leadCtxOf(req, res), idOf(req), req.body));
  }),
);

leadsRouter.patch(
  '/:id/documents/:key',
  manage,
  validate({ params: documentParams, body: documentBody }),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await leadAdmissionService.setDocument(
        leadCtxOf(req, res),
        idOf(req),
        String(req.params.key),
        req.body.status,
      ),
    );
  }),
);

leadsRouter.put(
  '/:id/interview',
  manage,
  validate({ params: idParams, body: interviewBody }),
  asyncHandler(async (req, res) => {
    ok(res, await leadAdmissionService.setInterview(leadCtxOf(req, res), idOf(req), req.body));
  }),
);

leadsRouter.put(
  '/:id/waitlist',
  manage,
  validate({ params: idParams, body: waitlistBody }),
  asyncHandler(async (req, res) => {
    ok(res, await leadAdmissionService.setWaitlist(leadCtxOf(req, res), idOf(req), req.body));
  }),
);

leadsRouter.delete(
  '/:id/waitlist',
  manage,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    ok(res, await leadAdmissionService.clearWaitlist(leadCtxOf(req, res), idOf(req)));
  }),
);

// ---------- L2: qabul qilish ustasi (leads.convert) ----------
leadsRouter.get(
  '/:id/convert/preview',
  convert,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    ok(res, await leadConvertService.preview(leadCtxOf(req, res), idOf(req)));
  }),
);

leadsRouter.post(
  '/:id/convert/student',
  convert,
  validate({ params: idParams, body: convertStudentBody }),
  asyncHandler(async (req, res) => {
    ok(res, await leadConvertService.student(leadCtxOf(req, res), idOf(req), req.body));
  }),
);

leadsRouter.post(
  '/:id/convert/parent',
  convert,
  validate({ params: idParams, body: convertParentBody }),
  asyncHandler(async (req, res) => {
    ok(res, await leadConvertService.parent(leadCtxOf(req, res), idOf(req), req.body));
  }),
);

// Shartnoma: qo'shimcha finance.manage (moliya yoqilganligi servisda tekshiriladi)
leadsRouter.post(
  '/:id/convert/contract',
  convert,
  requirePermission('finance.manage'),
  validate({ params: idParams, body: convertContractBody }),
  asyncHandler(async (req, res) => {
    ok(res, await leadConvertService.contract(leadCtxOf(req, res), idOf(req), req.body));
  }),
);

leadsRouter.post(
  '/:id/convert/finish',
  convert,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    ok(res, await leadConvertService.finish(leadCtxOf(req, res), idOf(req)));
  }),
);
