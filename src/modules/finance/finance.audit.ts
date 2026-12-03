import { auditService } from '../audit/audit.service';
import type { FinanceCtx } from './finance.runtime';

/**
 * Moliya audit yozuvi. AuditLog sxemasida `actorRole` maydoni yo'q (mavjud model o'zgartirilmaydi),
 * shuning uchun u `after.actorRole` ga yoziladi ('superadmin' | 'school_admin' | 'system').
 */
export function auditFinance(
  ctx: FinanceCtx,
  action: string,
  entity: string,
  entityId: string | null,
  before: unknown,
  after: unknown,
): Promise<void> {
  const role = ctx.actorRole ?? 'system';
  const payload =
    after && typeof after === 'object' && !Array.isArray(after)
      ? { ...(after as Record<string, unknown>), actorRole: role }
      : { value: after ?? null, actorRole: role };
  return auditService.log({
    userId: ctx.actorId,
    schoolId: ctx.schoolId,
    action,
    entity,
    entityId,
    before: before ?? null,
    after: payload,
    ip: ctx.ip,
  });
}
