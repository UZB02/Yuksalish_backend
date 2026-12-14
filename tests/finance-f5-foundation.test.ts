import { Types } from 'mongoose';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { permissionsForRole } from '../src/constants/permissions';
import { FinanceAccount } from '../src/models/FinanceAccount';
import { LedgerEntry } from '../src/models/LedgerEntry';
import {
  PaymentProviderConfig,
  loadProviderConfigWithSecrets,
  newEndpointRef,
} from '../src/models/PaymentProviderConfig';
import { ProviderTransaction } from '../src/models/ProviderTransaction';
import { Student } from '../src/models/Student';
import {
  accountNoSource,
  generateAccountNo,
  isValidAccountNo,
  luhnCheckDigit,
  luhnValid,
} from '../src/modules/finance/account-no';
import {
  backfillFinanceAccounts,
  ensureFinanceAccount,
} from '../src/modules/finance/finance-account.service';
import { systemCtx } from '../src/modules/finance/finance.runtime';
import { ledgerService } from '../src/modules/finance/ledger.service';
import {
  decryptProviderSecret,
  encryptProviderSecret,
  last4Of,
} from '../src/modules/finance/provider.crypto';
import { encryptPii } from '../src/modules/finance/pii.crypto';
import { encryptToken } from '../src/modules/telegram/telegram.crypto';
import { app, bearer, makeSchool, makeUser } from './helpers';
import {
  assertFinanceInvariants,
  fin,
  financeWorld,
  makeStaff,
  superToken,
  useFinanceDb,
} from './helpers/finance';

useFinanceDb();
afterEach(async () => {
  vi.restoreAllMocks();
  await assertFinanceInvariants();
});

describe('Luhn va hisob raqami formati', () => {
  it('ma’lum Luhn qiymatlari: to‘g‘ri / xato / bitta raqam almashgan', () => {
    // klassik namuna: 7992739871 -> nazorat raqami 3
    expect(luhnCheckDigit('7992739871')).toBe(3);
    expect(luhnValid('79927398713')).toBe(true);
    expect(luhnValid('79927398710')).toBe(false);
    const no = generateAccountNo();
    expect(no).toMatch(/^[1-9]\d{7}$/);
    expect(isValidAccountNo(no)).toBe(true);
    // har bir pozitsiyada bitta raqam o'zgarsa -> Luhn rad etadi
    for (let i = 0; i < 8; i++) {
      for (let d = 0; d <= 9; d++) {
        if (String(d) === no[i]) continue;
        const bad = no.slice(0, i) + d + no.slice(i + 1);
        expect(luhnValid(bad), bad).toBe(false);
      }
    }
    // format: 7 yoki 9 raqam, 0 bilan boshlanish, harf, son turi
    for (const v of ['1234567', '123456789', '0' + no.slice(1), 'A2345678', 12345678, null])
      expect(isValidAccountNo(v)).toBe(false);
  });

  it('generator: 10 000 ta raqamning hammasi Luhn bo‘yicha to‘g‘ri va 8 raqamli', () => {
    for (let i = 0; i < 10_000; i++) expect(isValidAccountNo(generateAccountNo())).toBe(true);
  });
});

async function insertStudents(schoolId: string, classId: string, n: number) {
  const docs = Array.from({ length: n }, (_, i) => ({
    schoolId,
    classId,
    fullName: `Ommaviy ${i}`,
    nameKey: `ommaviy ${i}`,
  }));
  return Student.insertMany(docs);
}

