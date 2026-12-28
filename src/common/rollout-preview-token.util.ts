/* eslint-disable prettier/prettier */
import { createHmac, timingSafeEqual } from 'crypto';

/** Share link of a rollout preview (Shopify: expires after 2 days). Shows the change, never counted. Own purpose `p`. */
export const ROLLOUT_PREVIEW_MS = 2 * 24 * 60 * 60 * 1000;

function secret(): string {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET is not set');
  return s;
}
const b64 = (buf: Buffer | string) => Buffer.from(buf).toString('base64url');

export function signRolloutPreviewToken(rolloutId: string, now = Date.now()): string {
  const body = b64(JSON.stringify({ r: String(rolloutId), e: now + ROLLOUT_PREVIEW_MS, p: 'rollout_preview' }));
  return `${body}.${b64(createHmac('sha256', secret()).update(body).digest())}`;
}

/** The rollout id, or null when the token is malformed, forged, expired or made for something else. */
export function verifyRolloutPreviewToken(token: string, now = Date.now()): string | null {
  if (typeof token !== 'string' || token.length > 600) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = createHmac('sha256', secret()).update(body).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return p?.p === 'rollout_preview' && typeof p.r === 'string' && typeof p.e === 'number' && p.e >= now ? p.r : null;
  } catch { return null; }
}
