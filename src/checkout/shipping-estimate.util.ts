/* eslint-disable prettier/prettier */
import { countriesServedElsewhere, isRestOfWorld, localAreaMatch, meetsMinOrderAmount, postcodeMatch, restOfWorldCovers, zoneCoversAddress } from '@/shipping-zones/shipping-zone-match.util';
import { resolveZoneShippingPrice } from '@/shipping-zones/shipping-rate.util';

export interface EstimateAddress { country: string; state?: string | null; city?: string | null; zip?: string | null }
export interface EstimateRate { name: string; price: number }

/**
 * The delivery options of ONE delivery group for an address, priced for that group's cart. Same matching rules as checkout.
 * Pickup is not a delivery rate, and a local-delivery zone limited by distance needs a located address, so both are left out.
 */
export function ratesForGroup(zones: any[], allZones: any[], address: EstimateAddress, cart: { subtotal: number; weightKg: number }): EstimateRate[] {
  const place = { country: address.country, state: address.state, city: address.city, addressLine1: '' };
  const out: EstimateRate[] = [];
  for (const zone of zones) {
    const type = zone.zoneType ?? 'shipping';
    if (type === 'pickup') continue;
    if (type === 'shipping') {
      const covered = isRestOfWorld(zone) ? restOfWorldCovers(place, countriesServedElsewhere(zone, allZones)) : zoneCoversAddress(zone, place);
      if (!covered) continue;
    } else {
      if (zone.radiusKm != null) continue;
      const postcode = postcodeMatch(zone, address.zip);
      if (postcode === false || (postcode === null && !localAreaMatch(zone, place))) continue;
    }
    if (!meetsMinOrderAmount(zone, cart.subtotal)) continue;
    const price = resolveZoneShippingPrice(zone, cart);
    if (price == null) continue;
    out.push({ name: zone.name || zone.regionName || (type === 'local_delivery' ? 'Local delivery' : 'Shipping'), price });
  }
  return out.sort((a, b) => a.price - b.price);
}
