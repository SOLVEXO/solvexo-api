/**
 * Which cart lines a discount CODE may discount (Shopify "Combinations").
 *  - a line on a platform sale campaign is never discounted again (existing rule);
 *  - a line that already carries an AUTOMATIC discount is skipped when the code says "not with automatic discounts"
 *    (`couponCombinesWithAutomatic === false`) or when that automatic discount says "not with discount codes"
 *    (its id is in `blockedAutoIds`).
 * Defaults on both sides are "combine", so nothing changes for stores that never touch the setting.
 */
export function selectCouponEligibleItems<T extends { campaignDiscountUSD?: number; autoDiscountUSD?: number; autoDiscountId?: string | null }>(
  items: T[],
  opts: { couponCombinesWithAutomatic: boolean; blockedAutoIds: Set<string> },
): { eligible: T[]; blockedByAutomatic: boolean } {
  const notOnSale = items.filter((i) => !((i.campaignDiscountUSD ?? 0) > 0));
  const eligible = notOnSale.filter((i) => {
    if (!((i.autoDiscountUSD ?? 0) > 0)) return true;
    if (!opts.couponCombinesWithAutomatic) return false;
    return !(i.autoDiscountId != null && opts.blockedAutoIds.has(String(i.autoDiscountId)));
  });
  return { eligible, blockedByAutomatic: eligible.length === 0 && notOnSale.length > 0 };
}
