/**
 * Which automatic (no-code) discount applies to a store's lines. ONE implementation, used by the checkout (which then
 * takes the amount off the items) and by the cart preview (which only shows it), so the two can never disagree about
 * the rules: segment, minimum order, target (store / categories / products), percentage / fixed / buy-X-get-Y, and
 * "only the single best discount per store".
 */
export interface AutoDiscountLine {
  productId: string;
  quantity: number;
  /** Unit price the discount works on (after any quantity offer / market price). */
  price: number;
  totalPrice: number;
  /** A line already on a sale campaign or a quantity offer is never discounted twice. */
  campaignDiscountUSD?: number;
  quantityOfferLabel?: string | null;
}

export interface AutoDiscountPick<T extends AutoDiscountLine = AutoDiscountLine> {
  discount: any;
  items: T[];
  amount: number;
}

export interface PickBestAutoDiscountArgs<T extends AutoDiscountLine> {
  storeId: string;
  /** Active automatic discounts of this store (DiscountsService.getActiveDiscountsForStores). */
  candidates: any[] | undefined;
  /** This store's lines only. */
  lines: T[];
  round: (n: number) => number;
  /** Is this buyer a current member of the saved customer segment? Missing = nobody is. */
  isSegmentMember?: (segmentId: string) => Promise<boolean>;
  /** categoryId per product id; only called when a candidate targets categories. */
  loadCategories?: (productIds: string[]) => Promise<Map<string, string>>;
  /** Of these products, the ones inside any of these collections; only called for collection-targeted candidates. */
  loadCollectionProducts?: (collectionIds: string[], productIds: string[]) => Promise<Set<string>>;
}

export async function pickBestAutoDiscount<T extends AutoDiscountLine>(a: PickBestAutoDiscountArgs<T>): Promise<AutoDiscountPick<T> | null> {
  const candidates = a.candidates;
  if (!candidates || candidates.length === 0) return null;

  // A line already on a quantity offer is not discounted twice: the offer wins over the automatic discount.
  const nonSaleItems = a.lines.filter((i) => !((i.campaignDiscountUSD ?? 0) > 0) && !i.quantityOfferLabel);
  if (nonSaleItems.length === 0) return null;
  const wholeStoreSubtotal = a.round(a.lines.reduce((s, i) => s + i.totalPrice, 0));

  let categoryByProductId: Map<string, string> | null = null;
  if (candidates.some((d: any) => d.target === 'category') && a.loadCategories) {
    categoryByProductId = await a.loadCategories([...new Set(nonSaleItems.map((i) => i.productId))]);
  }

  const inCollections = new Map<string, Set<string>>();
  for (const d of candidates) {
    if (d.target !== 'collections' || !a.loadCollectionProducts) continue;
    inCollections.set(String(d._id), await a.loadCollectionProducts((d.collectionIds ?? []).map(String), [...new Set(nonSaleItems.map((i) => i.productId))]));
  }

  const segmentCache = new Map<string, boolean>();
  let best: AutoDiscountPick<T> | null = null;
  for (const discount of candidates) {
    // free_shipping never discounts items; it is applied against the shipping fee at checkout.
    if (discount.discountType === 'free_shipping') continue;
    // A segment-restricted discount only applies to CURRENT members of that saved segment.
    if (discount.customerSegmentId) {
      const key = String(discount.customerSegmentId);
      if (!segmentCache.has(key)) segmentCache.set(key, a.isSegmentMember ? await a.isSegmentMember(key).catch(() => false) : false);
      if (!segmentCache.get(key)) continue;
    }
    if (discount.minOrderAmount != null && wholeStoreSubtotal < discount.minOrderAmount) continue;

    const eligible = discount.target === 'store'
      ? nonSaleItems
      : discount.target === 'collections'
        ? nonSaleItems.filter((i) => inCollections.get(String(discount._id))?.has(i.productId))
      : discount.target === 'category'
        ? nonSaleItems.filter((i) => {
            const catId = categoryByProductId?.get(i.productId);
            return catId && discount.categoryIds.includes(catId);
          })
        : nonSaleItems.filter((i) => discount.productIds.includes(i.productId));
    if (eligible.length === 0) continue;

    const eligibleSubtotal = a.round(eligible.reduce((s, i) => s + i.totalPrice, 0));
    if (eligibleSubtotal <= 0) continue;

    let amount: number;
    if (discount.discountType === 'percentage') {
      amount = a.round(eligibleSubtotal * (discount.discountValue / 100));
    } else if (discount.discountType === 'fixed') {
      amount = Math.min(discount.discountValue, eligibleSubtotal);
    } else {
      // bogo: "buy X get Y [% off]" across every eligible unit; the cheapest units are the discounted ones.
      const setSize = (discount.buyQuantity ?? 0) + (discount.getQuantity ?? 0);
      const totalQty = eligible.reduce((s, i) => s + i.quantity, 0);
      const freeUnits = setSize > 0 ? Math.floor(totalQty / setSize) * (discount.getQuantity ?? 0) : 0;
      if (freeUnits <= 0) continue;
      const unitPrices: number[] = [];
      for (const i of eligible) for (let k = 0; k < i.quantity; k++) unitPrices.push(i.price);
      unitPrices.sort((x, y) => x - y);
      amount = a.round(unitPrices.slice(0, freeUnits).reduce((s, p) => s + p * ((discount.getDiscountPercent ?? 100) / 100), 0));
    }
    if (amount <= 0) continue;

    if (!best || amount > best.amount) best = { discount, items: eligible, amount };
  }
  return best;
}
