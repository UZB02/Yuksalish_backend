import { Router, type RequestHandler, type Response } from 'express';
import { asyncHandler } from '../../core/asyncHandler';
import { getCtx } from '../../core/context';
import { AppError } from '../../core/errors';
import { created, ok } from '../../core/response';
import { authenticate } from '../../middlewares/authenticate';
import { authorize, requireAnyPermission, requirePermission } from '../../middlewares/authorize';
import { tenant } from '../../middlewares/tenant';
import { uploadXlsx } from '../students/students.upload';
import { validate } from '../../middlewares/validate';
import { bulkAmendService } from './bulk-amend.service';
import { bulkContractsService } from './bulk-contracts.service';
import { cashReportService } from './cash.report';
import { cashDayDto, cashDayService } from './cashday.service';
import { chargesService } from './charges.service';
import { contractDocService } from './contract-doc.service';
import { contractsService } from './contracts.service';
import { debtorsService } from './debtors.service';
import {
  EXPORT_ROW_CAP,
  classesLayout,
  dailyLayout,
  debtorsLayout,
  discountsLayout,
  monthlyLayout,
  sendReport,
} from './finance.reports.excel';
import { classesReport, discountsReport, monthlyReport } from './finance.reports.service';
import { discountsService } from './discounts.service';
import { classNamesOf, feePlansService } from './fee-plans.service';
import {
  toAmendmentDto,
  toContractDto,
  toDiscountDto,
  toContractRichDto,
  toFeePlanDto,
  toLedgerDto,
} from './finance.dto';
import { financeGate, requireReplicaSet } from './finance.guard';
import { financeCtx, isSuperadminCtx } from './finance.runtime';
import { currentPeriod } from './finance.period';
import { financeReadService } from './finance.read.service';
import { buildOpeningTemplate } from './opening-import.excel';
import { openingImportService } from './opening-import.service';
import { openingService } from './opening.service';
import { networkService } from './network.service';
import { overviewService } from './overview.service';
import { paymentsService } from './payments.service';
import { receiptService } from './receipt.service';
import { studentMonthsService } from './student-months.service';
import {
  amendmentBody,
  payerDocBody,
  bulkAmendBody,
  bulkAmendConfirmBody,
  bulkCreateBody,
  bulkCreateConfirmBody,
  cancelBody,
  cashDayCloseBody,
  cashDayListQuery,
  cashDayReopenBody,
  classesReportQuery,
  debtorsExportQuery,
  debtorsQuery,
  discountsReportQuery,
  monthlyReportQuery,
  networkQuery,
  contractCreateBody,
  contractListQuery,
  dailyReportQuery,
  discountCreateBody,
  discountListQuery,
  discountRevokeBody,
  feePlanCreateBody,
  feePlanListQuery,
  financeClassesQuery,
  feePlanUpdateBody,
  idParams,
  ledgerQuery,
  openingCreateBody,
  openingImportConfirmBody,
  openingImportParams,
  openingReverseBody,
  overviewQuery,
  paymentBody,
  recalcConfirmBody,
  refundBody,
  reverseBody,
  runBody,
  studentMonthsQuery,
  studentSearchQuery,
  terminateBody,
} from './finance.schema';
import { recalcService } from './recalc.service';
import { ClassModel } from '../../models/Class';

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
const cash = guards(requirePermission('finance.cash'));
const cashOrApprove = guards(requireAnyPermission('finance.cash', 'finance.approve'));
const receiptAccess = guards(requireAnyPermission('finance.cash', 'finance.view'));
const reports = guards(requirePermission('finance.reports'));
const cashOrReports = guards(requireAnyPermission('finance.cash', 'finance.reports'));
const feePlanRead = guards(requireAnyPermission('finance.view', 'finance.manage'));
// Faqat superadmin (X-School-Id bilan): chegirma yaratish/bekor qilish
const superOnly: Guards = guards(authorize('superadmin'));

// ---- Tarmoq (F3b): barcha maktablar moliyasi, faqat o'qish. tenant/financeGate YO'Q, X-School-Id e'tiborga olinmaydi ----
financeRouter.get(
  '/network',
  authorize('superadmin'),
  validate({ query: networkQuery }),
  asyncHandler(async (req, res) => {
    ok(res, await networkService.report(req.query as never));
  }),
);

