/* eslint-disable prettier/prettier */
/**
 * Shipping zones for a store move (WooCommerce, Shopify): each system maps its own zones into the same small shape
 * here, and one importer writes them through the dashboard's own service. Zones are not part of a product export, so
 * a moved store used to arrive with products and NO way to ship them: checkout stops at "no shipping method
 * available" for a store with no zones (found in production). Only plain flat-rate zones come over; whatever cannot
 * be mapped (formulas, weight/price tiers, pickup, rest-of-world) is reported as something to check, never guessed.
 */
import { resolveImportCountry, zoneKey } from '../../shipping-zones/shipping-zones-bulk-import';
import { stepCounter } from './store-move.util';

/** One country (or province) with a flat price, in the store's own currency. */
export interface MovedShippingZone { country: string; province: string | null; name: string; price: number; freeAbove: number | null }

/** One source zone, mapped: the Solvexo zones it makes and what could not be brought over. */
/**
 * `worldwide`: the source zone names no country or region (WooCommerce "Everywhere"), so it applies to every buyer.
 * Zones here are per country, so it is made for the store's own country, with a note.
 */
export interface MovedShipping { ref: string; zones: MovedShippingZone[]; problems: string[]; worldwide?: { name: string; price: number; freeAbove: number | null } }

export interface ShippingWriter {
  /** Keys (country|province|city) of the store's plain shipping zones already there: those are never changed. */
  existingKeys(): Promise<Set<string>>;
  create(z: MovedShippingZone): Promise<void>;
}

/** A plain price like "250", "1,250.50" or "$ 99"; anything else (formulas, [qty], percentages) is null. */
export function parsePlainPrice(v: unknown): number | null {
  const s = String(v ?? '').trim().replace(/^[^\d-]+/, '').replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export async function importShippingZones<S extends string>(p: {
  step: S;
  shipping: ShippingWriter;
  progress: (step: S, patch: any) => Promise<void>;
  problem: (step: S, ref: string, message: string) => Promise<void>;
  items: AsyncIterable<MovedShipping>;
  /** The store's own country (name or code): where a worldwide source zone is made. */
  storeCountry?: () => Promise<string | null>;
}) {
  const keys = await p.shipping.existingKeys();
  const n = stepCounter<S>(p.progress, p.step);
  for await (const item of p.items) {
    for (const msg of item.problems) await p.problem(p.step, item.ref, msg);
    const zones = [...item.zones];
    if (item.worldwide && !zones.length) {
      const cc = p.storeCountry ? await p.storeCountry() : null;
      if (cc) {
        zones.push({ country: cc, province: null, name: item.worldwide.name, price: item.worldwide.price, freeAbove: item.worldwide.freeAbove });
        await p.problem(p.step, item.ref, `This zone had no country in the old shop (it applied everywhere). It was made for your store country (${cc}). Add the other countries you ship to in Settings → Shipping.`);
      }
    }
    for (const z of zones) {
      const ref = `${item.ref} · ${z.country}${z.province ? ` / ${z.province}` : ''}`;
      try {
        const country = resolveImportCountry(z.country);
        // Intl names an unassigned code (ZZ…) "Unknown Region": never make a zone out of that.
        if (/^unknown region$/i.test(country)) throw new Error(`Country "${z.country}" is not a recognised country`);
        const key = zoneKey(country, z.province);
        if (keys.has(key)) { await n.tick('skipped'); continue; } // already set up here: left exactly as the seller has it
        await p.shipping.create({ ...z, country });
        keys.add(key);
        await n.tick('created');
      } catch (e: unknown) {
        await p.problem(p.step, ref, (e instanceof Error ? e.message : String(e)).slice(0, 300));
        await n.tick('failed');
      }
    }
  }
  await n.flush();
}
