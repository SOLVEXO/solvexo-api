import { BadRequestException } from '@nestjs/common';
import { randomBytes } from 'crypto';

export const QUOTE_STATUSES = ['requested', 'quoted', 'accepted', 'declined', 'expired', 'cancelled'] as const;
export const MAX_QUOTE_LINES = 20;
const round2 = (n: number) => Math.round(n * 100) / 100;

export interface QuoteLine { id: string; label: string; amount: number; paid: boolean }

/** A random link token: 24 hex characters, long enough that nobody can guess another customer's quote. */
export const newQuoteToken = () => randomBytes(12).toString('hex');
export const isQuoteToken = (t: unknown): t is string => typeof t === 'string' && /^[a-f0-9]{24}$/.test(t);

/**
 * The seller's price, as lines (a project can be paid in steps: "Deposit", "On delivery"). Every line needs a name and an amount of 0 or more,
 * at least one line must cost something, and the total is always the sum of the lines (never typed separately).
 */
export function normalizeQuoteLines(input: unknown): { lines: QuoteLine[]; total: number } {
  if (!Array.isArray(input) || !input.length) throw new BadRequestException('Add at least one price line.');
  if (input.length > MAX_QUOTE_LINES) throw new BadRequestException('At most ' + MAX_QUOTE_LINES + ' price lines.');
  const lines: QuoteLine[] = input.map((raw: any) => {
    const label = String(raw?.label ?? '').trim().slice(0, 120);
    const amount = round2(Number(raw?.amount));
    if (!label) throw new BadRequestException('Every price line needs a name.');
    if (!Number.isFinite(amount) || amount < 0 || amount > 100_000_000) throw new BadRequestException('"' + label + '": the amount must be 0 or more.');
    return { id: /^[a-f0-9]{12}$/.test(String(raw?.id ?? '')) ? String(raw.id) : randomBytes(6).toString('hex'), label, amount, paid: raw?.paid === true };
  });
  const total = round2(lines.reduce((s, l) => s + l.amount, 0));
  if (total <= 0) throw new BadRequestException('The total must be more than 0.');
  return { lines, total };
}

/** Days the offer stays open: 1 to 90, default 14. */
export function quoteValidUntil(days: unknown, now = new Date()): Date {
  const d = Math.min(90, Math.max(1, Math.floor(Number(days) || 14)));
  return new Date(now.getTime() + d * 86_400_000);
}

/** What the customer may do with a quote right now. */
export function quoteState(q: { status: string; validUntil?: Date | string | null }, now = new Date()): string {
  if (q.status === 'quoted' && q.validUntil && new Date(q.validUntil).getTime() < now.getTime()) return 'expired';
  return q.status;
}
