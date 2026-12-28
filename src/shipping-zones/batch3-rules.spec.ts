/* eslint-disable prettier/prettier */
import { resolveZoneShippingPrice } from './shipping-rate.util';
import { departureStart } from '../bookings/booking-departures.service';
import { collectionIdsForProduct, resolveItemTaxRate } from '../tax/tax-rules.util';

describe('weight / price tiers', () => {
  const zone = { rateType: 'price', rateTiers: [{ min: 0, max: 999, price: 200 }, { min: 1000, max: 2000, price: 100 }, { min: 3000, max: null, price: 0 }] };
  const at = (subtotal: number) => resolveZoneShippingPrice(zone, { subtotal, weightKg: 0 });

  it('cover the space between whole-number bounds but not a real gap', () => {
    expect(at(999.5)).toBe(200);
    expect(at(1000)).toBe(100);
    expect(at(2500)).toBeNull();
    expect(at(3000)).toBe(0);
  });
});

describe('trip cut-off', () => {
  it('reads the start time in the store time zone', () => {
    expect(departureStart({ date: '2030-05-04T00:00:00.000Z', startTime: '07:30' }, 'Asia/Karachi').toISOString()).toBe('2030-05-04T02:30:00.000Z');
  });
});

describe('tax overrides', () => {
  it('match a sub-category and an automatic title collection', () => {
    const cfg: any = { taxRate: 18, taxOverrides: [{ rate: 0, categoryIds: ['books'], collectionIds: [] }] };
    expect(resolveItemTaxRate(cfg, null, { categoryId: 'media', subCategoryId: 'books', collectionIds: [] })).toBe(0);
    const ids = collectionIdsForProduct(
      { id: 'p', categoryId: 'media', subCategoryId: 'books', name: 'Urdu Reader', tags: [] },
      [{ _id: 'c1', type: 'automatic', rules: { titleContains: 'reader' } }, { _id: 'c2', type: 'automatic', rules: { categoryId: 'books' } }],
    );
    expect(ids).toEqual(['c1', 'c2']);
  });
});
