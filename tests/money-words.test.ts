import { describe, expect, it } from 'vitest';
import { somInWords } from '../src/utils/money-words';

describe('somInWords (o‘zbekcha so‘z bilan summa)', () => {
  it.each([
    [0, 'nol'],
    [1, 'bir'],
    [10, "o'n"],
    [15, "o'n besh"],
    [21, 'yigirma bir'],
    [90, "to'qson"],
    [100, 'bir yuz'],
    [101, 'bir yuz bir'],
    [999, "to'qqiz yuz to'qson to'qqiz"],
    [1000, 'bir ming'],
    [1001, 'bir ming bir'],
    [12_345, "o'n ikki ming uch yuz qirq besh"],
    [100_000, 'bir yuz ming'],
    [1_000_000, 'bir million'],
    [1_000_001, 'bir million bir'],
    [2_500_000, 'ikki million besh yuz ming'],
    [1_000_000_000, 'bir milliard'],
    [
      999_999_999_999,
      "to'qqiz yuz to'qson to'qqiz milliard to'qqiz yuz to'qson to'qqiz million to'qqiz yuz to'qson to'qqiz ming to'qqiz yuz to'qson to'qqiz",
    ],
    [1_000_000_000_000, 'bir trillion'],
  ])('%i -> %s', (n, words) => {
    expect(somInWords(n)).toBe(words);
  });

  it('manfiy, kasr va xavfsiz bo‘lmagan sonlar rad etiladi', () => {
    for (const bad of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
      expect(() => somInWords(bad)).toThrow();
  });
});
