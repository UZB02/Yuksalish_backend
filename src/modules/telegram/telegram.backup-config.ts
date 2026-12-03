import type { Ctx } from '../../core/context';
import { AppError } from '../../core/errors';
import { BackupDelivery } from '../../models/BackupDelivery';
import { BackupLinkToken } from '../../models/BackupLinkToken';
import { BackupRecipient } from '../../models/BackupRecipient';
import { BackupSettings } from '../../models/BackupSettings';
import { TelegramBotConfig } from '../../models/TelegramBotConfig';
import { User } from '../../models/User';
import { clock } from '../../utils/clock';
import { auditService } from '../audit/audit.service';
import { isValidAgeRecipient } from './telegram.backup-crypto';
import { findLatestBackup } from './telegram.backup-files';
import { issueBackupLinkToken } from './telegram.backup-link';
import { backupTelegramManager, resolveBackupToken } from './telegram.backup-manager';
import {
  ageHours,
  MANUAL_COOLDOWN_MS,
  startBackupDelivery,
  type SkipReason,
} from './telegram.backup-send';
import { STALE_HOURS } from './telegram.backup-alerts';
import { keyFingerprint, notifyBackupEvent } from './telegram.backup-events';
import { encryptToken } from './telegram.crypto';
import { TOKEN_REENTER_MESSAGE, resolveToken } from './telegram.manager';
import { resolveParentToken } from './telegram.parent-manager';
import { badToken, botIdOf, verifyToken } from './telegram.service';

const ENTITY = 'telegram_config';

async function actorLabel(id: string): Promise<string> {
  const u = await User.findById(id).select('fullName username');
  return u ? `${u.fullName} (@${u.username})` : 'Superadmin';
}
export const DEFAULT_SEND_TIME = '03:30';

export interface BackupConfigDto {
  configured: boolean;
  enabled: boolean;
  tokenLast4: string | null;
  botUsername: string | null;
  botName: string | null;
  status: 'running' | 'stopped' | 'error';
  lastError: string | null;
  updatedAt: string | null;
  /** Ochiq kalit (age1...) — maxfiy emas */
  publicKey: string | null;
  sendTime: string;
  recipients: { userId: string; fullName: string; username: string; linkedAt: string }[];
  latestFile: {
    name: string;
    size: number;
    modifiedAt: string;
    ageHours: number;
    stale: boolean;
  } | null;
  lastDelivery: DeliveryDto | null;
}

