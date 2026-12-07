import type { Types } from 'mongoose';
import { LedgerEntry, type LedgerMethod, type LedgerType } from '../../models/LedgerEntry';

/** Kassa sanasi: businessDate, yo'q bo'lsa createdAt ning Toshkent sanasi */
export const CASH_DATE = {
  $ifNull: [
    '$businessDate',
    { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Tashkent' } },
  ],
};

export interface GroupA {
  _id: { type: LedgerType; period: string | null; cm: string; method: LedgerMethod | null };
  s: number;
}
export interface GroupB {
  _id: { orig: LedgerType; method: LedgerMethod | null; cm: string };
  s: number;
}

/**
 * Oylik jurnal guruhlari (faqat o'qish). Overview va oylik hisobot SHU funksiyadan foydalanadi.
 * A: tur x oy (period) x kassa oyi x usul; period=null reversal (to'lov/qaytarish stornosi) A da YO'Q.
 * B: period=null reversal: asl yozuv turi va usuli bo'yicha (boshlang'ich qoldiq stornosi kassaga kirmaydi).
 */
export async function loadLedgerGroups(
  schId: Types.ObjectId,
): Promise<{ a: GroupA[]; b: GroupB[] }> {
  const groupA = LedgerEntry.aggregate<GroupA>([
    {
      $match: {
        schoolId: schId,
        type: { $ne: 'opening_balance' },
        $nor: [{ type: 'reversal', period: null }],
      },
    },
    { $addFields: { cd: CASH_DATE } },
    {
      $group: {
        _id: {
          type: '$type',
          period: '$period',
          cm: { $substrBytes: ['$cd', 0, 7] },
          method: '$method',
        },
        s: { $sum: '$amount' },
      },
    },
  ]);
  const groupB = LedgerEntry.aggregate<GroupB>([
    { $match: { schoolId: schId, type: 'reversal', period: null } },
    {
      $lookup: {
        from: LedgerEntry.collection.name,
        localField: 'reversesId',
        foreignField: '_id',
        as: 'orig',
      },
    },
    { $unwind: '$orig' },
    { $match: { 'orig.type': { $in: ['payment', 'refund'] } } },
    { $addFields: { cd: CASH_DATE } },
    {
      $group: {
        _id: {
          orig: '$orig.type',
          method: '$orig.method',
          cm: { $substrBytes: ['$cd', 0, 7] },
        },
        s: { $sum: '$amount' },
      },
    },
  ]);
  const [a, b] = await Promise.all([groupA, groupB]);
  return { a, b };
}

/**
 * Period'li reversal'lar (charge/discount/adjustment stornosi) asl yozuv turi bo'yicha, oy (period) kesimida.
 * Ixtiyoriy studentId kesimi (sinflar hisoboti uchun).
 */
export async function loadPeriodReversals(
  schId: Types.ObjectId,
  byStudent = false,
): Promise<{ _id: { orig: LedgerType; period: string; studentId?: Types.ObjectId }; s: number }[]> {
  return LedgerEntry.aggregate([
    { $match: { schoolId: schId, type: 'reversal', period: { $ne: null } } },
    {
      $lookup: {
        from: LedgerEntry.collection.name,
        localField: 'reversesId',
        foreignField: '_id',
        as: 'orig',
      },
    },
    { $unwind: '$orig' },
    {
      $group: {
        _id: {
          orig: '$orig.type',
          period: '$period',
          ...(byStudent ? { studentId: '$studentId' } : {}),
        },
        s: { $sum: '$amount' },
      },
    },
  ]);
}
