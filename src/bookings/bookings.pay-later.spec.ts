/* eslint-disable prettier/prettier */
import { BookingsService } from './bookings.service';

const STORE = 'store-1';
const baseService = { _id: 'svc-1', storeId: STORE, sellerId: 'seller-1', name: 'Consultation', price: 40, currency: 'USD', durationMinutes: 60, capacityPerSlot: 1, locationTypes: ['virtual'], status: 'active', isDelete: false, paymentMode: 'pay_later' };

function setup(serviceOver: any = {}) {
  const service = { ...baseService, ...serviceOver };
  const created: any[] = [];
  const calls = { charge: 0, ledger: 0, connect: 0, notify: 0 };
  const db: any = {
    repositories: {
      bookableServiceModel: { findOne: async () => service },
      storeModel: { findById: async () => ({ _id: STORE, isDelete: false, status: 'active' }) },
      bookingModel: { create: async (d: any) => { const b = { _id: 'b1', ...d, save: async () => b }; created.push(b); return b; } },
      packagePurchaseModel: {},
    },
  };
  const gateway: any = { isProviderDrivenBilling: true, providerName: 'stripe', chargeOneTime: async () => { calls.charge++; return { success: true, providerChargeId: 'pi_1' }; } };
  const finance: any = { recordBookingRevenue: async () => { calls.ledger++; } };
  const notifications: any = { notify: async () => { calls.notify++; } };
  const stripeConnect: any = { getEligibleConnectAccountForStore: async () => { calls.connect++; return null; } };
  const commission: any = { cardApplicationFeeCents: async () => 0 };
  const svc = new BookingsService(db, gateway, finance, notifications, stripeConnect, commission);
  (svc as any).findAvailableSlot = async () => ({ endTime: '11:00' });
  (svc as any).ensureProviderCustomerId = async () => 'cus_1';
  return { svc, created, calls };
}
const dto = { serviceId: 'svc-1', date: '2030-01-15', startTime: '10:00' } as any;

describe('bookings: pay at the appointment', () => {
  it('confirms at once with no card, no Connect lookup and no ledger entry', async () => {
    const { svc, created, calls } = setup();
    const res: any = await svc.book('buyer-1', dto);
    expect(res.success).toBe(true);
    expect(created[0].status).toBe('confirmed');
    expect(created[0].paymentProvider).toBe('pay_later');
    expect(created[0].price).toBe(40);
    expect(created[0].providerChargeId == null).toBe(true);
    expect(calls.charge).toBe(0);
    expect(calls.ledger).toBe(0);
    expect(calls.connect).toBe(0);
    expect(calls.notify).toBe(2); // the client and the owner
  });

  it('a FREE online service (price 0) is confirmed at once: nothing to charge, no card account needed', async () => {
    const { svc, created, calls } = setup({ paymentMode: 'online', price: 0 });
    const res: any = await svc.book('buyer-1', dto);
    expect(res.success).toBe(true);
    expect(created[0].status).toBe('confirmed');
    expect(created[0].price).toBe(0);
    expect(calls.charge).toBe(0);
    expect(calls.connect).toBe(0);
    expect(calls.notify).toBe(2); // the client and the owner, like any other booking
  });

  it('an online service still needs the seller card account (a store without one is refused, nothing is saved)', async () => {
    const { svc, created, calls } = setup({ paymentMode: 'online' });
    await expect(svc.book('buyer-1', dto)).rejects.toThrow("hasn't set up online card payments");
    expect(created.length).toBe(0);
    expect(calls.connect).toBe(1);
  });

  it('a service saved before the setting existed behaves as online', async () => {
    const { svc } = setup({ paymentMode: undefined });
    await expect(svc.book('buyer-1', dto)).rejects.toThrow("hasn't set up online card payments");
  });

  it('a taken slot is still refused in pay-later mode', async () => {
    const { svc, created } = setup();
    (svc as any).findAvailableSlot = async () => null;
    await expect(svc.book('buyer-1', dto)).rejects.toThrow('not available');
    expect(created.length).toBe(0);
  });
});

describe('bookings: meeting link safety', () => {
  function withBooking() {
    const booking: any = { _id: 'b1', locationType: 'virtual', meetingLink: null, save: async () => booking };
    const { svc } = setup();
    (svc as any).verifySellerBooking = async () => booking;
    return { svc, booking };
  }
  it('stores a plain https link', async () => {
    const { svc, booking } = withBooking();
    await svc.setMeetingLink('s', STORE, 'b1', 'https://meet.example.com/abc');
    expect(booking.meetingLink).toBe('https://meet.example.com/abc');
  });
  it('refuses javascript:, http, credentials, non-strings and junk', async () => {
    const { svc } = withBooking();
    for (const bad of ['javascript:alert(1)', 'http://x.com', 'https://u:p@x.com', 'data:text/html,x', 'nope', { a: 1 } as any, 'https://' + 'a'.repeat(2100) + '.com']) {
      await expect(svc.setMeetingLink('s', STORE, 'b1', bad)).rejects.toThrow();
    }
  });
  it('an empty value clears the link', async () => {
    const { svc, booking } = withBooking();
    booking.meetingLink = 'https://x.com';
    await svc.setMeetingLink('s', STORE, 'b1', '');
    expect(booking.meetingLink).toBe(null);
  });
});
