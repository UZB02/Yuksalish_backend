import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../core/asyncHandler';
import { reqMeta } from '../../core/context';
import { AppError } from '../../core/errors';
import { created, ok } from '../../core/response';
import { authenticateParent } from '../../middlewares/authenticateParent';
import { parentLimiters as limiters } from '../../middlewares/parentLimiters';
import { validate } from '../../middlewares/validate';
import { Parent } from '../../models/Parent';
import { claimBody } from '../parent-auth/parent-auth.schema';
import { toParentSelfDto } from '../parent-auth/parent.dto';
import { parentCabinetService } from './parent.service';
import { parentListQuery } from '../parent-announcements/announcements.schema';
import { parentAnnouncementsService } from '../parent-announcements/parent-announcements.service';
import {
  getNotifyPrefs,
  notifyPrefsPatch,
  setNotifyPrefs,
} from '../parent-notify/parent-notify.prefs';
import { countVisibleChildren, listVisibleChildren, resolveChild } from './parent.access';
import {
  toAttendanceDayDto,
  toAttendanceMonthDto,
  toChildDto,
  toConductDto,
  toExamDto,
  toGradeDetailDto,
  toGradesOverviewDto,
  toHomeroomDto,
  toRatingDto,
  toTimetableDayDto,
  toTimetableWeekDto,
} from './parent.dto';
import { examDetail, examsList } from './parent.exams.service';
import {
  financeOverview,
  financePayments,
  financeContractPdf,
  financeReceiptPdf,
  requireFinance,
} from './parent.finance.service';
import { gradesBySubject, gradesOverview } from './parent.grades.service';
import { dateParamSchema, monthSchema, periodSchema } from './parent.period';
import { ratingOverview } from './parent.rating.service';
import { attendanceDay, attendanceMonth, conductMonth } from './parent.records.service';
import { childSummary } from './parent.summary.service';
import {
  childPhoto,
  homeroomInfo,
  homeroomPhoto,
  timetableDay,
  timetableWeek,
} from './parent.timetable.service';
import { todayTashkent } from '../../utils/clock';
import { objectIdSchema } from '../../core/validators';
import { paginationQuery } from '../../core/pagination';

/**
 * /api/v1/parent/*: ota-ona kabineti. `authenticateParent` ROUTER DARAJASIDA: ichida ochiq yo'l yo'q
 * (login/refresh alohida: /api/v1/parent-auth/*). `apiLimiter` dan oldin ulanadi (app.ts).
 * Farzand ma'lumotlari P2 da (`resolveChild(parentId, linkId)` orqali).
 */
export const parentRouter = Router();

parentRouter.use(limiters.apiIp, authenticateParent, limiters.apiParent);
// Javoblar shaxsiy: oraliq keshlarda saqlanmasin
parentRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});

parentRouter.get(
  '/me',
  asyncHandler(async (req, res) => {
    const me = req.parent as NonNullable<typeof req.parent>;
    const parent = await Parent.findById(me.id);
    if (!parent) throw AppError.unauthorized();
    ok(res, { ...toParentSelfDto(parent), childrenCount: await countVisibleChildren(me.id) });
  }),
);

parentRouter.get(
  '/notify-prefs',
  asyncHandler(async (req, res) => {
    ok(res, await getNotifyPrefs((req.parent as NonNullable<typeof req.parent>).id));
  }),
);

parentRouter.patch(
  '/notify-prefs',
  validate({ body: notifyPrefsPatch }),
  asyncHandler(async (req, res) => {
    const me = req.parent as NonNullable<typeof req.parent>;
    await setNotifyPrefs(me.id, req.body);
    ok(res, await getNotifyPrefs(me.id));
  }),
);

// ---------- Maktab e'lonlari (receipt + ko'rinadigan farzand qoidasi; begona/withdrawn: bir xil 404) ----------
const meId = (req: Request) => (req.parent as NonNullable<typeof req.parent>).id;
const annIdParams = z.object({ id: objectIdSchema });

