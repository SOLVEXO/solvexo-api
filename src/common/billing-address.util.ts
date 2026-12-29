import { BadRequestException } from '@nestjs/common';

/** Same shape as the order's shipping address. `null` on a checkout or order means "same as shipping". */
export interface BillingAddress {
  recipientName: string;
  phoneNumber: string;
  addressLine1: string;
  addressLine2: string | null;
  city: string;
  state: string;
  zipCode: string;
  country: string;
}

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function cleanBillingAddress(raw: unknown): BillingAddress | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequestException('billingAddress must be an object');
  const r = raw as Record<string, unknown>;
  const address: BillingAddress = {
    recipientName: text(r.recipientName, 120),
    phoneNumber: text(r.phoneNumber, 40),
    addressLine1: text(r.addressLine1, 200),
    addressLine2: text(r.addressLine2, 200) || null,
    city: text(r.city, 100),
    state: text(r.state, 100),
    zipCode: text(r.zipCode, 20),
    country: text(r.country, 80),
  };
  const missing = (['recipientName', 'addressLine1', 'city', 'country'] as const).filter((k) => !address[k]);
  if (missing.length) throw new BadRequestException(`Billing address is missing: ${missing.join(', ')}`);
  return address;
}
