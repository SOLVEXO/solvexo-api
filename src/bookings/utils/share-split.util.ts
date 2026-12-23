/* eslint-disable prettier/prettier */
import { randomBytes } from 'crypto';

export const MAX_SHARES_PER_BOOKING = 20;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** `total` split into `n` equal parts in whole cents; the leftover cents go to the first parts so the parts always add up exactly. */
export function splitEqually(total: number, n: number): number[] {
  const count = Math.max(1, Math.floor(n));
  const cents = Math.round(Math.max(0, Number(total) || 0) * 100);
  const base = Math.floor(cents / count);
  const extra = cents - base * count;
  return Array.from({ length: count }, (_, i) => (base + (i < extra ? 1 : 0)) / 100);
}

/** What is still free to ask other people for: the balance minus every request that is still open (not paid, not void). */
export function remainingToShare(balanceDue: number, payments: { status: string; amount: number }[] | undefined | null): number {
  const open = (payments ?? []).filter((p) => ['awaiting', 'submitted', 'rejected'].includes(p.status)).reduce((s, p) => s + (Number(p.amount) || 0), 0);
  return round2(Math.max(0, (Number(balanceDue) || 0) - open));
}

export interface ShareInput { name?: string; email?: string; amount?: number }
export interface PlannedShare { payerName: string; payerEmail: string | null; amount: number }

/**
 * The shares a leader asks for. Either every share has an amount, or none has and the free balance is split equally between them.
 * Throws a plain-language message for anything the leader should fix.
 */
export function planShares(inputs: ShareInput[], remaining: number, existingOpen: number): PlannedShare[] {
  if (!Array.isArray(inputs) || inputs.length === 0) throw new Error('Add at least one person.');
  if (inputs.length + existingOpen > MAX_SHARES_PER_BOOKING) throw new Error(`You can ask at most ${MAX_SHARES_PER_BOOKING} people to pay.`);
  if (!(remaining > 0)) throw new Error('There is nothing left to share: the rest is already requested or paid.');
  const withAmount = inputs.filter((i) => i.amount !== undefined && i.amount !== null && String(i.amount) !== '');
  if (withAmount.length !== 0 && withAmount.length !== inputs.length) throw new Error('Give every person an amount, or none to split equally.');
  const amounts = withAmount.length ? inputs.map((i) => round2(Number(i.amount))) : splitEqually(remaining, inputs.length);
  if (amounts.some((a) => !Number.isFinite(a) || a <= 0)) throw new Error('Every amount must be more than zero.');
  const sum = round2(amounts.reduce((s, a) => s + a, 0));
  if (sum > remaining + 0.001) throw new Error('Those amounts are more than what is left to pay.');
  return inputs.map((i, k) => ({
    payerName: String(i.name ?? '').trim().slice(0, 100) || `Person ${k + 1}`,
    payerEmail: String(i.email ?? '').trim().toLowerCase().slice(0, 200) || null,
    amount: amounts[k],
  }));
}

export const newShareToken = (): string => 'share_' + randomBytes(16).toString('hex');
export const isShareToken = (t: unknown): t is string => typeof t === 'string' && /^share_[0-9a-f]{32}$/.test(t);
