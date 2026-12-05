/* eslint-disable prettier/prettier */
import type { InvoiceCurrency, InvoiceDiscount, InvoiceLine, InvoiceLineInput, ScheduleInterval } from './custom-invoice.schemas';

/**
 * Invoice arithmetic (pure). Money is worked in integer minor units so totals never drift: USD in cents, PKR in whole
 * rupees (Pakistani invoices and bank transfers carry no paisa).
 */

export const decimalsOf = (c: InvoiceCurrency) => (c === 'PKR' ? 0 : 2);
const factor = (c: InvoiceCurrency) => 10 ** decimalsOf(c);
const toMinor = (n: number, c: InvoiceCurrency) => Math.round((Number(n) || 0) * factor(c));
const toMajor = (m: number, c: InvoiceCurrency) => m / factor(c);

export const MAX_LINES = 100;
const MAX_UNIT = 100_000_000;
const MAX_QTY = 1_000_000;

export class InvoiceInputError extends Error {}

const clip = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);

/** Cleans the lines an admin typed (throws InvoiceInputError with a message they can act on). */
export function cleanLines(input: unknown, currency: InvoiceCurrency): Omit<InvoiceLine, 'amount'>[] {
  if (!Array.isArray(input)) return [];
  if (input.length > MAX_LINES) throw new InvoiceInputError(`An invoice can have at most ${MAX_LINES} lines.`);
  return input.map((raw: InvoiceLineInput, i) => {
    const n = i + 1;
    const description = clip(raw?.description, 200);
    if (!description) throw new InvoiceInputError(`Line ${n}: add a description.`);
    const quantity = Math.round((Number(raw?.quantity) || 0) * 1000) / 1000;
    if (!(quantity > 0 && quantity <= MAX_QTY)) throw new InvoiceInputError(`Line ${n}: quantity must be above 0.`);
    const unitAmount = toMajor(toMinor(Number(raw?.unitAmount), currency), currency);
    if (!(unitAmount >= 0 && unitAmount <= MAX_UNIT)) throw new InvoiceInputError(`Line ${n}: enter a price of 0 or more.`);
    const discountPercent = Math.round((Number(raw?.discountPercent) || 0) * 100) / 100;
    if (!(discountPercent >= 0 && discountPercent <= 100)) throw new InvoiceInputError(`Line ${n}: discount must be 0 to 100%.`);
    return {
      itemId: raw?.itemId ? clip(raw.itemId, 40) : null,
      description, details: clip(raw?.details, 1000), quantity, unitAmount, discountPercent,
      taxable: raw?.taxable !== false, unitLabel: clip(raw?.unitLabel, 20),
    };
  });
}

export function cleanDiscount(d: unknown): InvoiceDiscount | null {
  const x = d as InvoiceDiscount | null;
  if (!x || !(Number(x.value) > 0)) return null;
  if (x.type === 'percent') {
    const value = Math.round(Number(x.value) * 100) / 100;
    if (value > 100) throw new InvoiceInputError('The invoice discount cannot be more than 100%.');
    return { type: 'percent', value };
  }
  if (x.type === 'amount') return { type: 'amount', value: Number(x.value) };
  throw new InvoiceInputError('Choose a percent or a fixed amount for the discount.');
}

export function cleanTaxRate(v: unknown): number {
  const r = Math.round((Number(v) || 0) * 100) / 100;
  if (!(r >= 0 && r <= 100)) throw new InvoiceInputError('The tax rate must be 0 to 100%.');
  return r;
}

export interface InvoiceTotals { lines: InvoiceLine[]; subtotal: number; discountAmount: number; taxAmount: number; total: number }

/**
 * Each line: quantity × price, less its own discount. Subtotal: the lines. The invoice discount comes off the subtotal
 * (spread over the lines pro rata), and tax is charged on what is left of the taxable lines.
 */
export function computeTotals(lines: Omit<InvoiceLine, 'amount'>[], discount: InvoiceDiscount | null, taxRatePercent: number, currency: InvoiceCurrency): InvoiceTotals {
  const withAmounts = lines.map((l) => {
    const gross = Math.round(l.quantity * toMinor(l.unitAmount, currency));
    const off = Math.round((gross * (l.discountPercent || 0)) / 100);
    return { line: l, minor: gross - off };
  });
  const subtotal = withAmounts.reduce((t, x) => t + x.minor, 0);
  let discount_ = 0;
  if (discount?.type === 'percent') discount_ = Math.round((subtotal * discount.value) / 100);
  else if (discount?.type === 'amount') discount_ = Math.min(subtotal, toMinor(discount.value, currency));
  const taxableGross = withAmounts.filter((x) => x.line.taxable).reduce((t, x) => t + x.minor, 0);
  const taxableNet = subtotal > 0 ? taxableGross - Math.round((discount_ * taxableGross) / subtotal) : 0;
  const tax = Math.round((taxableNet * (taxRatePercent || 0)) / 100);
  return {
    lines: withAmounts.map((x) => ({ ...x.line, amount: toMajor(x.minor, currency) })),
    subtotal: toMajor(subtotal, currency),
    discountAmount: toMajor(discount_, currency),
    taxAmount: toMajor(tax, currency),
    total: toMajor(subtotal - discount_ + tax, currency),
  };
}

/** One interval after `from`, keeping the schedule's day of month (31 Jan → 28 Feb → 31 Mar), at the same time of day. */
export function addInterval(from: Date, interval: ScheduleInterval, anchorDay: number = from.getUTCDate()): Date {
  const months = interval === 'year' ? 12 : interval === 'quarter' ? 3 : 1;
  const d = new Date(from.getTime());
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(anchorDay, lastDay));
  return d;
}

export const formatMoney = (n: number, currency: InvoiceCurrency) =>
  `${currency === 'PKR' ? 'PKR ' : '$'}${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: decimalsOf(currency), maximumFractionDigits: decimalsOf(currency) })}`;
