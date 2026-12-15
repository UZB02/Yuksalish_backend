import { Router, type Response } from 'express';
import { AppError } from '../../core/errors';
import { asyncHandler } from '../../core/asyncHandler';
import { created, ok } from '../../core/response';
import { authenticate } from '../../middlewares/authenticate';
import { requirePermission } from '../../middlewares/authorize';
import { leadImportLimiter } from '../../middlewares/rateLimiters';
import { tenant } from '../../middlewares/tenant';
import { uploadXlsx } from '../students/students.upload';
import { validate } from '../../middlewares/validate';
import type { LeadTaskStatus } from '../../models/LeadTask';
import { leadActivityService } from './leads.activity.service';
import { leadAdmissionService } from './leads.admission.service';
import { leadConvertService } from './leads.convert.service';
import { leadExamService } from './leads.exam.service';
import { leadEventRegService } from './leads.events.reg.service';
import {
  eventCreateBody,
  eventListQuery,
  eventParams,
  eventPatchBody,
  examSessionBody,
  pushToExamBody,
  registerBody,
  registrationParams,
  registrationPatchBody,
  registrationsListQuery,
  walkInBody,
} from './leads.events.schema';
import { leadEventsService } from './leads.events.service';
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
  importCommitBody,
  importSessionParams,
  interviewBody,
  listQuery,
  messagePreviewQuery,
  messageSentBody,
  myTasksQuery,
  purgeBody,
  stageBody,
  taskCreateBody,
  taskListQuery,
  taskParams,
  taskUpdateBody,
  updateBody,
  waitlistBody,
} from './leads.schema';
import { buildLeadsTemplate } from './leads.import.excel';
import { leadImportService } from './leads.import.service';
import { leadPurgeService } from './leads.purge.service';
import { leadMessagesService } from './leads.messages.service';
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

/** Qabul tadbirlari (L3): /api/v1/admission-events/* — xuddi shu darvoza va ruxsatlar */
export const admissionEventsRouter = Router();
admissionEventsRouter.use(authenticate, tenant, requireLeadsEnabled);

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

// ---------- L7: tozalash oldindan ko'rish va Excel import (statik yo'llar /:id dan OLDIN) ----------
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

leadsRouter.get(
  '/purge-preview',
  manage,
  asyncHandler(async (req, res) => {
    ok(res, await leadPurgeService.preview(leadCtxOf(req, res)));
  }),
);

leadsRouter.get(
  '/import/template',
  manage,
  asyncHandler(async (req, res) => {
    sendXlsx(res, 'lidlar-shablon.xlsx', await buildLeadsTemplate(leadCtxOf(req, res).settings));
  }),
);

leadsRouter.post(
  '/import/preview',
  manage,
  leadImportLimiter,
  uploadXlsx,
  asyncHandler(async (req, res) => {
    if (!req.file) {
      throw AppError.validation('Fayl yuklanmagan', [
        { path: 'file', message: "'file' maydoni majburiy" },
      ]);
    }
    ok(res, await leadImportService.preview(leadCtxOf(req, res), req.file));
  }),
);

leadsRouter.post(
  '/import/:sessionId/commit',
  manage,
  leadImportLimiter,
  validate({ params: importSessionParams, body: importCommitBody }),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await leadImportService.commit(
        leadCtxOf(req, res),
        String(req.params.sessionId),
        req.body.skipDuplicates,
      ),
    );
  }),
);

leadsRouter.get(
  '/import/:sessionId/errors.xlsx',
  manage,
  validate({ params: importSessionParams }),
  asyncHandler(async (req, res) => {
    const buf = await leadImportService.errorsFile(leadCtxOf(req, res), String(req.params.sessionId));
    sendXlsx(res, 'lidlar-import-xatolar.xlsx', buf);
  }),
);

