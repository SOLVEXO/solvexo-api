/* eslint-disable prettier/prettier */
import { randomInt } from 'crypto';

export type CouponKind = 'percent' | 'fixed' | 'certificate';
export interface CouponLike {
  kind: CouponKind; value: number; balance?: number; minPrice?: number; serviceIds?: string[];
  maxUses?: number; usedCount?: number; startsAt?: Date | null; endsAt?: Date | null; status?: string; isDelete?: boolean;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function normalizeCouponCode(raw: unknown): string {
  return String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20);
}

/** A readable code like GC-7K3M-92QX for a gift certificate. */
export function generateCertificateCode(): string {
  const part = () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return `GC${part()}${part()}`;
}

/** Why a coupon cannot be used for this booking, or null when it can. */
export function couponProblem(c: CouponLike, ctx: { serviceId: string; price: number; now?: Date }): string | null {
  const now = ctx.now ?? new Date();
  if (c.isDelete || c.status === 'inactive') return 'This code is not active.';
  if (c.startsAt && now < new Date(c.startsAt)) return 'This code is not valid yet.';
  if (c.endsAt && now > new Date(c.endsAt)) return 'This code has expired.';
  if (c.serviceIds?.length && !c.serviceIds.includes(ctx.serviceId)) return 'This code does not apply to this service.';
  if ((c.minPrice ?? 0) > ctx.price) return `This code needs a booking of at least ${c.minPrice}.`;
  if ((c.maxUses ?? 0) > 0 && (c.usedCount ?? 0) >= (c.maxUses ?? 0)) return 'This code has been used up.';
  if (c.kind === 'certificate' && !((c.balance ?? 0) > 0)) return 'This gift certificate has no balance left.';
  return null;
}

/** The amount taken off `price`: never more than the price (a discount cannot make the booking pay the customer), never more than a certificate's balance. */
export function couponDiscount(c: CouponLike, price: number): number {
  const p = Math.max(0, Number(price) || 0);
  let d = 0;
  if (c.kind === 'percent') d = (p * Math.min(100, Math.max(0, c.value))) / 100;
  else if (c.kind === 'fixed') d = Math.max(0, c.value);
  else d = Math.max(0, c.balance ?? 0);
  return round2(Math.min(p, d));
}
