import { Types } from 'mongoose';
import { AppError } from '../../core/errors';
import { buildMeta, skipOf } from '../../core/pagination';
import { ClassModel as Class } from '../../models/Class';
import { Contract } from '../../models/Contract';
import { ContractAmendment } from '../../models/ContractAmendment';
import { Discount } from '../../models/Discount';
import { LedgerEntry } from '../../models/LedgerEntry';
import { Student } from '../../models/Student';
import { StudentBalance } from '../../models/StudentBalance';
import { User } from '../../models/User';
import { escapeRegex, isId } from '../../utils/helpers';
import { baseFor } from './charges.compute';
import { toLedgerDto } from './finance.dto';
import { currentPeriod } from './finance.period';

async function assertStudent(schoolId: string, studentId: string) {
  if (!isId(studentId)) throw AppError.notFound("O'quvchi topilmadi");
  if (!(await Student.exists({ _id: studentId, schoolId })))
    throw AppError.notFound("O'quvchi topilmadi");
}

export const financeReadService = {
  /** Qoldiq: musbat = qarz, manfiy = avans. Jurnal bo'lmasa 0 */
  async balance(schoolId: string, studentId: string) {
    await assertStudent(schoolId, studentId);
    const [b, opening] = await Promise.all([
      StudentBalance.findOne({ schoolId, studentId }),
      // F3.6: faol boshlang'ich qoldiq (o'quvchiga ko'pi bilan bitta)
      LedgerEntry.findOne({ schoolId, studentId, type: 'opening_balance', reversedById: null }),
    ]);
    return {
      studentId,
      balance: b?.balance ?? 0,
      lastEntryId: b?.lastEntryId ? String(b.lastEntryId) : null,
      updatedAt: b?.updatedAt ?? null,
      activeOpening: opening ? toLedgerDto(opening) : null,
    };
  },

  /**
   * Jurnal (yangi -> eski). Har yozuvga `balanceAfter` (shu yozuvdan keyingi qoldiq; tartib createdAt,_id) va
   * `createdByName`. balanceAfter jurnal yig'indisidan: eng yangi yozuv = jami yig'indi, har keyingisi
   * oldingisidan o'z summasini ayiradi; sahifa boshi uchun undan yangi yozuvlar (skip ta) yig'indisi ayiriladi.
   */
  async ledger(schoolId: string, studentId: string, q: { page: number; limit: number }) {
    await assertStudent(schoolId, studentId);
    const filter = { schoolId, studentId };
    const match = {
      schoolId: new Types.ObjectId(schoolId),
      studentId: new Types.ObjectId(studentId),
    };
    const skip = skipOf(q.page, q.limit);
    const sum = [{ $group: { _id: null, s: { $sum: '$amount' } } }];
    const [items, total, all, newer] = await Promise.all([
      LedgerEntry.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(q.limit),
      LedgerEntry.countDocuments(filter),
      LedgerEntry.aggregate<{ s: number }>([{ $match: match }, ...sum]),
      skip > 0
        ? LedgerEntry.aggregate<{ s: number }>([
            { $match: match },
            { $sort: { createdAt: -1, _id: -1 } },
            { $limit: skip },
            ...sum,
          ])
        : Promise.resolve([] as { s: number }[]),
    ]);
    let running = (all[0]?.s ?? 0) - (newer[0]?.s ?? 0);
    const userIds = [...new Set(items.map((e) => (e.createdBy ? String(e.createdBy) : '')))].filter(
      Boolean,
    );
    const users = userIds.length
      ? await User.find({ _id: { $in: userIds } })
          .select('fullName')
          .lean()
      : [];
    const nameOf = new Map(users.map((u) => [String(u._id), u.fullName]));
    const rows = items.map((entry) => {
      const balanceAfter = running;
      running -= entry.amount;
      return {
        entry,
        balanceAfter,
        createdByName: entry.createdBy ? (nameOf.get(String(entry.createdBy)) ?? null) : null,
      };
    });
    return { items: rows, meta: buildMeta(q.page, q.limit, total) };
  },

  /**
   * Kassa qidiruvi: faol o'quvchilar, ism/familiya yoki sinf nomi bo'yicha (regex escape). N+1 yo'q:
   * Student, Class, StudentBalance, Contract, ContractAmendment, Discount — har biri bitta $in so'rov.
   */
  async searchStudents(schoolId: string, q: { q: string; limit: number }) {
    const re = new RegExp(escapeRegex(q.q.trim()), 'i');
    const classes = await Class.find({ schoolId, name: re }).select('_id').limit(100).lean();
    const students = await Student.find({
      schoolId,
      status: 'active',
      $or: [
        { fullName: re },
        ...(classes.length ? [{ classId: { $in: classes.map((c) => c._id) } }] : []),
      ],
    })
      .sort({ fullName: 1, _id: 1 })
      .limit(q.limit)
      .select('fullName classId')
      .lean();
    if (students.length === 0) return [];
    const ids = students.map((s) => s._id);
    const [classDocs, balances, contracts] = await Promise.all([
      Class.find({ schoolId, _id: { $in: students.map((s) => s.classId) } })
        .select('name')
        .lean(),
      StudentBalance.find({ schoolId, studentId: { $in: ids } })
        .select('studentId balance')
        .lean(),
      Contract.find({ schoolId, studentId: { $in: ids }, status: 'active' })
        .sort({ startDate: -1 })
        .lean(),
    ]);
    const classOf = new Map(classDocs.map((c) => [String(c._id), c.name]));
    const balOf = new Map(balances.map((b) => [String(b.studentId), b.balance]));
    const contractOf = new Map<string, (typeof contracts)[number]>();
    for (const c of contracts)
      if (!contractOf.has(String(c.studentId))) contractOf.set(String(c.studentId), c);
    const cids = [...contractOf.values()].map((c) => c._id);
    const [amendments, discounts] = cids.length
      ? await Promise.all([
          ContractAmendment.find({ schoolId, contractId: { $in: cids } }).lean(),
          Discount.find({ schoolId, contractId: { $in: cids }, status: 'active' }).lean(),
        ])
      : [[], []];
    const period = currentPeriod();
    return students.map((s) => {
      const c = contractOf.get(String(s._id));
      let activeContract: {
        id: string;
        number: string;
        monthlyAmount: number;
        discountPercent: number;
      } | null = null;
      if (c) {
        const am = amendments.filter((a) => String(a.contractId) === String(c._id));
        const bp = discounts
          .filter((d) => String(d.contractId) === String(c._id) && d.periods.includes(period))
          .reduce((t, d) => t + Math.round(d.percent * 100), 0);
        activeContract = {
          id: String(c._id),
          number: c.number,
          monthlyAmount: baseFor(c, am, period),
          discountPercent: Math.min(bp, 10000) / 100,
        };
      }
      return {
        studentId: String(s._id),
        fullName: s.fullName,
        className: classOf.get(String(s.classId)) ?? '',
        balance: balOf.get(String(s._id)) ?? 0,
        activeContract,
      };
    });
  },
};
