/* eslint-disable prettier/prettier */
import { sanitizePriceOptions, priceLinesFor } from './utils/price-options.util';

describe('price options', () => {
  const opts = sanitizePriceOptions([
    { name: 'Adult', price: 100 },
    { name: 'Child', price: 60, min: 0, max: 4 },
    { name: 'Guide', price: 0, min: 1, max: 1 },
  ]);

  it('cleans what a seller sends', () => {
    expect(opts.map((o) => o.name)).toEqual(['Adult', 'Child', 'Guide']);
    expect(opts[0].max).toBe(50);
    expect(opts[0].id).toMatch(/^[a-f0-9]{10}$/);
    expect(sanitizePriceOptions('nope')).toEqual([]);
    expect(sanitizePriceOptions([{ name: '', price: 5 }])).toEqual([]);
  });
  it('refuses a bad price, a duplicate name and min above max', () => {
    expect(() => sanitizePriceOptions([{ name: 'A', price: -1 }])).toThrow();
    expect(() => sanitizePriceOptions([{ name: 'A', price: 1 }, { name: 'a', price: 2 }])).toThrow();
    expect(() => sanitizePriceOptions([{ name: 'A', price: 1, min: 5, max: 2 }])).toThrow();
  });
  it('keeps an id the seller already has', () => {
    const again = sanitizePriceOptions(opts);
    expect(again.map((o) => o.id)).toEqual(opts.map((o) => o.id));
  });
  it('adds up quantities times prices and counts the people', () => {
    const r = priceLinesFor(opts, [{ id: opts[0].id, qty: 2 }, { id: opts[1].id, qty: 3 }, { id: opts[2].id, qty: 1 }]);
    expect(r.people).toBe(6);
    expect(r.base).toBe(380);
    expect(r.lines.map((l) => l.qty)).toEqual([2, 3, 1]);
  });
  it('enforces min and max per option', () => {
    expect(() => priceLinesFor(opts, [{ id: opts[0].id, qty: 1 }])).toThrow(); // the required guide is missing
    expect(() => priceLinesFor(opts, [{ id: opts[2].id, qty: 1 }, { id: opts[1].id, qty: 5 }])).toThrow(); // too many children
  });
  it('rejects an unknown option and an empty pick', () => {
    expect(() => priceLinesFor(opts, [{ id: 'ffffffffff', qty: 1 }])).toThrow();
    expect(() => priceLinesFor([opts[0]], [])).toThrow();
  });
  it('ignores junk quantities', () => {
    const r = priceLinesFor([opts[0]], [{ id: opts[0].id, qty: 2 }, { id: opts[0].id, qty: -4 }, { id: opts[0].id, qty: 'x' }]);
    expect(r.people).toBe(2);
  });
});
