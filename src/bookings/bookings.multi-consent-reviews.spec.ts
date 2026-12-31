/* eslint-disable prettier/prettier */
import { answersFor, sanitizeQuestions } from './utils/service-extras.util';
import { BookingsService } from './bookings.service';
import { BookingReviewsService, firstNameOf } from './booking-reviews.service';

describe('consent (typed signature) question', () => {
  const q = sanitizeQuestions([{ label: 'I agree to the treatment terms', type: 'consent' }]);
  it('is always required', () => {
    expect(q[0].type).toBe('consent');
    expect(q[0].required).toBe(true);
  });
  it('refuses a missing or one-letter signature', () => {
    expect(() => answersFor(q, {})).toThrow('type your full name');
    expect(() => answersFor(q, { [q[0].id]: 'A' })).toThrow('type your full name');
  });
  it('records the typed name and when it was signed', () => {
    const out = answersFor(q, { [q[0].id]: 'Sara Khan' });
    expect(out[0].answer).toBe('Sara Khan');
    expect(typeof out[0].signedAt).toBe('string');
  });
  it('a seller entering a booking by phone may skip it', () => {
    expect(answersFor(q, {}, { skipRequired: true }).length).toBe(0);
  });
});

describe('several services in one appointment', () => {
  function make(services: Record<string, any>, free: (svc: any, start: string) => any) {
    const created: any[] = [];
    const bookingModel: any = { updateOne: async () => ({}), create: async (d: any) => { created.push(d); return d; } };
    const serviceModel: any = { findOne: async (q: any) => services[q._id] ?? null };
    const db: any = { repositories: { bookingModel, bookableServiceModel: serviceModel } };
    const svc: any = new BookingsService(db, {} as any, {} as any, {} as any, {} as any, {} as any);
    svc.pickSlot = async (s: any, _d: Date, start: string) => free(s, start);
    return { svc, created };
  }
  const first = { _id: 'b1', storeId: 'st', serviceId: 'a', date: new Date('2030-01-15'), startTime: '10:00', endTime: '10:45', locationType: 'in_person', providerId: 'p1', toObject() { return { ...this }; } };
  const svcs = {
    f: { _id: 'f', name: 'Facial', price: 30, currency: 'USD', status: 'active', paymentMode: 'pay_later', locationTypes: ['in_person'] },
    m: { _id: 'm', name: 'Massage', price: 40, currency: 'USD', status: 'active', paymentMode: 'pay_later', locationTypes: ['in_person'] },
    c: { _id: 'c', name: 'Card thing', price: 9, currency: 'USD', status: 'active', paymentMode: 'online', locationTypes: ['in_person'] },
  };

  it('books the extras back to back after the first service', async () => {
    const { svc, created } = make(svcs, (s, start) => ({ endTime: s._id === 'f' ? '11:45' : '12:45', providerId: 'p1', _start: start }));
    const res = await svc.createCompanions(first, ['f', 'm']);
    expect(res.booked).toEqual(['Facial', 'Massage']);
    expect(created.map((c) => c.startTime)).toEqual(['10:45', '11:45']);
    expect(created.every((c) => c.groupId === created[0].groupId && c.status === 'confirmed' && c.answers.length === 0)).toBe(true);
    expect(created[0].price).toBe(30);
  });

  it('skips a service that does not fit or is paid by card, and reports it', async () => {
    const { svc, created } = make(svcs, (s) => (s._id === 'm' ? null : { endTime: '11:45', providerId: 'p1' }));
    const res = await svc.createCompanions(first, ['f', 'm', 'zzz']);
    expect(res.booked).toEqual(['Facial']);
    expect(res.skipped).toEqual(['Massage', 'Unknown service']);
    expect(created.length).toBe(1);
  });

  it('never repeats the main service', async () => {
    const { svc, created } = make({ a: { _id: 'a', name: 'Same', price: 1, status: 'active', paymentMode: 'pay_later', locationTypes: ['in_person'] } }, () => ({ endTime: '11:00' }));
    const res = await svc.createCompanions(first, ['a']);
    expect(res.booked).toEqual([]);
    expect(created.length).toBe(0);
  });
});

describe('visit reviews', () => {
  function make(existing: any = null) {
    const rows: any[] = [];
    // `existing` = an appointment review written before reviews moved into the store's review list.
    const model: any = { findOne: () => ({ lean: async () => existing }) };
    const ratingModel: any = {
      findOne: () => ({ lean: async () => rows[0] ?? null }),
      create: async (d: any) => { rows.push(d); return d; },
      aggregate: async () => [],
    };
    const db: any = { repositories: { ratingModel, storeModel: {}, userModel: { findById: () => ({ select: () => ({ lean: async () => ({ name: 'Sara Khan' }) }) }) } } };
    return { svc: new BookingReviewsService(db, model), rows };
  }
  const done = { _id: 'b1', storeId: 'st', serviceId: 's1', status: 'completed', buyerId: 'a'.repeat(24), providerId: null };

  it('shows only the first name', () => {
    expect(firstNameOf('Sara Khan')).toBe('Sara');
    expect(firstNameOf('Guest')).toBe('Customer');
    expect(firstNameOf('')).toBe('Customer');
  });
  it('only a completed appointment can be reviewed', async () => {
    await expect(make().svc.create({ ...done, status: 'confirmed' }, { rating: 5 })).rejects.toThrow('after it has taken place');
  });
  it('needs a rating from 1 to 5', async () => {
    await expect(make().svc.create(done, { rating: 6 })).rejects.toThrow('1 to 5');
    await expect(make().svc.create(done, { rating: 2.5 })).rejects.toThrow('1 to 5');
  });
  it('saves a published store review with a clipped comment and the first name', async () => {
    const f = make();
    await f.svc.create(done, { rating: 5, comment: 'x'.repeat(900) });
    expect(f.rows[0].kind).toBe('service');
    expect(f.rows[0].requestRef).toBe('booking:b1');
    expect(f.rows[0].reviewerName).toBe('Sara');
    expect(f.rows[0].comments[0].text.length).toBe(500);
    expect(f.rows[0].status).toBe('published');
  });
  it('one review per appointment', async () => {
    await expect(make({ rating: 4 }).svc.create(done, { rating: 5 })).rejects.toThrow('already reviewed');
  });
  it('state says whether it can still be reviewed', async () => {
    expect((await make().svc.state(done)).canReview).toBe(true);
    expect((await make({ rating: 4, comment: '' }).svc.state(done)).canReview).toBe(false);
  });
});
