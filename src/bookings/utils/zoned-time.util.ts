/**
 * "2026-12-10" + "14:30" in a store's time zone → the real UTC instant.
 * Booking dates are stored as UTC midnight of the calendar day and the start time is the store's local clock time,
 * so a reminder "2 hours before" needs this conversion. Uses Intl only (no extra package); DST-safe via two passes.
 */
export function zonedLocalToUtc(dateStr: string, hhmm: string, timeZone: string): Date {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  const asUtc = Date.UTC(y, m - 1, d, hh, mm, 0);
  const offsetAt = (ts: number): number => {
    let parts: Record<string, string>;
    try {
      parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
          .formatToParts(new Date(ts)).map((p) => [p.type, p.value]),
      );
    } catch {
      return 0; // unknown zone: treat as UTC
    }
    const shown = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
    return shown - ts;
  };
  const first = asUtc - offsetAt(asUtc);
  return new Date(asUtc - offsetAt(first));
}

/** When a reminder is due: `hours` before the start. */
export function reminderDueAt(startsAt: Date, hours: number): Date {
  return new Date(startsAt.getTime() - hours * 3_600_000);
}
