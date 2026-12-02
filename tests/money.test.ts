import { describe, expect, it } from 'vitest';
import { AppError } from '../src/core/errors';
import {
  applyPercent,
  assertSignedSom,
  assertSom,
  formatSom,
  fromTiyin,
  MAX_SOM,
  parseSom,
  somSchema,
  toTiyin,
} from '../src/utils/money';

describe('parseSom', () => {
  it("to'g'ri qiymatlar", () => {
    expect(parseSom('0')).toBe(0);
    expect(parseSom('500000')).toBe(500000);
    expect(parseSom('500000.00')).toBe(500000);
    expect(parseSom('500000.0')).toBe(500000);
    expect(parseSom(1250000)).toBe(1250000);
    expect(parseSom(String(MAX_SOM))).toBe(MAX_SOM);
    expect(parseSom(MAX_SOM)).toBe(MAX_SOM);
  });
  it('MAX_SOM (1e12) dan katta summa rad', () => {
    expect(() => parseSom(String(MAX_SOM + 1))).toThrow(AppError);
    expect(() => parseSom(MAX_SOM + 1)).toThrow(AppError);
    expect(() => parseSom(String(Number.MAX_SAFE_INTEGER))).toThrow(AppError);
  });
  it.each([
    '500000.5',
    '500000.50',
    '500000.000',
    '1e5',
    '1E5',
    '-1',
    '+5',
    '',
    ' ',
    '1 000',
    ' 100',
    '100 ',
    '1,000',
    '.5',
    '5.',
    '.00',
    '007',
    '0x10',
    'abc',
    'NaN',
    'Infinity',
    '9007199254740992',
    '99999999999999999999',
  ])('rad: %j', (s) => {
    expect(() => parseSom(s)).toThrow(AppError);
  });
  it.each([NaN, Infinity, -Infinity, -1, 1.5, 0.1 + 0.2, Number.MAX_SAFE_INTEGER + 1, 1e21])(
    'rad (number): %s',
    (n) => {
      expect(() => parseSom(n)).toThrow(AppError);
    },
  );
  it('string/number bo`lmagan kirish rad', () => {
    expect(() => parseSom(null as never)).toThrow(AppError);
    expect(() => parseSom(undefined as never)).toThrow(AppError);
  });
});

describe('tiyin', () => {
  it('fromTiyin / toTiyin', () => {
    expect(fromTiyin(0)).toBe(0);
    expect(fromTiyin(50000000)).toBe(500000);
    expect(toTiyin(500000)).toBe(50000000);
    expect(fromTiyin(toTiyin(1e12))).toBe(1e12);
  });
  it('100 ga bo`linmasa va noto`g`ri bo`lsa xato', () => {
    expect(() => fromTiyin(150)).toThrow(AppError);
    expect(() => fromTiyin(1)).toThrow(AppError);
    expect(() => fromTiyin(-100)).toThrow(AppError);
    expect(() => fromTiyin(100.5)).toThrow(AppError);
    expect(() => fromTiyin(NaN)).toThrow(AppError);
    expect(() => toTiyin(1.5)).toThrow(AppError);
    expect(() => toTiyin(-1)).toThrow(AppError);
    expect(() => toTiyin(1e12 + 1)).toThrow(AppError);
  });
});

describe('assertSom / assertSignedSom / somSchema', () => {
  it('chegaralar', () => {
    expect(assertSom(0)).toBe(0);
    expect(assertSom(1e12)).toBe(1e12);
    expect(() => assertSom(1e12 + 1)).toThrow(AppError);
    expect(() => assertSom(-1)).toThrow(AppError);
    expect(() => assertSom(0.5)).toThrow(AppError);
    expect(() => assertSom(NaN)).toThrow(AppError);
    expect(() => assertSom(Infinity)).toThrow(AppError);
    expect(assertSignedSom(-1e12)).toBe(-1e12);
    expect(assertSignedSom(-5)).toBe(-5);
    expect(() => assertSignedSom(-1e12 - 1)).toThrow(AppError);
    expect(() => assertSignedSom(1.1)).toThrow(AppError);
  });
  it('somSchema', () => {
    expect(somSchema.safeParse(0).success).toBe(true);
    expect(somSchema.safeParse(1e12).success).toBe(true);
    expect(somSchema.safeParse(1e12 + 1).success).toBe(false);
    expect(somSchema.safeParse(-1).success).toBe(false);
    expect(somSchema.safeParse(1.5).success).toBe(false);
    expect(somSchema.safeParse('100').success).toBe(false);
  });
});