leadsRouter.post(
  '/:id/purge',
  manage,
  validate({ params: idParams, body: purgeBody }),
  asyncHandler(async (req, res) => {
    ok(res, await leadPurgeService.purgeOne(leadCtxOf(req, res), idOf(req), req.body.confirmName));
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

// ---------- L4: xabar shablonlari (avtomatik yuborish yo'q; xodim nusxalaydi yoki Telegramda ochadi) ----------
leadsRouter.get(
  '/:id/message-preview',
  manage,
  validate({ params: idParams, query: messagePreviewQuery }),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as { template: string };
    ok(res, await leadMessagesService.preview(leadCtxOf(req, res), idOf(req), q.template));
  }),
);

leadsRouter.post(
  '/:id/message-sent',
  manage,
  validate({ params: idParams, body: messageSentBody }),
  asyncHandler(async (req, res) => {
    ok(res, await leadMessagesService.sent(leadCtxOf(req, res), idOf(req), req.body));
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

// ---------- L3: qabul tadbirlari (/admission-events) ----------
admissionEventsRouter.get(
  '/',
  view,
  validate({ query: eventListQuery }),
  asyncHandler(async (req, res) => {
    ok(res, await leadEventsService.list(leadCtxOf(req, res), req.query as never));
  }),
);

admissionEventsRouter.post(
  '/',
  manage,
  validate({ body: eventCreateBody }),
  asyncHandler(async (req, res) => {
    created(res, await leadEventsService.create(leadCtxOf(req, res), req.body));
  }),
);

admissionEventsRouter.get(
  '/:id',
  view,
  validate({ params: eventParams }),
  asyncHandler(async (req, res) => {
    ok(res, await leadEventsService.get(leadCtxOf(req, res), idOf(req)));
  }),
);

admissionEventsRouter.patch(
  '/:id',
  manage,
  validate({ params: eventParams, body: eventPatchBody }),
  asyncHandler(async (req, res) => {
    ok(res, await leadEventsService.update(leadCtxOf(req, res), idOf(req), req.body));
  }),
);

admissionEventsRouter.post(
  '/:id/cancel',
  manage,
  validate({ params: eventParams }),
  asyncHandler(async (req, res) => {
    ok(res, await leadEventsService.cancel(leadCtxOf(req, res), idOf(req)));
  }),
);

admissionEventsRouter.post(
  '/:id/done',
  manage,
  validate({ params: eventParams }),
  asyncHandler(async (req, res) => {
    ok(res, await leadEventsService.done(leadCtxOf(req, res), idOf(req)));
  }),
);

admissionEventsRouter.get(
  '/:id/registrations',
  view,
  validate({ params: eventParams, query: registrationsListQuery }),
  asyncHandler(async (req, res) => {
    const q = req.query as { status?: 'registered' | 'attended' | 'no_show' | 'cancelled' };
    ok(res, await leadEventRegService.list(leadCtxOf(req, res), idOf(req), q.status));
  }),
);

admissionEventsRouter.post(
  '/:id/registrations',
  manage,
  validate({ params: eventParams, body: registerBody }),
  asyncHandler(async (req, res) => {
    created(res, await leadEventRegService.register(leadCtxOf(req, res), idOf(req), req.body));
  }),
);

admissionEventsRouter.post(
  '/:id/walk-in',
  manage,
  validate({ params: eventParams, body: walkInBody }),
  asyncHandler(async (req, res) => {
    created(res, await leadEventRegService.walkIn(leadCtxOf(req, res), idOf(req), req.body));
  }),
);

admissionEventsRouter.patch(
  '/:id/registrations/:regId',
  manage,
  validate({ params: registrationParams, body: registrationPatchBody }),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await leadEventRegService.patch(
        leadCtxOf(req, res),
        idOf(req),
        String(req.params.regId),
        req.body,
      ),
    );
  }),
);

admissionEventsRouter.post(
  '/:id/exam-session',
  manage,
  validate({ params: eventParams, body: examSessionBody }),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await leadEventsService.setExamSession(
        leadCtxOf(req, res),
        idOf(req),
        req.body.examSessionId,
      ),
    );
  }),
);

admissionEventsRouter.post(
  '/:id/push-to-exam',
  manage,
  validate({ params: eventParams, body: pushToExamBody }),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await leadEventsService.pushToExam(leadCtxOf(req, res), idOf(req), {
        attendedOnly: req.body.attendedOnly,
      }),
    );
  }),
);
