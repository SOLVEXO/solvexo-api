/* eslint-disable prettier/prettier */
import { BookingsService } from './bookings.service';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

/** Cancelling a card-paid appointment returns the card money, but only when it went straight to the seller's own Stripe account. */
describe('refund when a paid appointment is cancelled', () => {
  const make = (booking: any, gateway: any, connect: any = { getEligibleConnectAccountForStore: async () => 'acct_1' }) => {
    const doc: any = { storeId: 'st1', price: 100, amountPaid: 100, providerChargeId: 'pi_1', paymentProvider: 'stripe', connectRouted: true, refundedAmount: 0, ...booking, save: async () => undefined };
    const db: any = { repositories: { storeModel: {}, bookingModel: {}, bookableServiceModel: {} } };
    const svc: any = new (BookingsService as any)(db, gateway, {}, { notify: async () => undefined }, connect, {});
    return { svc, doc };
  };
  const gw = (ok = true) => { const calls: any[] = []; return { calls, refund: async (...a: any[]) => { calls.push(a); return ok ? { success: true, providerRefundId: 're_1' } : { success: false, failureReason: 'declined' }; } }; };

  it('refunds everything to the card and reverses the transfer from the seller account', async () => {
    const g = gw();
    const { svc, doc } = make({}, g);
    await svc.releaseBookingSlot(doc, 'cancelled_by_seller', 'sorry');
    expect(g.calls).toHaveLength(1);
    expect(g.calls[0][0]).toBe('pi_1');
    expect(g.calls[0][1]).toBe(100);
    expect(g.calls[0][3]).toEqual({ reverseTransfer: true });
    expect(doc.refundedAmount).toBe(100);
    expect(doc.refundStatus).toBe('refunded');
  });

  it('keeps a late-cancel fee out of the refund', async () => {
    const g = gw();
    const { svc, doc } = make({}, g);
    await svc.releaseBookingSlot(doc, 'cancelled_by_buyer', undefined, 30);
    expect(g.calls[0][1]).toBe(70);
    expect(doc.refundedAmount).toBe(70);
  });

  it('never refunds twice', async () => {
    const g = gw();
    const { svc, doc } = make({ refundedAmount: 100 }, g);
    await svc.releaseBookingSlot(doc, 'cancelled_by_seller');
    expect(g.calls).toHaveLength(0);
  });

  it('pay-at-the-appointment bookings and unpaid ones have nothing to refund', async () => {
    const g = gw();
    const a = make({ paymentProvider: 'pay_later', providerChargeId: null }, g);
    await a.svc.releaseBookingSlot(a.doc, 'cancelled_by_seller');
    const b = make({ amountPaid: 0 }, g);
    await b.svc.releaseBookingSlot(b.doc, 'cancelled_by_seller');
    expect(g.calls).toHaveLength(0);
  });

  it('a charge the platform held (not routed to the seller) is flagged for a manual refund, never refunded by the app', async () => {
    const g = gw();
    const { svc, doc } = make({ connectRouted: false }, g);
    await svc.releaseBookingSlot(doc, 'cancelled_by_seller');
    expect(g.calls).toHaveLength(0);
    expect(doc.refundStatus).toBe('manual');
  });

  it('a Stripe refusal still cancels the booking and flags the failure', async () => {
    const g = gw(false);
    const { svc, doc } = make({}, g);
    await svc.releaseBookingSlot(doc, 'cancelled_by_seller');
    expect(doc.status).toBe('cancelled_by_seller');
    expect(doc.refundStatus).toBe('failed');
    expect(doc.refundedAmount).toBe(0);
  });
});
