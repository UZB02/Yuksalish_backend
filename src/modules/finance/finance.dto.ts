import type { ChargeDoc } from '../../models/Charge';
import type { ContractDoc } from '../../models/Contract';
import type { ContractAmendmentDoc } from '../../models/ContractAmendment';
import type { DiscountDoc } from '../../models/Discount';
import type { FeePlanDoc } from '../../models/FeePlan';
import type { LedgerEntryDoc } from '../../models/LedgerEntry';

const sid = (v: unknown): string | null => (v ? String(v) : null);

export const toFeePlanDto = (p: FeePlanDoc, classNames?: Map<string, string>) => ({
  id: p.id,
  academicYearId: String(p.academicYearId),
  name: p.name,
  classIds: p.classIds.map(String),
  classes: p.classIds.flatMap((id) => {
    const name = classNames?.get(String(id));
    return name === undefined ? [] : [{ id: String(id), name }];
  }),
  gradeLevels: p.gradeLevels,
  monthlyAmount: p.monthlyAmount,
  dueDay: p.dueDay,
  isActive: p.isActive,
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
});

export const toContractDto = (c: ContractDoc) => ({
  id: c.id,
  studentId: String(c.studentId),
  academicYearId: String(c.academicYearId),
  number: c.number,
  feePlanId: sid(c.feePlanId),
  monthlyAmount: c.monthlyAmount,
  startDate: c.startDate,
  endDate: c.endDate,
  startPeriod: c.startPeriod,
  endPeriod: c.endPeriod,
  status: c.status,
  payerLinkId: sid(c.payerLinkId),
  signedAt: c.signedAt,
  terminatedAt: c.terminatedAt,
  terminationReason: c.terminationReason,
  recalcPendingAt: c.recalcPendingAt ?? null,
  createdAt: c.createdAt,
});

export interface ContractExtra {
  student: { id: string; fullName: string; className: string | null };
  feePlanName: string | null;
  currentDiscountPercent: number;
}

/** Boyitilgan shartnoma (ro'yxat va bitta shartnoma javobi uchun) */
export const toContractRichDto = (c: ContractDoc, x: ContractExtra) => ({
  ...toContractDto(c),
  student: x.student,
  feePlanName: x.feePlanName,
  currentDiscountPercent: x.currentDiscountPercent,
});

export const toAmendmentDto = (a: ContractAmendmentDoc) => ({
  id: a.id,
  contractId: String(a.contractId),
  number: a.number,
  effectiveFrom: a.effectiveFrom,
  monthlyAmount: a.monthlyAmount,
  reason: a.reason,
  createdAt: a.createdAt,
});

export const toDiscountDto = (d: DiscountDoc) => ({
  id: d.id,
  contractId: String(d.contractId),
  studentId: String(d.studentId),
  percent: d.percent,
  periods: d.periods,
  kind: d.kind,
  reason: d.reason,
  status: d.status,
  approvedBy: sid(d.approvedBy),
  revokedBy: sid(d.revokedBy),
  revokedAt: d.revokedAt,
  revokeReason: d.revokeReason,
  createdAt: d.createdAt,
});

export const toChargeDto = (c: ChargeDoc) => ({
  id: c.id,
  contractId: String(c.contractId),
  period: c.period,
  base: c.base,
  factor: { num: c.factor.num, den: c.factor.den },
  gross: c.gross,
  discountPercent: c.discountPercent,
  discount: c.discount,
  net: c.net,
});

export const toLedgerDto = (e: LedgerEntryDoc) => ({
  id: e.id,
  studentId: String(e.studentId),
  contractId: sid(e.contractId),
  type: e.type,
  amount: e.amount,
  period: e.period,
  method: e.method,
  receiptNo: e.receiptNo,
  idempotencyKey: e.idempotencyKey,
  reversesId: sid(e.reversesId),
  reversedById: sid(e.reversedById),
  reversed: !!e.reversedById,
  note: e.note,
  createdBy: sid(e.createdBy),
  actorType: e.actorType,
  actorRole: e.actorRole,
  businessDate: e.businessDate ?? null,
  createdAt: e.createdAt,
});
