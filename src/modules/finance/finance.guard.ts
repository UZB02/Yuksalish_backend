import type { RequestHandler } from 'express';
import { asyncHandler } from '../../core/asyncHandler';
import { AppError } from '../../core/errors';
import { getFinanceSettings } from './finance.config';
import { assertReplicaSet } from './finance.runtime';

/**
 * Router darajasida (tenant dan keyin): finance.enabled=false bo'lsa maktab foydalanuvchilariga barcha
 * /finance endpointlari 403. Superadmin faqat o'qiy oladi (GET), yozolmaydi.
 */
export const financeGate: RequestHandler = asyncHandler(async (req, _res, next) => {
  const settings = await getFinanceSettings(req.schoolId as string);
  if (!settings.enabled) {
    if (req.user?.role === 'superadmin' && req.method === 'GET') return next();
    throw AppError.forbidden("Moliya o'chirilgan");
  }
  next();
});

/** Yozuvchi endpointlar: replica set yo'q bo'lsa 503 */
export const requireReplicaSet: RequestHandler = asyncHandler(async (_req, _res, next) => {
  await assertReplicaSet();
  next();
});
