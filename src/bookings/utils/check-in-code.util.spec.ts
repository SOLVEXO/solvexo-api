import { checkInStatusAllowed, generateCheckInCode, normalizeCheckInCode } from './check-in-code.util';

describe('check-in code', () => {
  it('has the BK-XXXX-XXXX shape and no look-alike characters', () => {
    for (let i = 0; i < 200; i++) {
      const c = generateCheckInCode();
      expect(c).toMatch(/^BK-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    }
  });

  it('codes do not repeat in a normal run', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) seen.add(generateCheckInCode());
    expect(seen.size).toBe(2000);
  });

  it('typed text is brought back to the real code', () => {
    expect(normalizeCheckInCode('bk-ab2c-d3ef')).toBe('BK-AB2C-D3EF');
    expect(normalizeCheckInCode(' BK AB2C D3EF ')).toBe('BK-AB2C-D3EF');
    expect(normalizeCheckInCode('bkab2cd3ef')).toBe('BK-AB2C-D3EF');
  });

  it('junk stays junk, never a valid code', () => {
    expect(normalizeCheckInCode(null)).toBe('');
    expect(normalizeCheckInCode('hello')).toBe('HELLO');
    expect(normalizeCheckInCode('BK-1234')).not.toMatch(/^BK-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  });

  it('only confirmed or completed appointments may be admitted', () => {
    expect(checkInStatusAllowed('confirmed')).toBe(true);
    expect(checkInStatusAllowed('completed')).toBe(true);
    for (const s of ['pending_payment', 'cancelled_by_buyer', 'cancelled_by_seller', 'no_show']) expect(checkInStatusAllowed(s)).toBe(false);
  });
});
