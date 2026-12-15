import { copiesLeft, countCopiesSold } from './digital-copies.util';
import { normalizeCopiesLimit } from '../products/digital-input.util';

/** An order model whose aggregate answers with a fixed total and remembers the pipeline it got. */
const orders = (sold: number | null) => {
  const pipelines: any[][] = [];
  return { pipelines, aggregate: async (p: any[]) => { pipelines.push(p); return sold === null ? [] : [{ _id: null, sold }]; } };
};
const product = (copiesLimit: any, over: any = {}) => ({ _id: 'p1', storeId: 's1', type: 'digital', digital: { copiesLimit }, ...over });

describe('copies limit', () => {
  it('counts the lines of this product in this store and skips cancelled and refunded ones', async () => {
    const m = orders(7);
    expect(await countCopiesSold(m, 's1', 'p1')).toBe(7);
    const stages = JSON.stringify(m.pipelines[0]);
    expect(stages).toContain('"cancelled","refunded"');
    expect(stages).toContain('sellerOrders.storeId');
  });

  it('no sales yet counts as 0', async () => { expect(await countCopiesSold(orders(null), 's1', 'p1')).toBe(0); });

  it('copies left = limit minus sold, never below 0', async () => {
    expect(await copiesLeft(orders(37), product(500))).toBe(463);
    expect(await copiesLeft(orders(500), product(500))).toBe(0);
    expect(await copiesLeft(orders(520), product(500))).toBe(0);
  });

  it('no limit, or a non digital product, means unlimited and never reads the orders', async () => {
    const m = orders(99);
    expect(await copiesLeft(m, product(null))).toBeNull();
    expect(await copiesLeft(m, product(undefined))).toBeNull();
    expect(await copiesLeft(m, product(500, { type: 'physical' }))).toBeNull();
    expect(m.pipelines.length).toBe(0);
  });
});

describe('normalizeCopiesLimit', () => {
  it('keeps the old value when nothing is sent, clears it with null or empty', () => {
    expect(normalizeCopiesLimit(undefined, 50)).toBe(50);
    expect(normalizeCopiesLimit(undefined, undefined)).toBeNull();
    expect(normalizeCopiesLimit(null, 50)).toBeNull();
    expect(normalizeCopiesLimit('', 50)).toBeNull();
  });
  it('accepts a whole number from 1 and refuses anything else', () => {
    expect(normalizeCopiesLimit('500')).toBe(500);
    for (const bad of [0, -3, 1.5, 'abc', 10_000_001]) expect(() => normalizeCopiesLimit(bad)).toThrow();
  });
});
