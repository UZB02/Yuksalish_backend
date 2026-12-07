import type { Response } from 'express';
import { AppError } from '../../core/errors';
import { School } from '../../models/School';
import { todayTashkent } from '../../utils/clock';
import { renderExcel } from '../reports/reports.excel';
import { fmtDateTime } from '../reports/reports.labels';
import { contentDisposition, contentTypeOf } from '../reports/reports.files';
import type { Column, ReportLayout } from '../reports/reports.layout';
import type { cashReportService } from './cash.report';
import type { DebtorExportRow } from './debtors.service';
import { auditFinance } from './finance.audit';
import type { FinanceCtx } from './finance.runtime';
import {
  endOfPeriod,
  type ClassesReport,
  type DiscountsReport,
  type MonthlyReport,
} from './finance.reports.service';

/** Bitta eksportdagi qatorlar chegarasi */
export const EXPORT_ROW_CAP = 10_000;

const METHOD_UZ: Record<string, string> = {
  cash: 'Naqd',
  card_terminal: 'Terminal',
  bank: 'Bank',
  click: 'Click',
  payme: 'Payme',
  transfer: "O'tkazma",
  other: 'Boshqa',
};
const KIND_UZ: Record<string, string> = {
  sibling: 'Aka-uka / opa-singil',
  staff_child: 'Xodim farzandi',
  achievement: 'Yutuq',
  social: 'Ijtimoiy',
  other: 'Boshqa',
};
const STATUS_UZ: Record<string, string> = { active: 'Faol', revoked: 'Bekor qilingan' };
const col = (header: string, key: string, width: number, type?: Column['type']): Column => ({
  header,
  key,
  width,
  type,
});
const TOTAL = 'JAMI';

type Base = Pick<ReportLayout, 'title' | 'fileBase' | 'meta' | 'kpis' | 'tables'>;
const layoutOf = (b: Base): ReportLayout => ({ ...b, orientation: 'landscape' });

export interface BuiltReport {
  layout: ReportLayout;
  /** Fayl nomi sanasi/davri qismi (lotin, xavfsiz) */
  stamp: string;
  rows: number;
}

async function meta(ctx: FinanceCtx, from: string, to: string, scope: string) {
  const school = await School.findById(ctx.schoolId).select('name').lean();
  return {
    generatedAt: new Date().toISOString(),
    period: { from, to },
    school: { id: ctx.schoolId, name: school?.name ?? '' },
    scope,
  };
}

export async function monthlyLayout(ctx: FinanceCtx, r: MonthlyReport): Promise<BuiltReport> {
  const rows = [...r.months.map((m) => ({ ...m, label: m.period })), { ...r.totals, label: TOTAL }];
  const columns = [
    col('Oy', 'label', 12),
    col('Hisoblangan', 'charged', 16, 'money'),
    col('Chegirma', 'discount', 14, 'money'),
    col('Tuzatish', 'adjustment', 14, 'money'),
    col('Sof hisob', 'accrualNet', 16, 'money'),
    col('Tushum', 'collected', 16, 'money'),
    ...(['cash', 'card_terminal', 'bank', 'click', 'payme', 'transfer'] as const).map((m) =>
      col(METHOD_UZ[m] as string, `m_${m}`, 14, 'money'),
    ),
    col('Qaytarilgan', 'refunds', 14, 'money'),
    col('Sof tushum', 'netCollected', 16, 'money'),
  ];
  const flat = rows.map((x) => ({
    ...x,
    ...Object.fromEntries(Object.entries(x.byMethod).map(([k, v]) => [`m_${k}`, v])),
  }));
  return {
    layout: layoutOf({
      title: 'Moliya: oylik hisobot',
      fileBase: 'moliya-oylik',
      meta: await meta(ctx, `${r.from}-01`, endOfPeriod(r.to), 'finance.reports'),
      kpis: [
        { label: 'Hisoblangan (sof)', value: r.totals.accrualNet },
        { label: 'Sof tushum', value: r.totals.netCollected },
      ],
      tables: [{ title: 'Oylar', columns, rows: flat }],
    }),
    stamp: `${r.from}_${r.to}`,
    rows: r.months.length,
  };
}

