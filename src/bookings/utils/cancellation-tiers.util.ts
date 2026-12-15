/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';

/**
 * Cancellation tiers: "cancel with LESS than `withinHours` before the start and the store keeps `chargePercent` % of the price".
 * Example [{48, 50}, {24, 100}]: 48 h or more = free, 24-48 h = 50 %, under 24 h = 100 %.
 */
export interface CancellationTier { withinHours: number; chargePercent: number }

export const MAX_CANCELLATION_TIERS = 5;
export const MAX_TIER_HOURS = 2160; // 90 days

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Validates what the seller typed and returns the tiers sorted from the closest to the start to the furthest. Throws a readable 400. */
export function normalizeCancellationTiers(input: unknown): CancellationTier[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new BadRequestException('Cancellation tiers must be a list.');
  if (input.length > MAX_CANCELLATION_TIERS) throw new BadRequestException(`Use at most ${MAX_CANCELLATION_TIERS} cancellation tiers.`);
  const out: CancellationTier[] = [];
  for (const raw of input) {
    const withinHours = Number((raw as any)?.withinHours);
    const chargePercent = Number((raw as any)?.chargePercent);
    if (!Number.isInteger(withinHours) || withinHours < 1 || withinHours > MAX_TIER_HOURS) {
      throw new BadRequestException(`Each cancellation tier needs a whole number of hours between 1 and ${MAX_TIER_HOURS}.`);
    }
    if (!Number.isFinite(chargePercent) || chargePercent < 0 || chargePercent > 100) {
      throw new BadRequestException('Each cancellation tier needs a charge between 0 and 100 percent.');
    }
    if (out.some((t) => t.withinHours === withinHours)) throw new BadRequestException(`Two cancellation tiers use the same ${withinHours} hours.`);
    out.push({ withinHours, chargePercent: round2(chargePercent) });
  }
  out.sort((a, b) => a.withinHours - b.withinHours);
  // The closer to the start, the more it may cost, never less.
  for (let i = 1; i < out.length; i++) {
    if (out[i].chargePercent > out[i - 1].chargePercent) {
      throw new BadRequestException('A later cancellation cannot cost less than an earlier one. Check the percentages.');
    }
  }
  return out;
}

/** The tier that applies when `hoursUntil` hours are left, or null when the cancellation is free. */
export function tierFor(tiers: CancellationTier[] | null | undefined, hoursUntil: number): CancellationTier | null {
  let best: CancellationTier | null = null;
  for (const t of tiers ?? []) {
    if (hoursUntil < t.withinHours && (!best || t.withinHours < best.withinHours)) best = t;
  }
  return best;
}

export interface CancellationOutcome {
  /** The tier that applied (null = free cancellation). */
  tier: CancellationTier | null;
  chargePercent: number;
  /** What the store keeps in total (a percent of the price). */
  keep: number;
  /** What the store must give back from what was already paid. */
  refundDue: number;
  /** What the customer still owes because they paid less than the charge. */
  feeDue: number;
}

/** The money result of cancelling now. Pure: the caller decides how to refund (card) or flag it (transfer). */
export function cancellationOutcome(args: { tiers: CancellationTier[] | null | undefined; hoursUntil: number; price: number; amountPaid: number }): CancellationOutcome {
  const tier = tierFor(args.tiers, args.hoursUntil);
  const chargePercent = tier?.chargePercent ?? 0;
  const price = Math.max(0, Number(args.price) || 0);
  const paid = Math.max(0, Number(args.amountPaid) || 0);
  const keep = round2((price * chargePercent) / 100);
  return { tier, chargePercent, keep, refundDue: round2(Math.max(0, paid - keep)), feeDue: round2(Math.max(0, keep - paid)) };
}
