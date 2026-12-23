import { isQuoteToken, newQuoteToken, normalizeQuoteLines, quoteState, quoteValidUntil } from './quote.util';

describe('quotes', () => {
  it('sums the lines and keeps ids', () => {
    const r = normalizeQuoteLines([{ label: ' Deposit ', amount: 100.456 }, { label: 'On delivery', amount: 200, paid: true }]);
    expect(r.total).toBe(300.46);
    expect(r.lines[0].label).toBe('Deposit');
    expect(r.lines[1].paid).toBe(true);
    expect(r.lines[0].id.length).toBe(12);
  });
  it('refuses empty, nameless, negative and zero-total lines', () => {
    expect(() => normalizeQuoteLines([])).toThrow();
    expect(() => normalizeQuoteLines([{ label: '', amount: 5 }])).toThrow();
    expect(() => normalizeQuoteLines([{ label: 'x', amount: -1 }])).toThrow();
    expect(() => normalizeQuoteLines([{ label: 'x', amount: 0 }])).toThrow();
    expect(() => normalizeQuoteLines('nope')).toThrow();
  });
  it('tokens are 24 hex and validated', () => {
    expect(isQuoteToken(newQuoteToken())).toBe(true);
    expect(isQuoteToken('abc')).toBe(false);
    expect(isQuoteToken({ $gt: '' })).toBe(false);
  });
  it('valid-until is clamped and expiry is computed', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    expect(quoteValidUntil(500, now).getTime() - now.getTime()).toBe(90 * 86_400_000);
    expect(quoteValidUntil(undefined, now).getTime() - now.getTime()).toBe(14 * 86_400_000);
    expect(quoteState({ status: 'quoted', validUntil: new Date('2025-12-31') }, now)).toBe('expired');
    expect(quoteState({ status: 'accepted', validUntil: new Date('2025-12-31') }, now)).toBe('accepted');
  });
});
