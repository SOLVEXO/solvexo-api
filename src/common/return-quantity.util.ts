import { round } from './number.util';
import { plain } from './plain.util';

/** Shopify returns: the buyer may send back some units of a line. `returnQuantity` null/absent = the whole line. */

interface Line { quantity?: number; returnQuantity?: number | null; returnStatus?: string | null }

const MONEY_FIELDS = ['totalPrice', 'taxUSD', 'subscriberDiscountUSD', 'couponDiscountUSD', 'giftCardDiscountUSD', 'storeCreditDiscountUSD', 'campaignDiscountUSD', 'autoDiscountUSD'];

export function returnQty(item: Line): number {
  const all = item.quantity ?? 0;
  const q = item.returnQuantity;
  return typeof q === 'number' && q >= 1 && q < all ? q : all;
}

export const isPartialReturn = (item: Line) => returnQty(item) < (item.quantity ?? 0);

/** True only when every unit of the line came back and was refunded. */
export const wholeLineReturned = (item: Line) => item.returnStatus === 'refunded' && !isPartialReturn(item);

/** Copy of the line holding only the returned units, with its money scaled to them (for refund, restock, exchange). */
export function returnedPortion<T extends Line>(item: T): T {
  if (!item || !isPartialReturn(item)) return item;
  const qty = returnQty(item);
  const share = qty / (item.quantity as number);
  const out: any = { ...(plain(item) as any), quantity: qty, returnQuantity: null };
  for (const f of MONEY_FIELDS) if (typeof out[f] === 'number') out[f] = round(out[f] * share);
  return out as T;
}