export interface DeliveryDto {
  id: string;
  fileName: string;
  kind: 'scheduled' | 'manual';
  status: string;
  originalSize: number;
  encryptedSize: number | null;
  sha256: string | null;
  parts: number;
  recipients: { userId: string; ok: boolean; error: string | null }[];
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

const toDeliveryDto = (d: InstanceType<typeof BackupDelivery>): DeliveryDto => ({
  id: d._id.toString(),
  fileName: d.fileName,
  kind: d.kind,
  status: d.status,
  originalSize: d.originalSize,
  encryptedSize: d.encryptedSize,
  sha256: d.sha256,
  parts: d.parts,
  recipients: d.recipients.map((r) => ({ userId: r.userId.toString(), ok: r.ok, error: r.error })),
  error: d.error,
  startedAt: d.startedAt.toISOString(),
  finishedAt: d.finishedAt?.toISOString() ?? null,
});

export async function getBackupConfigDto(): Promise<BackupConfigDto> {
  const r = await resolveBackupToken();
  const m = backupTelegramManager;
  let status = m.status;
  let lastError = m.lastError;
  if (r.decryptError && status !== 'running') {
    status = 'error';
    lastError = TOKEN_REENTER_MESSAGE;
  }
  const [settings, recs, latest, last] = await Promise.all([
    BackupSettings.findOne({ key: 'backup' }),
    BackupRecipient.find({}).sort({ linkedAt: 1 }),
    findLatestBackup(),
    BackupDelivery.findOne({}).sort({ startedAt: -1 }),
  ]);
  const users = await User.find({ _id: { $in: recs.map((x) => x.userId) } }).select(
    'fullName username',
  );
  const byId = new Map(users.map((u) => [u._id.toString(), u]));
  const age = latest ? ageHours(latest.mtime) : null;
  return {
    configured: r.configured,
    enabled: r.enabled,
    tokenLast4: r.tokenLast4,
    botUsername: r.botUsername ?? m.botUsername,
    botName: r.botName ?? m.botName,
    status,
    lastError,
    updatedAt: r.updatedAt?.toISOString() ?? null,
    publicKey: settings?.publicKey ?? null,
    sendTime: settings?.sendTime ?? DEFAULT_SEND_TIME,
    recipients: recs.map((x) => ({
      userId: x.userId.toString(),
      fullName: byId.get(x.userId.toString())?.fullName ?? '',
      username: byId.get(x.userId.toString())?.username ?? '',
      linkedAt: x.linkedAt.toISOString(),
    })),
    latestFile:
      latest && age !== null
        ? {
            name: latest.name,
            size: latest.size,
            modifiedAt: latest.mtime.toISOString(),
            ageHours: Math.round(age * 10) / 10,
            stale: age > STALE_HOURS,
          }
        : null,
    lastDelivery: last ? toDeliveryDto(last) : null,
  };
}

const SKIP_MESSAGES: Record<SkipReason, string> = {
  disabled: 'Zaxira boti sozlanmagan yoki o‘chirilgan',
  no_client: 'Zaxira boti hozir ishlamayapti',
  no_key: 'Avval shifrlash uchun ochiq kalitni kiriting',
  no_recipients: 'Ulangan superadmin yo‘q',
  no_file: 'Zaxira papkasida nusxa topilmadi',
  busy: 'Boshqa yuborish davom etmoqda',
  duplicate: 'Bu nusxa allaqachon yuborilgan',
};

/** Zaxira boti sozlamasi: token (`key:'backup'`), ochiq kalit, vaqt, yoqish; token hech qachon javob/auditga chiqmaydi */
export const telegramBackupService = {
  get: getBackupConfigDto,

  async update(
    ctx: Ctx,
    body: { token?: string; enabled?: boolean; publicKey?: string; sendTime?: string },
  ): Promise<BackupConfigDto> {
    const current = await resolveBackupToken();
    const oldKey = (await BackupSettings.findOne({ key: 'backup' }))?.publicKey ?? null;
    const set: Record<string, unknown> = { updatedBy: ctx.actor.id };
    if (body.publicKey !== undefined && !(await isValidAgeRecipient(body.publicKey))) {
      throw AppError.validation("Ma'lumotlar noto'g'ri", [
        {
          path: 'publicKey',
          message: "age ochiq kaliti noto'g'ri (age1... bilan boshlanuvchi X25519 kalit)",
        },
      ]);
    }
    if (body.token !== undefined) {
      const info = await verifyToken(body.token, backupTelegramManager);
      const [staff, parents] = await Promise.all([resolveToken(), resolveParentToken()]);
      const id = botIdOf(body.token);
      if (
        (staff.token && botIdOf(staff.token) === id) ||
        (parents.token && botIdOf(parents.token) === id)
      ) {
        throw badToken('Bu token boshqa botga kiritilgan. Zaxira uchun alohida bot kerak');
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
    const hasBotChange = Object.keys(set).length > 1;
    if (hasBotChange) {
      await TelegramBotConfig.findOneAndUpdate(
        { key: 'backup' },
        { $set: set, $setOnInsert: { key: 'backup' } },
        { upsert: true },
      );
      await backupTelegramManager.reload();
    }
    if (body.publicKey !== undefined || body.sendTime !== undefined) {
      await BackupSettings.findOneAndUpdate(
        { key: 'backup' },
        {
          $set: {
            updatedBy: ctx.actor.id,
            ...(body.publicKey !== undefined ? { publicKey: body.publicKey } : {}),
            ...(body.sendTime !== undefined ? { sendTime: body.sendTime } : {}),
          },
          $setOnInsert: { key: 'backup' },
        },
        { upsert: true },
      );
    }
    const dto = await getBackupConfigDto();
    await auditService.log({
      userId: ctx.actor.id,
      action: 'telegram.backup_config.update',
      entity: ENTITY,
      entityId: 'backup',
      before: { enabled: current.enabled, tokenLast4: current.tokenLast4 },
      after: {
        tokenChanged: body.token !== undefined,
        enabled: dto.enabled,
        tokenLast4: dto.tokenLast4,
        botUsername: dto.botUsername,
        publicKeyChanged: body.publicKey !== undefined && body.publicKey !== oldKey,
        publicKeyBefore: oldKey,
        publicKeyAfter: dto.publicKey,
        publicKeyFingerprintBefore: keyFingerprint(oldKey),
        publicKeyFingerprintAfter: keyFingerprint(dto.publicKey),
        sendTime: dto.sendTime,
      },
      ip: ctx.ip,
    });
    const who = await actorLabel(ctx.actor.id);
    if (body.publicKey !== undefined && body.publicKey !== oldKey) {
      await notifyBackupEvent(
        `${who} shifrlash ochiq kalitini ${oldKey ? 'almashtirdi' : 'o‘rnatdi'} (eski ${keyFingerprint(oldKey)} -> yangi ${keyFingerprint(body.publicKey)})`,
      );
    }
    if (body.token !== undefined) {
      await notifyBackupEvent(
        `${who} bot tokenini almashtirdi (eski ...${current.tokenLast4 ?? '—'} -> yangi ...${dto.tokenLast4}, @${dto.botUsername})`,
      );
    }
    return dto;
  },

  /** Botni o'chiradi: token, sozlama, ulangan superadminlar va kutilayotgan kodlar. Yuborish tarixi qoladi */
  async remove(ctx: Ctx): Promise<BackupConfigDto> {
    const before = await resolveBackupToken();
    await Promise.all([
      TelegramBotConfig.deleteOne({ key: 'backup' }),
      BackupSettings.deleteOne({ key: 'backup' }),
      BackupRecipient.deleteMany({}),
      BackupLinkToken.deleteMany({}),
    ]);
    await backupTelegramManager.reload();
    await auditService.log({
      userId: ctx.actor.id,
      action: 'telegram.backup_config.delete',
      entity: ENTITY,
      entityId: 'backup',
      before: { enabled: before.enabled, tokenLast4: before.tokenLast4 },
      ip: ctx.ip,
    });
    return getBackupConfigDto();
  },

  async issueLink(
    ctx: Ctx,
  ): Promise<{ code: string; url: string; expiresAt: string; botUsername: string }> {
    const r = await resolveBackupToken();
    const username = r.botUsername ?? backupTelegramManager.botUsername;
    if (!r.configured || !username) throw AppError.conflict('Avval zaxira botini sozlang');
    const { token, expiresAt } = await issueBackupLinkToken(ctx.actor.id);
    return {
      code: token,
      url: `https://t.me/${username}?start=${token}`,
      expiresAt: expiresAt.toISOString(),
      botUsername: username,
    };
  },

  async removeRecipient(ctx: Ctx, userId: string): Promise<void> {
    const rec = await BackupRecipient.findOneAndDelete({ userId });
    if (!rec) throw AppError.notFound('Ulangan superadmin topilmadi');
    await auditService.log({
      userId: ctx.actor.id,
      action: 'telegram.backup_recipient.unlink',
      entity: 'backup_recipient',
      entityId: userId,
      after: { self: userId === ctx.actor.id },
      ip: ctx.ip,
    });
  },

  async deliveries(): Promise<DeliveryDto[]> {
    const rows = await BackupDelivery.find({}).sort({ startedAt: -1 }).limit(20);
    return rows.map(toDeliveryDto);
  },

  /** "Hozir yuborish": oxirgi so'rovdan 10 daqiqa o'tmasa 429. Fonda ishlaydi; qaytgan id bo'yicha tarixdan kuzatiladi */
  async sendNow(ctx: Ctx): Promise<{ deliveryId: string; done: Promise<unknown> }> {
    const now = clock.now();
    await BackupSettings.updateOne(
      { key: 'backup' },
      { $setOnInsert: { key: 'backup' } },
      { upsert: true },
    );
    const claimed = await BackupSettings.findOneAndUpdate(
      {
        key: 'backup',
        $or: [
          { lastManualAt: null },
          { lastManualAt: { $lt: new Date(now.getTime() - MANUAL_COOLDOWN_MS) } },
        ],
      },
      { $set: { lastManualAt: now } },
    );
    if (!claimed) throw AppError.rateLimited('Hozir yuborish 10 daqiqada bir marta mumkin');
    const res = await startBackupDelivery({ kind: 'manual', triggeredBy: ctx.actor.id });
    if (!res.started) {
      // Boshlanmadi: cheklov sarflanmasin
      await BackupSettings.updateOne(
        { key: 'backup' },
        { $set: { lastManualAt: claimed.lastManualAt } },
      );
      throw AppError.conflict(SKIP_MESSAGES[res.reason]);
    }
    await auditService.log({
      userId: ctx.actor.id,
      action: 'telegram.backup.send_now',
      entity: 'backup_delivery',
      entityId: res.deliveryId,
      ip: ctx.ip,
    });
    return { deliveryId: res.deliveryId, done: res.done };
  },
};
