import type { Ctx } from '../../core/context';
import { TelegramBotConfig } from '../../models/TelegramBotConfig';
import { auditService } from '../audit/audit.service';
import { encryptToken } from './telegram.crypto';
import { resolveBackupToken } from './telegram.backup-manager';
import { TOKEN_REENTER_MESSAGE, resolveToken } from './telegram.manager';
import { parentTelegramManager, resolveParentToken } from './telegram.parent-manager';
import { badToken, botIdOf, verifyToken, type ConfigDto } from './telegram.service';

export async function getParentsConfigDto(): Promise<ConfigDto> {
  const r = await resolveParentToken();
  const m = parentTelegramManager;
  let status = m.status;
  let lastError = m.lastError;
  if (r.decryptError && status !== 'running') {
    status = 'error';
    lastError = TOKEN_REENTER_MESSAGE;
  }
  return {
    configured: r.configured,
    source: r.source,
    enabled: r.enabled,
    tokenLast4: r.tokenLast4,
    botUsername: r.botUsername ?? m.botUsername,
    botName: r.botName ?? m.botName,
    status,
    lastError,
    updatedAt: r.updatedAt?.toISOString() ?? null,
  };
}

const ENTITY = 'telegram_config';

/** Ota-onalar boti sozlamasi (`key: 'parents'`): shifrlash, getMe, enabled, audit — xodim boti bilan bir xil */
export const telegramParentConfigService = {
  get: getParentsConfigDto,

  async update(ctx: Ctx, body: { token?: string; enabled?: boolean }): Promise<ConfigDto> {
    const current = await resolveParentToken();
    const set: Record<string, unknown> = { updatedBy: ctx.actor.id };
    if (body.token !== undefined) {
      const info = await verifyToken(body.token, parentTelegramManager);
      // Xodim boti bilan bir xil token: bitta tokenda ikki polling (409 Conflict)
      const staff = await resolveToken();
      if (staff.token && botIdOf(staff.token) === botIdOf(body.token)) {
        throw badToken('Bu token xodimlar botiga kiritilgan. Ota-onalar uchun alohida bot kerak');
      }
      const backup = await resolveBackupToken();
      if (backup.token && botIdOf(backup.token) === botIdOf(body.token)) {
        throw badToken('Bu token zaxira botiga kiritilgan. Ota-onalar uchun alohida bot kerak');
      }
      Object.assign(set, {
        tokenEnc: encryptToken(body.token),
        tokenLast4: body.token.slice(-4),
        botUsername: info.username,
        botName: info.name,
      });
      if (body.enabled === undefined) set.enabled = true;
    } else if (body.enabled === true && (!current.configured || current.decryptError)) {
      throw badToken('Avval bot tokenini kiriting');
    }
    if (body.enabled !== undefined) set.enabled = body.enabled;
    await TelegramBotConfig.findOneAndUpdate(
      { key: 'parents' },
      { $set: set, $setOnInsert: { key: 'parents' } },
      { upsert: true },
    );
    await parentTelegramManager.reload();
    const dto = await getParentsConfigDto();
    await auditService.log({
      userId: ctx.actor.id,
      action: 'telegram.parents_config.update',
      entity: ENTITY,
      entityId: 'parents',
      before: { enabled: current.enabled, tokenLast4: current.tokenLast4 },
      after: {
        tokenChanged: body.token !== undefined,
        enabled: dto.enabled,
        tokenLast4: dto.tokenLast4,
        botUsername: dto.botUsername,
      },
      ip: ctx.ip,
    });
    return dto;
  },

  async remove(ctx: Ctx): Promise<ConfigDto> {
    const before = await resolveParentToken();
    await TelegramBotConfig.deleteOne({ key: 'parents' });
    await parentTelegramManager.reload();
    await auditService.log({
      userId: ctx.actor.id,
      action: 'telegram.parents_config.delete',
      entity: ENTITY,
      entityId: 'parents',
      before: { enabled: before.enabled, tokenLast4: before.tokenLast4 },
      ip: ctx.ip,
    });
    return getParentsConfigDto();
  },
};
