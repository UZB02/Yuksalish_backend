import { AppError } from '../../core/errors';
import { ClassModel } from '../../models/Class';
import { Contract } from '../../models/Contract';
import { FiscalReceipt } from '../../models/FiscalReceipt';
import { LedgerEntry } from '../../models/LedgerEntry';
import { School } from '../../models/School';
import { Student } from '../../models/Student';
import { User } from '../../models/User';
import { isId } from '../../utils/helpers';
import { fmtDateTime } from '../reports/reports.labels';
import { METHOD_LABEL, renderReceiptPdf, type ReceiptModel } from './receipt.pdf';

export const receiptService = {
  /**
   * Kvitansiya PDF: faqat shu maktabning payment/refund yozuvlari (receiptNo bor); boshqasi 404.
   * `parent` (ota-ona kabineti): yozuv shu o'quvchiniki va storno qilinmagan bo'lishi shart;
   * kassir ismi va ichki izoh PDF ga chiqmaydi. Admin chiqishi (opts yo'q) O'ZGARMAGAN.
   */
  async pdf(
    schoolId: string,
    entryId: string,
    opts: { parent?: { studentId: string } } = {},
  ): Promise<{ buf: Buffer; filename: string }> {
    if (!isId(entryId)) throw AppError.notFound('Kvitansiya topilmadi');
    const forParent = opts.parent;
    const e = await LedgerEntry.findOne({
      _id: entryId,
      schoolId,
      type: { $in: ['payment', 'refund'] },
      receiptNo: { $ne: null },
      ...(forParent ? { studentId: forParent.studentId, reversedById: null } : {}),
    });
    if (!e || !e.receiptNo) throw AppError.notFound('Kvitansiya topilmadi');

    const [school, student, contract, cashier, fiscal, reversal] = await Promise.all([
      School.findById(schoolId).select('name'),
      Student.findOne({ _id: e.studentId, schoolId }).select('fullName classId'),
      e.contractId ? Contract.findOne({ _id: e.contractId, schoolId }).select('number') : null,
      e.createdBy && !forParent ? User.findById(e.createdBy).select('fullName') : null,
      e.type === 'payment' ? FiscalReceipt.findOne({ schoolId, ledgerEntryId: e._id }) : null,
      e.reversedById ? LedgerEntry.findOne({ _id: e.reversedById, schoolId }) : null,
    ]);
    const cls = student
      ? await ClassModel.findOne({ _id: student.classId, schoolId }).select('name')
      : null;

    const model: ReceiptModel = {
      kind: e.type as 'payment' | 'refund',
      schoolName: school?.name ?? '',
      receiptNo: e.receiptNo,
      when: fmtDateTime(e.createdAt.toISOString()),
      studentName: student?.fullName ?? '—',
      className: cls?.name ?? null,
      contractNo: contract?.number ?? null,
      amount: Math.abs(e.amount),
      methodLabel: METHOD_LABEL[e.method ?? ''] ?? e.method ?? '—',
      cashierName: cashier?.fullName ?? null,
      // Qaytarishdagi izoh ichki sabab: kvitansiyada chop etilmaydi
      note: e.type === 'payment' && !forParent ? e.note : null,
      reversedAt: reversal ? fmtDateTime(reversal.createdAt.toISOString()) : null,
      fiscal: fiscal
        ? {
            ikpu: fiscal.items[0]?.ikpu ?? '',
            packageCode: fiscal.items[0]?.packageCode ?? '',
            vatPercent: fiscal.items[0]?.vatPercent ?? 0,
            vat: fiscal.vat,
            tin: fiscal.tin,
          }
        : null,
    };
    return { buf: await renderReceiptPdf(model), filename: `receipt-${e.receiptNo}.pdf` };
  },
};
