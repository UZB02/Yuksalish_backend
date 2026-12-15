import { Router } from 'express';
import { asyncHandler } from '../../core/asyncHandler';
import { ok } from '../../core/response';
import { authenticate } from '../../middlewares/authenticate';
import { authorize, requirePermission } from '../../middlewares/authorize';
import { tenant } from '../../middlewares/tenant';
import { validate } from '../../middlewares/validate';
import { auditService } from '../audit/audit.service';
import { getCtx } from '../../core/context';
import { leadCtxOf, requireLeadsEnabled } from './leads.gate';
import { sendLeadReportExcel } from './leads.reports.excel';
import { leadNetworkService } from './leads.reports.network';
import { leadPlanService } from './leads.plan.service';
import {
  costBody,
  costQuery,
  networkQuery,
  reportQuery,
  targetsBody,
  targetsQuery,
} from './leads.reports.schema';
import { leadReportsService } from './leads.reports.service';
import { idParams } from './leads.schema';

/**
 * Qabul hisobotlari (L5): /api/v1/lead-reports/*, /admission-targets, /lead-source-costs.
 * Tarmoq hisoboti faqat superadmin va maktab kontekstisiz; qolganlari: authenticate -> tenant -> requireLeadsEnabled -> ruxsat.
 */
export const leadReportsRouter = Router();

// Statik, maktabsiz yo'l — tenant zanjiridan OLDIN
leadReportsRouter.get(
  '/network',
  authenticate,
  authorize('superadmin'),
  validate({ query: networkQuery }),
  asyncHandler(async (req, res) => {
    ok(res, await leadNetworkService.report(req.query as never));
  }),
);

leadReportsRouter.use(authenticate, tenant, requireLeadsEnabled);

const reports = requirePermission('leads.reports');
const view = requirePermission('leads.view');

leadReportsRouter.get(
  '/summary',
  reports,
  validate({ query: reportQuery }),
  asyncHandler(async (req, res) => {
    ok(res, await leadReportsService.summary(leadCtxOf(req, res), req.query as never));
  }),
);

leadReportsRouter.get(
  '/kpi',
  view,
  asyncHandler(async (req, res) => {
    ok(res, await leadReportsService.kpi(leadCtxOf(req, res)));
  }),
);

leadReportsRouter.get(
  '/export.xlsx',
  reports,
  validate({ query: reportQuery }),
  asyncHandler(async (req, res) => {
    const lc = leadCtxOf(req, res);
    const report = await leadReportsService.summary(lc, req.query as never);
    const rows = await sendLeadReportExcel(res, lc.schoolId, report);
    await auditService.log({
      userId: lc.ctx.actor.id,
      schoolId: lc.schoolId,
      action: 'lead.report.export',
      entity: 'leadReport',
      entityId: null,
      before: null,
      after: { filters: { ...report.period, ...report.filters }, rows },
      ip: getCtx(req).ip,
    });
  }),
);

/** Qabul rejasi: o'qish — leads.view yoki leads.reports; yozish — faqat superadmin */
export const admissionTargetsRouter = Router();
admissionTargetsRouter.use(authenticate, tenant, requireLeadsEnabled);

admissionTargetsRouter.get(
  '/',
  view,
  validate({ query: targetsQuery }),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await leadPlanService.listTargets(
        leadCtxOf(req, res),
        (req.query as { academicYearId?: string }).academicYearId,
      ),
    );
  }),
);

admissionTargetsRouter.put(
  '/',
  authorize('superadmin'),
  validate({ body: targetsBody }),
  asyncHandler(async (req, res) => {
    ok(res, await leadPlanService.putTargets(leadCtxOf(req, res), req.body));
  }),
);

/** Reklama xarajati: faqat leads.reports */
export const leadSourceCostsRouter = Router();
leadSourceCostsRouter.use(authenticate, tenant, requireLeadsEnabled, reports);

leadSourceCostsRouter.get(
  '/',
  validate({ query: costQuery }),
  asyncHandler(async (req, res) => {
    ok(res, await leadPlanService.listCosts(leadCtxOf(req, res), req.query as never));
  }),
);

leadSourceCostsRouter.put(
  '/',
  validate({ body: costBody }),
  asyncHandler(async (req, res) => {
    ok(res, await leadPlanService.putCost(leadCtxOf(req, res), req.body));
  }),
);

leadSourceCostsRouter.delete(
  '/:id',
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    await leadPlanService.deleteCost(leadCtxOf(req, res), String(req.params.id));
    ok(res, { deleted: true });
  }),
);
