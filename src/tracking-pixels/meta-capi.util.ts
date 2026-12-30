/* eslint-disable prettier/prettier */
import { createHash } from 'crypto';
import { toCountryCode } from '@/common/country-code.util';

/**
 * Meta Conversions API ("server-side Purchase") building blocks. Pure functions, no I/O.
 *
 * Rules come from Meta's developer docs (Conversions API > customer information parameters, deduplication):
 *  - em, ph, fn, ln, ct, st, zp, country are SHA-256 hashed after normalising; client_ip_address, client_user_agent,
 *    fbc and fbp are sent as they are.
 *  - the browser Pixel and this server event are one event when `eventID` (browser) equals `event_id` (server) and the
 *    event names match, within 48 hours.
 *  - website events need client_user_agent, action_source "website" and event_source_url.
 */

export const sha256 = (v: string): string => createHash('sha256').update(v, 'utf8').digest('hex');

/** Dial codes for the countries Solvexo stores are usually in. A number that already has a code is never changed. */
const DIAL: Record<string, string> = { PK: '92', US: '1', CA: '1', GB: '44', AE: '971', SA: '966', IN: '91', BD: '880', AU: '61', DE: '49', FR: '33', TR: '90', EG: '20', NG: '234', ZA: '27', MY: '60', SG: '65', ID: '62' };

const clean = (v: unknown): string => String(v ?? '').trim().toLowerCase();

export const normEmail = (v: unknown): string | null => {
  const s = clean(v);
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
};

/** Digits only with the country code in front and no leading zeros ("0300-1234567" in PK -> "923001234567"). */
export function normPhone(v: unknown, countryIso2?: string | null): string | null {
  const raw = String(v ?? '').trim();
  if (!raw) return null;
  const hadPlus = raw.startsWith('+') || raw.startsWith('00');
  let d = raw.replace(/\D/g, '');
  if (raw.startsWith('00')) d = d.slice(2);
  const code = DIAL[toCountryCode(countryIso2) ?? ''];
  if (!hadPlus) {
    if (!code) return null; // a local number without a country code cannot be matched: send nothing rather than a wrong value
    d = d.replace(/^0+/, '');
    if (!d.startsWith(code)) d = code + d;
  }
  d = d.replace(/^0+/, '');
  return d.length >= 8 && d.length <= 15 ? d : null;
}

/** First/last name: lowercase letters only (Meta: "lowercase only with no punctuation"). Unicode letters are kept. */
const nameBit = (v: unknown): string | null => { const s = clean(v).replace(/[^\p{L}\p{M}]/gu, ''); return s || null; };
export function splitName(full: unknown): { fn: string | null; ln: string | null } {
  const parts = String(full ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { fn: null, ln: null };
  return { fn: nameBit(parts[0]), ln: parts.length > 1 ? nameBit(parts[parts.length - 1]) : null };
}
const city = (v: unknown): string | null => { const s = clean(v).replace(/[^\p{L}\p{N}]/gu, ''); return s || null; };
const zip = (v: unknown): string | null => { const s = clean(v).replace(/[\s-]/g, ''); return s || null; };
// Addresses hold the country's English name ("Pakistan"); Meta wants the 2-letter code.
const country = (v: unknown): string | null => toCountryCode(String(v ?? ''))?.toLowerCase() ?? null;

export interface CapiBuyer {
  email?: string | null;
  phone?: string | null;
  name?: string | null;
  city?: string | null;
  zip?: string | null;
  country?: string | null;
  externalId?: string | null;
}
export interface CapiRequestInfo {
  ip?: string | null;
  userAgent?: string | null;
  fbp?: string | null;
  fbc?: string | null;
}

/** Meta's own cookie formats: _fbp "fb.1.<ms>.<digits>", _fbc "fb.1.<ms>.<fbclid>". Anything else is dropped, never forwarded. */
export const validFbp = (v: unknown): string | null => (typeof v === 'string' && /^fb\.\d\.\d{10,13}\.\d{3,20}$/.test(v) ? v : null);
export const validFbc = (v: unknown): string | null => (typeof v === 'string' && /^fb\.\d\.\d{10,13}\.[\w-]{5,300}$/.test(v) ? v : null);

/** Only a normal https address of the store itself is sent as event_source_url. */
export function safeSourceUrl(v: unknown, allowedHosts: string[]): string | null {
  try {
    const u = new URL(String(v ?? ''));
    if (u.protocol !== 'https:') return null;
    if (!allowedHosts.some(h => u.hostname === h.toLowerCase())) return null;
    u.hash = '';
    return u.toString().slice(0, 2000);
  } catch { return null; }
}

export function buildUserData(buyer: CapiBuyer, req: CapiRequestInfo, storeCountry?: string | null): Record<string, unknown> {
  const ud: Record<string, unknown> = {};
  const em = normEmail(buyer.email); if (em) ud.em = [sha256(em)];
  const ph = normPhone(buyer.phone, toCountryCode(buyer.country) ?? storeCountry); if (ph) ud.ph = [sha256(ph)];
  const { fn, ln } = splitName(buyer.name);
  if (fn) ud.fn = [sha256(fn)];
  if (ln) ud.ln = [sha256(ln)];
  const ct = city(buyer.city); if (ct) ud.ct = [sha256(ct)];
  const zp = zip(buyer.zip); if (zp) ud.zp = [sha256(zp)];
  const co = country(buyer.country); if (co) ud.country = [sha256(co)];
  if (buyer.externalId) ud.external_id = [sha256(String(buyer.externalId))];
  if (req.ip) ud.client_ip_address = req.ip;
  if (req.userAgent) ud.client_user_agent = String(req.userAgent).slice(0, 500);
  const fbp = validFbp(req.fbp); if (fbp) ud.fbp = fbp;
  const fbc = validFbc(req.fbc); if (fbc) ud.fbc = fbc;
  return ud;
}

export interface PurchaseInput {
  eventId: string;
  eventTimeSec: number;
  sourceUrl: string;
  orderId: string;
  value: number;
  currency: string;
  items: { id: string; quantity: number; price: number }[];
  buyer: CapiBuyer;
  req: CapiRequestInfo;
  storeCountry?: string | null;
}

/** One Purchase event, ready for `{ data: [ ... ] }`. Content ids are the product ids, the same ones the browser pixel sends. */
export function buildPurchaseEvent(i: PurchaseInput): Record<string, unknown> {
  const items = i.items.filter(x => x.id && x.quantity > 0);
  return {
    event_name: 'Purchase',
    event_time: Math.floor(i.eventTimeSec),
    event_id: i.eventId,
    action_source: 'website',
    event_source_url: i.sourceUrl,
    user_data: buildUserData(i.buyer, i.req, i.storeCountry),
    custom_data: {
      value: Math.round(i.value * 100) / 100,
      currency: String(i.currency).toUpperCase(),
      order_id: i.orderId,
      ...(items.length ? {
        content_ids: items.map(x => x.id),
        content_type: 'product',
        num_items: items.reduce((s, x) => s + x.quantity, 0),
        contents: items.map(x => ({ id: x.id, quantity: x.quantity, item_price: x.price })),
      } : {}),
    },
  };
}

/** Meta needs at least one customer identifier besides the user agent, otherwise the event cannot be matched. */
export function hasMatchableUserData(ud: Record<string, unknown>): boolean {
  return ['em', 'ph', 'fn', 'external_id', 'fbp', 'fbc', 'client_ip_address'].some(k => ud[k] !== undefined);
}
