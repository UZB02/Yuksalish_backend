import { Router, type RequestHandler } from 'express';
import { asyncHandler } from '../../core/asyncHandler';
import { getCtx } from '../../core/context';
import { AppError } from '../../core/errors';
import { created, ok } from '../../core/response';
import { authenticate } from '../../middlewares/authenticate';
import { authorize, requireAnyPermission, requirePermission } from '../../middlewares/authorize';
import { tenant } from '../../middlewares/tenant';
import { validate } from '../../middlewares/validate';
import { chargesService } from './charges.service';
import { contractsService } from './contracts.service';
import { discountsService } from './discounts.service';
import { feePlansService } from './fee-plans.service';
import {
  toAmendmentDto,
  toContractDto,
  toDiscountDto,
  toFeePlanDto,
  toLedgerDto,
} from './finance.dto';
import { financeGate, requireReplicaSet } from './finance.guard';
import { currentPeriod } from './finance.period';
import { financeReadService } from './finance.read.service';
import {
  amendmentBody,
  cancelBody,
  contractCreateBody,
  contractListQuery,
  discountCreateBody,
  discountListQuery,
  discountRevokeBody,
  feePlanCreateBody,
  feePlanListQuery,
  feePlanUpdateBody,
  idParams,
  ledgerQuery,
  recalcConfirmBody,
  runBody,
  terminateBody,
} from './finance.schema';
import { recalcService } from './recalc.service';

/**
 * Moliya (/api/v1/finance). Zanjir: authenticate -> authorize(superadmin, school_admin) -> tenant -> financeGate
 * (finance.enabled) -> har route: ruxsat -> [yozuv bo'lsa replica set] -> validate. O'qituvchi 403.
 * Har servis `schoolId` bilan cheklaydi: boshqa maktab hujjati 404. Body dagi schoolId e'tiborga olinmaydi (zod strip).
 */
export const financeRouter = Router();

financeRouter.use(authenticate, authorize('superadmin', 'school_admin'));

const sid = (req: { schoolId?: string }) => req.schoolId as string;
const idOf = (req: { params: Record<string, unknown> }) => req.params.id as string;

type Guards = { read: RequestHandler[]; write: RequestHandler[] };
/** Tartib: ruxsat -> tenant -> financeGate (finance.enabled) -> [yozuv bo'lsa replica set] */
const guards = (guard: RequestHandler): Guards => ({
  read: [guard, tenant, financeGate],
  write: [guard, tenant, financeGate, requireReplicaSet],
});
const view = guards(requirePermission('finance.view'));
const manage = guards(requirePermission('finance.manage'));
const approve = guards(requirePermission('finance.approve'));
const feePlanRead = guards(requireAnyPermission('finance.view', 'finance.manage'));
// Faqat superadmin (X-School-Id bilan): chegirma yaratish/bekor qilish
const superOnly: Guards = guards(authorize('superadmin'));

// ---- Tariflar ----
financeRouter.get(
  '/fee-plans',
  ...feePlanRead.read,
  validate({ query: feePlanListQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await feePlansService.list(sid(req), req.query as never);
    ok(res, items.map(toFeePlanDto), meta);
  }),
);
financeRouter.post(
  '/fee-plans',
  ...manage.write,
  validate({ body: feePlanCreateBody }),
  asyncHandler(async (req, res) => {
    created(res, toFeePlanDto(await feePlansService.create(getCtx(req), sid(req), req.body)));
  }),
);
financeRouter.patch(
  '/fee-plans/:id',
  ...manage.write,
  validate({ params: idParams, body: feePlanUpdateBody }),
  asyncHandler(async (req, res) => {
    ok(res, toFeePlanDto(await feePlansService.update(getCtx(req), sid(req), idOf(req), req.body)));
  }),
);

