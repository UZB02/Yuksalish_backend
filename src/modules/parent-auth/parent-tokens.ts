import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env';

export const PARENT_AUDIENCE = 'parent';

export interface ParentAccessPayload extends jwt.JwtPayload {
  tv: number;
}

/**
 * Ota-ona access tokeni boshqa kalit bilan imzolanadi: HMAC-SHA256(JWT_ACCESS_SECRET, 'parent-access-v1').
 * Env o'zgarmaydi. Admin `authenticate` bu tokenni IMZO bo'yicha rad etadi, `authenticateParent` esa
 * admin tokenini rad etadi (docs/OTA_ONA_REJA.md, 7-bo'lim). `aud: 'parent'` qo'shimcha qatlam.
 */
const parentKey = crypto
  .createHmac('sha256', env.JWT_ACCESS_SECRET)
  .update('parent-access-v1')
  .digest();

export function signParentAccessToken(parent: { id: string; tokenVersion: number }): string {
  return jwt.sign({ tv: parent.tokenVersion }, parentKey, {
    subject: parent.id,
    audience: PARENT_AUDIENCE,
    algorithm: 'HS256',
    expiresIn: Math.round(env.ACCESS_TOKEN_TTL_MINUTES * 60),
  });
}

export function verifyParentAccessToken(token: string): ParentAccessPayload {
  return jwt.verify(token, parentKey, {
    algorithms: ['HS256'],
    audience: PARENT_AUDIENCE,
  }) as ParentAccessPayload;
}
