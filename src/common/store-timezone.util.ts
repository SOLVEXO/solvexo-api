/* eslint-disable prettier/prettier */
import { isValidTimeZone, localDateKey, zonedMidnight, zonedParts, zonedStartOfDay } from '../analytics/utils/analytics-date.util';

/**
 * Default zone for countries that have exactly one — used until the seller picks a time zone in Store settings.
 * Countries spanning several zones (US, CA, AU, RU, BR, MX, ID…) are deliberately absent: guessing one would shift
 * their reports by hours, so they fall back to UTC until the seller chooses.
 */
const SINGLE_ZONE_COUNTRIES: Record<string, string> = {
  PK: 'Asia/Karachi', IN: 'Asia/Kolkata', BD: 'Asia/Dhaka', LK: 'Asia/Colombo', NP: 'Asia/Kathmandu', AF: 'Asia/Kabul',
  AE: 'Asia/Dubai', SA: 'Asia/Riyadh', QA: 'Asia/Qatar', KW: 'Asia/Kuwait', BH: 'Asia/Bahrain', OM: 'Asia/Muscat',
  TR: 'Europe/Istanbul', EG: 'Africa/Cairo', JO: 'Asia/Amman', MY: 'Asia/Kuala_Lumpur', SG: 'Asia/Singapore',
  CN: 'Asia/Shanghai', JP: 'Asia/Tokyo', KR: 'Asia/Seoul', HK: 'Asia/Hong_Kong', TH: 'Asia/Bangkok', PH: 'Asia/Manila',
  GB: 'Europe/London', IE: 'Europe/Dublin', FR: 'Europe/Paris', DE: 'Europe/Berlin', IT: 'Europe/Rome', ES: 'Europe/Madrid',
  NL: 'Europe/Amsterdam', BE: 'Europe/Brussels', CH: 'Europe/Zurich', AT: 'Europe/Vienna', SE: 'Europe/Stockholm',
  NO: 'Europe/Oslo', DK: 'Europe/Copenhagen', FI: 'Europe/Helsinki', PL: 'Europe/Warsaw', NG: 'Africa/Lagos',
  KE: 'Africa/Nairobi', ZA: 'Africa/Johannesburg', NZ: 'Pacific/Auckland',
};

/** The time zone a store's reports run in: its own setting, else its country's only zone, else UTC. */
export function resolveStoreTimeZone(store: { timezone?: string | null; country?: string | null } | null | undefined): string {
  if (store?.timezone && isValidTimeZone(store.timezone)) return store.timezone;
  const byCountry = store?.country ? SINGLE_ZONE_COUNTRIES[String(store.country).toUpperCase()] : undefined;
  return byCountry ?? 'UTC';
}

type StoreClock = { timezone?: string | null; country?: string | null } | null | undefined;

/** A value picked in a date field is stored as exactly UTC midnight: it is that calendar day in every zone. */
const isCalendarDate = (d: Date) => d.getTime() % 86_400_000 === 0;
const zoneFor = (d: Date, store: StoreClock) => (isCalendarDate(d) ? 'UTC' : resolveStoreTimeZone(store));

/** A date as the store sees it ("26 Dec 2026"), never the server's own day. */
export function formatStoreDate(value: Date | string, store: StoreClock): string {
  const d = new Date(value);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: zoneFor(d, store) });
}

/** The same day as `YYYY-MM-DD`, for CSV files. */
export function storeDayKey(value: Date | string, store: StoreClock): string {
  const d = new Date(value);
  return localDateKey(d, zoneFor(d, store));
}

/** The instant the store's "today" began (for filtering timestamps). */
export function storeStartOfToday(store: StoreClock, now = new Date()): Date {
  return zonedStartOfDay(now, resolveStoreTimeZone(store));
}

/** The store's "today" as a calendar date (UTC midnight), for comparing with booking-style date fields. */
export function storeToday(store: StoreClock, now = new Date()): Date {
  return new Date(`${localDateKey(now, resolveStoreTimeZone(store))}T00:00:00.000Z`);
}

/** The instant the store's current month began. */
export function storeStartOfMonth(store: StoreClock, now = new Date()): Date {
  const tz = resolveStoreTimeZone(store);
  const p = zonedParts(now, tz);
  return zonedMidnight(p.year, p.month, 1, tz);
}

/** Loads what the helpers above need. A date must never break the action it belongs to, so a failed read means UTC. */
export async function loadStoreClock(storeModel: any, storeId: unknown): Promise<StoreClock> {
  try {
    return await storeModel.findById(storeId).select('timezone country').lean();
  } catch {
    return null;
  }
}
