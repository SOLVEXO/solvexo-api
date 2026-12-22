/* eslint-disable prettier/prettier */
import { computeAvailableSlots } from './utils/slot-calculator.util';
import { BookingSlotsService } from './booking-slots.service';
import { BookingsService } from './bookings.service';
import { signBookingManageToken, verifyBookingManageToken } from '../common/booking-manage-token.util';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const mondayRule = { weeklyRules: [{ dayOfWeek: 1, startTime: '09:00', endTime: '12:00' }] };
// A Monday at least a week ahead, so "the past is never offered" never hides the slots under test.
const monday = (() => {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + 7);
  while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
  return d;
})();

describe('slots with a gap after each appointment', () => {
  it('without a gap the slots are back to back', () => {
    expect(computeAvailableSlots(mondayRule, 60, 1, monday, []).map((s) => s.startTime)).toEqual(['09:00', '10:00', '11:00']);
  });
  it('a 30 minute gap pushes the next slot later and drops the one that no longer fits', () => {
    expect(computeAvailableSlots(mondayRule, 60, 1, monday, [], 30).map((s) => s.startTime)).toEqual(['09:00', '10:30']);
  });
});

function engine(providers: any[], bookings: any[], availability: any = mondayRule) {
  const db: any = { repositories: {
    bookingModel: { find: () => ({ select: () => ({ lean: async () => bookings }) }) },
    serviceAvailabilityModel: { findOne: () => ({ lean: async () => availability }) },
    storeModel: { findById: () => ({ select: () => ({ lean: async () => ({ timezone: 'UTC', country: 'GB' }) }) }) },
  } };
  const providerModel: any = { find: () => ({ sort: () => ({ lean: async () => providers }) }) };
  return new BookingSlotsService(db, providerModel);
}
const service = { _id: 's1', storeId: 'st1', durationMinutes: 60, capacityPerSlot: 1, bufferMinutes: 0, minNoticeHours: 0, maxAdvanceDays: 36500 };

describe('BookingSlotsService', () => {
  it('without staff it uses the service hours', async () => {
    const r = await engine([], []).slots(service, monday);
    expect(r.map((s) => s.startTime)).toEqual(['09:00', '10:00', '11:00']);
    expect(r[0].providerIds).toEqual([]);
  });

  it('with two staff the same time can be booked twice, and a booked person is not offered again', async () => {
    const a = { _id: 'pa', name: 'A', ...mondayRule, exceptions: [] };
    const b = { _id: 'pb', name: 'B', ...mondayRule, exceptions: [] };
    const free = await engine([a, b], []).slots(service, monday);
    expect(free[0].spotsLeft).toBe(2);
    expect(free[0].providerIds).toEqual(['pa', 'pb']);
    const oneBooked = await engine([a, b], [{ startTime: '09:00', providerId: 'pa' }]).slots(service, monday);
    expect(oneBooked[0].providerIds).toEqual(['pb']);
    const bothBooked = await engine([a, b], [{ startTime: '09:00', providerId: 'pa' }, { startTime: '09:00', providerId: 'pb' }]).slots(service, monday);
    expect(bothBooked.map((s) => s.startTime)).toEqual(['10:00', '11:00']);
  });

  it('a staff member with a day off gives no times that day, and a chosen person limits the list', async () => {
    const off = { _id: 'pa', name: 'A', ...mondayRule, exceptions: [{ date: monday, type: 'closed' }] };
    const on = { _id: 'pb', name: 'B', ...mondayRule, exceptions: [] };
    expect((await engine([off, on], []).slots(service, monday))[0].providerIds).toEqual(['pb']);
    expect(await engine([off, on], []).slots(service, monday, { providerId: 'pa' })).toEqual([]);
  });

  it('refuses times that are too soon or too far ahead, and always the past', async () => {
    const today = new Date(); today.setUTCHours(0, 0, 0, 0);
    const allDay = { weeklyRules: [0, 1, 2, 3, 4, 5, 6].map((d) => ({ dayOfWeek: d, startTime: '00:00', endTime: '23:59' })) };
    const noNotice = await engine([], [], allDay).slots({ ...service, durationMinutes: 30 }, today);
    expect(noNotice.every((s) => new Date(`${today.toISOString().slice(0, 10)}T${s.startTime}:00Z`).getTime() > Date.now())).toBe(true);
    const farDay = new Date(Date.now() + 40 * 86_400_000);
    expect(await engine([], [], allDay).slots({ ...service, maxAdvanceDays: 30 }, farDay)).toEqual([]);
    const tomorrow = new Date(Date.now() + 86_400_000);
    expect((await engine([], [], allDay).slots({ ...service, minNoticeHours: 72 }, tomorrow)).length).toBe(0);
    expect((await engine([], [], allDay).slots({ ...service, minNoticeHours: 72 }, tomorrow, { skipNotice: true })).length).toBeGreaterThan(0);
  });

  it('findSlot prefers the same person when free', async () => {
    const a = { _id: 'pa', name: 'A', ...mondayRule, exceptions: [] };
    const b = { _id: 'pb', name: 'B', ...mondayRule, exceptions: [] };
    const e = engine([a, b], []);
    expect((await e.findSlot(service, monday, '10:00', { preferProviderId: 'pb' }))?.providerId).toBe('pb');
    expect((await e.findSlot(service, monday, '10:00'))?.providerId).toBe('pa');
    expect(await e.findSlot(service, monday, '13:00')).toBeNull();
  });
});

describe('manage link token', () => {
  it('opens only the booking it was made for and rejects forged or foreign tokens', () => {
    const t = signBookingManageToken('b1');
    expect(verifyBookingManageToken(t)).toBe('b1');
    expect(verifyBookingManageToken(t + 'x')).toBeNull();
    expect(verifyBookingManageToken('a.b')).toBeNull();
    expect(verifyBookingManageToken(signBookingManageToken('b1', -1))).toBeNull(); // expired
  });
});