export async function classesLayout(ctx: FinanceCtx, r: ClassesReport): Promise<BuiltReport> {
  const rows: Record<string, unknown>[] = [
    ...r.classes.map((c) => ({ ...c })),
    { ...r.totals, classId: null, className: TOTAL },
  ];
  return {
    layout: layoutOf({
      title: `Moliya: sinflar kesimi (${r.academicYearName})`,
      fileBase: 'moliya-sinflar',
      meta: await meta(ctx, r.startDate, r.endDate, 'finance.reports'),
      kpis: [
        { label: 'Hisoblangan', value: r.totals.charged },
        { label: "To'langan", value: r.totals.paid },
        { label: 'Qarz', value: r.totals.debt },
      ],
      tables: [
        {
          title: 'Sinflar',
          columns: [
            col('Sinf', 'className', 16),
            col("O'quvchilar", 'studentsCount', 12, 'int'),
            col('Hisoblangan', 'charged', 16, 'money'),
            col('Chegirma', 'discount', 14, 'money'),
            col("To'langan", 'paid', 16, 'money'),
            col('Qarz', 'debt', 16, 'money'),
            col('Kechikkan', 'overdue', 16, 'money'),
            col('Avans', 'advance', 16, 'money'),
            col("Yig'ilish %", 'collectionRate', 12, 'int'),
          ],
          rows,
        },
      ],
    }),
    stamp: `${r.startDate}_${r.endDate}`,
    rows: r.classes.length,
  };
}

export async function discountsLayout(ctx: FinanceCtx, r: DiscountsReport): Promise<BuiltReport> {
  const items = r.items.map((d) => ({
    ...d,
    kindLabel: KIND_UZ[d.kind] ?? d.kind,
    statusLabel: STATUS_UZ[d.status] ?? d.status,
    periodsText: d.periods.join(', '),
    createdDate: d.createdAt.toISOString().slice(0, 10),
    sharedText: d.shared ? 'taxminiy' : '',
  }));
  const kindRows = [
    ...r.byKind.map((k) => ({ kindLabel: KIND_UZ[k.kind] ?? k.kind, ...k })),
    { kindLabel: TOTAL, count: r.totals.count, givenAmount: r.totals.givenAmount },
  ];
  return {
    layout: layoutOf({
      title: `Moliya: chegirmalar (${r.academicYearName})`,
      fileBase: 'moliya-chegirmalar',
      meta: await meta(ctx, r.startDate, r.endDate, 'finance.reports'),
      kpis: [
        { label: 'Chegirmalar soni', value: r.totals.count },
        { label: 'Berilgan summa', value: r.totals.givenAmount },
      ],
      tables: [
        {
          title: 'Chegirmalar',
          columns: [
            col("O'quvchi", 'studentName', 28),
            col('Sinf', 'className', 10),
            col('Shartnoma', 'contractNumber', 12),
            col('Foiz', 'percent', 8, 'number'),
            col('Oylar', 'periodsText', 28),
            col('Turi', 'kindLabel', 20),
            col('Sabab', 'reason', 30),
            col('Holat', 'statusLabel', 14),
            col('Tasdiqlagan', 'approvedByName', 22),
            col('Yaratilgan', 'createdDate', 12, 'date'),
            col('Berilgan summa', 'givenAmount', 16, 'money'),
            col('Izoh', 'sharedText', 12),
          ],
          rows: items,
          legend:
            "Berilgan summa: jurnaldagi chegirma yozuvlari (storno ayirilgan), shartnoma+oy bo'yicha. 'taxminiy': shu oyda bir nechta chegirma bor, foizga mutanosib bo'lingan.",
        },
        {
          title: "Turlar bo'yicha",
          columns: [
            col('Turi', 'kindLabel', 24),
            col('Soni', 'count', 10, 'int'),
            col('Berilgan summa', 'givenAmount', 18, 'money'),
          ],
          rows: kindRows,
        },
      ],
    }),
    stamp: `${r.startDate}_${r.endDate}`,
    rows: items.length,
  };
}

