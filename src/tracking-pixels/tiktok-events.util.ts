/* eslint-disable prettier/prettier */
import { toCountryCode } from '@/common/country-code.util';
import { normEmail, normPhone, sha256, type CapiBuyer } from './meta-capi.util';

/**
 * TikTok Events API ("server-side Purchase") building blocks. Pure functions, no I/O.
 *
 * Verified against TikTok's own Help Center (standard events page): the purchase event is called "Purchase".
 * NOT verified against a TikTok reference page (the portal is client-rendered and could not be read): the exact JSON key
 * names below follow the integration docs of MetaRouter / Tealium / Segment, which agree with each other. The seller is
 * therefore told to check the first event in TikTok's "Test events" tab before going live.
 *  - email, phone and external_id are SHA-256 hashed (phone in E.164 with the leading "+"); ip, user_agent, ttclid and
 *    ttp are sent as they are;
 *  - the browser pixel and this server event are one event when the event name and event_id match.
 */

export const TIKTOK_PURCHASE_EVENT = 'Purchase';

/** TikTok's _ttp cookie and the ttclid from the landing url: only plain token characters are ever forwarded. */
export const validTtp = (v: unknown): string | null => (typeof v === 'string' && /^[\w.\-]{10,200}$/.test(v) ? v : null);
export const validTtclid = (v: unknown): string | null => (typeof v === 'string' && /^[\w.\-]{5,300}$/.test(v) ? v : null);

export interface TikTokRequestInfo { ip?: string | null; userAgent?: string | null; ttp?: string | null; ttclid?: string | null }

export function buildTikTokUser(buyer: CapiBuyer, req: TikTokRequestInfo, storeCountry?: string | null): Record<string, unknown> {
  const u: Record<string, unknown> = {};
  const em = normEmail(buyer.email); if (em) u.email = sha256(em);
  const ph = normPhone(buyer.phone, toCountryCode(buyer.country) ?? storeCountry); if (ph) u.phone = sha256(`+${ph}`);
  if (buyer.externalId) u.external_id = sha256(String(buyer.externalId));
  if (req.ip) u.ip = req.ip;
  if (req.userAgent) u.user_agent = String(req.userAgent).slice(0, 500);
  const ttp = validTtp(req.ttp); if (ttp) u.ttp = ttp;
  const ttclid = validTtclid(req.ttclid); if (ttclid) u.ttclid = ttclid;
  return u;
}

export interface TikTokPurchaseInput {
  eventId: string;
  eventTimeSec: number;
  sourceUrl: string;
  orderId: string;
  value: number;
  currency: string;
  /** Catalog ids = the variant id, the same ones the browser pixel sends. */
  items: { id: string; quantity: number; price: number }[];
  buyer: CapiBuyer;
  req: TikTokRequestInfo;
  storeCountry?: string | null;
}

/** One Purchase event, ready for `{ data: [ ... ] }`. */
export function buildTikTokPurchase(i: TikTokPurchaseInput): Record<string, unknown> {
  const items = i.items.filter(x => x.id && x.quantity > 0);
  return {
    event: TIKTOK_PURCHASE_EVENT,
    event_time: Math.floor(i.eventTimeSec),
    event_id: i.eventId,
    user: buildTikTokUser(i.buyer, i.req, i.storeCountry),
    properties: {
      value: Math.round(i.value * 100) / 100,
      currency: String(i.currency).toUpperCase(),
      order_id: i.orderId,
      ...(items.length ? {
        content_type: 'product',
        contents: items.map(x => ({ content_id: x.id, quantity: x.quantity, price: x.price })),
      } : {}),
    },
    page: { url: i.sourceUrl },
  };
}

/** The full request body for the track endpoint. */
export function buildTikTokRequest(pixelCode: string, event: Record<string, unknown>, testEventCode?: string | null): Record<string, unknown> {
  return { event_source: 'web', event_source_id: pixelCode, data: [event], ...(testEventCode ? { test_event_code: testEventCode } : {}) };
}

/** TikTok needs at least one customer identifier to match an event. */
export function hasTikTokMatchable(user: Record<string, unknown>): boolean {
  return ['email', 'phone', 'external_id', 'ttp', 'ttclid', 'ip'].some(k => user[k] !== undefined);
}
