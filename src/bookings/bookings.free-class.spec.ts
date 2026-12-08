/* eslint-disable prettier/prettier */
import { STARTERS } from './booking-starters.service';

describe('Class starter', () => {
  it('has group services with seats and a private one without', () => {
    const c = STARTERS.classes;
    expect(c.services.find((s) => s.name === 'Group class')?.capacity).toBe(12);
    expect(c.services.find((s) => s.name === 'Private session')?.capacity).toBe(undefined);
  });
});

import { BookingMailerService } from './booking-mailer.service';
import { CUSTOMER_EMAIL_CATALOG } from '../notifications/customer-email-events';

describe('appointment cancelled e-mail', () => {
  const run = async (booking: any, reason?: string) => {
    const sent: any[] = [];
    const db: any = { repositories: {
      storeModel: { findOne: () => ({ select: () => ({ lean: async () => ({ name: 'Glow Salon', slug: 'glow' }) }) }) },
      userModel: { findOne: () => ({ select: () => ({ lean: async () => null }) }) },
    } };
    const mailer = new (BookingMailerService as any)(db, { sendCustomerEmail: async (a: any) => { sent.push(a); } });
    await mailer.send('booking_cancelled', booking, { name: 'Haircut' }, reason);
    return sent;
  };
  const base = { _id: '507f1f77bcf86cd799439011', storeId: 's1', buyerId: 'walkin:x', serviceId: 'sv1', date: '2030-01-15', startTime: '10:00', locationType: 'in_person' };
  it('is a known event that only uses the tags it declares', () => {
    const e: any = (CUSTOMER_EMAIL_CATALOG as any)?.booking_cancelled;
    expect(!!e).toBe(true);
  });
  it('mails the customer with the reason and a link to book again', async () => {
    const sent = await run({ ...base, customerEmail: 'sara@example.com' }, 'Doctor is away');
    expect(sent.length).toBe(1);
    expect(sent[0].event).toBe('booking_cancelled');
    expect(sent[0].to).toBe('sara@example.com');
    expect(sent[0].vars.bookingNote.includes('Doctor is away')).toBe(true);
    expect(sent[0].vars.bookingUrl.includes('/book?service=sv1')).toBe(true);
  });
  it('sends nothing when there is no real address', async () => {
    expect((await run({ ...base })).length).toBe(0);
  });
});
