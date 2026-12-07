import ExcelJS from 'exceljs';
import { Types } from 'mongoose';
import type request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../src/models/AuditLog';
import { ClassModel } from '../src/models/Class';
import { LedgerEntry } from '../src/models/LedgerEntry';
import { StudentBalance } from '../src/models/StudentBalance';
import { Student } from '../src/models/Student';
import { financeCtx } from '../src/modules/finance/finance.runtime';
import { ledgerService } from '../src/modules/finance/ledger.service';
import { makeClass, makeStudent } from './helpers';
import {
  assertFinanceInvariants,
  at,
  fin,
  financeWorld,
  makeActiveContract,
  makeStaff,
  payBody,
  setFinance,
  superToken,
  useFinanceDb,
} from './helpers/finance';
import { linkParent, makeParent } from './helpers/parents';

useFinanceDb();
afterEach(async () => {
  await assertFinanceInvariants();
});

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const binary = (r: request.Test) =>
  r.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (d: Buffer) => chunks.push(d));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
async function sheet(buf: Buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as never);
  return wb;
}

/** 2026-09-05: 2 shartnoma (s1 5-A: 2026-09 dan; s3 6-B: 2026-11 dan), 3 chegirma; keyin 2026-12-15 gacha hisoblash */
async function world() {
  at('2026-09-05T07:00:00Z');
  const w = await financeWorld('a', { students: 2 });
  const cls2 = await makeClass(w.school.id, w.year.id, '6-B');
  const s3 = await makeStudent(w.school.id, cls2.id, 'Talaba a 3');
  const root = await superToken();
  const sa = fin(root, w.school.id);
  const api = fin(w.tokens.admin);
  const c1 = await makeActiveContract(w.tokens.admin, w);
  const c2 = await makeActiveContract(
    w.tokens.admin,
    { year: w.year, students: [s3] },
    { startDate: '2026-11-01' },
  );
  const disc = async (contractId: string, percent: number, periods: string[], kind: string) => {
    const r = await sa.post('/discounts', {
      contractId,
      percent,
      periods,
      kind,
      reason: `Sabab ${kind}`,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data.id as string;
  };
  const d1 = await disc(c1.id, 20, ['2026-10', '2026-11'], 'achievement');
  const d2 = await disc(c1.id, 10, ['2026-11'], 'sibling');
  const d3 = await disc(c2.id, 50, ['2026-12'], 'social');
  at('2026-12-15T07:00:00Z');
  expect((await api.post('/charges/run', {})).status).toBe(200);
  return { w, s3, cls2, root, sa, api, c1, c2, d1, d2, d3 };
}
type World = Awaited<ReturnType<typeof world>>;

async function pay(
  api: ReturnType<typeof fin>,
  iso: string,
  studentId: string,
  n: number,
  method: string,
) {
  at(iso);
  const r = await api.post('/payments', payBody(studentId, n, { method }));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data.id as string;
}

/** To'lovlar + boshqa oyda storno + period'li storno (charge va discount) */
async function activity(x: World) {
  const { w, s3, api, sa } = x;
  const s1 = w.students[0]!.id;
  await pay(api, '2026-10-20T07:00:00Z', s1, 500_000, 'cash');
  const nov = await pay(api, '2026-11-20T07:00:00Z', s1, 300_000, 'bank');
  await pay(api, '2026-12-15T07:00:00Z', s1, 200_000, 'card_terminal');
  await pay(api, '2026-12-15T07:00:00Z', s3.id, 400_000, 'cash');
  at('2026-12-16T07:00:00Z');
  // noyabr to'lovi dekabrda storno qilinadi
  expect((await sa.post(`/entries/${nov}/reverse`, { reason: 'xato kiritilgan' })).status).toBe(
    200,
  );
  // period'li storno: s1 oktyabr chegirma yozuvi va s3 dekabr hisobi
  const octDisc = await LedgerEntry.findOne({ studentId: s1, type: 'discount', period: '2026-10' });
  const decCharge = await LedgerEntry.findOne({
    studentId: s3.id,
    type: 'charge',
    period: '2026-12',
  });
  const ctx = financeCtx(
    { actor: { id: null, role: 'superadmin', permissions: [] }, ip: null } as never,
    w.school.id,
  );
  await ledgerService.reverse(String(octDisc!._id), 'test storno', ctx);
  await ledgerService.reverse(String(decCharge!._id), 'test storno', ctx);
}

describe('GET /reports/monthly', () => {
  it('overview months bilan invariant (storno boshqa oyda, period storno)', async () => {
    const x = await world();
    await activity(x);
    const r = await fin(x.w.tokens.admin).get('/reports/monthly');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const ov = (await fin(x.w.tokens.viewer).get('/overview')).body.data;
    const d = r.body.data;
    expect(d.months).toHaveLength(ov.months.length);
    for (const [i, m] of d.months.entries()) {
      expect(m.period).toBe(ov.months[i].period);
      expect(m.accrualNet, m.period).toBe(ov.months[i].charged);
      expect(m.netCollected, m.period).toBe(ov.months[i].collected);
      expect(m.accrualNet).toBe(m.charged - m.discount + m.adjustment);
      expect(Object.values(m.byMethod).reduce((t: number, v) => t + (v as number), 0)).toBe(
        m.collected,
      );
    }
    expect(d.totals.accrualNet).toBe(ov.totals.yearCharged);
    expect(d.totals.netCollected).toBe(ov.totals.yearCollected);

    const by = (p: string) => d.months.find((m: { period: string }) => m.period === p);
    // oktyabr: 1 mln hisob, 200k chegirma storno qilingan -> chegirma 0
    expect(by('2026-10')).toMatchObject({ charged: 1_000_000, discount: 0, collected: 500_000 });
    // noyabr: to'lov 300k oyida qoladi (storno dekabrda), chegirma 300k, shartnoma 2 hisobi 1 mln
    expect(by('2026-11')).toMatchObject({
      charged: 2_000_000,
      discount: 300_000,
      collected: 300_000,
    });
    expect(by('2026-11').byMethod.bank).toBe(300_000);
    // dekabr: bank storno -300k, karta 200k, naqd 400k; s3 dekabr hisobi (1 mln) va chegirma (500k) storno
    // qilinganda ham ledgerda faqat charge storno qilindi -> charged 1 mln (s1) + 1 mln - 1 mln
    expect(by('2026-12').byMethod).toMatchObject({
      bank: -300_000,
      card_terminal: 200_000,
      cash: 400_000,
    });
    expect(by('2026-12').collected).toBe(300_000);
    expect(by('2026-12').charged).toBe(1_000_000);
  });

  it('from/to: oraliq, from>to 400, 24 oydan ko‘p 400, standart = faol yil', async () => {
    const { w } = await world();
    const api = fin(w.tokens.admin);
    const r = await api.get('/reports/monthly?from=2026-10&to=2026-11');
    expect(r.body.data.months.map((m: { period: string }) => m.period)).toEqual([
      '2026-10',
      '2026-11',
    ]);
    expect(r.body.data.totals.charged).toBe(
      r.body.data.months.reduce((t: number, m: { charged: number }) => t + m.charged, 0),
    );
    expect((await api.get('/reports/monthly?from=2026-11&to=2026-10')).status).toBe(400);
    expect((await api.get('/reports/monthly?from=2024-01&to=2026-01')).status).toBe(400);
    expect((await api.get('/reports/monthly?from=2026-13')).status).toBe(400);
    const def = await api.get('/reports/monthly');
    expect(def.body.data.from).toBe('2026-09');
    expect(def.body.data.to).toBe('2027-06');
  });
});

describe('GET /reports/classes', () => {
  it('sinflar yig‘indisi = jami = overview va Σ balance; Sinfsiz', async () => {
    const x = await world();
    await activity(x);
    const r = await fin(x.w.tokens.admin).get('/reports/classes');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const d = r.body.data;
    const sum = (k: string) =>
      d.classes.reduce((t: number, c: Record<string, number>) => t + c[k]!, 0);
    for (const k of ['studentsCount', 'charged', 'discount', 'paid', 'debt', 'overdue', 'advance'])
      expect(sum(k), k).toBe(d.totals[k]);
    const ov = (await fin(x.w.tokens.viewer).get('/overview')).body.data;
    expect(d.totals.charged).toBe(ov.totals.yearCharged);
    expect(d.totals.paid).toBe(ov.totals.yearCollected);
    expect(d.totals.debt).toBe(ov.totals.debt);
    expect(d.totals.overdue).toBe(ov.totals.overdue);
    const bal = (await StudentBalance.find({}).lean()).reduce((t, b) => t + b.balance, 0);
    expect(d.totals.debt - d.totals.advance).toBe(bal);
    expect(d.classes.map((c: { className: string }) => c.className)).toEqual(['5-A', '6-B']);
    expect(d.classes[0]).toMatchObject({
      studentsCount: 1,
      paid: 700_000,
      discount: 400_000 + 100_000 - 200_000,
    });
    expect(d.classes[1]).toMatchObject({ studentsCount: 1, paid: 400_000 });
    expect(d.totals.collectionRate).toBe(
      Math.round((Math.min(d.totals.paid, d.totals.charged) / d.totals.charged) * 100),
    );

    // sinf o'chirilsa o'quvchi "Sinfsiz" ga tushadi, yig'indi o'zgarmaydi
    await ClassModel.deleteOne({ _id: x.cls2.id });
    const r2 = (await fin(x.w.tokens.admin).get('/reports/classes')).body.data;
    expect(r2.classes.map((c: { className: string }) => c.className)).toEqual(['5-A', 'Sinfsiz']);
    expect(r2.classes[1].classId).toBeNull();
    expect(r2.totals).toEqual(d.totals);
  });

  it('begona o‘quv yili 404', async () => {
    const { w } = await world();
    const r = await fin(w.tokens.admin).get(
      `/reports/classes?academicYearId=${new Types.ObjectId()}`,
    );
    expect(r.status).toBe(404);
  });
});

describe('GET /reports/discounts', () => {
  it('givenAmount: jurnaldan, storno ayirilgan, kind jami; shared belgisi', async () => {
    const x = await world();
    const api = fin(x.w.tokens.admin);
    let r = await api.get('/reports/discounts');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    let d = r.body.data;
    expect(d.basis).toBe('contract_period');
    // jurnaldagi chegirma yozuvlari + ularning stornosi (mustaqil hisob)
    const ledgerSum = async () => {
      const rows = await LedgerEntry.find({}).lean();
      const isDisc = new Set(rows.filter((e) => e.type === 'discount').map((e) => String(e._id)));
      return -rows
        .filter(
          (e) =>
            e.type === 'discount' || (e.type === 'reversal' && isDisc.has(String(e.reversesId))),
        )
        .reduce((t, e) => t + e.amount, 0);
    };
    const byId = (id: string) => d.items.find((i: { id: string }) => i.id === id);
    // d1: oktyabr 200k + noyabr 300k*20/30; d2: noyabr 300k*10/30; d3: dekabr 500k (yagona)
    expect(byId(x.d1)).toMatchObject({
      givenAmount: 400_000,
      shared: true,
      kind: 'achievement',
      className: '5-A',
    });
    expect(byId(x.d2)).toMatchObject({ givenAmount: 100_000, shared: true });
    expect(byId(x.d3)).toMatchObject({
      givenAmount: 500_000,
      shared: false,
      className: '6-B',
      percent: 50,
    });
    expect(byId(x.d3).approvedByName).toBeTruthy();
    expect(d.totals.givenAmount).toBe(await ledgerSum());
    expect(d.byKind.reduce((t: number, k: { givenAmount: number }) => t + k.givenAmount, 0)).toBe(
      d.totals.givenAmount,
    );

    // oktyabr chegirma yozuvi storno -> d1 kamayadi
    await activity(x);
    r = await api.get('/reports/discounts');
    d = r.body.data;
    expect(byId(x.d1).givenAmount).toBe(200_000);
    expect(d.totals.givenAmount).toBe(await ledgerSum());

    // filtrlar
    r = await api.get('/reports/discounts?kind=social');
    expect(r.body.data.items.map((i: { id: string }) => i.id)).toEqual([x.d3]);
    expect(r.body.data.byKind).toEqual([{ kind: 'social', count: 1, givenAmount: 500_000 }]);
    await x.sa.post(`/discounts/${x.d2}/revoke`, { reason: 'Xato kiritilgan' });
    r = await api.get('/reports/discounts?status=revoked');
    expect(r.body.data.items.map((i: { id: string }) => i.id)).toEqual([x.d2]);
    expect((await api.get('/reports/discounts?kind=nomalum')).status).toBe(400);
  });
});

describe('boshqa maktab izolyatsiyasi', () => {
  it('B maktab hisobotlarida A ma‘lumoti yo‘q', async () => {
    const x = await world();
    await activity(x);
    const b = await financeWorld('b', { students: 1 });
    const api = fin(b.tokens.admin);
    const m = (await api.get('/reports/monthly')).body.data;
    expect(m.totals).toMatchObject({ charged: 0, collected: 0, refunds: 0, accrualNet: 0 });
    const c = (await api.get('/reports/classes')).body.data;
    expect(c.classes).toEqual([]);
    expect(c.totals).toMatchObject({ charged: 0, paid: 0, debt: 0 });
    expect((await api.get('/reports/discounts')).body.data.items).toEqual([]);
    // A ning o'quv yili B uchun 404
    expect((await api.get(`/reports/classes?academicYearId=${x.w.year.id}`)).status).toBe(404);
    expect((await api.get(`/reports/discounts?academicYearId=${x.w.year.id}`)).status).toBe(404);
    const dx = binary(api.get('/debtors/export'));
    const buf = (await dx).body as Buffer;
    const wb = await sheet(buf);
    const names = wb.worksheets[0]!.getColumn(1).values.map(String).join('|');
    expect(names).not.toContain('Talaba a');
  });
});

describe('ruxsat matritsasi', () => {
  it('finance.view / finance.cash -> 403 (JSON va xlsx); finance.reports -> 200; superadmin X-School-Id', async () => {
    const x = await world();
    const cash = await makeStaff(x.w.school.id, 'cashier1', ['finance.cash']);
    const rep = await makeStaff(x.w.school.id, 'reporter1', ['finance.reports']);
    const paths = [
      '/reports/monthly',
      '/reports/classes',
      '/reports/discounts',
      '/reports/monthly?format=xlsx',
      '/reports/classes?format=xlsx',
      '/reports/discounts?format=xlsx',
      '/reports/daily?format=xlsx',
      '/debtors/export',
    ];
    for (const p of paths) {
      for (const [who, token] of [
        ['view', x.w.tokens.viewer],
        ['cash', cash.token],
        ['plain', x.w.tokens.plain],
        ['teacher', x.w.tokens.teacher],
      ] as const) {
        const r = await fin(token).get(p);
        expect(r.status, `${who} ${p}`).toBe(403);
      }
      const ok = await binary(fin(rep.token).get(p));
      expect(ok.status, `reports ${p}`).toBe(200);
      const sa = await binary(fin(x.root, x.w.school.id).get(p));
      expect(sa.status, `superadmin ${p}`).toBe(200);
    }
    // daily JSON: kassir o'zi uchun, reports hammasi, view 403
    expect((await fin(cash.token).get('/reports/daily')).status).toBe(200);
    expect((await fin(rep.token).get('/reports/daily')).status).toBe(200);
    expect((await fin(x.w.tokens.viewer).get('/reports/daily')).status).toBe(403);
    // finance.enabled:false -> 403
    await setFinance(x.w.school.id, {}, false);
    for (const p of paths) expect((await fin(rep.token).get(p)).status, p).toBe(403);
  });
});

describe('xlsx eksport', () => {
  it('monthly: ochiladi, pul katakchasi number + #,##0, jami qatori, audit, fayl nomi', async () => {
    const x = await world();
    await activity(x);
    const res = await binary(fin(x.w.tokens.admin).get('/reports/monthly?format=xlsx'));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain(XLSX);
    expect(res.headers['content-disposition']).toMatch(/moliya-oylik_2026-09_2027-06\.xlsx/);
    const ws = (await sheet(res.body as Buffer)).worksheets[0]!;
    let header = 0;
    ws.eachRow((row, n) => {
      if (row.getCell(1).value === 'Oy') header = n;
    });
    expect(header).toBeGreaterThan(0);
    const oct = ws.getRow(header + 2);
    expect(oct.getCell(1).value).toBe('2026-10');
    expect(typeof oct.getCell(2).value).toBe('number');
    expect(oct.getCell(2).numFmt).toBe('#,##0');
    expect(oct.getCell(2).value).toBe(1_000_000);
    const total = ws.getRow(header + 11);
    expect(total.getCell(1).value).toBe('JAMI');
    const ov = (await fin(x.w.tokens.viewer).get('/overview')).body.data;
    expect(total.getCell(5).value).toBe(ov.totals.yearCharged); // Sof hisob
    expect(ws.getCell('A2').value).toBe('Maktab:');
    expect(ws.getCell('B2').value).toBeTruthy();
    const log = await AuditLog.findOne({ action: 'finance.report.export' }).lean();
    expect(log).toBeTruthy();
    expect((log!.after as Record<string, unknown>).report).toBe('monthly');
    expect((log!.after as Record<string, unknown>).rows).toBe(10);
  });

  it('classes, discounts, daily xlsx ochiladi va audit yoziladi', async () => {
    const x = await world();
    await activity(x);
    const api = fin(x.w.tokens.admin);
    for (const [p, first] of [
      ['/reports/classes?format=xlsx', 'Sinf'],
      ['/reports/discounts?format=xlsx', "O'quvchi"],
      ['/reports/daily?format=xlsx&date=2026-12-15', 'Kassir'],
    ] as const) {
      const res = await binary(api.get(p));
      expect(res.status, p).toBe(200);
      const wb = await sheet(res.body as Buffer);
      let found = false;
      wb.worksheets[0]!.eachRow((r) => {
        if (r.getCell(1).value === first) found = true;
      });
      expect(found, p).toBe(true);
    }
    expect(await AuditLog.countDocuments({ action: 'finance.report.export' })).toBe(3);
  });

  it('debtors/export: telefon, formula himoyasi (=SUM -> apostrof), filtr, sahifalashsiz', async () => {
    const x = await world();
    const s1 = x.w.students[0]!;
    await Student.updateOne({ _id: s1.id }, { $set: { fullName: '=SUM(1+1)' } });
    const mom = await makeParent({ phone: '+998901112233', fullName: 'Ona Karimova' });
    await linkParent(mom.id, { id: s1.id, schoolId: x.w.school.id }, { isPayer: true });
    const api = fin(x.w.tokens.admin);
    const res = await binary(api.get('/debtors/export'));
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/moliya-qarzdorlar_\d{4}-\d{2}-\d{2}\.xlsx/);
    const ws = (await sheet(res.body as Buffer)).worksheets[0]!;
    let header = 0;
    ws.eachRow((row, n) => {
      if (row.getCell(1).value === "O'quvchi") header = n;
    });
    const row = ws.getRow(header + 1);
    expect(row.getCell(1).value).toBe("'=SUM(1+1)");
    expect(row.getCell(7).value).toBe("'+998901112233"); // '+' bilan boshlangan matn ham apostrofli
    expect(row.getCell(6).value).toBe('Ona Karimova');
    expect(typeof row.getCell(3).value).toBe('number');
    // JSON /debtors da telefon YO'Q
    const list = (await fin(x.w.tokens.viewer).get('/debtors')).body.data.items[0];
    expect(list).not.toHaveProperty('payerPhone');
    // filtr: kechikkan
    const ov = await binary(api.get('/debtors/export?status=overdue'));
    expect(ov.status).toBe(200);
    expect((await api.get('/debtors/export?classId=xyz')).status).toBe(400);
  });

  it('eksport hech narsa yozmaydi: jurnal va balans o‘zgarmaydi', async () => {
    const x = await world();
    await activity(x);
    const snap = async () =>
      JSON.stringify([
        await LedgerEntry.collection.find({}).sort({ _id: 1 }).toArray(),
        await StudentBalance.collection.find({}).sort({ _id: 1 }).toArray(),
      ]);
    const before = await snap();
    const api = fin(x.w.tokens.admin);
    for (const p of [
      '/reports/monthly',
      '/reports/classes',
      '/reports/discounts',
      '/debtors/export',
      '/reports/daily?format=xlsx',
    ])
      await binary(api.get(p));
    expect(await snap()).toBe(before);
  });
});
