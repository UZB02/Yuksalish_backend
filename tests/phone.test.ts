import { describe, expect, it } from 'vitest';
import { isUzMobile, maskPhoneValue, normalizeUzPhone, parseUzPhone } from '../src/utils/phone';

describe('normalizeUzPhone', () => {
  it.each([
    ['+998901234567', '+998901234567'],
    ['+998 90 123 45 67', '+998901234567'],
    ['+998 (90) 123-45-67', '+998901234567'],
    ['998901234567', '+998901234567'],
    ['00998901234567', '+998901234567'],
    ['901234567', '+998901234567'],
    ['90 123 45 67', '+998901234567'],
    ['(90) 123-45-67', '+998901234567'],
    ['8 (90) 123-45-67', '+998901234567'],
    ['  +998 71 234 56 78 ', '+998712345678'],
    ['otasi: 90 123 45 67', '+998901234567'],
  ])('%s -> %s', (raw, expected) => {
    expect(normalizeUzPhone(raw)).toBe(expected);
  });

  it.each([
    [null, 'empty'],
    [undefined, 'empty'],
    ['', 'empty'],
    ['   ', 'empty'],
    ['12345', 'invalid'],
    ['1234567890', 'invalid'],
    ['012345678', 'invalid'],
    ['+998 01 234 56 78', 'invalid'],
    ['+99890123456', 'invalid'],
    ['+7 916 123 45 67', 'foreign'],
    ['+1 202 555 0172', 'foreign'],
    ['0079161234567', 'foreign'],
    ['90 123 45 67, 93 765 43 21', 'multiple'],
    ['901234567 / 931234567', 'multiple'],
    ['+998901234567 +998931234567', 'multiple'],
    ["yo'q", 'invalid'],
  ])('%s -> null (%s)', (raw, issue) => {
    expect(parseUzPhone(raw)).toEqual({ phone: null, issue });
  });
});

describe('isUzMobile', () => {
  it('mobil operator kodlari', () => {
    for (const code of [
      '20',
      '33',
      '50',
      '55',
      '77',
      '88',
      '90',
      '91',
      '93',
      '94',
      '95',
      '97',
      '98',
      '99',
    ]) {
      expect(isUzMobile(`+998${code}1234567`)).toBe(true);
    }
  });
  it("shahar raqami va noto'g'ri format mobil emas", () => {
    expect(isUzMobile('+998712345678')).toBe(false);
    expect(isUzMobile('+99890123456')).toBe(false);
    expect(isUzMobile('901234567')).toBe(false);
  });
});

describe('maskPhoneValue', () => {
  it('normallashtirilgan raqamda faqat kod va oxirgi 2 raqam qoladi', () => {
    expect(maskPhoneValue('+998901234567')).toBe('+99890*****67');
  });
  it('erkin matnda oxirgi 2 raqamdan boshqasi yashiriladi', () => {
    expect(maskPhoneValue('90 123-45-67')).toBe('** ***-**-67');
    expect(maskPhoneValue('+7 916 123')).toBe('+* *** *23');
  });
});