// ---- Sinflar (moliya ekranlari uchun; classes.view ruxsatisiz moliya admini ham ko'radi) ----
financeRouter.get(
  '/classes',
  ...feePlanRead.read,
  validate({ query: financeClassesQuery }),
  asyncHandler(async (req, res) => {
    const q = req.query as { academicYearId?: string };
    const filter: Record<string, unknown> = { schoolId: sid(req), isArchived: false };
    if (q.academicYearId) filter.academicYearId = q.academicYearId;
    const rows = await ClassModel.find(filter)
      .select('name grade academicYearId')
      .sort({ grade: 1, name: 1 })
      .limit(500)
      .lean();
    ok(
      res,
      rows.map((r) => ({
        id: String(r._id),
        name: r.name,
        grade: r.grade,
        academicYearId: String(r.academicYearId),
      })),
    );
  }),
);

// ---- Tariflar ----
financeRouter.get(
  '/fee-plans',
  ...feePlanRead.read,
  validate({ query: feePlanListQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await feePlansService.list(sid(req), req.query as never);
    const names = await classNamesOf(sid(req), items);
    ok(
      res,
      items.map((p) => toFeePlanDto(p, names)),
      meta,
    );
  }),
);
financeRouter.post(
  '/fee-plans',
  ...manage.write,
  validate({ body: feePlanCreateBody }),
  asyncHandler(async (req, res) => {
    const p = await feePlansService.create(getCtx(req), sid(req), req.body);
    created(res, toFeePlanDto(p, await classNamesOf(sid(req), [p])));
  }),
);
financeRouter.patch(
  '/fee-plans/:id',
  ...manage.write,
  validate({ params: idParams, body: feePlanUpdateBody }),
  asyncHandler(async (req, res) => {
    const p = await feePlansService.update(getCtx(req), sid(req), idOf(req), req.body);
    ok(res, toFeePlanDto(p, await classNamesOf(sid(req), [p])));
  }),
);

// ---- Shartnomalar ----
financeRouter.get(
  '/contracts',
  ...view.read,
  validate({ query: contractListQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await contractsService.list(sid(req), req.query as never);
    ok(res, items, meta);
  }),
);
// Ommaviy amallar (F3.5): '/contracts/:id' dan OLDIN (bulk/... :id bilan chalkashmasin)
financeRouter.post(
  '/contracts/bulk/preview',
  ...manage.read,
  validate({ body: bulkCreateBody }),
  asyncHandler(async (req, res) => {
    ok(res, await bulkContractsService.preview(sid(req), req.body));
  }),
);
financeRouter.post(
  '/contracts/bulk/confirm',
  ...manage.write,
  validate({ body: bulkCreateConfirmBody }),
  asyncHandler(async (req, res) => {
    ok(res, await bulkContractsService.confirm(getCtx(req), sid(req), req.body));
  }),
);
financeRouter.post(
  '/contracts/bulk-amend/preview',
  ...manage.read,
  validate({ body: bulkAmendBody }),
  asyncHandler(async (req, res) => {
    ok(res, await bulkAmendService.preview(sid(req), req.body));
  }),
);
financeRouter.post(
  '/contracts/bulk-amend/confirm',
  ...manage.write,
  validate({ body: bulkAmendConfirmBody }),
  asyncHandler(async (req, res) => {
    ok(res, await bulkAmendService.confirm(getCtx(req), sid(req), req.body));
  }),
);
financeRouter.get(
  '/contracts/:id',
  ...view.read,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    const r = await contractsService.get(sid(req), idOf(req));
    ok(res, {
      ...toContractRichDto(r.contract, r.extra),
      amendments: r.amendments.map(toAmendmentDto),
      discounts: r.discounts.map(toDiscountDto),
      // PINFL/pasport faqat maska ('****1234', 'AA*****67'); to'liq qiymat faqat PDF da
      payerDoc: await contractDocService.masked(sid(req), idOf(req)),
    });
  }),
);
// Shartnoma PDF (finance.view): to'liq PINFL/pasport (contractFields yoqilgan bo'lsa), audit qiymatsiz
financeRouter.get(
  '/contracts/:id/pdf',
  ...view.read,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    const { buf, filename } = await contractDocService.pdf(sid(req), idOf(req), { kind: 'admin' });
    await contractDocService.auditPdf(financeCtx(getCtx(req), sid(req)), idOf(req));
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${filename}"`,
      'Cache-Control': 'no-store',
    });
    res.status(200).end(buf);
  }),
);
// To'lovchi hujjati (PINFL/pasport): finance.manage; javobda faqat maska
financeRouter.patch(
  '/contracts/:id/payer-doc',
  ...manage.write,
  validate({ params: idParams, body: payerDocBody }),
  asyncHandler(async (req, res) => {
    ok(
      res,
      await contractDocService.setPayerDoc(financeCtx(getCtx(req), sid(req)), idOf(req), req.body),
    );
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
    ok(
      res,
      items.map((r) => ({
        ...toLedgerDto(r.entry),
        balanceAfter: r.balanceAfter,
        createdByName: r.createdByName,
      })),
      meta,
    );
  }),
);
financeRouter.get(
  '/students/search',
  ...receiptAccess.read,
  validate({ query: studentSearchQuery }),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as { q: string; limit: number };
    ok(res, await financeReadService.searchStudents(sid(req), q));
  }),
);
financeRouter.get(
  '/students/:id/months',
  ...view.read,
  validate({ params: idParams, query: studentMonthsQuery }),
  asyncHandler(async (req, res) => {
    const { academicYearId } = req.query as { academicYearId?: string };
    ok(res, await studentMonthsService.months(sid(req), idOf(req), academicYearId));
  }),
);

