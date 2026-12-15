import { effectiveTiers, normalizeQuantityTiers, pickTier, tierUnitPrice } from './quantity-offers.util';

const tiers = normalizeQuantityTiers([
  { qty: 1, label: 'SINGLE', type: 'percent', value: 0 },
  { qty: 2, label: '2 PCS', type: 'percent', value: 5 },
  { qty: 3, label: '3 PCS', type: 'fixed', value: 1200 },
]);

describe('quantity offers', () => {
  it('picks the highest reached tier', () => {
    expect(pickTier(tiers, 1)!.label).toBe('SINGLE');
    expect(pickTier(tiers, 2)!.label).toBe('2 PCS');
    expect(pickTier(tiers, 5)!.label).toBe('3 PCS');
    expect(pickTier([], 2)).toBe(null);
  });

  it('prices one unit: percent and fixed total', () => {
    expect(tierUnitPrice(464, tiers[1])).toBe(440.8);
    expect(tierUnitPrice(464, tiers[2])).toBe(400);
    expect(tierUnitPrice(300, tiers[2])).toBe(300); // never above the normal price
  });

  it('rejects bad tiers', () => {
    expect(() => normalizeQuantityTiers([{ qty: 2, type: 'percent', value: 5 }, { qty: 2, type: 'percent', value: 8 }])).toThrow();
    expect(() => normalizeQuantityTiers([{ qty: 2, type: 'percent', value: 100 }])).toThrow();
    expect(() => normalizeQuantityTiers([{ qty: 0, type: 'percent', value: 5 }])).toThrow();
    expect(() => normalizeQuantityTiers([{ qty: 2, type: 'fixed', value: 0 }])).toThrow();
  });

  it('product offer wins over the store-wide rule; collections limit it', () => {
    const store = { enabled: true, collectionIds: ['c1'], tiers: [{ qty: 2, label: '2 PCS', type: 'percent' as const, value: 10 }] };
    expect(effectiveTiers({ quantityOffers: tiers }, store, true)).toBe(tiers);
    expect(effectiveTiers({ quantityOffers: [] }, store, true)).toBe(store.tiers);
    expect(effectiveTiers({ quantityOffers: [] }, store, false)).toEqual([]);
    expect(effectiveTiers({}, { ...store, enabled: false }, true)).toEqual([]);
    expect(effectiveTiers({}, { ...store, collectionIds: [] }, false)).toBe(store.tiers);
  });
});
