import { Types } from 'mongoose';
import type { Ctx } from '../../core/context';
import { AppError } from '../../core/errors';
import { Parent } from '../../models/Parent';
import { ParentLink } from '../../models/ParentLink';
import { ParentLoginToken } from '../../models/ParentLoginToken';
import { ParentRefreshToken } from '../../models/ParentRefreshToken';
import { User } from '../../models/User';
import { isDuplicateKeyError, isId } from '../../utils/helpers';
import { maskPhoneValue } from '../../utils/phone';
import { auditService } from '../audit/audit.service';
import { authService } from '../auth/auth.service';
import { escapeHtml } from '../telegram/telegram.format';
import { notifySchoolAdmins } from '../telegram/telegram.parent-admin-notify';
import { parentTelegramManager } from '../telegram/telegram.parent-manager';
import { cancelParentPending } from '../telegram/telegram.parent-outbox';

const notFound = () => AppError.notFound('Ota-ona topilmadi');
const taken = () =>
  AppError.conflict('Bu raqam boshqa ota-onada bor. Birlashtirish qo‘llab-quvvatlanmaydi', [
    { path: 'phone', message: 'Bu raqam band' },
  ]);

export const parentPhoneService = {
  /**
   * Superadmin ota-ona telefonini almashtiradi (qaror 6). Linklar (farzandlar) qoladi; Telegram tasdig'i,
   * chat, sessiyalar, kirish tokenlari va navbatdagi xabarlar bekor. Yangi raqam egasi Telegram orqali
   * tasdiqlamaguncha bot xabari ketmaydi. `Student.parentPhone` o'zgarmaydi (o'quvchi ma'lumoti).
   */
  async change(ctx: Ctx, parentId: string, input: { phone: string; currentPassword: string }) {
    if (!isId(parentId)) throw notFound();
    const actor = await User.findById(ctx.actor.id).select('+passwordHash');
    if (!actor || actor.role !== 'superadmin') throw AppError.forbidden();
    await authService.verifyCurrentPassword(actor, input.currentPassword, ctx.ip);

    const parent = await Parent.findById(parentId).select('phone');
    if (!parent) throw notFound();
    const oldPhone = parent.phone;
    if (oldPhone === input.phone) {
      throw AppError.validation('Yangi raqam joriy raqam bilan bir xil', [
        { path: 'phone', message: 'Yangi raqam joriy raqam bilan bir xil' },
      ]);
    }
    if (await Parent.exists({ phone: input.phone })) throw taken();

    // Atomik: phone almashadi + tasdiq/chat/sessiya bekor (parallel contact bilan to'qnashuv unique indeksda)
    let before;
    try {
      before = await Parent.findOneAndUpdate(
        { _id: parent._id, phone: oldPhone },
        {
          $set: {
            phone: input.phone,
            phoneVerifiedAt: null,
            'telegram.chatId': null,
            'telegram.username': null,
            'telegram.linkedAt': null,
          },
          $inc: { tokenVersion: 1 },
        },
        { returnDocument: 'before' },
      ).select('+telegram.chatId tokenVersion');
    } catch (e) {
      if (isDuplicateKeyError(e)) throw taken();
      throw e;
    }
    if (!before) throw AppError.conflict("Ma'lumot o'zgargan. Qayta urinib ko'ring");

    await ParentRefreshToken.updateMany(
      { parentId: parent._id, revokedAt: null },
      { revokedAt: new Date() },
    );
    await ParentLoginToken.deleteMany({ parentId: parent._id });
    await cancelParentPending(parent._id, 'phone_changed');
    const oldChat = before.telegram?.chatId ?? null;
    if (oldChat !== null) {
      // Chat endi bog'lanmagan: navbatsiz, to'g'ridan-to'g'ri (xato bo'lsa e'tiborsiz)
      void parentTelegramManager
        .getClient()
        ?.sendMessage(
          oldChat,
          'Telefon raqamingiz maktab ma‘muriyati tomonidan o‘zgartirildi, bu chat uzildi.',
        )
        .catch(() => undefined);
    }

    await auditService.log({
      userId: ctx.actor.id,
      action: 'parent.phone_change',
      entity: 'parent',
      entityId: parentId,
      before: { phone: maskPhoneValue(oldPhone) },
      after: { phone: maskPhoneValue(input.phone), chatDisconnected: oldChat !== null },
      ip: ctx.ip,
    });

    // Maktab adminlariga (ota-onaning farzandlari o'qiydigan maktablar) xodim boti orqali
    const schoolIds = (
      await ParentLink.distinct('schoolId', { parentId: new Types.ObjectId(parentId) })
    ).map(String);
    const text = `📞 Ota-ona telefoni o‘zgartirildi: ${escapeHtml(maskPhoneValue(oldPhone))} → ${escapeHtml(maskPhoneValue(input.phone))}. Telegram ulanishi uzildi, yangi raqam egasi botda qayta tasdiqlashi kerak.`;
    const version = (before.tokenVersion ?? 0) + 1;
    for (const sid of schoolIds) {
      await notifySchoolAdmins(sid, {
        kind: 'parent_phone_change',
        dedupeBase: `pphone:${parentId}:${version}`,
        text,
      });
    }
    return { id: parentId, phone: input.phone, phoneVerifiedAt: null };
  },
};
