/* eslint-disable prettier/prettier */
import { createHmac, timingSafeEqual } from 'crypto';

/**
 * The link a seller sends for ONE order ("how was your order?"). A signed, unguessable token (same stateless HMAC idea as
 * `gift-card-view-token.util.ts`) with its own purpose, so an order-status or gift-card link can never open a review form.
 * It is a capability: whoever holds it can review the products of that order for that store, nothing else.
 */
const DAYS = 24 * 60 * 60 * 1000;

function secret(): string {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET is not set');
  return s;
}
const b64 = (buf: Buffer | string) => Buffer.from(buf).toString('base64url');

export function signReviewOrderToken(orderId: string, storeId: string, validForDays = 180): string {
  const body = b64(JSON.stringify({ o: String(orderId), s: String(storeId), e: Date.now() + validForDays * DAYS, p: 'review_order' }));
  const sig = b64(createHmac('sha256', secret()).update(body).digest());
  return `${body}.${sig}`;
}

/** The order and store the token was made for, or null when it is malformed, forged, expired or made for something else. */
export function verifyReviewOrderToken(token: unknown): { orderId: string; storeId: string } | null {
  if (typeof token !== 'string' || token.length > 600) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = createHmac('sha256', secret()).update(body).digest();
  let given: Buffer;
  try { given = Buffer.from(sig, 'base64url'); } catch { return null; }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (p?.p !== 'review_order' || typeof p.o !== 'string' || typeof p.s !== 'string' || typeof p.e !== 'number' || p.e < Date.now()) return null;
    return { orderId: p.o, storeId: p.s };
  } catch { return null; }
}