parentRouter.get(
  '/announcements',
  validate({ query: parentListQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await parentAnnouncementsService.list(meId(req), req.query as never);
    ok(res, items, meta);
  }),
);
// '/unread-count' parametrli yo'ldan OLDIN
parentRouter.get(
  '/announcements/unread-count',
  asyncHandler(async (req, res) => {
    ok(res, { count: await parentAnnouncementsService.unreadCount(meId(req)) });
  }),
);
parentRouter.get(
  '/announcements/:id',
  validate({ params: annIdParams }),
  asyncHandler(async (req, res) => {
    ok(res, await parentAnnouncementsService.get(meId(req), req.params.id as string));
  }),
);
parentRouter.post(
  '/announcements/:id/read',
  validate({ params: annIdParams }),
  asyncHandler(async (req, res) => {
    ok(res, await parentAnnouncementsService.markRead(meId(req), req.params.id as string));
  }),
);
parentRouter.post(
  '/announcements/:id/ack',
  validate({ params: annIdParams }),
  asyncHandler(async (req, res) => {
    ok(res, await parentAnnouncementsService.acknowledge(meId(req), req.params.id as string));
  }),
);

parentRouter.post(
  '/children/claim',
  limiters.claim,
  validate({ body: claimBody }),
  asyncHandler(async (req, res) => {
    const me = req.parent as NonNullable<typeof req.parent>;
    const result = await parentCabinetService.claimChild(me.id, req.body, reqMeta(req));
    created(res, result);
  }),
);

// ---------- Farzand ma'lumotlari (faqat o'qish). HAR yo'l resolveChild() dan o'tadi ----------

const resolve = (req: Request) =>
  resolveChild((req.parent as NonNullable<typeof req.parent>).id, String(req.params.linkId));

const monthQuery = z.object({ month: monthSchema.optional() });
const currentMonth = () => todayTashkent().slice(0, 7);

parentRouter.get(
  '/children',
  asyncHandler(async (req, res) => {
    const me = req.parent as NonNullable<typeof req.parent>;
    ok(res, { children: (await listVisibleChildren(me.id)).map(toChildDto) });
  }),
);

parentRouter.get(
  '/children/:linkId/summary',
  asyncHandler(async (req, res) => {
    ok(res, await childSummary(await resolve(req)));
  }),
);

parentRouter.get(
  '/children/:linkId/grades',
  validate({
    query: z.object({ period: periodSchema.optional(), yearId: objectIdSchema.optional() }),
  }),
  asyncHandler(async (req, res) => {
    ok(res, toGradesOverviewDto(await gradesOverview(await resolve(req), req.query)));
  }),
);

parentRouter.get(
  '/children/:linkId/grades/:subjectId',
  validate({
    query: z.object({ period: periodSchema.optional(), yearId: objectIdSchema.optional() }),
  }),
  asyncHandler(async (req, res) => {
    const child = await resolve(req);
    const r = await gradesBySubject(child, String(req.params.subjectId), req.query);
    ok(res, toGradeDetailDto(r, child.settings));
  }),
);

parentRouter.get(
  '/children/:linkId/attendance',
  validate({ query: monthQuery }),
  asyncHandler(async (req, res) => {
    const month = (req.query as { month?: string }).month ?? currentMonth();
    ok(res, toAttendanceMonthDto(await attendanceMonth(await resolve(req), month)));
  }),
);

parentRouter.get(
  '/children/:linkId/attendance/:date',
  validate({ params: z.object({ linkId: z.string(), date: dateParamSchema }) }),
  asyncHandler(async (req, res) => {
    ok(res, toAttendanceDayDto(await attendanceDay(await resolve(req), String(req.params.date))));
  }),
);

parentRouter.get(
  '/children/:linkId/conduct',
  validate({ query: monthQuery }),
  asyncHandler(async (req, res) => {
    const month = (req.query as { month?: string }).month ?? currentMonth();
    const child = await resolve(req);
    ok(res, toConductDto(await conductMonth(child, month), child.settings));
  }),
);

