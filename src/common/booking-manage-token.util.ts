/* eslint-disable prettier/prettier */
import { createHmac, timingSafeEqual } from 'crypto';

/**
 * The "manage my appointment" link in the booking email: a signed, unguessable token that opens ONE booking (see it, move it, cancel it)
 * without logging in, so a guest can still change an appointment. Same stateless HMAC idea as `gift-card-view-token.util.ts`, with its own
 * `p` purpose so no other link can open a booking (or the reverse). Whoever holds the link controls that one booking and nothing else.
 */
const DAYS = 24 * 60 * 60 * 1000;

function secret(): string {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET is not set');
  return s;
}
const b64 = (buf: Buffer | string) => Buffer.from(buf).toString('base64url');

export function signBookingManageToken(bookingId: string, validForDays = 400): string {
  const body = b64(JSON.stringify({ b: String(bookingId), e: Date.now() + validForDays * DAYS, p: 'booking_manage' }));
  const sig = b64(createHmac('sha256', secret()).update(body).digest());
  return `${body}.${sig}`;
}

/** Returns the booking id, or null when the token is malformed, forged, expired or made for something else. */
export function verifyBookingManageToken(token: string): string | null {
  if (typeof token !== 'string' || token.length > 600) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = createHmac('sha256', secret()).update(body).digest();
  let given: Buffer;
  try { given = Buffer.from(sig, 'base64url'); } catch { return null; }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (p?.p !== 'booking_manage' || typeof p.b !== 'string' || typeof p.e !== 'number' || p.e < Date.now()) return null;
    return p.b;
  } catch { return null; }
}
