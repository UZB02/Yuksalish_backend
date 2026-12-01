import crypto from 'crypto';
import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { ParentInvite, type ParentInviteDoc } from '../../models/ParentInvite';
import type { ParentRelation } from '../../models/ParentLink';
import { School } from '../../models/School';
import { Student, type StudentDoc } from '../../models/Student';
import { isDuplicateKeyError } from '../../utils/helpers';
import { settingsService } from '../settings/settings.service';

/** Chalkash belgilarsiz alifbo (I, O, 0, 1 yo'q): 32 ta belgi, 8 uzunlik = 32^8 ~ 1.1e12 */
export const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const INVITE_CODE_LENGTH = 8;
export const INVITE_TTL_DAYS = 30;

const CODE_RE = new RegExp(`^[${INVITE_ALPHABET}]{${INVITE_CODE_LENGTH}}$`);

export function generateInviteCode(): string {
  let out = '';
  for (let i = 0; i < INVITE_CODE_LENGTH; i++) {
    out += INVITE_ALPHABET[crypto.randomInt(INVITE_ALPHABET.length)];
  }
  return out;
}

/** `ABCD-2345` ko'rinishi (chop etish uchun) */
export const formatInviteCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

/** Foydalanuvchi kiritgan kodni (kichik harf, tire, bo'sh joy) kanonik ko'rinishga keltiradi; yaroqsiz bo'lsa null */
export function normalizeInviteCode(raw: string): string | null {
  const c = raw.toUpperCase().replace(/[\s-]/g, '');
  return CODE_RE.test(c) ? c : null;
}

export const hashInviteCode = (canonical: string) =>
  crypto.createHash('sha256').update(canonical).digest('hex');

/** Yaroqsiz / muddati o'tgan / ishlatilgan / bekor qilingan / maktab o'chiq: HAMMASI bir xil xato */
export const invalidInviteError = () =>
  AppError.validation('Taklif kodi yaroqsiz yoki muddati tugagan', [
    { path: 'code', message: 'Taklif kodi yaroqsiz yoki muddati tugagan' },
  ]);

export interface InviteContext {
  invite: ParentInviteDoc;
  student: StudentDoc;
}

/**
 * Kodni tekshiradi (iste'mol QILMAYDI). Maktab/o'quvchi/sozlama holatiga qarab har qanday
 * muvaffaqiyatsizlik bir xil xato beradi: kod mavjudligi oshkor bo'lmaydi.
 */
export async function peekInvite(rawCode: string): Promise<InviteContext> {
  const code = normalizeInviteCode(rawCode);
  if (!code) throw invalidInviteError();
  const invite = await ParentInvite.findOne({
    codeHash: hashInviteCode(code),
    usedAt: null,
    revokedAt: null,
    expiresAt: { $gt: new Date() },
  });
  if (!invite) throw invalidInviteError();

  const [student, school, settings] = await Promise.all([
    Student.findOne({ _id: invite.studentId, schoolId: invite.schoolId, isDeleted: false }),
    School.findById(invite.schoolId).select('isActive deletingAt'),
    settingsService.getEffectiveParents(String(invite.schoolId)),
  ]);
  if (!student || student.status !== 'active') throw invalidInviteError();
  if (!school?.isActive || school.deletingAt) throw invalidInviteError();
  if (!settings.enabled) throw invalidInviteError();
  return { invite, student };
}

/** Atomik iste'mol: parallel ikki so'rovdan faqat bittasi o'tadi. Null = allaqachon olingan */
export async function consumeInvite(
  inviteId: Types.ObjectId,
  usedBy: Types.ObjectId,
): Promise<boolean> {
  const now = new Date();
  const res = await ParentInvite.findOneAndUpdate(
    { _id: inviteId, usedAt: null, revokedAt: null, expiresAt: { $gt: now } },
    { usedAt: now, usedBy },
  );
  return !!res;
}

/** Keyingi qadam muvaffaqiyatsiz bo'lsa kodni qaytaradi (kompensatsiya; tranzaksiya yo'q) */
export async function releaseInvite(inviteId: Types.ObjectId): Promise<void> {
  await ParentInvite.updateOne({ _id: inviteId }, { usedAt: null, usedBy: null });
}

export interface CreatedInvite {
  studentId: string;
  code: string;
  expiresAt: Date;
}

/**
 * Berilgan o'quvchilarga yangi kodlar yaratadi. Har o'quvchining eski ISHLATILMAGAN kodlari bekor qilinadi.
 * Kod faqat shu natijada bir marta qaytadi (bazada faqat xesh).
 */
export async function createInvites(
  schoolId: string,
  studentIds: string[],
  opts: { relation?: ParentRelation | null; createdBy: string },
): Promise<CreatedInvite[]> {
  if (studentIds.length === 0) return [];
  const now = new Date();
  await ParentInvite.updateMany(
    {
      schoolId,
      studentId: { $in: studentIds },
      usedAt: null,
      revokedAt: null,
    },
    { revokedAt: now },
  );
  const expiresAt = new Date(now.getTime() + INVITE_TTL_DAYS * 86_400_000);
  const out: CreatedInvite[] = [];
  for (const studentId of studentIds) {
    for (let attempt = 0; ; attempt++) {
      const code = generateInviteCode();
      try {
        await ParentInvite.create({
          schoolId,
          studentId,
          codeHash: hashInviteCode(code),
          relation: opts.relation ?? null,
          expiresAt,
          createdBy: opts.createdBy,
        });
        out.push({ studentId, code, expiresAt });
        break;
      } catch (e) {
        // codeHash unique to'qnashuvi (deyarli imkonsiz): qayta urinib ko'ramiz
        if (!isDuplicateKeyError(e) || attempt >= 5) throw e;
      }
    }
  }
  return out;
}
