/* eslint-disable prettier/prettier */
import { BookingRentalsService } from './booking-rentals.service';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

/** Rentals paid by card: confirmed only when Stripe itself says paid for the right amount, once, and unpaid holds are released. */
describe('rental card payment', () => {
  let rows: any[];
  let sales: any[];
  let sessions: Record<string, any>;
  let svc: BookingRentalsService;

  beforeEach(() => {
    sales = [];
    rows = [{ _id: 'b1', serviceId: 's1', status: 'pending_payment', paymentProvider: 'stripe', rentalSessionId: 'cs_1', price: 150, currency: 'USD', customerName: 'Sam', holdExpiresAt: new Date(Date.now() - 1000) }];
    sessions = { cs_1: { payment_status: 'paid', amount_total: 15000, payment_intent: 'pi_1', metadata: { bookingId: 'b1' } } };
    const bookingModel: any = {
      updateOne: async (f: any, u: any) => {
        const r = rows.find((x) => x._id === f._id && (!f.status || x.status === f.status));
        if (!r) return { modifiedCount: 0 };
        Object.assign(r, u.$set);
        return { modifiedCount: 1 };
      },
      findById: async (id: string) => rows.find((x) => x._id === id) ?? null,
      find: () => ({ limit: async () => rows.filter((x) => x.status === 'pending_payment' && x.paymentProvider === 'stripe' && x.rentalSessionId && x.holdExpiresAt < new Date()) }),
    };
    const db: any = { repositories: { bookingModel, bookableServiceModel: { findById: () => ({ lean: async () => ({ _id: 's1', name: 'Camera' }) }) } } };
    const bookings: any = { recordDirectBookingSale: async (b: any, amount: number, part: string, viaConnect: boolean) => { sales.push({ id: b._id, amount, part, viaConnect }); } };
    svc = new BookingRentalsService(db, undefined, undefined, undefined, undefined, bookings);
    (svc as any).stripeClient = () => ({ checkout: { sessions: { retrieve: async (id: string) => sessions[id] } } });
  });

  it('confirms a paid booking once and records one direct sale', async () => {
    expect(await svc.settleCard(rows[0])).toBe(true);
    expect(rows[0].status).toBe('confirmed');
    expect(rows[0].amountPaid).toBe(150);
    expect(rows[0].balanceDue).toBe(0);
    expect(rows[0].providerChargeId).toBe('pi_1');
    expect(rows[0].connectRouted).toBe(true);
    expect(sales.length).toBe(1);
    // a second look (customer returns, then the clock) changes nothing
    expect(await svc.settleCard({ ...rows[0], status: 'pending_payment' })).toBe(false);
    expect(sales.length).toBe(1);
  });

  it('does not confirm when Stripe says unpaid, the amount differs, or the session belongs to another booking', async () => {
    sessions.cs_1.payment_status = 'unpaid';
    expect(await svc.settleCard(rows[0])).toBe(false);
    sessions.cs_1 = { payment_status: 'paid', amount_total: 100, payment_intent: 'pi_1', metadata: { bookingId: 'b1' } };
    expect(await svc.settleCard(rows[0])).toBe(false);
    sessions.cs_1 = { payment_status: 'paid', amount_total: 15000, payment_intent: 'pi_1', metadata: { bookingId: 'other' } };
    expect(await svc.settleCard(rows[0])).toBe(false);
    expect(rows[0].status).toBe('pending_payment');
    expect(sales.length).toBe(0);
  });

  it('the clock confirms a late payment and releases an unpaid hold', async () => {
    rows.push({ _id: 'b2', serviceId: 's1', status: 'pending_payment', paymentProvider: 'stripe', rentalSessionId: 'cs_2', price: 80, currency: 'USD', holdExpiresAt: new Date(Date.now() - 1000) });
    sessions.cs_2 = { payment_status: 'unpaid', amount_total: 8000, metadata: { bookingId: 'b2' } };
    const r = await svc.expireCardHolds();
    expect(r).toEqual({ confirmed: 1, released: 1 });
    expect(rows[0].status).toBe('confirmed');
    expect(rows[1].status).toBe('cancelled_by_seller');
  });
});