type Daily = Awaited<ReturnType<typeof cashReportService.daily>>;
export async function dailyLayout(ctx: FinanceCtx, r: Daily): Promise<BuiltReport> {
  const bucket = (t: Daily['total']) => ({
    paymentsCount: t.payments.count,
    paymentsSum: t.payments.sum,
    refundsCount: t.refunds.count,
    refundsSum: t.refunds.sum,
    reversalsCount: t.reversals.count,
    reversalsSum: t.reversals.sum,
    net: t.net,
  });
  const cashierRows: Record<string, unknown>[] = [];
  for (const c of r.cashiers) {
    cashierRows.push({ cashier: c.cashierName ?? '—', method: TOTAL, ...bucket(c.total) });
    for (const m of c.methods)
      cashierRows.push({
        cashier: c.cashierName ?? '—',
        method: METHOD_UZ[m.method] ?? m.method,
        ...bucket(m),
      });
  }
  const sums = (t: Daily['total']) => bucket(t);
  cashierRows.push({ cashier: TOTAL, method: '', ...sums(r.total) });
  const payRows = r.payments.map((p) => ({
    time: fmtDateTime(new Date(p.time).toISOString()),
    receiptNo: p.receiptNo ?? '',
    type: p.type === 'payment' ? "To'lov" : 'Qaytarish',
    method: METHOD_UZ[p.method ?? 'other'] ?? p.method,
    studentName: p.studentName ?? '',
    amount: p.amount,
    reversed: p.reversed ? 'Storno' : '',
    cashier: p.createdByName ?? '',
  }));
  return {
    layout: layoutOf({
      title: `Moliya: kunlik kassa (${r.date})`,
      fileBase: 'moliya-kunlik',
      meta: await meta(ctx, r.date, r.date, 'finance.reports'),
      kpis: [
        { label: 'Sof tushum', value: r.total.net },
        ...(r.paymentsTruncated
          ? [{ label: 'Eslatma', value: "To'lovlar ro'yxati 500 tagacha ko'rsatilgan" }]
          : []),
      ],
      tables: [
        {
          title: 'Kassirlar',
          columns: [
            col('Kassir', 'cashier', 24),
            col('Usul', 'method', 14),
            col("To'lovlar soni", 'paymentsCount', 12, 'int'),
            col("To'lovlar", 'paymentsSum', 16, 'money'),
            col('Qaytarish soni', 'refundsCount', 12, 'int'),
            col('Qaytarish', 'refundsSum', 16, 'money'),
            col('Storno soni', 'reversalsCount', 12, 'int'),
            col('Storno', 'reversalsSum', 16, 'money'),
            col('Sof tushum', 'net', 16, 'money'),
          ],
          rows: cashierRows,
        },
        {
          title: "To'lovlar",
          columns: [
            col('Vaqt', 'time', 18),
            col('Kvitansiya', 'receiptNo', 16),
            col('Tur', 'type', 12),
            col('Usul', 'method', 14),
            col("O'quvchi", 'studentName', 28),
            col('Summa', 'amount', 16, 'money'),
            col('Holat', 'reversed', 10),
            col('Kassir', 'cashier', 24),
          ],
          rows: payRows,
        },
      ],
    }),
    stamp: r.date,
    rows: payRows.length,
  };
}

export async function debtorsLayout(
  ctx: FinanceCtx,
  rows: DebtorExportRow[],
  totals: { count: number; sum: number; overdueSum: number },
): Promise<BuiltReport> {
  const today = todayTashkent();
  const data: Record<string, unknown>[] = [
    ...rows.map((r) => ({ ...r, oldest: r.oldestOverduePeriod ?? '' })),
    {
      fullName: TOTAL,
      balance: totals.sum,
      overdue: totals.overdueSum,
    },
  ];
  return {
    layout: layoutOf({
      title: 'Moliya: qarzdorlar',
      fileBase: 'moliya-qarzdorlar',
      meta: await meta(ctx, today, today, 'finance.reports'),
      kpis: [
        { label: 'Qarzdorlar soni', value: totals.count },
        { label: 'Umumiy qarz', value: totals.sum },
        { label: 'Kechikkan', value: totals.overdueSum },
      ],
      tables: [
        {
          title: 'Qarzdorlar',
          columns: [
            col("O'quvchi", 'fullName', 30),
            col('Sinf', 'className', 10),
            col('Qarz', 'balance', 16, 'money'),
            col('Kechikkan', 'overdue', 16, 'money'),
            col('Eng eski kechikkan oy', 'oldest', 20),
            col("To'lovchi", 'payerName', 28),
            col('Telefon', 'payerPhone', 18),
          ],
          rows: data,
        },
      ],
    }),
    stamp: today,
    rows: rows.length,
  };
}

/** Faylni yuboradi va audit yozadi (finance.report.export) */
export async function sendReport(
  res: Response,
  ctx: FinanceCtx,
  report: string,
  filters: Record<string, unknown>,
  built: BuiltReport,
): Promise<void> {
  if (built.rows > EXPORT_ROW_CAP)
    throw AppError.validation(
      `Eksport chegarasi ${EXPORT_ROW_CAP} qator, hisobotda ${built.rows} ta. Filtr bilan toraytiring`,
    );
  const buf = await renderExcel(built.layout);
  await auditFinance(ctx, 'finance.report.export', 'FinanceReport', null, null, {
    report,
    filters,
    rows: built.rows,
  });
  const name = `${built.layout.fileBase}_${built.stamp}.xlsx`;
  res.set({
    'Content-Type': contentTypeOf('xlsx'),
    'Content-Disposition': contentDisposition(name),
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store',
  });
  res.status(200).send(buf);
}
