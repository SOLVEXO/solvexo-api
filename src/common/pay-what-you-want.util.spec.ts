import { isPayWhatYouWant, normalizePayWhatYouWant, resolvePayWhatYouWantPrice } from './pay-what-you-want.util';

const product = (over: any = {}) => ({ name: 'Beat pack', type: 'digital', payWhatYouWant: { enabled: true, minPrice: 5 }, ...over });

describe('pay what you want', () => {
  it('is only on for digital products that switched it on', () => {
    expect(isPayWhatYouWant(product())).toBe(true);
    expect(isPayWhatYouWant(product({ type: 'physical' }))).toBe(false);
    expect(isPayWhatYouWant(product({ payWhatYouWant: { enabled: false, minPrice: 0 } }))).toBe(false);
    expect(isPayWhatYouWant({ type: 'digital' })).toBe(false);
  });

  it('uses the listed (suggested) price when the buyer types nothing', () => {
    expect(resolvePayWhatYouWantPrice(product(), undefined, 12)).toBe(12);
    expect(resolvePayWhatYouWantPrice(product(), null, 12)).toBe(12);
  });

  it('a suggested price under the minimum is lifted to the minimum', () => {
    expect(resolvePayWhatYouWantPrice(product(), undefined, 3)).toBe(5);
  });

  it('takes the buyer amount, rounded to cents, at or above the minimum', () => {
    expect(resolvePayWhatYouWantPrice(product(), 20, 12)).toBe(20);
    expect(resolvePayWhatYouWantPrice(product(), 5, 12)).toBe(5);
    expect(resolvePayWhatYouWantPrice(product(), '7.456', 12)).toBe(7.46);
  });

  it('refuses amounts under the minimum, non-numbers and absurd amounts', () => {
    expect(() => resolvePayWhatYouWantPrice(product(), 4.99, 12)).toThrow('minimum price');
    expect(() => resolvePayWhatYouWantPrice(product(), -1, 12)).toThrow();
    expect(() => resolvePayWhatYouWantPrice(product(), 'abc', 12)).toThrow('valid amount');
    expect(() => resolvePayWhatYouWantPrice(product(), NaN, 12)).toThrow();
    expect(() => resolvePayWhatYouWantPrice(product(), Infinity, 12)).toThrow();
    expect(() => resolvePayWhatYouWantPrice(product(), 2_000_000, 12)).toThrow('too large');
  });

  it('a zero total is never possible: the minimum must be at least 1 while the setting is on', () => {
    expect(() => normalizePayWhatYouWant({ enabled: true, minPrice: 0 })).toThrow('at least 1');
    expect(() => normalizePayWhatYouWant({ enabled: true })).toThrow('at least 1');
    expect(normalizePayWhatYouWant({ enabled: false })).toEqual({ enabled: false, minPrice: 0 });
  });

  it('ignores the amount for any product without the setting (nobody can lower a normal price)', () => {
    expect(resolvePayWhatYouWantPrice(product({ payWhatYouWant: { enabled: false, minPrice: 0 } }), 0.01, 12)).toBe(12);
    expect(resolvePayWhatYouWantPrice(product({ type: 'physical' }), 0.01, 12)).toBe(12);
  });

  it('normalises the seller setting and keeps the old value when the update does not mention it', () => {
    expect(normalizePayWhatYouWant({ enabled: true, minPrice: '3.456' })).toEqual({ enabled: true, minPrice: 3.46 });
    expect(normalizePayWhatYouWant(undefined, { enabled: true, minPrice: 9 })).toEqual({ enabled: true, minPrice: 9 });
    expect(normalizePayWhatYouWant(undefined)).toEqual({ enabled: false, minPrice: 0 });
    expect(() => normalizePayWhatYouWant({ enabled: true, minPrice: -1 })).toThrow();
    expect(() => normalizePayWhatYouWant({ enabled: true, minPrice: 'x' })).toThrow();
    expect(() => normalizePayWhatYouWant('yes')).toThrow();
  });
});