// ---- Shartnomalar ----
financeRouter.get(
  '/contracts',
  ...view.read,
  validate({ query: contractListQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await contractsService.list(sid(req), req.query as never);
    ok(res, items.map(toContractDto), meta);
  }),
);
financeRouter.get(
  '/contracts/:id',
  ...view.read,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    const r = await contractsService.get(sid(req), idOf(req));
    ok(res, {
      ...toContractDto(r.contract),
      amendments: r.amendments.map(toAmendmentDto),
      discounts: r.discounts.map(toDiscountDto),
    });
  }),
);
financeRouter.post(
  '/contracts',
  ...manage.write,
  validate({ body: contractCreateBody }),
  asyncHandler(async (req, res) => {
    const r = await contractsService.create(getCtx(req), sid(req), req.body);
    created(res, { ...toContractDto(r.contract), pastMonthsToCharge: r.pastMonthsToCharge });
  }),
);
financeRouter.post(
  '/contracts/:id/activate',
  ...manage.write,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    const r = await contractsService.activate(getCtx(req), sid(req), idOf(req));
    ok(res, {
      ...toContractDto(r.contract),
      charged: r.charged,
      pastMonthsToCharge: r.pastMonthsToCharge,
    });
  }),
);
financeRouter.post(
  '/contracts/:id/cancel',
  ...manage.write,
  validate({ params: idParams, body: cancelBody }),
  asyncHandler(async (req, res) => {
    const c = await contractsService.cancel(getCtx(req), sid(req), idOf(req), req.body.reason);
    ok(res, toContractDto(c));
  }),
);
financeRouter.post(
  '/contracts/:id/terminate',
  ...manage.write,
  validate({ params: idParams, body: terminateBody }),
  asyncHandler(async (req, res) => {
    const r = await contractsService.terminate(getCtx(req), sid(req), idOf(req), req.body);
    ok(res, { ...toContractDto(r.contract), needsRecalc: r.needsRecalc });
  }),
);
financeRouter.post(
  '/contracts/:id/amendments',
  ...manage.write,
  validate({ params: idParams, body: amendmentBody }),
  asyncHandler(async (req, res) => {
    const r = await contractsService.addAmendment(getCtx(req), sid(req), idOf(req), req.body);
    created(res, { ...toAmendmentDto(r.amendment), needsRecalc: r.needsRecalc });
  }),
);
financeRouter.get(
  '/contracts/:id/recalc',
  ...approve.read,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    ok(res, await recalcService.preview(sid(req), idOf(req)));
  }),
);
financeRouter.post(
  '/contracts/:id/recalc/confirm',
  ...approve.write,
  validate({ params: idParams, body: recalcConfirmBody }),
  asyncHandler(async (req, res) => {
    const r = await recalcService.confirm(getCtx(req), sid(req), idOf(req), req.body);
    ok(res, {
      applied: r.applied,
      idempotent: r.idempotent,
      total: r.total,
      entries: r.entries.map(toLedgerDto),
    });
  }),
);

// ---- Chegirmalar (yozish: faqat superadmin) ----
financeRouter.get(
  '/discounts',
  ...view.read,
  validate({ query: discountListQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await discountsService.list(sid(req), req.query as never);
    ok(res, items.map(toDiscountDto), meta);
  }),
);
financeRouter.post(
  '/discounts',
  ...superOnly.write,
  validate({ body: discountCreateBody }),
  asyncHandler(async (req, res) => {
    const r = await discountsService.create(getCtx(req), sid(req), req.body);
    created(res, { ...toDiscountDto(r.discount), needsRecalc: r.needsRecalc });
  }),
);
financeRouter.post(
  '/discounts/:id/revoke',
  ...superOnly.write,
  validate({ params: idParams, body: discountRevokeBody }),
  asyncHandler(async (req, res) => {
    const r = await discountsService.revoke(getCtx(req), sid(req), idOf(req), req.body.reason);
    ok(res, { ...toDiscountDto(r.discount), needsRecalc: r.needsRecalc });
  }),
);

// ---- Hisoblash ----
financeRouter.post(
  '/charges/run',
  ...manage.write,
  validate({ body: runBody }),
  asyncHandler(async (req, res) => {
    const period = (req.body as { period?: string }).period;
    if (period && period > currentPeriod())
      throw AppError.validation('Kelajak oyini hisoblab bo‘lmaydi', [
        { path: 'period', message: `Eng ko'pi bilan ${currentPeriod()}` },
      ]);
    ok(res, await chargesService.runCharges(sid(req), period, getCtx(req)));
  }),
);

// ---- O'quvchi qoldig'i va jurnali ----
financeRouter.get(
  '/students/:id/balance',
  ...view.read,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    ok(res, await financeReadService.balance(sid(req), idOf(req)));
  }),
);
financeRouter.get(
  '/students/:id/ledger',
  ...view.read,
  validate({ params: idParams, query: ledgerQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await financeReadService.ledger(
      sid(req),
      idOf(req),
      req.query as never,
    );
    ok(res, items.map(toLedgerDto), meta);
  }),
);