parentRouter.get(
  '/children/:linkId/timetable',
  validate({
    query: z.object({ date: dateParamSchema.optional(), week: dateParamSchema.optional() }),
  }),
  asyncHandler(async (req, res) => {
    const q = req.query as { date?: string; week?: string };
    const child = await resolve(req);
    ok(
      res,
      q.week
        ? toTimetableWeekDto(await timetableWeek(child, q.week))
        : toTimetableDayDto(await timetableDay(child, q.date)),
    );
  }),
);

parentRouter.get(
  '/children/:linkId/exams',
  asyncHandler(async (req, res) => {
    const { items } = await examsList(await resolve(req));
    ok(res, { items: items.map(toExamDto) });
  }),
);

parentRouter.get(
  '/children/:linkId/exams/:attemptId',
  asyncHandler(async (req, res) => {
    ok(res, toExamDto(await examDetail(await resolve(req), String(req.params.attemptId))));
  }),
);

parentRouter.get(
  '/children/:linkId/rating',
  asyncHandler(async (req, res) => {
    ok(res, toRatingDto(await ratingOverview(await resolve(req))));
  }),
);

parentRouter.get(
  '/children/:linkId/homeroom',
  asyncHandler(async (req, res) => {
    ok(res, { homeroom: toHomeroomDto(await homeroomInfo(await resolve(req))) });
  }),
);

// ---------- Moliya (faqat o'qish): parents.showFinance + finance.enabled, aks holda 404 ----------

const financeChild = async (req: Request) => {
  const child = await resolve(req);
  await requireFinance(child);
  return child;
};

parentRouter.get(
  '/children/:linkId/finance',
  asyncHandler(async (req, res) => {
    ok(res, await financeOverview(await financeChild(req)));
  }),
);

parentRouter.get(
  '/children/:linkId/finance/payments',
  validate({
    query: z.object({
      page: paginationQuery.page,
      limit: z.coerce.number().int().min(1).max(50).default(20),
    }),
  }),
  asyncHandler(async (req, res) => {
    const q = req.query as unknown as { page: number; limit: number };
    const { items, meta } = await financePayments(await financeChild(req), q);
    ok(res, { items }, meta);
  }),
);

parentRouter.get(
  '/children/:linkId/finance/receipts/:entryId',
  asyncHandler(async (req, res) => {
    const { buf, filename } = await financeReceiptPdf(
      await financeChild(req),
      String(req.params.entryId),
    );
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    });
    res.status(200).end(buf);
  }),
);

parentRouter.get(
  '/children/:linkId/finance/contract.pdf',
  asyncHandler(async (req, res) => {
    const { buf, filename } = await financeContractPdf(await financeChild(req));
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    });
    res.status(200).end(buf);
  }),
);

/**
 * Rasm baytlari to'g'ridan-to'g'ri shu yo'l orqali (imzolangan havola emas): `/api/v1/photos/*` ota-ona
 * domenida yopiq, va har so'rovda link holati qayta tekshiriladi. Mijoz Authorization bilan fetch qilib blob URL yasaydi.
 */
function sendPhoto(
  req: Request,
  res: Response,
  p: { data: Buffer; contentType: string; hash: string },
) {
  const etag = `"${p.hash}"`;
  res.set({ 'Content-Type': p.contentType, ETag: etag });
  if (req.headers['if-none-match'] === etag) {
    res.status(304).end();
    return;
  }
  res.set('Content-Length', String(p.data.length));
  res.status(200).end(p.data);
}

parentRouter.get(
  '/children/:linkId/photo',
  asyncHandler(async (req, res) => {
    sendPhoto(req, res, await childPhoto(await resolve(req)));
  }),
);

parentRouter.get(
  '/children/:linkId/homeroom/photo',
  asyncHandler(async (req, res) => {
    sendPhoto(req, res, await homeroomPhoto(await resolve(req)));
  }),
);
