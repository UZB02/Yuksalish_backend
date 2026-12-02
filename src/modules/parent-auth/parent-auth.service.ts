import { Types } from 'mongoose';
import { env } from '../../config/env';
import type { ReqMeta } from '../../core/context';
import { AppError } from '../../core/errors';
import { Parent, type ParentDoc } from '../../models/Parent';
import { ParentLink } from '../../models/ParentLink';
import { isDuplicateKeyError } from '../../utils/helpers';
import { comparePassword, dummyCompare, hashPassword } from '../../utils/password';
import { auditService } from '../audit/audit.service';
import { consumeInvite, invalidInviteError, peekInvite, releaseInvite } from '../parents/invites';
import { applyInviteLink, precheckInviteLink } from '../parents/links';
import { redeemLoginToken } from './parent-login-token.service';
import { toParentSelfDto } from './parent.dto';
import { parentRefreshService } from './parent-refresh.service';
import { signParentAccessToken } from './parent-tokens';

const INVALID_CREDENTIALS = "Telefon yoki parol noto'g'ri";

const lockedError = (until: Date) => {
  const mins = Math.ceil((until.getTime() - Date.now()) / 60_000);
  return AppError.rateLimited(
    `Juda ko'p xato urinish. ${mins} daqiqadan so'ng qayta urinib ko'ring`,
  );
};

const session = async (parent: ParentDoc, meta: ReqMeta) => ({
  accessToken: signParentAccessToken({ id: parent.id, tokenVersion: parent.tokenVersion }),
  refreshToken: await parentRefreshService.issue(parent.id, meta),
  parent: toParentSelfDto(parent),
});

