/* eslint-disable prettier/prettier */
import { computeAvailableSlots } from './utils/slot-calculator.util';
import { answersFor, feeAfterMiss, pickAddons, sanitizeAddons, sanitizeQuestions } from './utils/service-extras.util';
import { BookingsService } from './bookings.service';
import { BookingClientsService } from './booking-clients.service';
import { BookingWaitlistService } from './booking-waitlist.service';
import { signIcalToken, verifyIcalToken } from '../common/booking-manage-token.util';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const monday = new Date('2026-12-14T00:00:00.000Z');

describe('split shifts and groups', () => {
  const clinic = { weeklyRules: [{ dayOfWeek: 1, startTime: '09:00', endTime: '11:00' }, { dayOfWeek: 1, startTime: '16:00', endTime: '18:00' }] };
  it('a day with a lunch break offers both ranges and nothing in between', () => {
    expect(computeAvailableSlots(clinic, 60, 1, monday, []).map((s) => s.startTime)).toEqual(['09:00', '10:00', '16:00', '17:00']);
  });
  it('a booking for several people uses several places of a class', () => {
    const slots = computeAvailableSlots({ weeklyRules: [{ dayOfWeek: 1, startTime: '09:00', endTime: '10:00' }] }, 60, 10, monday, [{ startTime: '09:00', partySize: 4 }, { startTime: '09:00' }]);
    expect(slots[0].spotsLeft).toBe(5);
  });
});

describe('questions, extras and fees', () => {
  const questions = sanitizeQuestions([{ label: 'Your age', type: 'text', required: true }, { label: 'Allergies?', type: 'yesno' }, { label: 'Type', type: 'choice', options: ['A', 'B'] }]);
  it('needs the required answer and rejects a choice that is not offered', () => {
    expect(() => answersFor(questions, {})).toThrow();
    expect(() => answersFor(questions, { [questions[0].id]: '30', [questions[2].id]: 'Z' })).toThrow();
    const ok = answersFor(questions, { [questions[0].id]: '30', [questions[1].id]: 'YES', [questions[2].id]: 'B' });
    expect(ok.map((a) => a.answer)).toEqual(['30', 'yes', 'B']);
    expect(answersFor(questions, {}, { skipRequired: true })).toEqual([]);
  });
  it('a choice question needs two choices', () => {
    expect(() => sanitizeQuestions([{ label: 'Pick', type: 'choice', options: ['only'] }])).toThrow();
  });
  it('extras are picked by id and priced', () => {
    const addons = sanitizeAddons([{ name: 'Wash', price: 5 }, { name: 'Dry', price: 3.5 }]);
    expect(pickAddons(addons, [addons[1].id]).map((a) => a.price)).toEqual([3.5]);
    expect(() => sanitizeAddons([{ name: 'Bad', price: -1 }])).toThrow();
  });
  it('the fee is a percent of the price minus what was already paid, never negative', () => {
    expect(feeAfterMiss(100, 50, 0)).toBe(50);
    expect(feeAfterMiss(100, 50, 20)).toBe(30);
    expect(feeAfterMiss(100, 50, 80)).toBe(0);
    expect(feeAfterMiss(100, 0, 0)).toBe(0);
  });
});

describe('client key and calendar feed token', () => {
  it('groups a walk-in by e-mail or phone and an account by its id', () => {
    expect(BookingClientsService.keyOf({ buyerId: 'walkin:x', customerEmail: 'A@B.com' })).toBe('c:a@b.com');
    expect(BookingClientsService.keyOf({ buyerId: 'walkin:x', customerPhone: '+92 300-1' })).toBe('p:923001');
    expect(BookingClientsService.keyOf({ buyerId: 'u1' })).toBe('u1');
    expect(BookingClientsService.keyOf({ buyerId: 'u1', clientKey: 'k' })).toBe('k');
  });
  it('the feed token opens only the store (and person) it was made for', () => {
    const t = signIcalToken('st1', 'p1');
    expect(verifyIcalToken(t)).toEqual({ storeId: 'st1', providerId: 'p1' });
    expect(verifyIcalToken(t + 'x')).toBeNull();
  });
});

