import { appliedCodes, buyXGetYDiscounts, canCombineCodes, couponClass, fixedProductDiscounts, freeShippingApplies, productInCollection, sortByClass, targetedProductIds } from './coupon-targets.util';

const round = (n: number) => Math.round(n * 100) / 100;
const line = (id: string, quantity: number, unit: number) => ({ id, quantity, totalPrice: quantity * unit });

describe('coupon targets', () => {
  const products = [
    { id: 'p1', categoryId: 'c1', tags: ['sale'], name: 'Red Shirt' },
    { id: 'p2', categoryId: 'c2', subCategoryId: 'c1', tags: [], name: 'Blue Jeans' },
  ];

  it('covers chosen products, manual collections and automatic rules', () => {
    expect([...targetedProductIds({ appliesTo: 'products', productIds: ['p2'] }, products, [])]).toEqual(['p2']);
    const manual = { _id: 'm', type: 'manual', productIds: ['p1'] };
    const auto = { _id: 'a', type: 'automatic', rules: { categoryId: 'c1', tags: [], matchType: 'any' as const } };
    expect([...targetedProductIds({ appliesTo: 'collections', collectionIds: ['m'] }, products, [manual, auto])]).toEqual(['p1']);
    expect([...targetedProductIds({ appliesTo: 'collections', collectionIds: ['a'] }, products, [manual, auto])]).toEqual(['p1', 'p2']);
    expect(productInCollection(products[1], { type: 'automatic', rules: { tags: ['sale'], matchType: 'all', titleContains: 'jeans' } })).toBe(false);
  });

  it('takes a fixed amount off every unit, or once per order', () => {
    const lines = [line('a', 2, 100), line('b', 1, 20)];
    expect(fixedProductDiscounts(lines, 30, false, round)).toEqual([60, 20]);
    expect(fixedProductDiscounts(lines, 30, true, round)).toEqual([27.27, 2.73]);
  });

  it('buy 2 get 1 free on the same products discounts the cheapest unit', () => {
    const lines = [line('a', 2, 100), line('b', 1, 40)];
    const any = () => true;
    expect(buyXGetYDiscounts(lines, any, any, { buyQuantity: 2, getQuantity: 1, percent: 100 }, round)).toEqual([0, 40]);
  });

  it('buy from one set, get from another; repeats until the max uses', () => {
    const lines = [line('buy', 4, 100), line('get', 3, 50)];
    const isBuy = (l: ReturnType<typeof line>) => l.id === 'buy';
    const isGet = (l: ReturnType<typeof line>) => l.id === 'get';
    expect(buyXGetYDiscounts(lines, isBuy, isGet, { buyQuantity: 2, getQuantity: 1, percent: 50 }, round)).toEqual([0, 50]);
    expect(buyXGetYDiscounts(lines, isBuy, isGet, { buyQuantity: 2, getQuantity: 1, percent: 50, maxUsesPerOrder: 1 }, round)).toEqual([0, 25]);
    expect(buyXGetYDiscounts([line('buy', 1, 100), line('get', 1, 50)], isBuy, isGet, { buyQuantity: 2, getQuantity: 1, percent: 100 }, round)).toEqual([0, 0]);
  });

  it('free shipping respects countries and the rate limit', () => {
    expect(freeShippingApplies({}, null, 999)).toBe(true);
    expect(freeShippingApplies({ shippingCountries: ['PK'] }, 'pk', 100)).toBe(true);
    expect(freeShippingApplies({ shippingCountries: ['PK'] }, 'US', 100)).toBe(false);
    expect(freeShippingApplies({ maxShippingRate: 200 }, 'PK', 250)).toBe(false);
  });
});

describe('combining codes', () => {
  const product = { code: 'P', storeId: 's', discountType: 'percentage', appliesTo: 'products', combinesWithOrder: true, combinesWithShipping: true };
  const order = { code: 'O', storeId: 's', discountType: 'fixed', combinesWithProduct: true, combinesWithShipping: true };
  const ship = { code: 'F', storeId: 's', discountType: 'free_shipping', combinesWithProduct: true, combinesWithOrder: true };

  it('classifies and orders them', () => {
    expect([product, order, ship].map(couponClass)).toEqual(['product', 'order', 'shipping']);
    expect(sortByClass([ship, order, product]).map((c) => c.code)).toEqual(['P', 'O', 'F']);
  });

  it('needs both sides to allow each other, one shipping code, same store', () => {
    expect(canCombineCodes([product], order)).toBe(true);
    expect(canCombineCodes([product, order], ship)).toBe(true);
    expect(canCombineCodes([{ ...product, combinesWithOrder: false }], order)).toBe(false);
    expect(canCombineCodes([ship], { ...ship, code: 'G' })).toBe(false);
    expect(canCombineCodes([product], { ...order, storeId: 'x' })).toBe(false);
    expect(appliedCodes({ couponCode: 'A' })).toEqual(['A']);
    expect(appliedCodes({ couponCode: 'A, B', couponCodes: ['A', 'B'] })).toEqual(['A', 'B']);
  });
});

describe('free shipping country', () => {
  it('matches an address country saved as a name', () => {
    expect(freeShippingApplies({ shippingCountries: ['PK'] }, 'Pakistan', 100)).toBe(true);
    expect(freeShippingApplies({ shippingCountries: ['US'] }, 'United States', 100)).toBe(true);
    expect(freeShippingApplies({ shippingCountries: ['US'] }, 'Pakistan', 100)).toBe(false);
  });
});