export const parentAuthService = {
  /**
   * Taklif kodi bilan faollashtirish. MUHIM: kod telefon egaligini TASDIQLAMAYDI, shuning uchun
   * `parentPhone` bo'yicha avtomatik bog'lash yo'q (P4, Telegram contact bilan). Faqat kodga tegishli
   * o'quvchi bog'lanadi.
   */
  async activate(
    input: {
      phone: string;
      code: string;
      password: string;
      fullName: string;
      relation: 'father' | 'mother' | 'guardian' | 'other';
    },
    meta: ReqMeta,
  ) {
    // 1) Kod, maktab, o'quvchi, sozlama: hammasi bir xil xato (kod mavjudligi oshkor bo'lmaydi)
    const ctx = await peekInvite(input.code);

    // 2) Telefon allaqachon ro'yxatda (faqat YAROQLI kod bilan keladigan odamga aytiladi)
    const existing = await Parent.findOne({ phone: input.phone }).select('+passwordHash');
    if (existing?.passwordHash) {
      throw AppError.conflict(
        "Bu raqam allaqachon ro'yxatdan o'tgan. Kirib, \"Farzand qo'shish\" dan foydalaning",
      );
    }
    // Admin yaratgan (parolsiz) hisob: faqat shu raqam SHU o'quvchiga admin tomonidan bog'langan bo'lsa
    // faollashtiriladi. Aks holda begona kod bilan boshqa raqam hisobini egallab bo'lmasin
    if (existing) {
      const linked = await ParentLink.exists({
        parentId: existing._id,
        studentId: ctx.student._id,
        status: 'active',
      });
      if (!linked) {
        throw AppError.conflict("Bu raqam ro'yxatda bor. Maktab ma'muriyatiga murojaat qiling");
      }
      if (!existing.isActive) throw AppError.forbidden('Hisobingiz faol emas');
    }

    const parentId = existing?._id ?? new Types.ObjectId();
    const preLink = await precheckInviteLink(parentId, ctx.student._id, {
      allowActive: !!existing,
    });

    // 3) Atomik iste'mol: parallel ikki so'rovdan faqat bittasi o'tadi
    if (!(await consumeInvite(ctx.invite._id, parentId))) throw invalidInviteError();

    const now = new Date();
    const passwordHash = await hashPassword(input.password);
    let parent: ParentDoc | null;
    let created = false;
    try {
      if (existing) {
        parent = await Parent.findOneAndUpdate(
          { _id: existing._id, passwordHash: { $exists: false } },
          {
            passwordHash,
            activatedAt: now,
            termsAcceptedAt: now,
            lastLoginAt: now,
            failedLoginCount: 0,
            lockUntil: null,
          },
          { returnDocument: 'after' },
        );
        if (!parent) throw AppError.conflict("Bu raqam allaqachon ro'yxatdan o'tgan");
      } else {
        parent = await Parent.create({
          _id: parentId,
          phone: input.phone,
          fullName: input.fullName,
          passwordHash,
          activatedAt: now,
          termsAcceptedAt: now,
          lastLoginAt: now,
        });
        created = true;
      }
      await applyInviteLink({
        parentId,
        ctx,
        relation: input.relation,
        existing: preLink,
        ip: meta.ip,
      });
    } catch (e) {
      // Tranzaksiya yo'q: kodni qaytaramiz, yangi yaratilgan hisobni olib tashlaymiz
      await releaseInvite(ctx.invite._id);
      if (created) await Parent.deleteOne({ _id: parentId });
      if (isDuplicateKeyError(e)) {
        throw AppError.conflict("Bu raqam allaqachon ro'yxatdan o'tgan");
      }
      throw e;
    }

    await auditService.log({
      actorType: 'parent',
      actorId: parent.id,
      action: 'parent.activate',
      entity: 'parent',
      entityId: parent.id,
      ip: meta.ip,
    });
    return session(parent, meta);
  },

  async login(input: { phone: string; password: string }, meta: ReqMeta) {
    const parent = await Parent.findOne({ phone: input.phone }).select('+passwordHash');
    // Parolsiz (hali faollashtirilmagan) hisob ham "topilmadi" kabi
    if (!parent?.passwordHash) {
      await dummyCompare(input.password);
      throw AppError.unauthorized(INVALID_CREDENTIALS);
    }
    if (parent.lockUntil && parent.lockUntil.getTime() > Date.now()) {
      throw lockedError(parent.lockUntil);
    }
    if (!(await comparePassword(input.password, parent.passwordHash))) {
      await this.registerFailure(parent.id, meta);
      throw AppError.unauthorized(INVALID_CREDENTIALS);
    }
    if (!parent.isActive) {
      throw AppError.forbidden("Hisobingiz faol emas. Maktab ma'muriyatiga murojaat qiling");
    }

    parent.failedLoginCount = 0;
    parent.lockUntil = null;
    parent.lastLoginAt = new Date();
    await parent.save();

    await auditService.log({
      actorType: 'parent',
      actorId: parent.id,
      action: 'parent.login',
      entity: 'parent',
      entityId: parent.id,
      ip: meta.ip,
    });
    return session(parent, meta);
  },

  /**
   * Telegram `/kirish` havolasi: bir martalik token -> odatiy access + refresh (cookie). Parolsiz ota-ona ham kiradi.
   * Token faqat Telegram-tasdiqlangan ota-onaga beriladi (parent-login-token.service.ts).
   */
  async tokenLogin(rawToken: string, meta: ReqMeta) {
    const parent = await redeemLoginToken(rawToken);
    const now = new Date();
    parent.lastLoginAt = now;
    if (!parent.activatedAt) parent.activatedAt = now;
    await parent.save();
    await auditService.log({
      actorType: 'parent',
      actorId: parent.id,
      action: 'parent.login',
      entity: 'parent',
      entityId: parent.id,
      after: { method: 'telegram_token' },
      ip: meta.ip,
    });
    return session(parent, meta);
  },

  /** Xato urinishni hisoblaydi; limitga yetsa bloklaydi (admin namunasi) */
  async registerFailure(parentId: string, meta: ReqMeta) {
    const parent = await Parent.findByIdAndUpdate(
      parentId,
      { $inc: { failedLoginCount: 1 } },
      { returnDocument: 'after' },
    );
    if (!parent) return;
    if (parent.failedLoginCount >= env.LOGIN_MAX_ATTEMPTS) {
      parent.failedLoginCount = 0;
      parent.lockUntil = new Date(Date.now() + env.LOGIN_LOCK_MINUTES * 60_000);
      await parent.save();
      await auditService.log({
        actorType: 'parent',
        actorId: parentId,
        action: 'parent.locked',
        entity: 'parent',
        entityId: parentId,
        ip: meta.ip,
      });
    }
  },

  async refresh(rawToken: string | undefined, meta: ReqMeta) {
    if (!rawToken) throw AppError.unauthorized('Sessiya topilmadi');
    const { parentId, refreshToken } = await parentRefreshService.rotate(rawToken, meta);
    const parent = await Parent.findById(parentId);
    if (!parent || !parent.isActive) {
      await parentRefreshService.revokeAll(parentId);
      throw AppError.unauthorized('Hisob nofaol');
    }
    return {
      accessToken: signParentAccessToken({ id: parent.id, tokenVersion: parent.tokenVersion }),
      refreshToken,
      parent: toParentSelfDto(parent),
    };
  },

  async logout(rawToken: string | undefined) {
    if (rawToken) await parentRefreshService.revokeByRaw(rawToken);
  },

  /**
   * Parolni o'zgartirish: tokenVersion oshadi (eski access tokenlar yaroqsiz), joriy qurilmadan boshqa
   * barcha sessiyalar bekor, yangi access token beriladi. Noto'g'ri joriy parol login xatolari hisobiga yoziladi.
   */
  async changePassword(
    parentId: string,
    input: { currentPassword: string; newPassword: string },
    currentRefreshRaw: string | undefined,
    meta: ReqMeta,
  ) {
    const parent = await Parent.findById(parentId).select('+passwordHash');
    if (!parent?.passwordHash) throw AppError.unauthorized();
    if (parent.lockUntil && parent.lockUntil.getTime() > Date.now()) {
      throw lockedError(parent.lockUntil);
    }
    if (!(await comparePassword(input.currentPassword, parent.passwordHash))) {
      await this.registerFailure(parentId, meta);
      throw AppError.validation("Joriy parol noto'g'ri", [
        { path: 'currentPassword', message: "Joriy parol noto'g'ri" },
      ]);
    }
    if (input.currentPassword === input.newPassword) {
      throw AppError.validation('Yangi parol joriy paroldan farq qilishi kerak', [
        { path: 'newPassword', message: 'Yangi parol joriy parol bilan bir xil' },
      ]);
    }
    parent.passwordHash = await hashPassword(input.newPassword);
    parent.tokenVersion += 1;
    parent.failedLoginCount = 0;
    await parent.save();
    await parentRefreshService.revokeAll(parent.id, currentRefreshRaw);

    await auditService.log({
      actorType: 'parent',
      actorId: parent.id,
      action: 'parent.password_change',
      entity: 'parent',
      entityId: parent.id,
      ip: meta.ip,
    });
    return {
      accessToken: signParentAccessToken({ id: parent.id, tokenVersion: parent.tokenVersion }),
    };
  },
};
