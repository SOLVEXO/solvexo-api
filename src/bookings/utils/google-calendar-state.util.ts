/* eslint-disable prettier/prettier */
import { createHmac, timingSafeEqual } from 'crypto';

/**
 * The `state` of the Google sign-in round trip: who is connecting which store, signed so nobody can forge it and valid for
 * ten minutes. Google sends it back unchanged to the callback, which is how the callback knows the seller without a login.
 */
const secret = () => {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET is not set');
  return s;
};
const b64 = (v: Buffer | string) => Buffer.from(v).toString('base64url');

export function signCalendarState(storeId: string, sellerId: string, validMs = 10 * 60_000): string {
  const body = b64(JSON.stringify({ s: String(storeId), u: String(sellerId), e: Date.now() + validMs, p: 'bk_gcal' }));
  return `${body}.${b64(createHmac('sha256', secret()).update(body).digest())}`;
}

export function verifyCalendarState(state: string): { storeId: string; sellerId: string } | null {
  if (typeof state !== 'string' || state.length > 800) return null;
  const [body, sig] = state.split('.');
  if (!body || !sig) return null;
  const expected = createHmac('sha256', secret()).update(body).digest();
  let given: Buffer;
  try { given = Buffer.from(sig, 'base64url'); } catch { return null; }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const v = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (v?.p !== 'bk_gcal' || typeof v.s !== 'string' || typeof v.u !== 'string' || typeof v.e !== 'number' || v.e < Date.now()) return null;
    return { storeId: v.s, sellerId: v.u };
  } catch { return null; }
}
