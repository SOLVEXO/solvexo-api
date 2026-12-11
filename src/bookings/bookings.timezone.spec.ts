/* eslint-disable prettier/prettier */
import { BookingsService } from './bookings.service';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

/**
 * A booking's `date` is UTC midnight of the store's calendar day and its times are the STORE's local clock. The cancellation window and
 * the auto-complete cron used the server's own zone, so they disagreed with slots/reminders on any server not running in the store's
 * zone. These tests pin the store zone as the only thing that counts (run them under any TZ).
 */
function svc(zoneByStore: Record<string, string>, extra: any = {}) {
  const storeModel: any = {
    findById: (id: string) => ({ select: () => ({ lean: async () => ({ timezone: zoneByStore[id], country: 'GB' }) }) }),
  };
  const s: any = Object.create(BookingsService.prototype);
  s.db = { repositories: { storeModel, ...extra } };
  return s as any;
}

describe('booking clock times are read in the store zone', () => {
  it('09:00 in Karachi (UTC+5) is 04:00Z, 09:00 in a UTC-8 store is 17:00Z', async () => {
    const karachi = svc({ a: 'Asia/Karachi' });
    const west = svc({ b: 'Etc/GMT+8' });
    const date = new Date('2026-12-14T00:00:00.000Z');
    expect((await karachi.instantOf({ storeId: 'a', date }, '09:00')).toISOString()).toBe('2026-12-14T04:00:00.000Z');
    expect((await west.instantOf({ storeId: 'b', date }, '09:00')).toISOString()).toBe('2026-12-14T17:00:00.000Z');
  });

  it('an unknown store falls back to UTC instead of the server zone', async () => {
    const s: any = Object.create(BookingsService.prototype);
    s.db = { repositories: { storeModel: {} } };
    const at = await s.instantOf({ storeId: 'x', date: new Date('2026-12-14T00:00:00.000Z') }, '09:00');
    expect(at.toISOString()).toBe('2026-12-14T09:00:00.000Z');
  });

  it('hours until start follows the store zone', async () => {
    const karachi = svc({ a: 'Asia/Karachi' });
    const soon = new Date(Date.now() + 10 * 3_600_000); // 10 hours from now, expressed as a Karachi wall clock
    const local = new Date(soon.getTime() + 5 * 3_600_000);
    const booking = {
      storeId: 'a',
      date: new Date(local.toISOString().slice(0, 10) + 'T00:00:00.000Z'),
      startTime: local.toISOString().slice(11, 16),
    };
    const hours = await karachi.hoursUntilStart(booking);
    expect(Math.abs(hours - 10) < 0.05).toBe(true);
  });

  it('the cancellation window is measured from the real start, not the server clock zone', async () => {
    const karachi = svc({ a: 'Asia/Karachi' });
    const local = new Date(Date.now() + 3 * 3_600_000 + 5 * 3_600_000); // starts in 3 real hours
    const booking = { storeId: 'a', date: new Date(local.toISOString().slice(0, 10) + 'T00:00:00.000Z'), startTime: local.toISOString().slice(11, 16) };
    let refused = false;
    try { await karachi.assertWithinCancellationWindow(booking, 24); } catch { refused = true; }
    expect(refused).toBe(true);
    let allowed = true;
    try { await karachi.assertWithinCancellationWindow(booking, 1); } catch { allowed = false; }
    expect(allowed).toBe(true);
  });
});

describe('auto-complete uses each store zone', () => {
  it('completes a booking whose local end has passed and leaves the one still running', async () => {
    const updated: string[] = [];
    let filterSeen: any = null;
    const now = Date.now();
    // Store A (Karachi, UTC+5): ended 1 real hour ago. Store B (UTC-8): ends 1 real hour from now.
    const wall = (offsetH: number, realDeltaH: number) => new Date(now + realDeltaH * 3_600_000 + offsetH * 3_600_000);
    const aEnd = wall(5, -1);
    const bEnd = wall(-8, 1);
    const rows = [
      { _id: 'ba', storeId: 'a', date: new Date(aEnd.toISOString().slice(0, 10) + 'T00:00:00.000Z'), endTime: aEnd.toISOString().slice(11, 16) },
      { _id: 'bb', storeId: 'b', date: new Date(bEnd.toISOString().slice(0, 10) + 'T00:00:00.000Z'), endTime: bEnd.toISOString().slice(11, 16) },
    ];
    const bookingModel: any = {
      find: (f: any) => { filterSeen = f; return { select: () => ({ lean: async () => rows }) }; },
      updateMany: async (q: any) => { updated.push(...q._id.$in); return {}; },
    };
    const s = svc({ a: 'Asia/Karachi', b: 'Etc/GMT+8' }, { bookingModel });
    const r = await s.completePastBookings();
    expect(r.completed).toBe(1);
    expect(updated).toEqual(['ba']);
    // The candidate filter must look a day ahead, because a store ahead of UTC can finish before its UTC-midnight `date`.
    expect(filterSeen.date.$lte.getTime() > now + 20 * 3_600_000).toBe(true);
  });
});
