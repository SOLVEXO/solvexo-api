/* eslint-disable prettier/prettier */
import { createHmac, timingSafeEqual } from 'crypto';

/**
 * A bought video / audio file played through the API's own stream (see DigitalDeliveryService.openStream) is addressed by a
 * signed token, because a `<video>` / `<audio>` tag cannot send an Authorization header. The token only says "this customer may
 * play this file until X": every request re-checks access (refund, revoke, version, plan), so a leaked link dies with the access.
 * Own purpose `digital_stream`: no other token can be used as one of these.
 */
const HOURS = 60 * 60 * 1000;
const secret = (): string => {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET is not set');
  return s;
};
const b64 = (buf: Buffer | string) => Buffer.from(buf).toString('base64url');

export interface DigitalStreamClaims { storeId: string; productId: string; fileIndex: number; customerId: string }

export function signDigitalStreamToken(c: DigitalStreamClaims, validForHours = 6): string {
  const body = b64(JSON.stringify({ s: c.storeId, r: c.productId, i: c.fileIndex, u: c.customerId, e: Date.now() + validForHours * HOURS, p: 'digital_stream' }));
  return `${body}.${b64(createHmac('sha256', secret()).update(body).digest())}`;
}

/** The claims, or null when the token is malformed, forged, expired or made for something else. */
export function verifyDigitalStreamToken(token: string): DigitalStreamClaims | null {
  if (typeof token !== 'string' || token.length > 900) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = createHmac('sha256', secret()).update(body).digest();
  let given: Buffer;
  try { given = Buffer.from(sig, 'base64url'); } catch { return null; }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (p?.p !== 'digital_stream' || typeof p.e !== 'number' || p.e < Date.now()) return null;
    if (![p.s, p.r, p.u].every((x) => typeof x === 'string' && x.length > 0) || !Number.isInteger(p.i) || p.i < 0) return null;
    return { storeId: p.s, productId: p.r, fileIndex: p.i, customerId: p.u };
  } catch { return null; }
}

/** Files the player can open: video and audio only. */
export const isStreamableMime = (mime: string | null | undefined): boolean => /^(video|audio)\//i.test(String(mime ?? ''));
