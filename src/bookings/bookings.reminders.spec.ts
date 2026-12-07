/* eslint-disable prettier/prettier */
import { zonedLocalToUtc, reminderDueAt } from './utils/zoned-time.util';
import { BookingsService } from './bookings.service';

describe('zonedLocalToUtc', () => {
  it('converts a store-local clock time to the real UTC instant', () => {
    expect(zonedLocalToUtc('2026-12-10', '14:30', 'Asia/Karachi').toISOString()).toBe('2026-12-10T09:30:00.000Z');
    expect(zonedLocalToUtc('2026-12-10', '09:00', 'America/New_York').toISOString()).toBe('2026-12-10T14:00:00.000Z');
    expect(zonedLocalToUtc('2026-07-10', '09:00', 'America/New_York').toISOString()).toBe('2026-07-10T13:00:00.000Z'); // summer time
  });
  it('treats an unknown zone as UTC and computes the reminder time', () => {
    expect(zonedLocalToUtc('2026-12-10', '10:00', 'Not/AZone').toISOString()).toBe('2026-12-10T10:00:00.000Z');
    expect(reminderDueAt(new Date('2026-12-10T10:00:00Z'), 24).toISOString()).toBe('2026-12-09T10:00:00.000Z');
  });
});

describe('sendBookingReminders', () => {
  const run = async (hoursBefore: number, startsInHours: number, extra: Partial<{ status: string; alreadySent: boolean }> = {}) => {
    const now = new Date();
    const startsAt = new Date(now.getTime() + startsInHours * 3_600_000);
    // The store is in UTC here, so the local date/time is simply the UTC date/time.
    const booking: any = {
      _id: 'b1', storeId: 's1', buyerId: 'u1', serviceId: 'sv1',
      date: new Date(startsAt.toISOString().slice(0, 10) + 'T00:00:00Z'),
      startTime: startsAt.toISOString().slice(11, 16),
      status: extra.status ?? 'confirmed', reminderSentAt: extra.alreadySent ? new Date() : null,
    };
    const notified: any[] = [];
    const mails: any[] = [];
    let claimed = 0;
    const db: any = { repositories: {
      bookingModel: {
        find: () => ({ limit: () => ({ lean: async () => (booking.status === 'confirmed' && !booking.reminderSentAt ? [booking] : []) }) }),
        updateOne: async () => { claimed++; return { modifiedCount: 1 }; },
      },
      bookableServiceModel: { findById: () => ({ select: () => ({ lean: async () => ({ name: 'Haircut', reminderHours: hoursBefore }) }) }) },
      storeModel: { findById: () => ({ select: () => ({ lean: async () => ({ timezone: 'UTC', country: 'GB' }) }) }) },
    } };
    const svc = new (BookingsService as any)(db, {}, {}, { notify: async (n: any) => { notified.push(n); } }, {}, {}, { send: async (e: string) => { mails.push(e); } });
    const r = await svc.sendBookingReminders();
    return { sent: r.sent, notified, mails, claimed };
  };

  it('reminds once the configured number of hours before the start is reached', async () => {
    const r = await run(2, 1.5);
    expect(r.sent).toBe(1);
    expect(r.mails).toEqual(['booking_reminder']);
    expect(r.notified.length).toBe(1);
  });
  it('does not remind too early', async () => {
    expect((await run(2, 10)).sent).toBe(0);
  });
  it('reminder 0 means no reminder', async () => {
    expect((await run(0, 1)).sent).toBe(0);
  });
  it('does not remind twice or for a cancelled booking', async () => {
    expect((await run(24, 3, { alreadySent: true })).sent).toBe(0);
    expect((await run(24, 3, { status: 'cancelled' })).sent).toBe(0);
  });
});
