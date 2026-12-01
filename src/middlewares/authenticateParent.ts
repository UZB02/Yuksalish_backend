import jwt from 'jsonwebtoken';
import { asyncHandler } from '../core/asyncHandler';
import { AppError } from '../core/errors';
import { Parent } from '../models/Parent';
import { verifyParentAccessToken } from '../modules/parent-auth/parent-tokens';
import { isId } from '../utils/helpers';

/**
 * Ota-ona autentifikatsiyasi. Har so'rovda Parent DB dan o'qiladi: `isActive` va `tokenVersion`
 * (parol o'zgarishi, bloklash) darhol ta'sir qiladi. `req.user` HECH QACHON o'rnatilmaydi.
 */
export const authenticateParent = asyncHandler(async (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) throw AppError.unauthorized();

  let sub: string | undefined;
  let tv: number;
  try {
    const payload = verifyParentAccessToken(header.slice(7));
    sub = payload.sub;
    tv = payload.tv;
  } catch (e) {
    const expired = e instanceof jwt.TokenExpiredError;
    throw AppError.unauthorized(expired ? 'Token muddati tugagan' : 'Token yaroqsiz');
  }
  if (!isId(sub)) throw AppError.unauthorized('Token yaroqsiz');

  const parent = await Parent.findById(sub);
  if (!parent || !parent.isActive) throw AppError.unauthorized('Hisob topilmadi yoki nofaol');
  if (tv !== parent.tokenVersion) throw AppError.unauthorized("Parol o'zgargan, qayta kiring");

  req.parent = {
    id: parent.id,
    phone: parent.phone,
    fullName: parent.fullName,
    locale: parent.locale,
  };
  next();
});
