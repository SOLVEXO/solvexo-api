import { isScaleReservedPrefix, generateInStoreEan13, gs1CheckDigit, isInStoreEan13, isValidGs1, validateBarcode } from './barcode.util';

describe('barcode.util', () => {
  it('GS1 check digit matches published examples', () => {
    expect(gs1CheckDigit('400638133393')).toBe(1); // EAN-13 4006381333931
    expect(gs1CheckDigit('036000291452')).toBe(2); // UPC-A 036000291452
    expect(gs1CheckDigit('9638507')).toBe(4); // EAN-8 96385074
    expect(isValidGs1('4006381333931') && isValidGs1('036000291452') && isValidGs1('96385074')).toBe(true);
    expect(isValidGs1('4006381333932')).toBe(false);
  });

  describe('validateBarcode', () => {
    it('13 / 12 / 8 digits need a correct check digit, and say which digit is expected', () => {
      expect(validateBarcode('4006381333931')).toEqual({ ok: true, value: '4006381333931', kind: 'ean13' });
      expect(validateBarcode('036000291452')).toEqual({ ok: true, value: '036000291452', kind: 'upca' });
      expect(validateBarcode('96385074')).toEqual({ ok: true, value: '96385074', kind: 'ean8' });
      const bad = validateBarcode('4006381333932');
      expect(bad).toMatchObject({ ok: false, code: 'BARCODE_BAD_CHECK_DIGIT', expectedCheckDigit: 1 });
      expect((bad as any).message).toContain('EAN-13');
      expect(validateBarcode('036000291453')).toMatchObject({ ok: false, code: 'BARCODE_BAD_CHECK_DIGIT' });
      expect(validateBarcode('96385075')).toMatchObject({ ok: false, code: 'BARCODE_BAD_CHECK_DIGIT' });
    });
    it('anything else is free Code 128 text (other digit lengths too), trimmed', () => {
      expect(validateBarcode('  SKU-123/A  ')).toEqual({ ok: true, value: 'SKU-123/A', kind: 'code128' });
      expect(validateBarcode('12345')).toEqual({ ok: true, value: '12345', kind: 'code128' });
      expect(validateBarcode(1234567)).toMatchObject({ ok: true, kind: 'code128' });
    });
    it('refuses empty, too long and non-ASCII (a barcode cannot hold Urdu)', () => {
      expect(validateBarcode('   ')).toMatchObject({ ok: false, code: 'BARCODE_EMPTY' });
      expect(validateBarcode(undefined)).toMatchObject({ ok: false, code: 'BARCODE_EMPTY' });
      expect(validateBarcode('x'.repeat(65))).toMatchObject({ ok: false, code: 'BARCODE_TOO_LONG' });
      expect(validateBarcode('چائے')).toMatchObject({ ok: false, code: 'BARCODE_BAD_CHARACTERS' });
      expect(validateBarcode('a\tb')).toMatchObject({ ok: false, code: 'BARCODE_BAD_CHARACTERS' });
    });
  });

  describe('generateInStoreEan13', () => {
    it('always 13 digits, prefix 20–29 (GS1 restricted circulation), a correct check digit', () => {
      for (let i = 0; i < 500; i++) {
        const c = generateInStoreEan13();
        expect(c).toMatch(/^2\d{12}$/);
        expect(isValidGs1(c)).toBe(true);
        expect(isInStoreEan13(c)).toBe(true);
        expect(validateBarcode(c)).toMatchObject({ ok: true, kind: 'ean13' });
      }
    });
    it('is deterministic for a given random source and pads small numbers', () => {
      expect(generateInStoreEan13(() => 1)).toBe('2000000000015');
      expect(generateInStoreEan13(() => 99_999_999_999)).toMatch(/^2999999999999\d$|^2\d{12}$/);
    });
    it('is not constant (different draws → different codes)', () => {
      expect(new Set(Array.from({ length: 200 }, () => generateInStoreEan13())).size).toBeGreaterThan(190);
    });
  });
});

describe('L7 scale prefixes', () => {
  it('never generates 21/22/23 and flags them as reserved', () => {
    for (const first of [0, 1, 2, 3, 4, 9]) {
      const code = generateInStoreEan13(() => first * 10_000_000_000 + 12345);
      expect(isScaleReservedPrefix(code)).toBe(false);
      expect(isInStoreEan13(code)).toBe(true);
    }
    expect(isScaleReservedPrefix('2112345000000')).toBe(true);
    expect(isScaleReservedPrefix('2012345000000')).toBe(false);
  });
});
