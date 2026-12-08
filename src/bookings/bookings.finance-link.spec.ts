/* eslint-disable */
import { BookingsService } from './bookings.service';

// Bookings show up in Finance like any other direct sale: informational, idempotent per part, never throws.
function make(finance: any) {
  const svc: any = Object.create(BookingsService.prototype);
  svc.financeService = finance;
  svc.logger = { warn: () => {} };
  Object.defineProperty(svc, 'serviceModel', { value: { findById: () => ({ select: () => ({ lean: async () => ({ name: 'Haircut' }) }) }) } });
  return svc;
}
const booking = { _id: 'b1', storeId: 's1', sellerId: 'u1', serviceId: 'sv1', currency: 'pkr' };

describe('booking sales in Finance', () => {
  it('records a card booking routed to the seller as a Connect sale with the booking as reference', async () => {
    const recordSale = jest.fn().mockResolvedValue(undefined);
    await make({ recordSale })['recordDirectBookingSale'](booking, 120, 'paid', true);
    const a = recordSale.mock.calls[0];
    expect(a[0]).toBe('s1'); expect(a[2]).toBe('b1'); expect(a[3]).toBe(120);
    expect(a[7]).toBe('PKR'); expect(a[8]).toBe('stripe'); expect(a[9]).toBe(true);
  });

  it('records cash collected later as a manual sale under its own reference', async () => {
    const recordSale = jest.fn().mockResolvedValue(undefined);
    await make({ recordSale })['recordDirectBookingSale'](booking, 80, 'balance', false);
    const a = recordSale.mock.calls[0];
    expect(a[2]).toBe('b1:balance'); expect(a[8]).toBe('manual'); expect(a[9]).toBe(false);
  });

  it('records nothing for zero amounts and never throws when Finance fails', async () => {
    const recordSale = jest.fn(async () => { throw new Error('boom'); });
    const svc = make({ recordSale });
    await svc['recordDirectBookingSale'](booking, 0, 'paid', true);
    expect(recordSale.mock.calls.length).toBe(0);
    await expect(svc['recordDirectBookingSale'](booking, 10, 'paid', true)).resolves.toBeUndefined();
  });

  it('records a card refund against the booking sale', async () => {
    const recordRefund = jest.fn().mockResolvedValue(undefined);
    await make({ recordRefund })['recordDirectBookingRefund'](booking, 50);
    const a = recordRefund.mock.calls[0];
    expect(a[2]).toBe('b1'); expect(a[3]).toBe(50); expect(a[6].currency).toBe('PKR');
  });
});
