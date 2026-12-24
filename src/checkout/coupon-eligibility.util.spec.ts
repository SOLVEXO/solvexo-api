import { selectCouponEligibleItems } from './coupon-eligibility.util';

const plain = { campaignDiscountUSD: 0, autoDiscountUSD: 0 };
const onSale = { campaignDiscountUSD: 5, autoDiscountUSD: 0 };
const auto = (id: string) => ({ campaignDiscountUSD: 0, autoDiscountUSD: 4, autoDiscountId: id });
const none = new Set<string>();

describe('selectCouponEligibleItems', () => {
  it('default: a code works on items that already have an automatic discount (nothing changed for old stores)', () => {
    const items = [plain, auto('d1')];
    const r = selectCouponEligibleItems(items, { couponCombinesWithAutomatic: true, blockedAutoIds: none });
    expect(r.eligible).toEqual(items);
    expect(r.blockedByAutomatic).toBe(false);
  });

  it('a platform-sale item is still never discounted again', () => {
    const r = selectCouponEligibleItems([onSale, plain], { couponCombinesWithAutomatic: true, blockedAutoIds: none });
    expect(r.eligible).toEqual([plain]);
  });

  it('code says "not with automatic discounts": only the items without one are discounted', () => {
    const a = auto('d1');
    const r = selectCouponEligibleItems([plain, a], { couponCombinesWithAutomatic: false, blockedAutoIds: none });
    expect(r.eligible).toEqual([plain]);
    expect(r.blockedByAutomatic).toBe(false);
  });

  it('automatic discount says "not with discount codes": only the items under THAT discount are skipped', () => {
    const blocked = auto('d1');
    const open = auto('d2');
    const r = selectCouponEligibleItems([blocked, open, plain], { couponCombinesWithAutomatic: true, blockedAutoIds: new Set(['d1']) });
    expect(r.eligible).toEqual([open, plain]);
  });

  it('when nothing is left only because of the automatic discount, that is reported (so the buyer gets the right message)', () => {
    const r = selectCouponEligibleItems([auto('d1')], { couponCombinesWithAutomatic: false, blockedAutoIds: none });
    expect(r.eligible).toEqual([]);
    expect(r.blockedByAutomatic).toBe(true);
  });

  it('when only a platform sale blocks everything, it is NOT reported as an automatic-discount clash', () => {
    const r = selectCouponEligibleItems([onSale], { couponCombinesWithAutomatic: false, blockedAutoIds: none });
    expect(r.eligible).toEqual([]);
    expect(r.blockedByAutomatic).toBe(false);
  });

  it('ids are compared as text (ObjectId vs string)', () => {
    const item = { campaignDiscountUSD: 0, autoDiscountUSD: 3, autoDiscountId: { toString: () => 'd9' } as unknown as string };
    const r = selectCouponEligibleItems([item], { couponCombinesWithAutomatic: true, blockedAutoIds: new Set(['d9']) });
    expect(r.eligible).toEqual([]);
  });
});
