/* eslint-disable prettier/prettier */
import { BookingReportsService } from './booking-reports.service';
import { BookingsService } from './bookings.service';

const chain = (rows: any) => { const c: any = { select: () => c, sort: () => c, limit: () => c, lean: async () => rows, then: (res: any) => Promise.resolve(rows).then(res) }; return c; };

describe('staff earnings report', () => {
  it('commission is earned on completed visits only, tips are summed', async () => {
    const today = new Date();
    const rows = [
      { serviceId: 's', providerId: 'p1', date: today, startTime: '10:00', status: 'completed', price: 1000, amountPaid: 1000, balanceDue: 0, tipAmount: 50 },
      { serviceId: 's', providerId: 'p1', date: today, startTime: '12:00', status: 'completed', price: 500, amountPaid: 0, balanceDue: 500, tipAmount: 0 },
      { serviceId: 's', providerId: 'p1', date: today, startTime: '14:00', status: 'confirmed', price: 800, amountPaid: 0, balanceDue: 800, tipAmount: 0 },
    ];
    const db: any = { repositories: { storeModel: { findOne: async () => ({ sellerId: 'sel' }), findById: () => chain({ sellerId: 'sel' }) }, bookingModel: { find: () => chain(rows) }, bookableServiceModel: { find: () => chain([{ _id: 's', name: 'Cut' }]) } } };
    const slots: any = { providerNames: async () => ({ p1: 'Sara' }), providerCommissions: async () => ({ p1: 40 }) };
    const svc: any = new (BookingReportsService as any)(db, slots);
    // the ownership helper needs a store document: stub it through the repository shape it reads
    db.repositories.storeModel.findOne = () => chain({ _id: 's1', sellerId: 'sel' });
    const res = await svc.report('sel', 's1', {});
    const p = res.data.byProvider[0];
    expect(p.commissionPercent).toBe(40);
    expect(p.completedValue).toBe(1500);
    expect(p.commission).toBe(600);
    expect(p.tips).toBe(50);
  });
});

describe('tips', () => {
  const make = (status: string) => {
    const booking: any = { status, tipAmount: 0, save: async () => undefined };
    const svc: any = Object.create(BookingsService.prototype);
    svc.verifySellerBooking = async () => booking;
    return { svc, booking };
  };
  it('can be recorded on a completed appointment', async () => {
    const { svc, booking } = make('completed');
    await svc.setTip('sel', 's1', 'b1', 12.345);
    expect(booking.tipAmount).toBe(12.35);
  });
  it('is refused before the visit is completed, or when negative', async () => {
    const a = make('confirmed');
    await expect(a.svc.setTip('sel', 's1', 'b1', 5)).rejects.toThrow();
    const b = make('completed');
    await expect(b.svc.setTip('sel', 's1', 'b1', -1)).rejects.toThrow();
  });
  it('can be given while completing', async () => {
    const { svc, booking } = make('confirmed');
    await svc.completeBooking('sel', 's1', 'b1', 20);
    expect(booking.status).toBe('completed');
    expect(booking.tipAmount).toBe(20);
  });
});
