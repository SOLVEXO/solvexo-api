/* eslint-disable prettier/prettier */

/**
 * Pure, DB-free slot computation — deliberately kept out of any service class
 * so it stays independently unit-testable (no Mongoose model needed to test
 * the actual scheduling math).
 */

export interface WeeklyRuleLike {
  dayOfWeek: number;
  startTime: string; // "HH:mm"
  endTime: string;   // "HH:mm"
}

export interface AvailabilityExceptionLike {
  date: Date | string;
  type: 'closed' | 'custom';
  customStart?: string | null;
  customEnd?: string | null;
}

export interface ServiceAvailabilityLike {
  weeklyRules: WeeklyRuleLike[];
  exceptions?: AvailabilityExceptionLike[];
}

export interface ExistingBookingLike {
  startTime: string;
  /** How many people this booking takes (a class booking can cover several). Default 1. */
  partySize?: number;
}

export interface AvailableSlot {
  startTime: string;
  endTime: string;
  spotsLeft: number;
}

function timeToMinutes(time: string): number {
  const [h, m] = time.split(':').map((n) => parseInt(n, 10));
  return h * 60 + m;
}

function minutesToTime(minutes: number): string {
  const h = Math.floor(minutes / 60).toString().padStart(2, '0');
  const m = (minutes % 60).toString().padStart(2, '0');
  return `${h}:${m}`;
}

function isSameCalendarDate(a: Date, b: Date): boolean {
  // Booking and exception dates are UTC midnight of the store's calendar day: compare in UTC, never in the server's zone.
  return a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth() && a.getUTCDate() === b.getUTCDate();
}

/**
 * Computes the bookable time slots for one service, on one date, given the
 * service's weekly/exception availability rules and the bookings that
 * already exist for that date.
 *
 * - An exception dated exactly `date` with `type:'closed'` yields zero slots.
 * - An exception with `type:'custom'` overrides that date's start/end time
 *   in place of the matching weekly rule.
 * - Otherwise, the weekly rule matching `date`'s day-of-week (0=Sunday) is
 *   used; no matching rule (day off) yields zero slots.
 * - Slots are generated back-to-back, `durationMinutes` long, from start to
 *   end. A slot whose remaining capacity (`capacityPerSlot` minus how many
 *   existing bookings share that `startTime`) is <= 0 is omitted.
 */
export function computeAvailableSlots(
  availability: ServiceAvailabilityLike | null | undefined,
  durationMinutes: number,
  capacityPerSlot: number,
  date: Date,
  existingBookingsForDate: ExistingBookingLike[],
  bufferMinutes = 0,
): AvailableSlot[] {
  if (!availability || !durationMinutes || durationMinutes <= 0) return [];

  const exception = (availability.exceptions ?? []).find((e) => isSameCalendarDate(new Date(e.date), date));
  if (exception?.type === 'closed') return [];

  // A day can have several working ranges (morning clinic 09:00-13:00 and evening 16:00-20:00 = a break in between).
  let ranges: { startTime: string; endTime: string }[];
  if (exception?.type === 'custom' && exception.customStart && exception.customEnd) {
    ranges = [{ startTime: exception.customStart, endTime: exception.customEnd }];
  } else {
    const dayOfWeek = date.getUTCDay();
    ranges = (availability.weeklyRules ?? []).filter((r) => r.dayOfWeek === dayOfWeek).map((r) => ({ startTime: r.startTime, endTime: r.endTime }));
    if (!ranges.length) return [];
  }

  const bookedCountByStart = new Map<string, number>();
  for (const booking of existingBookingsForDate) {
    bookedCountByStart.set(booking.startTime, (bookedCountByStart.get(booking.startTime) ?? 0) + Math.max(1, booking.partySize ?? 1));
  }

  const slots = new Map<string, AvailableSlot>();
  // Each appointment is followed by `bufferMinutes` of free time, so the next slot starts that much later.
  const step = durationMinutes + Math.max(0, Math.floor(bufferMinutes || 0));
  for (const range of ranges) {
    const startMinutes = timeToMinutes(range.startTime);
    const endMinutes = timeToMinutes(range.endTime);
    if (!(endMinutes > startMinutes)) continue;
    for (let cursor = startMinutes; cursor + durationMinutes <= endMinutes; cursor += step) {
      const slotStart = minutesToTime(cursor);
      if (slots.has(slotStart)) continue;
      const spotsLeft = capacityPerSlot - (bookedCountByStart.get(slotStart) ?? 0);
      if (spotsLeft > 0) slots.set(slotStart, { startTime: slotStart, endTime: minutesToTime(cursor + durationMinutes), spotsLeft });
    }
  }

  return [...slots.values()].sort((a, b) => a.startTime.localeCompare(b.startTime));
}
