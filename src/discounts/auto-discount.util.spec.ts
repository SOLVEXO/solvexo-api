import { pickBestAutoDiscount, type AutoDiscountLine } from './auto-discount.util';

const round = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const line = (productId: string, quantity: number, price: number, extra: Partial<AutoDiscountLine> = {}): AutoDiscountLine => ({
  productId, quantity, price, totalPrice: price * quantity, ...extra,
});
const base = { storeId: 's1', round };

describe('pickBestAutoDiscount', () => {
  it('returns nothing when the store has no discounts or no eligible lines', async () => {
    expect(await pickBestAutoDiscount({ ...base, candidates: undefined, lines: [line('p1', 1, 200)] })).toBeNull();
    expect(await pickBestAutoDiscount({ ...base, candidates: [], lines: [line('p1', 1, 200)] })).toBeNull();
    const d = { _id: 'd1', discountType: 'percentage', discountValue: 10, target: 'store' };
    expect(await pickBestAutoDiscount({ ...base, candidates: [d], lines: [] })).toBeNull();
  });

  it('percentage, store-wide: 10% of Rs 200 x 2 is Rs 40', async () => {
    const d = { _id: 'd1', discountType: 'percentage', discountValue: 10, target: 'store' };
    const r = await pickBestAutoDiscount({ ...base, candidates: [d], lines: [line('p1', 2, 200)] });
    expect(r?.amount).toBe(40);
    expect(r?.items).toHaveLength(1);
  });

  it('fixed amount never exceeds what it is applied to', async () => {
    const d = { _id: 'd1', discountType: 'fixed', discountValue: 500, target: 'store' };
    expect((await pickBestAutoDiscount({ ...base, candidates: [d], lines: [line('p1', 1, 200)] }))?.amount).toBe(200);
  });

  it('only the single best discount of the store applies', async () => {
    const small = { _id: 'd1', discountType: 'percentage', discountValue: 5, target: 'store' };
    const big = { _id: 'd2', discountType: 'percentage', discountValue: 20, target: 'store' };
    const r = await pickBestAutoDiscount({ ...base, candidates: [small, big], lines: [line('p1', 1, 100)] });
    expect(r?.discount._id).toBe('d2');
    expect(r?.amount).toBe(20);
  });

  it('a minimum order amount is checked against the whole store subtotal', async () => {
    const d = { _id: 'd1', discountType: 'percentage', discountValue: 10, target: 'product', productIds: ['p1'], minOrderAmount: 500 };
    const lines = [line('p1', 1, 200), line('p2', 1, 100)];
    expect(await pickBestAutoDiscount({ ...base, candidates: [d], lines })).toBeNull();
    const r = await pickBestAutoDiscount({ ...base, candidates: [d], lines: [...lines, line('p3', 1, 300)] });
    expect(r?.amount).toBe(20); // 10% of p1 only
  });

  it('a product target discounts only those products', async () => {
    const d = { _id: 'd1', discountType: 'percentage', discountValue: 50, target: 'product', productIds: ['p2'] };
    const r = await pickBestAutoDiscount({ ...base, candidates: [d], lines: [line('p1', 1, 100), line('p2', 1, 100)] });
    expect(r?.amount).toBe(50);
    expect(r?.items.map((i) => i.productId)).toEqual(['p2']);
  });

  it('a category target loads categories only when needed and matches them', async () => {
    const d = { _id: 'd1', discountType: 'percentage', discountValue: 10, target: 'category', categoryIds: ['c1'] };
    const loadCategories = jest.fn().mockResolvedValue(new Map([['p1', 'c1'], ['p2', 'c2']]));
    const r = await pickBestAutoDiscount({ ...base, candidates: [d], lines: [line('p1', 1, 100), line('p2', 1, 100)], loadCategories });
    expect(r?.amount).toBe(10);
    expect(loadCategories).toHaveBeenCalledTimes(1);
    const noCat = { _id: 'd2', discountType: 'percentage', discountValue: 10, target: 'store' };
    const spy = jest.fn();
    await pickBestAutoDiscount({ ...base, candidates: [noCat], lines: [line('p1', 1, 100)], loadCategories: spy });
    expect(spy).not.toHaveBeenCalled();
  });

  it('buy 1 get 1 free discounts the cheapest units across eligible lines', async () => {
    const d = { _id: 'd1', discountType: 'bogo', buyQuantity: 1, getQuantity: 1, getDiscountPercent: 100, target: 'store' };
    const r = await pickBestAutoDiscount({ ...base, candidates: [d], lines: [line('p1', 2, 100), line('p2', 2, 40)] });
    expect(r?.amount).toBe(80); // 4 units -> 2 free: the two Rs 40 ones
    expect(await pickBestAutoDiscount({ ...base, candidates: [d], lines: [line('p1', 1, 100)] })).toBeNull();
  });

  it('a line on a quantity offer or a sale campaign is never discounted twice', async () => {
    const d = { _id: 'd1', discountType: 'percentage', discountValue: 10, target: 'store' };
    const offer = line('p1', 3, 90, { quantityOfferLabel: '3 for less' });
    const sale = line('p2', 1, 100, { campaignDiscountUSD: 10 });
    expect(await pickBestAutoDiscount({ ...base, candidates: [d], lines: [offer, sale] })).toBeNull();
    const r = await pickBestAutoDiscount({ ...base, candidates: [d], lines: [offer, sale, line('p3', 1, 100)] });
    expect(r?.amount).toBe(10);
  });

  it('a segment discount needs a current member; a lookup that fails counts as not a member', async () => {
    const d = { _id: 'd1', discountType: 'percentage', discountValue: 10, target: 'store', customerSegmentId: 'seg1' };
    const lines = [line('p1', 1, 100)];
    expect(await pickBestAutoDiscount({ ...base, candidates: [d], lines })).toBeNull();
    expect(await pickBestAutoDiscount({ ...base, candidates: [d], lines, isSegmentMember: async () => false })).toBeNull();
    expect(await pickBestAutoDiscount({ ...base, candidates: [d], lines, isSegmentMember: async () => { throw new Error('down'); } })).toBeNull();
    expect((await pickBestAutoDiscount({ ...base, candidates: [d], lines, isSegmentMember: async (id) => id === 'seg1' }))?.amount).toBe(10);
  });

  it('free shipping discounts never touch the items', async () => {
    const d = { _id: 'd1', discountType: 'free_shipping', target: 'store' };
    expect(await pickBestAutoDiscount({ ...base, candidates: [d], lines: [line('p1', 1, 100)] })).toBeNull();
  });
});
