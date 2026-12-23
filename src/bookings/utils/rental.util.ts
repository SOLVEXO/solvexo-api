import { BadRequestException } from '@nestjs/common';

const DAY = 86_400_000;
export const MAX_RENTAL_DAYS = 365;

/** A calendar day as a UTC date (the rental days are whole days, no clock times). */
export function dayOf(v: unknown): Date | null {
  const s = typeof v === 'string' ? v.slice(0, 10) : v instanceof Date ? v.toISOString().slice(0, 10) : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + 'T00:00:00.000Z');
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : d;
}

/** Rental days counted like a hotel night: pick up on the 1st, return on the 3rd = 2 days. At least 1. */
export const rentalDays = (start: Date, end: Date) => Math.round((end.getTime() - start.getTime()) / DAY);

export interface RentalSettings { units: number; minDays: number; maxDays: number; pricePerDay: number; deposit: number }

export function rentalSettingsOf(service: any): RentalSettings {
  return {
    units: Math.max(1, Math.floor(Number(service?.rentalUnits) || 1)),
    minDays: Math.max(1, Math.floor(Number(service?.rentalMinDays) || 1)),
    maxDays: Math.min(MAX_RENTAL_DAYS, Math.max(1, Math.floor(Number(service?.rentalMaxDays) || 30))),
    pricePerDay: Math.max(0, Number(service?.price) || 0),
    deposit: Math.max(0, Number(service?.rentalDeposit) || 0),
  };
}

/** Clean seller input for the rental fields. */
export function normalizeRentalInput(raw: { rentalUnits?: unknown; rentalMinDays?: unknown; rentalMaxDays?: unknown; rentalDeposit?: unknown }) {
  const units = Math.floor(Number(raw.rentalUnits ?? 1));
  const minDays = Math.floor(Number(raw.rentalMinDays ?? 1));
  const maxDays = Math.floor(Number(raw.rentalMaxDays ?? 30));
  const deposit = Math.round(Number(raw.rentalDeposit ?? 0) * 100) / 100;
  if (!Number.isFinite(units) || units < 1 || units > 1000) throw new BadRequestException('Items to rent out: 1 to 1000.');
  if (!Number.isFinite(minDays) || minDays < 1 || minDays > MAX_RENTAL_DAYS) throw new BadRequestException('Minimum days: 1 to ' + MAX_RENTAL_DAYS + '.');
  if (!Number.isFinite(maxDays) || maxDays < minDays || maxDays > MAX_RENTAL_DAYS) throw new BadRequestException('Maximum days must be at least the minimum, and at most ' + MAX_RENTAL_DAYS + '.');
  if (!Number.isFinite(deposit) || deposit < 0 || deposit > 100_000_000) throw new BadRequestException('The deposit must be 0 or more.');
  return { rentalUnits: units, rentalMinDays: minDays, rentalMaxDays: maxDays, rentalDeposit: deposit };
}

/**
 * How many items are free on each day in [start, end). A booking with rentalEnd = the return day blocks the nights before it,
 * so another customer can pick up the same item on the day it comes back.
 */
export function freePerDay(bookings: { date: Date | string; rentalEnd?: Date | string | null; rentalUnits?: number }[], start: Date, end: Date, units: number): { day: string; free: number }[] {
  const out: { day: string; free: number }[] = [];
  for (let t = start.getTime(); t < end.getTime(); t += DAY) {
    let used = 0;
    for (const b of bookings) {
      const from = dayOf(b.date); const to = dayOf(b.rentalEnd ?? null);
      if (from && to && from.getTime() <= t && t < to.getTime()) used += Math.max(1, Number(b.rentalUnits) || 1);
    }
    out.push({ day: new Date(t).toISOString().slice(0, 10), free: Math.max(0, units - used) });
  }
  return out;
}

/** The busiest day's number of items in use (can exceed capacity only after a booking race). */
export function peakUsed(bookings: { date: Date | string; rentalEnd?: Date | string | null; rentalUnits?: number }[], start: Date, end: Date): number {
  let peak = 0;
  for (let t = start.getTime(); t < end.getTime(); t += DAY) {
    let used = 0;
    for (const b of bookings) {
      const from = dayOf(b.date); const to = dayOf(b.rentalEnd ?? null);
      if (from && to && from.getTime() <= t && t < to.getTime()) used += Math.max(1, Number(b.rentalUnits) || 1);
    }
    peak = Math.max(peak, used);
  }
  return peak;
}

/** The most items the customer can take for the whole period (the busiest day decides). */
export const freeForPeriod = (days: { free: number }[]) => (days.length ? Math.min(...days.map((d) => d.free)) : 0);

/** The rental price: days x price per day x items. The deposit is held by the seller and is not part of the price. */
export function rentalPrice(days: number, qty: number, s: RentalSettings): { subtotal: number; deposit: number } {
  return { subtotal: Math.round(days * qty * s.pricePerDay * 100) / 100, deposit: Math.round(qty * s.deposit * 100) / 100 };
}