describe('FinanceAccount: yaratish', () => {
  it('bir o‘quvchiga parallel ikki (va ko‘p) chaqiriq -> bitta raqam', async () => {
    const w = await financeWorld('a');
    const sid = w.students[0]!.id;
    const res = await Promise.all(
      Array.from({ length: 8 }, () => ensureFinanceAccount(w.school.id, sid)),
    );
    expect(new Set(res.map((r) => r.accountNo)).size).toBe(1);
    expect(await FinanceAccount.countDocuments({ studentId: sid })).toBe(1);
    // keyingi chaqiriq ham o'sha raqam
    expect((await ensureFinanceAccount(w.school.id, sid)).accountNo).toBe(res[0]!.accountNo);
  });

  it('1000 ta parallel generatsiya -> hammasi unique va har o‘quvchiga bitta', async () => {
    const w = await financeWorld('a', { students: 0 });
    const studs = await insertStudents(w.school.id, w.cls.id, 1000);
    const res = await Promise.all(studs.map((s) => ensureFinanceAccount(w.school.id, s.id)));
    expect(new Set(res.map((r) => r.accountNo)).size).toBe(1000);
    expect(res.every((r) => isValidAccountNo(r.accountNo))).toBe(true);
    expect(await FinanceAccount.countDocuments({ schoolId: w.school.id })).toBe(1000);
  }, 60_000);

  it('accountNo to‘qnashuvi (boshqa maktab bilan ham) -> yangi raqam bilan qayta urinadi', async () => {
    const a = await financeWorld('a');
    const b = await financeWorld('b');
    const first = await ensureFinanceAccount(a.school.id, a.students[0]!.id);
    const fresh = generateAccountNo();
    const seq = [first.accountNo, first.accountNo, fresh];
    vi.spyOn(accountNoSource, 'next').mockImplementation(() => seq.shift() ?? generateAccountNo());
    const second = await ensureFinanceAccount(b.school.id, b.students[0]!.id);
    expect(second.accountNo).not.toBe(first.accountNo);
    expect(String(second.schoolId)).toBe(b.school.id);
    expect(await FinanceAccount.countDocuments({ accountNo: first.accountNo })).toBe(1);
  });

  it('to‘qnashuv tugamasa -> xato (cheksiz sikl yo‘q), yozuv yaratilmaydi', async () => {
    const w = await financeWorld('a');
    const first = await ensureFinanceAccount(w.school.id, w.students[0]!.id);
    vi.spyOn(accountNoSource, 'next').mockReturnValue(first.accountNo);
    await expect(ensureFinanceAccount(w.school.id, w.students[1]!.id)).rejects.toThrow(
      /unikal raqam/,
    );
    expect(await FinanceAccount.countDocuments({ studentId: w.students[1]!.id })).toBe(0);
  });

  it('boshqa maktab o‘quvchisi / yo‘q id / noto‘g‘ri id -> 404, yozuv yo‘q', async () => {
    const a = await financeWorld('a');
    const b = await financeWorld('b');
    for (const sid of [b.students[0]!.id, new Types.ObjectId().toString(), 'xato']) {
      await expect(ensureFinanceAccount(a.school.id, sid)).rejects.toMatchObject({
        status: 404,
      });
    }
    expect(await FinanceAccount.countDocuments({})).toBe(0);
  });

  it('o‘zgarmas: update/delete mongoose orqali rad etiladi', async () => {
    const w = await financeWorld('a');
    const acc = await ensureFinanceAccount(w.school.id, w.students[0]!.id);
    await expect(
      FinanceAccount.updateOne({ _id: acc._id }, { accountNo: '12345674' }),
    ).rejects.toThrow(/o'zgarmas/);
    await expect(FinanceAccount.deleteOne({ _id: acc._id })).rejects.toThrow(/o'zgarmas/);
    expect((await FinanceAccount.findById(acc._id).lean())!.accountNo).toBe(acc.accountNo);
  });

  it('backfill: idempotent, faqat raqamsizlarga, dry-run hech narsa yozmaydi, maktab filtri', async () => {
    const a = await financeWorld('a', { students: 3 });
    const b = await financeWorld('b', { students: 2 });
    const pre = await ensureFinanceAccount(a.school.id, a.students[0]!.id);
    expect(await backfillFinanceAccounts({ dryRun: true })).toEqual({ scanned: 5, created: 4 });
    expect(await FinanceAccount.countDocuments({})).toBe(1);
    expect(await backfillFinanceAccounts({ schoolIds: [b.school.id] })).toEqual({
      scanned: 2,
      created: 2,
    });
    expect(await backfillFinanceAccounts({})).toEqual({ scanned: 5, created: 2 });
    expect(await backfillFinanceAccounts({})).toEqual({ scanned: 5, created: 0 });
    expect(await FinanceAccount.countDocuments({})).toBe(5);
    // oldingi raqam o'zgarmagan
    expect((await ensureFinanceAccount(a.school.id, a.students[0]!.id)).accountNo).toBe(
      pre.accountNo,
    );
  });
});

describe('provider.crypto', () => {
  const S = 'x'.repeat(48);
  it('round-trip; har shifrlash boshqa (tasodifiy IV); last4', () => {
    const k = 'Paycom-SECRET-key-#1&Ўз';
    const e1 = encryptProviderSecret(k, S);
    const e2 = encryptProviderSecret(k, S);
    expect(e1).not.toBe(e2);
    expect(e1).not.toContain('SECRET');
    expect(decryptProviderSecret(e1, S)).toBe(k);
    expect(decryptProviderSecret(e2, S)).toBe(k);
    expect(last4Of(k)).toBe(k.slice(-4));
    // standart secret (env) bilan ham
    expect(decryptProviderSecret(encryptProviderSecret(k))).toBe(k);
  });

  it('boshqa info / boshqa secret bilan ochilmaydi; pii va telegram shifrlari bilan aralashmaydi', () => {
    const e = encryptProviderSecret('kalit', S);
    expect(() => decryptProviderSecret(e, S, 'provider-secrets/v2')).toThrow();
    expect(() => decryptProviderSecret(e, 'y'.repeat(48))).toThrow();
    expect(() => decryptProviderSecret(encryptProviderSecret('kalit', S, 'boshqa'), S)).toThrow();
    // boshqa modul shifrlari provider kaliti bilan ochilmaydi (bir xil manba secret)
    expect(() => decryptProviderSecret(encryptPii('kalit', S), S)).toThrow();
    expect(() => decryptProviderSecret(encryptToken('kalit', S), S)).toThrow();
  });

  it('AAD: boshqa maktab/maydon konteksti bilan ochilmaydi', () => {
    const e = encryptProviderSecret('kalit', S, undefined, 'school-a|payme|keyEnc');
    expect(decryptProviderSecret(e, S, undefined, 'school-a|payme|keyEnc')).toBe('kalit');
    expect(() => decryptProviderSecret(e, S, undefined, 'school-b|payme|keyEnc')).toThrow();
    expect(() => decryptProviderSecret(e, S, undefined, 'school-a|payme|testKeyEnc')).toThrow();
    expect(() => decryptProviderSecret(e, S)).toThrow();
  });

  it('buzilgan auth tag / shifr matni / qisqa qiymat -> xato', () => {
    const e = encryptProviderSecret('kalit-123', S);
    const buf = Buffer.from(e, 'base64');
    const tag = Buffer.from(buf);
    tag[12] ^= 0x01; // auth tag ning birinchi bayti
    expect(() => decryptProviderSecret(tag.toString('base64'), S)).toThrow();
    const ct = Buffer.from(buf);
    ct[ct.length - 1] ^= 0x01;
    expect(() => decryptProviderSecret(ct.toString('base64'), S)).toThrow();
    expect(() => decryptProviderSecret(buf.subarray(0, 28).toString('base64'), S)).toThrow();
    expect(() => encryptProviderSecret('', S)).toThrow();
  });
});

describe('PaymentProviderConfig: keyEnc hech qachon chiqmaydi', () => {
  async function makeConfig() {
    const school = await makeSchool('p');
    return PaymentProviderConfig.create({
      schoolId: school.id,
      provider: 'payme',
      endpointRef: newEndpointRef(),
      status: 'active',
      live: {
        merchantId: 'm-live',
        keyEnc: encryptProviderSecret('LIVEKEY1234'),
        last4: '1234',
        testKeyEnc: encryptProviderSecret('TESTKEY9999'),
      },
      pending: {
        merchantId: 'm-new',
        keyEnc: encryptProviderSecret('PENDKEY5678'),
        last4: '5678',
        testKeyEnc: encryptProviderSecret('PENDTEST0000'),
      },
      history: [{ action: 'submit', at: new Date(), merchantId: 'm-new', last4: '5678' }],
    });
  }

  it('create natijasi, find, lean, toJSON, toObject — hech birida keyEnc/testKeyEnc yo‘q', async () => {
    const created = await makeConfig();
    const fromDb = await PaymentProviderConfig.findById(created._id);
    const lean = await PaymentProviderConfig.findById(created._id).lean();
    const views = [
      JSON.stringify(created),
      JSON.stringify(created.toObject()),
      JSON.stringify(fromDb),
      JSON.stringify(fromDb!.toObject()),
      JSON.stringify(lean),
      JSON.stringify(await PaymentProviderConfig.find({}).lean()),
    ];
    for (const v of views) {
      expect(v).not.toMatch(/keyEnc|testKeyEnc/i);
      expect(v).toContain('1234'); // last4 ko'rinadi
    }
    expect(fromDb!.toJSON().live).toMatchObject({ merchantId: 'm-live', last4: '1234' });
  });

  it('faqat loadProviderConfigWithSecrets bilan o‘qiladi va ochiladi; +select lean da ham chiqmaydi', async () => {
    const c = await makeConfig();
    const d = await loadProviderConfigWithSecrets({ _id: c._id });
    expect(decryptProviderSecret(d!.live!.keyEnc)).toBe('LIVEKEY1234');
    expect(decryptProviderSecret(d!.live!.testKeyEnc!)).toBe('TESTKEY9999');
    expect(decryptProviderSecret(d!.pending!.keyEnc)).toBe('PENDKEY5678');
    const sel = await PaymentProviderConfig.findById(c._id).select('+live.keyEnc').lean();
    expect(JSON.stringify(sel)).not.toMatch(/keyEnc/i);
    // DB da kalit ochiq holda saqlanmagan
    expect(JSON.stringify(d)).not.toContain('LIVEKEY');
  });

  it('save() select qilinmagan hujjatda kalitlarni o‘chirib yubormaydi', async () => {
    const c = await makeConfig();
    const d = await PaymentProviderConfig.findById(c._id);
    d!.status = 'suspended';
    d!.history.push({
      action: 'suspend',
      by: null,
      at: new Date(),
      merchantId: 'm-live',
      last4: '1234',
      note: '',
    });
    await d!.save();
    const back = await loadProviderConfigWithSecrets({ _id: c._id });
    expect(back!.status).toBe('suspended');
    expect(decryptProviderSecret(back!.pending!.keyEnc)).toBe('PENDKEY5678');
    expect(decryptProviderSecret(back!.live!.keyEnc)).toBe('LIVEKEY1234');
  });

  it('aggregate va ota yo‘lni select qilish (live/pending) ham kalitni chiqarmaydi', async () => {
    const c = await makeConfig();
    const agg = await PaymentProviderConfig.aggregate([{ $match: { _id: c._id } }]);
    expect(agg).toHaveLength(1);
    expect(JSON.stringify(agg)).not.toMatch(/keyEnc/i);
    expect(agg[0].live.last4).toBe('1234');
    const sel = await PaymentProviderConfig.findById(c._id).select('live pending').lean();
    expect(JSON.stringify(sel)).not.toMatch(/keyEnc/i);
    const selDoc = await PaymentProviderConfig.findById(c._id).select('live');
    expect(JSON.stringify(selDoc)).not.toMatch(/keyEnc/i);
  });

  it('unique: {schoolId, provider} va endpointRef; endpointRef 24 belgi', async () => {
    const c = await makeConfig();
    expect(c.endpointRef).toMatch(/^[A-Za-z0-9_-]{24}$/);
    await expect(
      PaymentProviderConfig.create({
        schoolId: c.schoolId,
        provider: 'payme',
        endpointRef: newEndpointRef(),
      }),
    ).rejects.toMatchObject({ code: 11000 });
    const other = await makeSchool('q');
    await expect(
      PaymentProviderConfig.create({
        schoolId: other.id,
        provider: 'payme',
        endpointRef: c.endpointRef,
      }),
    ).rejects.toMatchObject({ code: 11000 });
  });
});

describe('ProviderTransaction', () => {
  it('unique {provider, mode, providerTxId}; tiyin = so‘m*100; raw <= 20', async () => {
    const w = await financeWorld('a');
    const base = {
      schoolId: w.school.id,
      provider: 'payme' as const,
      mode: 'live' as 'live' | 'test',
      providerTxId: 'tx-1',
      accountNo: '12345674',
      studentId: w.students[0]!.id,
      amountTiyin: 5_000_000,
      amountSom: 50_000,
      state: 1 as const,
      providerTime: Date.now(),
      createTime: Date.now(),
    };
    await ProviderTransaction.create(base);
    await expect(ProviderTransaction.create(base)).rejects.toMatchObject({ code: 11000 });
    // test rejimi alohida kalit maydoni
    await ProviderTransaction.create({ ...base, mode: 'test' as const });
    await expect(
      ProviderTransaction.create({ ...base, providerTxId: 'tx-2', amountTiyin: 50_000 }),
    ).rejects.toThrow(/amountSom \* 100/);
    await expect(
      ProviderTransaction.create({
        ...base,
        providerTxId: 'tx-3',
        amountSom: 1.5,
        amountTiyin: 150,
      }),
    ).rejects.toThrow();
    await expect(
      ProviderTransaction.create({ ...base, providerTxId: 'tx-5', state: 3 as 1 }),
    ).rejects.toThrow();
    await expect(
      ProviderTransaction.create({ ...base, providerTxId: 'tx-6', accountNo: '0234567' }),
    ).rejects.toThrow();
    const raw = Array.from({ length: 21 }, () => ({ method: 'CheckTransaction', at: new Date() }));
    await expect(
      ProviderTransaction.create({ ...base, providerTxId: 'tx-4', raw }),
    ).rejects.toThrow(/20/);
  });
});

describe('finance.providers ruxsati', () => {
  it('katalogda faqat school_admin uchun; o‘qituvchiga yo‘q', () => {
    expect(permissionsForRole('school_admin')).toContain('finance.providers');
    expect(permissionsForRole('teacher')).not.toContain('finance.providers');
  });

  it('school_admin (hatto barcha finance ruxsatlari bilan) bera olmaydi -> 403; superadmin beradi', async () => {
    const w = await financeWorld('a');
    const other = await makeUser({
      username: 'other',
      role: 'school_admin',
      schoolId: w.school.id,
    });
    const put = (token: string) =>
      request(app)
        .put(`/api/v1/school-admins/${other.id}/permissions`)
        .set(bearer(token))
        .send({ permissions: ['finance.providers'] });
    expect((await put(w.tokens.admin)).status).toBe(403);
    const root = await superToken();
    const ok = await put(root);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.permissions).toContain('finance.providers');
    // o'qituvchiga superadmin ham bera olmaydi
    const t = await request(app)
      .post('/api/v1/teachers')
      .set(bearer(root))
      .set('X-School-Id', w.school.id)
      .send({
        fullName: 'Ustoz Ustozov',
        username: 'ustoz1',
        password: 'Passw0rd1',
        permissions: ['finance.providers'],
      });
    expect(t.status).toBe(400);
  });
});

describe('finance sozlamasi: onlineMin/onlineMax/payme', () => {
  const put = (token: string, schoolId: string, values: object, scope = 'school') =>
    request(app)
      .put('/api/v1/settings/finance')
      .set(bearer(token))
      .send({ scope, schoolId, values });

  it('standartlar; maktab admini yozolmaydi (403); superadmin yozadi; ichma-ich to‘ldiriladi', async () => {
    const w = await financeWorld('a');
    const get = await request(app).get('/api/v1/settings/finance').set(bearer(w.tokens.admin));
    expect(get.status).toBe(200);
    expect(get.body.data.effective).toMatchObject({
      onlineMin: 1_000,
      onlineMax: 20_000_000,
      payme: { accountField: 'account', allowAdvance: true, returnPath: '' },
      paymeIpAllowlist: [],
    });
    expect((await put(w.tokens.admin, w.school.id, { onlineMin: 5_000 })).status).toBe(403);
    expect(
      (await put(w.tokens.admin, w.school.id, { paymeIpAllowlist: ['1.2.3.4'] }, 'global')).status,
    ).toBe(403);
    const root = await superToken();
    const ok = await put(root, w.school.id, {
      enabled: true,
      onlineMin: 5_000,
      payme: { returnPath: '/moliya' },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const after = await request(app).get('/api/v1/settings/finance').set(bearer(w.tokens.admin));
    expect(after.body.data.effective).toMatchObject({
      onlineMin: 5_000,
      onlineMax: 20_000_000,
      payme: { accountField: 'account', allowAdvance: true, returnPath: '/moliya' },
    });
  });

  it('paymeIpAllowlist faqat global: maktab override bo‘lsa ham global yangilanish yetib boradi', async () => {
    const w = await financeWorld('a');
    const root = await superToken();
    // maktab darajasida yozib bo'lmaydi
    expect((await put(root, w.school.id, { paymeIpAllowlist: ['1.2.3.4'] })).status).toBe(400);
    // maktabda payme override bor
    expect(
      (await put(root, w.school.id, { enabled: true, payme: { allowAdvance: false } })).status,
    ).toBe(200);
    const list = ['185.234.113.1', '10.0.0.0/8', '2001:db8::/32'];
    const g = await put(root, w.school.id, { paymeIpAllowlist: list }, 'global');
    expect(g.status, JSON.stringify(g.body)).toBe(200);
    const eff = await request(app).get('/api/v1/settings/finance').set(bearer(w.tokens.admin));
    expect(eff.body.data.effective.paymeIpAllowlist).toEqual(list);
    expect(eff.body.data.effective.payme.allowAdvance).toBe(false);
    // keyin global yangilansa ham maktabga yetadi
    await put(root, w.school.id, { paymeIpAllowlist: ['185.234.113.2'] }, 'global');
    const eff2 = await request(app).get('/api/v1/settings/finance').set(bearer(w.tokens.admin));
    expect(eff2.body.data.effective.paymeIpAllowlist).toEqual(['185.234.113.2']);
  });

  it('validatsiya: min>max, noto‘g‘ri IP/CIDR, tashqi returnPath, accountField', async () => {
    const w = await financeWorld('a');
    const root = await superToken();
    const bad: [object, 'school' | 'global'][] = [
      [{ onlineMin: 30_000_000 }, 'school'],
      [{ onlineMin: 10_000, onlineMax: 5_000 }, 'school'],
      [{ onlineMin: 0 }, 'school'],
      [{ onlineMax: 1.5 }, 'school'],
      [{ paymeIpAllowlist: ['300.1.1.1'] }, 'global'],
      [{ paymeIpAllowlist: ['1.2.3.4/33'] }, 'global'],
      [{ paymeIpAllowlist: ['0.0.0.0/0'] }, 'global'],
      [{ paymeIpAllowlist: ['::/0'] }, 'global'],
      [{ paymeIpAllowlist: ['fe80::1%eth0'] }, 'global'],
      [{ paymeIpAllowlist: ['evil.com'] }, 'global'],
      [{ paymeIpAllowlist: ['1.2.3.4', '1.2.3.4'] }, 'global'],
      [{ payme: { returnPath: 'https://evil.com' } }, 'school'],
      [{ payme: { returnPath: '//evil.com' } }, 'school'],
      [{ payme: { returnPath: '/a//evil.com' } }, 'school'],
      [{ payme: { returnPath: '/\\evil.com' } }, 'school'],
      [{ payme: { returnPath: '/%2F%2Fevil.com' } }, 'school'],
      [{ payme: { accountField: 'Account Field' } }, 'school'],
    ];
    for (const [values, scope] of bad) {
      const r = await put(root, w.school.id, values, scope);
      expect(r.status, JSON.stringify(values)).toBe(400);
    }
  });

  it('global onlineMax maktab override onlineMin dan past bo‘la olmaydi', async () => {
    const w = await financeWorld('a');
    const root = await superToken();
    expect((await put(root, w.school.id, { onlineMin: 5_000_000 })).status).toBe(200);
    const r = await put(root, w.school.id, { onlineMax: 4_000_000 }, 'global');
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
  });
});

describe('Payme/Click yozuvini admin storno qila olmaydi', () => {
  it('payme va click to‘lovi: finance.approve li admin ham, superadmin ham -> 409; jurnal o‘zgarmaydi', async () => {
    const w = await financeWorld('a');
    const both = await makeStaff(w.school.id, 'both', ['finance.cash', 'finance.approve']);
    const root = await superToken();
    const sid = w.students[0]!.id;
    const ctx = systemCtx(w.school.id);
    for (const method of ['payme', 'click'] as const) {
      const [e] = await ledgerService.post(
        [
          {
            studentId: sid,
            type: 'payment',
            amount: -50_000,
            method,
            providerTxId: `${method}-tx-1`,
            idempotencyKey: `${method}:tx-1`,
          },
        ],
        ctx,
      );
      for (const [token, school] of [
        [both.token, undefined],
        [root, w.school.id],
      ] as const) {
        const r = await fin(token, school).post(`/entries/${e!.id}/reverse`, {
          reason: 'xato kiritilgan',
        });
        expect(r.status, JSON.stringify(r.body)).toBe(409);
        expect(r.body.error.message).toMatch(/Onlayn to'lov/);
      }
      const fresh = await LedgerEntry.findById(e!.id).lean();
      expect(fresh!.reversedById ?? null).toBeNull();
    }
    expect(await LedgerEntry.countDocuments({ type: 'reversal' })).toBe(0);
    // ichki yo'l (ledgerService.reverse) ham allowOnline siz rad etadi; webhook yo'li ruxsat bilan o'tadi
    const pm = await LedgerEntry.findOne({ method: 'payme' });
    await expect(ledgerService.reverse(pm!.id, 'sinov sababi', ctx)).rejects.toMatchObject({
      status: 409,
    });
    const ok = await ledgerService.reverse(pm!.id, 'Payme bekor qildi', ctx, { allowOnline: true });
    expect(ok.type).toBe('reversal');
  });

  it('kassa (naqd) to‘lovi avvalgidek storno qilinadi (regressiya)', async () => {
    const w = await financeWorld('a');
    const both = await makeStaff(w.school.id, 'both', ['finance.cash', 'finance.approve']);
    const [e] = await ledgerService.post(
      [
        {
          studentId: w.students[0]!.id,
          type: 'payment',
          amount: -40_000,
          method: 'cash',
          idempotencyKey: `cash-${new Types.ObjectId()}`,
        },
      ],
      systemCtx(w.school.id),
    );
    const r = await fin(both.token).post(`/entries/${e!.id}/reverse`, {
      reason: 'xato kiritilgan',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });
});
