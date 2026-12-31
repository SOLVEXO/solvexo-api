/* eslint-disable prettier/prettier */
import { createHmac, timingSafeEqual } from 'crypto';

/**
 * The link for ONE sale ("how was it?"): an order, an appointment or an in-store sale. A signed, unguessable token (same
 * stateless HMAC idea as `gift-card-view-token.util.ts`) with its own purpose, so an order-status or gift-card link can
 * never open a review form. It is a capability: whoever holds it can review that sale for that store, nothing else.
 * The same scheme signs the "stop asking me" link, under a different purpose.
 */
const DAYS = 24 * 60 * 60 * 1000;

export type ReviewTokenKind = 'order' | 'booking' | 'sale';

function secret(): string {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET is not set');
  return s;
}
const b64 = (buf: Buffer | string) => Buffer.from(buf).toString('base64url');

function sign(payload: Record<string, unknown>): string {
  const body = b64(JSON.stringify(payload));
  const sig = b64(createHmac('sha256', secret()).update(body).digest());
  return `${body}.${sig}`;
}

function read(token: unknown): any {
  if (typeof token !== 'string' || token.length > 600) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = createHmac('sha256', secret()).update(body).digest();
  let given: Buffer;
  try { given = Buffer.from(sig, 'base64url'); } catch { return null; }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return typeof p?.e === 'number' && p.e >= Date.now() ? p : null;
  } catch { return null; }
}

/** `orderId` is the id of the order, booking or sale named by `kind`. */
export function signReviewOrderToken(orderId: string, storeId: string, validForDays = 180, kind: ReviewTokenKind = 'order'): string {
  return sign({ o: String(orderId), s: String(storeId), e: Date.now() + validForDays * DAYS, p: 'review_order', ...(kind === 'order' ? {} : { k: kind }) });
}

/** What the token was made for, or null when it is malformed, forged, expired or made for something else. */
export function verifyReviewOrderToken(token: unknown): { orderId: string; storeId: string; kind: ReviewTokenKind } | null {
  const p = read(token);
  if (!p || p.p !== 'review_order' || typeof p.o !== 'string' || typeof p.s !== 'string') return null;
  const kind: ReviewTokenKind = p.k === 'booking' || p.k === 'sale' ? p.k : 'order';
  return { orderId: p.o, storeId: p.s, kind };
}

export function signReviewStopToken(requestId: string, validForDays = 365): string {
  return sign({ r: String(requestId), e: Date.now() + validForDays * DAYS, p: 'review_stop' });
}

export function verifyReviewStopToken(token: unknown): string | null {
  const p = read(token);
  return p && p.p === 'review_stop' && typeof p.r === 'string' ? p.r : null;
}
