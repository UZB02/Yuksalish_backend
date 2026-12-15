import type { Request, Response } from 'express';
import { asyncHandler } from '../../core/asyncHandler';
import { getCtx, type Ctx } from '../../core/context';
import { AppError } from '../../core/errors';
import { LEADS_KEY, type LeadsSettings } from '../settings/leads.settings';
import { settingsService } from '../settings/settings.service';

/**
 * Lidlar moduli maktab uchun yoqilganmi (`leads.enabled`, standart: o'chiq). O'chiq bo'lsa barcha
 * /leads/* va /lead-tasks/* endpointlari 403 qaytaradi. Zanjir: authenticate -> tenant -> requireLeadsEnabled -> ruxsat.
 * Samarali sozlama `res.locals.leadsSettings` ga qo'yiladi (qayta o'qimaslik uchun).
 */
export const requireLeadsEnabled = asyncHandler(async (req, res, next) => {
  const s = await settingsService.getEffective<LeadsSettings>(LEADS_KEY, req.schoolId);
  if (!s.enabled) throw AppError.forbidden('Lidlar moduli bu maktab uchun yoqilmagan');
  res.locals.leadsSettings = s;
  next();
});

/** Servislarga uzatiladigan so'rov konteksti */
export interface LeadCtx {
  ctx: Ctx;
  schoolId: string;
  settings: LeadsSettings;
  /**
   * `ownerScope='own'` va foydalanuvchi leads.reports ga ega emas (superadmin emas): faqat o'ziga biriktirilgan
   * lidlar ko'rinadi. Shunda qiymat — foydalanuvchi id si, aks holda null.
   */
  ownOnly: string | null;
}

export function leadCtxOf(req: Request, res: Response): LeadCtx {
  const ctx = getCtx(req);
  const settings = res.locals.leadsSettings as LeadsSettings;
  const a = ctx.actor;
  const restricted =
    settings.ownerScope === 'own' &&
    a.role !== 'superadmin' &&
    !a.permissions.includes('leads.reports');
  return { ctx, schoolId: req.schoolId as string, settings, ownOnly: restricted ? a.id : null };
}