// ---- F3.3: qarzdorlar va umumiy ko'rinish ----
financeRouter.get(
  '/debtors',
  ...view.read,
  validate({ query: debtorsQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta, totals, classes } = await debtorsService.list(
      sid(req),
      req.query as never,
    );
    ok(res, { items, meta, totals, classes });
  }),
);
financeRouter.get(
  '/overview',
  ...view.read,
  validate({ query: overviewQuery }),
  asyncHandler(async (req, res) => {
    const { academicYearId } = req.query as { academicYearId?: string };
    ok(res, await overviewService.overview(sid(req), academicYearId));
  }),
);

// ---- Kassa (F2): to'lov, storno, qaytarish, kvitansiya, kassa kuni, kunlik hisobot ----
const fctx = (req: Parameters<typeof getCtx>[0]) => financeCtx(getCtx(req), sid(req));
const cashDto = (r: { entry: Parameters<typeof toLedgerDto>[0]; balance: number }) => ({
  ...toLedgerDto(r.entry),
  balance: r.balance,
});

financeRouter.post(
  '/payments',
  ...cash.write,
  validate({ body: paymentBody }),
  asyncHandler(async (req, res) => {
    const r = await paymentsService.createPayment(fctx(req), req.body);
    ok(res, cashDto(r), undefined, r.idempotent ? 200 : 201);
  }),
);
financeRouter.post(
  '/entries/:id/reverse',
  ...cashOrApprove.write,
  validate({ params: idParams, body: reverseBody }),
  asyncHandler(async (req, res) => {
    ok(res, toLedgerDto(await paymentsService.reverseEntry(fctx(req), idOf(req), req.body.reason)));
  }),
);
financeRouter.post(
  '/refunds',
  ...approve.write,
  validate({ body: refundBody }),
  asyncHandler(async (req, res) => {
    const r = await paymentsService.createRefund(fctx(req), req.body);
    ok(res, cashDto(r), undefined, r.idempotent ? 200 : 201);
  }),
);
financeRouter.get(
  '/receipts/:id.pdf',
  ...receiptAccess.read,
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    const { buf, filename } = await receiptService.pdf(sid(req), idOf(req));
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${filename}"`,
      'Cache-Control': 'no-store',
    });
    res.status(200).end(buf);
  }),
);
financeRouter.get(
  '/cash-days',
  ...cashOrReports.read,
  validate({ query: cashDayListQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await cashDayService.list(fctx(req), req.query as never);
    ok(res, items.map(cashDayDto), meta);
  }),
);
financeRouter.post(
  '/cash-days/close',
  ...cashOrApprove.write,
  validate({ body: cashDayCloseBody }),
  asyncHandler(async (req, res) => {
    ok(res, cashDayDto(await cashDayService.close(fctx(req), req.body)));
  }),
);
financeRouter.post(
  '/cash-days/:id/reopen',
  ...approve.write,
  validate({ params: idParams, body: cashDayReopenBody }),
  asyncHandler(async (req, res) => {
    ok(res, cashDayDto(await cashDayService.reopen(fctx(req), idOf(req), req.body.reason)));
  }),
);
financeRouter.get(
  '/reports/daily',
  ...cashOrReports.read,
  validate({ query: dailyReportQuery }),
  asyncHandler(async (req, res) => {
    const { format, ...q } = req.query as {
      format: 'json' | 'xlsx';
      date?: string;
      cashierId?: string;
    };
    const c = fctx(req);
    if (format === 'xlsx') {
      // Excel faqat finance.reports (kassir o'z kunlik JSON hisobotini ko'radi, fayl olmaydi)
      if (!isSuperadminCtx(c) && !c.permissions.includes('finance.reports'))
        throw AppError.forbidden();
      const built = await dailyLayout(c, await cashReportService.daily(c, q));
      return sendReport(res, c, 'daily', q, built);
    }
    ok(res, await cashReportService.daily(c, q));
  }),
);

