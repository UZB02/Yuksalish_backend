import { Types } from 'mongoose';
import { env } from '../../config/env';
import type { ReqMeta } from '../../core/context';
import { AppError } from '../../core/errors';
import { ParentRefreshToken } from '../../models/ParentRefreshToken';
import { auditService } from '../audit/audit.service';
import { generateRefreshToken, hashToken } from '../auth/tokens';

// Parallel so'rovlar (bir nechta tab) tasodifan sessiyani o'chirib yubormasligi uchun
const REUSE_GRACE_MS = 10_000;

/** Admin refresh-token.service namunasi; alohida kolleksiya (ParentRefreshToken) */
export const parentRefreshService = {
  async issue(parentId: string, meta: ReqMeta): Promise<string> {
    const raw = generateRefreshToken();
    await ParentRefreshToken.create({
      parentId: new Types.ObjectId(parentId),
      tokenHash: hashToken(raw),
      expiresAt: new Date(Date.now() + env.PARENT_REFRESH_TOKEN_TTL_DAYS * 86_400_000),
      ip: meta.ip,
      userAgent: meta.userAgent?.slice(0, 300),
    });
    return raw;
  },

  /** Rotatsiya. Eski token qayta ishlatilsa (grace dan keyin) barcha sessiyalar bekor qilinadi */
  async rotate(raw: string, meta: ReqMeta): Promise<{ parentId: string; refreshToken: string }> {
    const invalid = () => AppError.unauthorized('Sessiya yaroqsiz. Qaytadan kiring');
    const doc = await ParentRefreshToken.findOne({ tokenHash: hashToken(raw) });
    if (!doc) throw invalid();

    if (doc.rotatedAt) {
      if (Date.now() - doc.rotatedAt.getTime() > REUSE_GRACE_MS) {
        await this.revokeAll(String(doc.parentId));
        await auditService.log({
          actorType: 'parent',
          actorId: String(doc.parentId),
          action: 'parent.refresh_reuse',
          entity: 'parent',
          entityId: String(doc.parentId),
          ip: meta.ip,
        });
      }
      throw invalid();
    }
    if (doc.revokedAt || doc.expiresAt.getTime() <= Date.now()) throw invalid();

    const now = new Date();
    const claimed = await ParentRefreshToken.findOneAndUpdate(
      { _id: doc._id, revokedAt: null, rotatedAt: null },
      { revokedAt: now, rotatedAt: now },
    );
    if (!claimed) throw invalid();

    const parentId = String(doc.parentId);
    return { parentId, refreshToken: await this.issue(parentId, meta) };
  },

  async revokeByRaw(raw: string): Promise<void> {
    await ParentRefreshToken.updateOne(
      { tokenHash: hashToken(raw), revokedAt: null },
      { revokedAt: new Date() },
    );
  },

  async revokeAll(parentId: string, exceptRaw?: string): Promise<void> {
    const filter: Record<string, unknown> = { parentId, revokedAt: null };
    if (exceptRaw) filter.tokenHash = { $ne: hashToken(exceptRaw) };
    await ParentRefreshToken.updateMany(filter, { revokedAt: new Date() });
  },
};