describe('no-show and balance', () => {
  const make = (booking: any) => {
    const store = { timezone: 'UTC', country: 'GB' };
    const doc: any = { ...booking, save: async () => undefined };
    const db: any = { repositories: {
      storeModel: { findOne: () => ({ lean: async () => ({ _id: 'st1', sellerId: 'sel', isDelete: false }) }), findById: () => ({ select: () => ({ lean: async () => store }) }) },
      bookingModel: { findOne: async () => doc },
      bookableServiceModel: { findById: () => ({ select: () => ({ lean: async () => ({ noShowFeePercent: 50 }) }) }) },
    } };
    const svc: any = new (BookingsService as any)(db, {}, {}, { notify: async () => undefined }, {}, {});
    svc.verifyStoreOwnership = async () => undefined;
    return { svc, doc };
  };
  const hoursFromNow = (h: number) => { const d = new Date(Date.now() + h * 3_600_000); return { date: new Date(d.toISOString().slice(0, 10) + 'T00:00:00Z'), startTime: d.toISOString().slice(11, 16) }; };

  it('marks a past confirmed appointment as no-show, but not one that has not started', async () => {
    const past = make({ status: 'confirmed', storeId: 'st1', ...hoursFromNow(-3) });
    await past.svc.markNoShow('sel', 'st1', 'b1');
    expect(past.doc.status).toBe('no_show');
    // 50% no-show fee of a 100 price, nothing paid yet = 50 left to collect
    const fee = make({ status: 'confirmed', storeId: 'st1', price: 100, amountPaid: 20, ...hoursFromNow(-3) });
    await fee.svc.markNoShow('sel', 'st1', 'b1');
    expect(fee.doc.balanceDue).toBe(30);
    expect(fee.doc.feeDue).toBe(true);
    const future = make({ status: 'confirmed', storeId: 'st1', ...hoursFromNow(5) });
    await expect(future.svc.markNoShow('sel', 'st1', 'b1')).rejects.toThrow();
    const cancelled = make({ status: 'cancelled_by_buyer', storeId: 'st1', ...hoursFromNow(-3) });
    await expect(cancelled.svc.markNoShow('sel', 'st1', 'b1')).rejects.toThrow();
  });

  it('collecting the balance moves it to paid, and refuses when nothing is left', async () => {
    const a = make({ status: 'confirmed', amountPaid: 20, balanceDue: 80, storeId: 'st1' });
    await a.svc.markBalancePaid('sel', 'st1', 'b1');
    expect(a.doc.amountPaid).toBe(100);
    expect(a.doc.balanceDue).toBe(0);
    const none = make({ status: 'confirmed', amountPaid: 100, balanceDue: 0, storeId: 'st1' });
    await expect(none.svc.markBalancePaid('sel', 'st1', 'b1')).rejects.toThrow();
  });
});

describe('deposit', () => {
  const run = async (depositPercent: number, paymentMode = 'online') => {
    const service = { _id: 'svc-1', storeId: 'st1', sellerId: 'sel', name: 'Cut', price: 100, currency: 'USD', durationMinutes: 60, capacityPerSlot: 1, locationTypes: ['virtual'], status: 'active', isDelete: false, paymentMode, depositPercent };
    const created: any[] = [];
    const seen: any = { charged: null, connectFor: null, ledger: null };
    const db: any = { repositories: {
      bookableServiceModel: { findOne: async () => service },
      storeModel: { findById: async () => ({ _id: 'st1', isDelete: false, status: 'active' }) },
      bookingModel: { create: async (d: any) => { const b = { _id: 'b1', ...d, save: async () => b }; created.push(b); return b; } },
      packagePurchaseModel: {},
    } };
    const gateway: any = { isProviderDrivenBilling: true, providerName: 'stripe', chargeOneTime: async (_id: string, amount: number) => { seen.charged = amount; return { success: true, providerChargeId: 'pi' }; } };
    const finance: any = { recordBookingRevenue: async (_s: any, _se: any, amount: number) => { seen.ledger = amount; } };
    const stripeConnect: any = { getEligibleConnectAccountForStore: async () => 'acct_1' };
    const commission: any = { cardApplicationFeeCents: async (_s: string, cents: number) => { seen.connectFor = cents; return 0; } };
    const svc: any = new (BookingsService as any)(db, gateway, finance, { notify: async () => undefined }, stripeConnect, commission);
    svc.findAvailableSlot = async () => ({ endTime: '11:00' });
    svc.ensureProviderCustomerId = async () => 'cus';
    svc.assertNotGuestForCard = async () => undefined;
    await svc.book('buyer', { serviceId: 'svc-1', date: '2030-01-15', startTime: '10:00' } as any);
    return { booking: created[0], seen };
  };

  it('charges only the deposit now and leaves the rest to collect', async () => {
    const { booking, seen } = await run(25);
    expect(seen.charged).toBe(25);
    expect(seen.connectFor).toBe(2500);
    expect(booking.price).toBe(100);
    expect(booking.amountPaid).toBe(25);
    expect(booking.balanceDue).toBe(75);
  });
  it('no deposit means the full price now and nothing left', async () => {
    const { booking, seen } = await run(0);
    expect(seen.charged).toBe(100);
    expect(booking.balanceDue).toBe(0);
  });
  it('a pay-at-appointment service with no advance charges nothing and owes the whole price', async () => {
    // (with an advance it now waits for a transfer receipt instead: see booking-payments specs)
    const { booking, seen } = await run(0, 'pay_later');
    expect(seen.charged).toBe(null);
    expect(booking.balanceDue).toBe(100);
  });
});