// ---- F3.4: hisobotlar (faqat o'qish). JSON ham, xlsx ham faqat finance.reports ----
financeRouter.get(
  '/reports/monthly',
  ...reports.read,
  validate({ query: monthlyReportQuery }),
  asyncHandler(async (req, res) => {
    const { format, ...q } = req.query as { format: 'json' | 'xlsx'; from?: string; to?: string };
    const r = await monthlyReport(sid(req), q);
    if (format === 'xlsx')
      return sendReport(
        res,
        fctx(req),
        'monthly',
        { from: r.from, to: r.to },
        await monthlyLayout(fctx(req), r),
      );
    ok(res, r);
  }),
);
financeRouter.get(
  '/reports/classes',
  ...reports.read,
  validate({ query: classesReportQuery }),
  asyncHandler(async (req, res) => {
    const { format, ...q } = req.query as { format: 'json' | 'xlsx'; academicYearId?: string };
    const r = await classesReport(sid(req), q.academicYearId);
    if (format === 'xlsx')
      return sendReport(
        res,
        fctx(req),
        'classes',
        { academicYearId: r.academicYearId },
        await classesLayout(fctx(req), r),
      );
    ok(res, r);
  }),
);
financeRouter.get(
  '/reports/discounts',
  ...reports.read,
  validate({ query: discountsReportQuery }),
  asyncHandler(async (req, res) => {
    const { format, ...q } = req.query as {
      format: 'json' | 'xlsx';
      academicYearId?: string;
      kind?: never;
      status?: 'active' | 'revoked';
    };
    const r = await discountsReport(sid(req), q);
    if (format === 'xlsx')
      return sendReport(
        res,
        fctx(req),
        'discounts',
        { ...q, academicYearId: r.academicYearId },
        await discountsLayout(fctx(req), r),
      );
    ok(res, r);
  }),
);
financeRouter.get(
  '/debtors/export',
  ...reports.read,
  validate({ query: debtorsExportQuery }),
  asyncHandler(async (req, res) => {
    const q = req.query as never as Parameters<typeof debtorsService.exportRows>[1];
    const { rows, totals } = await debtorsService.exportRows(sid(req), q, EXPORT_ROW_CAP);
    await sendReport(res, fctx(req), 'debtors', q, await debtorsLayout(fctx(req), rows, totals));
  }),
);

// ---- Boshlang'ich qoldiq (F3.6): finance.approve; chegaradan katta summa faqat superadmin ----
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
financeRouter.post(
  '/students/:id/opening-balance',
  ...approve.write,
  validate({ params: idParams, body: openingCreateBody }),
  asyncHandler(async (req, res) => {
    const r = await openingService.create(fctx(req), idOf(req), req.body);
    ok(
      res,
      { ...toLedgerDto(r.entry), balance: r.balance, idempotent: r.idempotent },
      undefined,
      r.idempotent ? 200 : 201,
    );
  }),
);
financeRouter.post(
  '/opening-balances/:id/reverse',
  ...approve.write,
  validate({ params: idParams, body: openingReverseBody }),
  asyncHandler(async (req, res) => {
    ok(res, toLedgerDto(await openingService.reverse(fctx(req), idOf(req), req.body.reason)));
  }),
);
financeRouter.get(
  '/opening-balances/template',
  ...approve.read,
  asyncHandler(async (_req, res) => {
    sendXlsx(res, 'boshlangich-qoldiq-shablon.xlsx', await buildOpeningTemplate());
  }),
);
financeRouter.post(
  '/opening-balances/import/preview',
  ...approve.write,
  uploadXlsx,
  asyncHandler(async (req, res) => {
    if (!req.file)
      throw AppError.validation('Fayl yuklanmagan', [
        { path: 'file', message: "'file' maydoni majburiy" },
      ]);
    ok(res, await openingImportService.preview(getCtx(req), sid(req), req.file));
  }),
);
financeRouter.post(
  '/opening-balances/import/confirm',
  ...approve.write,
  validate({ body: openingImportConfirmBody }),
  asyncHandler(async (req, res) => {
    const r = await openingImportService.confirm(getCtx(req), sid(req), req.body);
    ok(res, r, undefined, r.idempotent ? 200 : 201);
  }),
);
financeRouter.get(
  '/opening-balances/import/:importId/errors',
  ...approve.read,
  validate({ params: openingImportParams }),
  asyncHandler(async (req, res) => {
    sendXlsx(
      res,
      'boshlangich-qoldiq-xatolar.xlsx',
      await openingImportService.errorsFile(getCtx(req), sid(req), req.params.importId as string),
    );
  }),
);