describe('the owner books a walk-in client', () => {
  const setup = (over: any = {}) => {
    const created: any[] = [];
    const service = { _id: 'sv1', storeId: 'st1', sellerId: 'sel', name: 'Cut', price: 40, currency: 'USD', durationMinutes: 60, capacityPerSlot: 1, locationTypes: ['in_person'], maxPartySize: 1, questions: [], addons: [], ...over };
    const db: any = { repositories: {
      storeModel: { findOne: () => ({ lean: async () => ({ _id: 'st1', sellerId: 'sel', isDelete: false }) }) },
      bookableServiceModel: { findOne: async () => service },
      bookingModel: { create: async (d: any) => { const b = { _id: 'b1', ...d, toObject: () => ({ ...d }) }; created.push(b); return b; }, updateOne: async () => ({}) },
      userModel: { findOne: () => ({ select: () => ({ lean: async () => null }) }) },
    } };
    const mails: string[] = [];
    const svc: any = new (BookingsService as any)(db, {}, {}, { notify: async () => undefined }, {}, {}, { send: async (e: string) => { mails.push(e); } });
    svc.verifyStoreOwnership = async () => undefined;
    svc.pickSlot = async () => ({ startTime: '10:00', endTime: '11:00', providerIds: [], providerId: null });
    return { svc, created, mails };
  };
  const dto = { serviceId: 'sv1', date: '2030-01-15', startTime: '10:00', customerName: 'Sam', customerPhone: '0300 1234567' } as any;

  it('creates a confirmed booking without an account, owing the whole price', async () => {
    const { svc, created, mails } = setup();
    await svc.sellerCreateBooking('sel', 'st1', dto);
    expect(created[0].buyerId.startsWith('walkin:')).toBe(true);
    expect(created[0].status).toBe('confirmed');
    expect(created[0].createdBy).toBe('seller');
    expect(created[0].balanceDue).toBe(40);
    expect(created[0].clientKey).toBe('p:03001234567');
    expect(mails).toEqual([]); // no e-mail given
  });
  it('mails the client when an e-mail is given, and records full payment when asked', async () => {
    const { svc, created, mails } = setup();
    await svc.sellerCreateBooking('sel', 'st1', { ...dto, customerEmail: 'sam@x.com', paid: true });
    expect(mails).toEqual(['booking_confirmed']);
    expect(created[0].amountPaid).toBe(40);
    expect(created[0].balanceDue).toBe(0);
  });
  it('needs a name and a way to reach the client, and refuses a busy time', async () => {
    const { svc } = setup();
    await expect(svc.sellerCreateBooking('sel', 'st1', { ...dto, customerName: ' ' })).rejects.toThrow();
    await expect(svc.sellerCreateBooking('sel', 'st1', { ...dto, customerPhone: undefined })).rejects.toThrow();
    svc.pickSlot = async () => null;
    await expect(svc.sellerCreateBooking('sel', 'st1', dto)).rejects.toThrow('not free');
  });
  it('repeats weekly and reports the weeks it could not book', async () => {
    const { svc, created } = setup();
    let n = 0;
    svc.pickSlot = async () => (++n === 2 ? null : { startTime: '10:00', endTime: '11:00', providerIds: [], providerId: null });
    const res = await svc.sellerCreateBooking('sel', 'st1', { ...dto, repeatWeeks: 4 });
    // first booking + weeks 2 and 4 (week 3 had no free time)
    expect(created.length).toBe(3);
    expect(res.data.repeats.skipped.length).toBe(1);
    expect(created[1].seriesId).toBe(created[2].seriesId);
  });
});

describe('waiting list', () => {
  it('mails the first waiting people once when a time opens, never more than there are free times', async () => {
    const waiting = [{ _id: 'w1', storeId: 'st1', buyerId: 'u1', date: new Date('2030-01-15'), customerEmail: 'a@x.com' }, { _id: 'w2', storeId: 'st1', buyerId: 'u2', date: new Date('2030-01-15'), customerEmail: 'b@x.com' }];
    const claimed: string[] = [];
    const model: any = {
      find: () => ({ sort: () => ({ limit: () => ({ lean: async () => waiting }) }) }),
      updateOne: async (f: any) => { claimed.push(f._id); return { modifiedCount: 1 }; },
    };
    const db: any = { repositories: { bookableServiceModel: { findOne: () => ({ lean: async () => ({ _id: 'sv1', name: 'Cut' }) }) } } };
    const mails: string[] = [];
    const svc = new BookingWaitlistService(db, model, { slots: async () => [{ startTime: '10:00' }] } as any, { send: async (e: string) => { mails.push(e); } } as any);
    expect(await svc.onSlotFreed('sv1', new Date('2030-01-15'))).toBe(1); // one free time = one person told
    expect(mails).toEqual(['booking_waitlist_open']);
    expect(claimed).toEqual(['w1']);
  });
});
