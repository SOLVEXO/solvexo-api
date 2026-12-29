/* eslint-disable prettier/prettier */
import { toCountryCode } from '../common/country-code.util';

/** Postcodes compare case/space/dash-insensitively ("sw1a 1aa" === "SW1A-1AA"). */
export function normalizePostcode(v?: string | null): string {
  return String(v ?? '').toUpperCase().replace(/[\s-]+/g, '');
}

/** Cleans a seller-entered postcode list: normalised, de-duplicated, blanks dropped. */
export function cleanPostalCodes(list?: string[] | null): string[] {
  return [...new Set((list ?? []).map(normalizePostcode).filter(Boolean))];
}

/**
 * Local-delivery postcode rule (Shopify matches local delivery by postal-code list).
 * Returns `null` when the zone has no postcode list (caller falls back to the city/area match),
 * otherwise whether the buyer's postcode is on the list.
 */
export function postcodeMatch(zone: { postalCodes?: string[] | null }, zip?: string | null): boolean | null {
  const codes = cleanPostalCodes(zone.postalCodes);
  if (codes.length === 0) return null;
  const z = normalizePostcode(zip);
  return !!z && codes.includes(z);
}

/** Minimum order for a zone (store currency). null/undefined/<=0 = no minimum. */
export function meetsMinOrderAmount(zone: { minOrderAmount?: number | null }, subtotal: number): boolean {
  const min = zone.minOrderAmount;
  return min == null || min <= 0 || subtotal >= min;
}

const norm = (v?: string | null) => String(v ?? '').trim().toLowerCase();
type Place = { country?: string | null; city?: string | null; state?: string | null; addressLine1?: string | null };

/** Shopify "Rest of world": stored as the zone's country; it serves every country no other zone of that profile names. */
export const REST_OF_WORLD = 'Rest of world';
export const isRestOfWorld = (zone: { country?: string | null }) => norm(zone.country) === norm(REST_OF_WORLD);

const countryKey = (c?: string | null) => toCountryCode(c) ?? norm(c);

/** The countries the other (named) zones of the same profile already serve. */
export function countriesServedElsewhere(zone: { profileId?: unknown }, zones: { country?: string | null; profileId?: unknown; zoneType?: string | null }[]): string[] {
  const profile = String(zone.profileId ?? '');
  return [...new Set(zones
    .filter((z) => (z.zoneType ?? 'shipping') === 'shipping' && !isRestOfWorld(z) && String(z.profileId ?? '') === profile)
    .map((z) => countryKey(z.country))
    .filter(Boolean))];
}

export function restOfWorldCovers(address: Place, servedElsewhere: string[]): boolean {
  const got = countryKey(address.country);
  return !!got && !servedElsewhere.includes(got);
}

/**
 * A normal shipping zone applies only inside its own country, and, when the seller narrowed it, only to that city (or
 * that province). The buyer's browser picks the zone id, so this is checked on the server.
 */
export function zoneCoversAddress(zone: { country?: string | null; province?: string | null; city?: string | null }, address: Place): boolean {
  const want = toCountryCode(zone.country) ?? norm(zone.country);
  const got = toCountryCode(address.country) ?? norm(address.country);
  if (!got || want !== got) return false;
  if (norm(zone.city)) return norm(address.city) === norm(zone.city);
  // A buyer whose country has no states leaves it blank.
  return !norm(zone.province) || !norm(address.state) || norm(address.state) === norm(zone.province);
}

/** Local delivery with neither radius nor postcode list: the area the seller named. */
export function localAreaMatch(zone: { city?: string | null }, address: Place): boolean {
  const area = norm(zone.city);
  return !area || norm(address.city) === area || norm(address.addressLine1).includes(area);
}
