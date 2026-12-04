import { BadRequestException } from '@nestjs/common';

export const PWYW_MAX_PRICE = 1_000_000;
/** Free (zero-total) orders have no checkout path yet, so a name-your-price product must charge at least this much. */
export const PWYW_MIN_FLOOR = 1;

export interface PayWhatYouWant { enabled: boolean; minPrice: number }

const money = (n: number): number => Math.round(n * 100) / 100;

/**
 * Seller setting "Let buyers name their price" (digital products only). `minPrice` must be at least PWYW_MIN_FLOOR while it is on.
 * The product's normal price is the SUGGESTED price: it is what the buyer pays when they do not type an amount
 * (quick-add buttons, themes without the amount box).
 */
export function normalizePayWhatYouWant(input: any, existing?: Partial<PayWhatYouWant> | null): PayWhatYouWant {
  if (input === undefined) return { enabled: !!existing?.enabled, minPrice: Number(existing?.minPrice) || 0 };
  if (input === null || typeof input !== 'object') throw new BadRequestException('payWhatYouWant must be an object');
  const enabled = !!input.enabled;
  const raw = input.minPrice === undefined || input.minPrice === null || input.minPrice === '' ? 0 : Number(input.minPrice);
  if (!Number.isFinite(raw) || raw < 0 || raw > PWYW_MAX_PRICE) throw new BadRequestException(`minPrice must be between 0 and ${PWYW_MAX_PRICE}`);
  if (enabled && raw < PWYW_MIN_FLOOR) throw new BadRequestException(`The minimum price must be at least ${PWYW_MIN_FLOOR}`);
  return { enabled, minPrice: money(raw) };
}

/** True when this product lets the buyer choose the amount. */
export const isPayWhatYouWant = (product: any): boolean => !!product?.payWhatYouWant?.enabled && product?.type === 'digital';

/**
 * The amount the buyer pays for one unit. A product without the setting always costs its price (any `customAmount` is ignored).
 * With it: no amount typed -> the suggested (listed) price; an amount below the seller's minimum, not a number, or absurdly large is refused.
 */
export function resolvePayWhatYouWantPrice(product: any, customAmount: unknown, listedPrice: number): number {
  if (!isPayWhatYouWant(product)) return listedPrice;
  const min = Number(product.payWhatYouWant.minPrice) || 0;
  // No amount typed: the suggested price, but never under the seller's own minimum.
  if (customAmount === undefined || customAmount === null || customAmount === '') return Math.max(listedPrice, min);
  const n = typeof customAmount === 'number' ? customAmount : Number(customAmount);
  if (!Number.isFinite(n)) throw new BadRequestException('Enter a valid amount');
  const amount = money(n);
  if (amount < min) throw new BadRequestException(`The minimum price for "${product.name}" is ${min}`);
  if (amount > PWYW_MAX_PRICE) throw new BadRequestException(`The amount is too large`);
  return amount;
}
