import { AppError } from '../../core/errors';
import { AcademicYear } from '../../models/AcademicYear';
import { ClassModel } from '../../models/Class';
import { Contract } from '../../models/Contract';
import { ContractAmendment } from '../../models/ContractAmendment';
import { Discount } from '../../models/Discount';
import { Parent } from '../../models/Parent';
import { ParentLink } from '../../models/ParentLink';
import { School } from '../../models/School';
import { Student } from '../../models/Student';
import { isId } from '../../utils/helpers';
import { fmtDate } from '../reports/reports.labels';
import { monthName } from '../parent-notify/parent-notify.texts.finance';
import { DISCOUNT_KIND_LABEL, renderContractPdf, type ContractModel } from './contract.pdf';
import { auditFinance } from './finance.audit';
import { getFinanceSettings } from './finance.config';
import type { FinanceCtx } from './finance.runtime';
import { PASSPORT_RE, PINFL_RE, decryptPii, encryptPii, maskedOf } from './pii.crypto';
import { selectPayerLinks } from './payer.links';

const notFound = () => AppError.notFound('Shartnoma topilmadi');

export interface PayerDocInput {
  /** null = o'chirish */
  pinfl?: string | null;
  passport?: string | null;
}

/** Shartnoma + shifrlangan hujjat maydonlari (select:false bo'lgani uchun aniq so'raladi) */
const withDocs = () => '+payerDoc.pinflEnc +payerDoc.passportEnc';

