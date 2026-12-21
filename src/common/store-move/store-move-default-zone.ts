/* eslint-disable prettier/prettier */
/**
 * A moved store whose old shop gave no usable shipping zone (WooCommerce / Shopify rates that are calculated, per
 * product, or simply not readable) would have no shipping option at checkout, and a store with physical products and no
 * zone cannot take a single order (found in production: Zam Zam Publishers). So at the end of a run, a store that has
 * physical products and NO shipping zone gets one default zone, with a rate taken from what its buyers really paid on the
 * imported orders. The seller is told to check it (the go-live list keeps a note until the zone has been edited).
 *
 * Never overwrites or adds to a store that already has any zone.
 */
import { resolveImportCountry } from '../../shipping-zones/shipping-zones-bulk-import';

export interface DefaultZoneBasis {
  price: number;
  freeAbove: number | null;
  /** One sentence for the seller: where the rate came from. */
  basis: string;
}

export interface PastOrderShipping { shippingFee: number | null; subtotal: number | null }

/** Fewest orders with a fee before the most common fee is trusted as "the rate". */
const MIN_ORDERS_FOR_RATE = 3;
/** Fewest free-shipping orders before their smallest basket is trusted as "free above". */
const MIN_FREE_ORDERS = 5;

/**
 * The rate buyers paid most often (zero fees ignored) and, when many orders shipped free, the smallest basket that did:
 * "free above". With no usable history the rate is 0 (free): checkout works and the seller is asked to set the rate.
 */
export function deriveDefaultZone(orders: PastOrderShipping[]): DefaultZoneBasis {
  const valid = orders.filter((o) => o.shippingFee != null && Number.isFinite(o.shippingFee) && (o.shippingFee as number) >= 0);
  const paid = valid.filter((o) => (o.shippingFee as number) > 0);
  const free = valid.filter((o) => o.shippingFee === 0 && o.subtotal != null && (o.subtotal as number) > 0);

  let price = 0;
  let basis = 'no past orders with a shipping fee were found, so shipping is free until you set a rate';
  if (paid.length >= MIN_ORDERS_FOR_RATE) {
    const counts = new Map<number, number>();
    for (const o of paid) counts.set(o.shippingFee as number, (counts.get(o.shippingFee as number) ?? 0) + 1);
    // Most common fee; a tie goes to the higher fee (under-charging is the costlier mistake for the seller).
    const [fee, n] = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0];
    price = fee;
    basis = `the most common fee on your past orders (${n} of ${paid.length} paid shipping)`;
  }

  let freeAbove: number | null = null;
  if (price > 0 && free.length >= MIN_FREE_ORDERS) {
    // The smallest free basket, rounded down to a tidy number, so "free above" never charges more than the old shop did.
    const smallest = Math.min(...free.map((o) => o.subtotal as number));
    const step = smallest >= 1000 ? 100 : 10;
    const tidy = Math.floor(smallest / step) * step;
    if (tidy > 0) { freeAbove = tidy; basis += `; free from ${tidy} up, as on your past orders`; }
  }
  return { price, freeAbove, basis };
}

export interface DefaultZoneDeps {
  physicalProducts: () => Promise<number>;
  zoneCount: () => Promise<number>;
  recentOrders: () => Promise<PastOrderShipping[]>;
  country: () => Promise<string | null>;
  create: (z: { name: string; country: string; price: number; freeAbove: number | null }) => Promise<string>;
}

/** Makes the default zone when (and only when) the store sells physical products and has no zone. Returns what it made. */
export async function ensureDefaultShippingZone(d: DefaultZoneDeps): Promise<{ zoneId: string; price: number; freeAbove: number | null; basis: string } | null> {
  if ((await d.physicalProducts()) === 0) return null;
  if ((await d.zoneCount()) > 0) return null;
  const raw = await d.country();
  let country: string;
  try { country = resolveImportCountry(String(raw ?? '')); } catch { return null; }
  if (/^unknown region$/i.test(country)) return null;
  const rate = deriveDefaultZone(await d.recentOrders());
  const zoneId = await d.create({ name: 'Default (check your rate)', country, price: rate.price, freeAbove: rate.freeAbove });
  return { zoneId, price: rate.price, freeAbove: rate.freeAbove, basis: rate.basis };
}
