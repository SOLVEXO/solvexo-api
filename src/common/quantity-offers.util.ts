import { BadRequestException } from '@nestjs/common';

export const MAX_QUANTITY_TIERS = 6;
export const MAX_TIER_QTY = 999;

export interface QuantityTier { qty: number; label: string; type: 'percent' | 'fixed'; value: number }
export interface StoreQuantityOffer { enabled: boolean; collectionIds: string[]; tiers: QuantityTier[] }

const money = (n: number): number => Math.round(n * 100) / 100;

/** Validates a seller's tier list (product-level or store-wide). Throws a readable 400. */
export function normalizeQuantityTiers(input: any): QuantityTier[] {
  if (input === null || input === undefined || input === '') return [];
  if (!Array.isArray(input)) throw new BadRequestException('quantityOffers must be a list');
  if (input.length > MAX_QUANTITY_TIERS) throw new BadRequestException(`Add at most ${MAX_QUANTITY_TIERS} quantity offers`);
  const out: QuantityTier[] = [];
  for (const raw of input) {
    const qty = Number(raw?.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_TIER_QTY) throw new BadRequestException(`Offer quantity must be a whole number from 1 to ${MAX_TIER_QTY}`);
    const type = raw?.type === 'fixed' ? 'fixed' : 'percent';
    const value = Number(raw?.value);
    if (!Number.isFinite(value) || value < 0) throw new BadRequestException('Offer value must be a number, 0 or more');
    if (type === 'percent' && value >= 100) throw new BadRequestException('A percentage offer must be under 100');
    if (type === 'fixed' && value <= 0) throw new BadRequestException('A fixed offer price must be more than 0');
    const label = String(raw?.label ?? '').trim().slice(0, 30) || (qty === 1 ? 'SINGLE' : `${qty} PCS`);
    if (out.length && qty <= out[out.length - 1].qty) throw new BadRequestException('Offer quantities must go up (1, 2, 3...)');
    out.push({ qty, label, type, value: money(value) });
  }
  return out;
}

export function normalizeStoreQuantityOffer(input: any): StoreQuantityOffer {
  if (!input || typeof input !== 'object') throw new BadRequestException('Invalid quantity offer');
  const ids = Array.isArray(input.collectionIds) ? input.collectionIds.map((x: any) => String(x)).filter(Boolean).slice(0, 100) : [];
  return { enabled: !!input.enabled, collectionIds: ids, tiers: normalizeQuantityTiers(input.tiers) };
}

/** Largest saving (whole %) any tier gives against the normal price, for "Save up to X%" on product cards. 0 = none. */
export function maxSavePct(tiers: QuantityTier[] | null | undefined, price: number): number {
  let best = 0;
  for (const t of tiers ?? []) {
    if (!(price > 0)) break;
    const total = tierUnitPrice(price, t) * t.qty;
    best = Math.max(best, Math.round((1 - total / (price * t.qty)) * 100));
  }
  return best;
}

/** The tier that applies to `qty` (the highest tier whose quantity is reached), or null. */
export function pickTier(tiers: QuantityTier[] | null | undefined, qty: number): QuantityTier | null {
  let hit: QuantityTier | null = null;
  for (const t of tiers ?? []) if (qty >= t.qty) hit = t;
  return hit;
}

/** Price of ONE unit under a tier. Fixed = the total price of `tier.qty` units. Never above the normal price. */
export function tierUnitPrice(price: number, tier: QuantityTier): number {
  const unit = tier.type === 'fixed' ? tier.value / tier.qty : price * (1 - tier.value / 100);
  return Math.min(price, Math.round(unit * 100) / 100);
}

/**
 * The tiers that apply to a product: its own list wins; otherwise the store-wide rule when it is on and the product is
 * inside its collections (empty collection list = every product). `inCollection` is true when the product is in one of them.
 */
export function effectiveTiers(product: any, storeOffer: StoreQuantityOffer | null | undefined, inCollection: boolean): QuantityTier[] {
  const own = product?.quantityOffers;
  if (Array.isArray(own) && own.length) return own;
  if (!storeOffer?.enabled || !storeOffer.tiers?.length) return [];
  if (storeOffer.collectionIds?.length && !inCollection) return [];
  return storeOffer.tiers;
}

/** Whether the quantity offer may apply to this product at all (not pay-what-you-want). */
export const offerAllowedFor = (product: any): boolean => !(product?.payWhatYouWant?.enabled && product?.type === 'digital');