export const contractDocService = {
  /** GET contract DTO uchun: faqat MASKA (`****1234`, `AA*****67`); qiymat/shifr hech qachon chiqmaydi */
  async masked(schoolId: string, contractId: string) {
    const c = await Contract.findOne({ _id: contractId, schoolId }).select(withDocs()).lean();
    return {
      pinfl: maskedOf(c?.payerDoc?.pinflEnc, 'pinfl'),
      passport: maskedOf(c?.payerDoc?.passportEnc, 'passport'),
    };
  },

  /**
   * PATCH /finance/contracts/:id/payer-doc (finance.manage). Faqat `contractFields` da yoqilgan maydon yoziladi
   * (o'chiq maydon -> 400; null bilan tozalash har doim mumkin). Audit qiymatsiz: faqat qaysi maydon o'zgargani.
   */
  async setPayerDoc(ctx: FinanceCtx, contractId: string, input: PayerDocInput) {
    if (!isId(contractId)) throw notFound();
    const contract = await Contract.findOne({ _id: contractId, schoolId: ctx.schoolId }).select(
      'status',
    );
    if (!contract) throw notFound();
    if (contract.status === 'cancelled')
      throw AppError.conflict('Bekor qilingan shartnomaga hujjat kiritib bo‘lmaydi');
    const fields = (await getFinanceSettings(ctx.schoolId)).contractFields;
    const $set: Record<string, string | null> = {};
    const changed: Record<string, 'set' | 'cleared'> = {};
    const fieldErrors: { path: string; message: string }[] = [];
    if (input.pinfl !== undefined) {
      if (input.pinfl !== null && !fields.pinfl)
        fieldErrors.push({ path: 'pinfl', message: 'PINFL maydoni maktab sozlamasida yoqilmagan' });
      else if (input.pinfl !== null && !PINFL_RE.test(input.pinfl))
        fieldErrors.push({ path: 'pinfl', message: 'PINFL aynan 14 raqam bo‘lishi kerak' });
      else {
        $set['payerDoc.pinflEnc'] = input.pinfl === null ? null : encryptPii(input.pinfl);
        changed.pinfl = input.pinfl === null ? 'cleared' : 'set';
      }
    }
    if (input.passport !== undefined) {
      if (input.passport !== null && !fields.passport)
        fieldErrors.push({
          path: 'passport',
          message: 'Pasport maydoni maktab sozlamasida yoqilmagan',
        });
      else if (input.passport !== null && !PASSPORT_RE.test(input.passport))
        fieldErrors.push({
          path: 'passport',
          message: 'Pasport 2 ta lotin harfi va 7 raqam bo‘lishi kerak (AA1234567)',
        });
      else {
        $set['payerDoc.passportEnc'] = input.passport === null ? null : encryptPii(input.passport);
        changed.passport = input.passport === null ? 'cleared' : 'set';
      }
    }
    if (fieldErrors.length) throw AppError.validation("Hujjat ma'lumoti noto'g'ri", fieldErrors);
    if (!Object.keys($set).length) throw AppError.validation("Hech narsa o'zgartirilmadi");
    await Contract.updateOne({ _id: contractId, schoolId: ctx.schoolId }, { $set });
    await auditFinance(ctx, 'finance.contract.payerdoc', 'Contract', contractId, null, { changed });
    return contractDocService.masked(ctx.schoolId, contractId);
  },

  /**
   * Shartnoma PDF. Admin (`viewer.kind='admin'`): to'liq PINFL/pasport (faqat contractFields yoqilgan bo'lsa).
   * Ota-ona (`kind='parent'`): shu o'quvchining FAOL shartnomasi, PINFL/pasport MASKA; so'rovchi to'lovchi bo'lmasa
   * to'lovchining faqat F.I.O. si chiqadi (telefon va hujjat ma'lumotlari yo'q).
   */
  async pdf(
    schoolId: string,
    contractId: string,
    viewer: { kind: 'admin' } | { kind: 'parent'; studentId: string; linkId: string },
  ): Promise<{ buf: Buffer; filename: string }> {
    if (!isId(contractId)) throw notFound();
    const contract = await Contract.findOne({
      _id: contractId,
      schoolId,
      ...(viewer.kind === 'parent' ? { studentId: viewer.studentId, status: 'active' } : {}),
    }).select(withDocs());
    if (!contract) throw notFound();

    const [school, settings, year, student, amendments, discounts] = await Promise.all([
      School.findById(schoolId).select('name address phone'),
      getFinanceSettings(schoolId),
      AcademicYear.findOne({ _id: contract.academicYearId, schoolId }).select('name'),
      Student.findOne({ _id: contract.studentId, schoolId }).select('fullName birthDate classId'),
      ContractAmendment.find({ schoolId, contractId: contract._id }).sort({ number: 1 }).lean(),
      Discount.find({ schoolId, contractId: contract._id, status: 'active' })
        .sort({ createdAt: 1 })
        .lean(),
    ]);
    const cls = student
      ? await ClassModel.findOne({ _id: student.classId, schoolId }).select('name')
      : null;

    // To'lovchi: yagona qoida (payer.links): shartnomadagi havola -> AYNAN bitta isPayer faol havola.
    // Ota-onaga faqat o'zi to'lovchi bo'lsa telefon/hujjat (maska) ko'rinadi. Hujjat to'lovchi havolasiz ham
    // shartnomaning o'ziga tegishli (admin kiritgan), shuning uchun admin PDF ida baribir chiqadi.
    let payer: ContractModel['payer'] = null;
    const links = await ParentLink.find({
      schoolId,
      studentId: contract.studentId,
      status: 'active',
    })
      .select('parentId isPayer')
      .sort({ createdAt: 1 })
      .lean();
    const picked = selectPayerLinks(contract.payerLinkId, links, { fallbackAll: false });
    const link = picked.length === 1 ? picked[0] : null;
    const parent = link ? await Parent.findById(link.parentId).select('fullName phone') : null;
    const self = viewer.kind === 'admin' || (!!link && viewer.linkId === String(link._id));
    const pinflEnc = contract.payerDoc?.pinflEnc ?? null;
    const passEnc = contract.payerDoc?.passportEnc ?? null;
    const show = (enc: string | null, on: boolean, kind: 'pinfl' | 'passport') => {
      if (!enc || !on || !self) return null;
      if (viewer.kind === 'parent') return maskedOf(enc, kind);
      try {
        return decryptPii(enc);
      } catch {
        return null;
      }
    };
    const pinfl = show(pinflEnc, settings.contractFields.pinfl, 'pinfl');
    const passport = show(passEnc, settings.contractFields.passport, 'passport');
    if (parent || pinfl || passport) {
      payer = {
        fullName: parent?.fullName ?? null,
        phone: parent && self ? parent.phone : null,
        pinfl,
        passport,
      };
    }

    const iso = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
    const model: ContractModel = {
      number: contract.number,
      date: fmtDate(contract.signedAt ? iso(contract.signedAt) : contract.startDate),
      academicYear: year?.name ?? '',
      school: {
        name: school?.name ?? '',
        address: school?.address ?? null,
        phone: school?.phone ?? null,
        tin: settings.contract.tin || settings.fiscal.tin,
        bankName: settings.contract.bankName,
        account: settings.contract.account,
        mfo: settings.contract.mfo,
        directorName: settings.contract.directorName,
      },
      student: {
        fullName: student?.fullName ?? '—',
        birthDate: student?.birthDate ? fmtDate(iso(student.birthDate)) : null,
        className: cls?.name ?? null,
      },
      payer,
      monthlyAmount: contract.monthlyAmount,
      billableMonths: [...settings.billableMonths]
        .sort((a, b) => ((a + 3) % 12) - ((b + 3) % 12)) // o'quv yili tartibi: sentabrdan
        .map((n) => monthName('uz-Latn', `2000-${String(n).padStart(2, '0')}`)),
      dueDay: settings.dueDay,
      discounts: discounts.map((d) => {
        const ps = [...d.periods].sort();
        return {
          percent: d.percent,
          kindLabel: DISCOUNT_KIND_LABEL[d.kind] ?? DISCOUNT_KIND_LABEL.other!,
          from: ps[0] ?? '',
          to: ps[ps.length - 1] ?? '',
        };
      }),
      amendments: amendments.map((a) => ({
        number: a.number,
        effectiveFrom: a.effectiveFrom,
        monthlyAmount: a.monthlyAmount,
      })),
      termsText: settings.contract.termsText,
    };
    return { buf: await renderContractPdf(model), filename: `contract-${contract.number}.pdf` };
  },

  /** Admin PDF auditi: qiymatsiz, faqat kim qaysi shartnomani oldi */
  auditPdf(ctx: FinanceCtx, contractId: string) {
    return auditFinance(ctx, 'finance.contract.pdf', 'Contract', contractId, null, {});
  },

  /** Ota-ona: o'quvchining faol shartnomasi (yo'q -> 404) */
  async activeContractIdOf(schoolId: string, studentId: string): Promise<string> {
    const c = await Contract.findOne({ schoolId, studentId, status: 'active' })
      .sort({ startDate: -1 })
      .select('_id')
      .lean();
    if (!c) throw notFound();
    return String(c._id);
  },
};