describe('formatSom', () => {
  it('guruhlash', () => {
    expect(formatSom(0)).toBe('0');
    expect(formatSom(999)).toBe('999');
    expect(formatSom(1000)).toBe('1 000');
    expect(formatSom(1250000)).toBe('1 250 000');
    expect(formatSom(-1250000)).toBe('-1 250 000');
    expect(formatSom(1e12)).toBe('1 000 000 000 000');
    expect(() => formatSom(1.5)).toThrow(AppError);
  });
});

describe('applyPercent', () => {
  it('asosiy hisob (pastga, 100 qadam)', () => {
    expect(applyPercent(1250000, 10)).toEqual({ gross: 1250000, discount: 125000, net: 1125000 });
    expect(applyPercent(150000, 12.5)).toEqual({ gross: 150000, discount: 18700, net: 131300 }); // 18750 -> 18700
    expect(applyPercent(150000, 0)).toEqual({ gross: 150000, discount: 0, net: 150000 });
    expect(applyPercent(150000, 100)).toEqual({ gross: 150000, discount: 150000, net: 0 });
  });
  it('rejimlar', () => {
    expect(applyPercent(150000, 12.5, 100, 'floor').discount).toBe(18700);
    expect(applyPercent(150000, 12.5, 100, 'ceil').discount).toBe(18800);
    expect(applyPercent(150000, 12.5, 100, 'round').discount).toBe(18800); // 187.5 -> 188
    expect(applyPercent(1000, 12.34, 1, 'round').discount).toBe(123);
    expect(applyPercent(1000, 12.34, 1, 'ceil').discount).toBe(124);
    expect(applyPercent(1000, 12.34, 1, 'floor').discount).toBe(123);
  });
  it('100% to`liq chegirma, ceil gross dan oshmaydi', () => {
    expect(applyPercent(99, 100).net).toBe(0);
    expect(applyPercent(150, 99.99, 100, 'ceil').discount).toBeLessThanOrEqual(150);
    expect(applyPercent(1, 50, 100, 'ceil')).toEqual({ gross: 1, discount: 1, net: 0 });
  });
  it('1e12 da aniq (BigInt)', () => {
    expect(applyPercent(1e12, 33.33)).toEqual({
      gross: 1e12,
      discount: 333300000000,
      net: 666700000000,
    });
    expect(applyPercent(1e12, 99.99).discount + applyPercent(1e12, 99.99).net).toBe(1e12);
  });
  it('noto`g`ri kirish', () => {
    expect(() => applyPercent(1000, -1)).toThrow(AppError);
    expect(() => applyPercent(1000, 100.01)).toThrow(AppError);
    expect(() => applyPercent(1000, NaN)).toThrow(AppError);
    expect(() => applyPercent(1000, Infinity)).toThrow(AppError);
    expect(() => applyPercent(1000, 12.345)).toThrow(AppError);
    expect(() => applyPercent(1.5, 10)).toThrow(AppError);
    expect(() => applyPercent(-1, 10)).toThrow(AppError);
    expect(() => applyPercent(1000, 10, 0)).toThrow(AppError);
    expect(() => applyPercent(1000, 10, 1.5)).toThrow(AppError);
    expect(() => applyPercent(1000, 10, 100, 'x' as never)).toThrow(AppError);
  });
  it('INVARIANT: discount + net === gross, butun, >= 0, discount <= gross', () => {
    const grosses = [0, 1, 99, 100, 150000, 1250000, 999999999];
    const pcts = [...Array.from({ length: 101 }, (_, i) => i), 12.5, 33.33];
    for (const gross of grosses) {
      for (const pct of pcts) {
        for (const mode of ['floor', 'round', 'ceil'] as const) {
          for (const step of [1, 100]) {
            const r = applyPercent(gross, pct, step, mode);
            const ctx = `gross=${gross} pct=${pct} mode=${mode} step=${step}`;
            expect(r.discount + r.net, ctx).toBe(gross);
            expect(Number.isInteger(r.discount) && Number.isInteger(r.net), ctx).toBe(true);
            expect(r.discount, ctx).toBeGreaterThanOrEqual(0);
            expect(r.net, ctx).toBeGreaterThanOrEqual(0);
            expect(r.discount, ctx).toBeLessThanOrEqual(gross);
            if (pct < 100) expect(r.discount % step === 0 || r.discount === gross, ctx).toBe(true);
          }
        }
      }
    }
  });
});
