/* eslint-disable prettier/prettier */
import { BookingFollowUpService } from './booking-followup.service';
import { CUSTOMER_EMAIL_CATALOG } from '../notifications/customer-email-events';

function make(rows: any[]) {
  const claimed = new Set<string>();
  const sent: any[] = [];
  let lastFilter: any = null;
  const bookingModel: any = {
    find: (f: any) => { lastFilter = f; return { sort: () => ({ limit: () => ({ lean: async () => rows.filter((r) => !r.followUpSentAt) }) }) }; },
    updateOne: async (q: any) => { const id = String(q._id); if (claimed.has(id)) return { modifiedCount: 0 }; claimed.add(id); return { modifiedCount: 1 }; },
  };
  const serviceModel: any = { findById: () => ({ select: () => ({ lean: async () => ({ name: 'Haircut' }) }) }) };
  const mailer: any = { send: async (event: string, b: any, svc: any) => { sent.push({ event, id: b._id, svc: svc?.name }); } };
  const svc = new BookingFollowUpService({ repositories: { bookingModel, bookableServiceModel: serviceModel } } as any, mailer);
  return { svc, sent, claimed, get filter() { return lastFilter; } };
}

describe('booking follow-up mail', () => {
  it('is a known, switched-off-by-default email', () => {
    const def: any = (CUSTOMER_EMAIL_CATALOG as any).booking_followup;
    expect(def.defaultEnabled).toBe(false);
    expect(def.defaultBody.includes('{{bookingUrl}}')).toBe(true);
  });

  it('asks only for completed bookings 1-7 days old that were not handled yet', async () => {
    const f = make([]);
    const now = new Date('2030-01-10T12:00:00Z');
    await f.svc.sendFollowUps(now);
    expect(f.filter.status).toBe('completed');
    expect(f.filter.followUpSentAt).toBe(null);
    expect(f.filter.date.$lte.toISOString()).toBe('2030-01-09T12:00:00.000Z');
    expect(f.filter.date.$gte.toISOString()).toBe('2030-01-03T12:00:00.000Z');
  });

  it('mails each booking once, even when run twice', async () => {
    const rows = [{ _id: 'b1', serviceId: 's1' }, { _id: 'b2', serviceId: 's1' }];
    const f = make(rows);
    const first = await f.svc.sendFollowUps();
    const second = await f.svc.sendFollowUps();
    expect(first.sent).toBe(2);
    expect(second.sent).toBe(0); // already claimed
    expect(f.sent.length).toBe(2);
    expect(f.sent[0].event).toBe('booking_followup');
    expect(f.sent[0].svc).toBe('Haircut');
  });
});
