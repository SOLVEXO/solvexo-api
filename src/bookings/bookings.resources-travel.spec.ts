/* eslint-disable prettier/prettier */
import { BookingSlotsService } from './booking-slots.service';

const chain = (rows: any) => { const c: any = { select: () => c, sort: () => c, lean: async () => rows, then: (res: any) => Promise.resolve(rows).then(res) }; return c; };

function make(opts: { providers?: any[]; day?: any[]; existing?: any[] }) {
  const calls: any[] = [];
  const db: any = {
    repositories: {
      bookingModel: { find: (f: any) => { calls.push(f); return chain(f.serviceId ? (opts.existing ?? []) : (opts.day ?? [])); } },
      serviceAvailabilityModel: { findOne: () => chain({ weeklyRules: [0, 1, 2, 3, 4, 5, 6].map((d) => ({ dayOfWeek: d, startTime: '10:00', endTime: '13:00' })), exceptions: [] }) },
      storeModel: { findById: () => chain({ timezone: 'UTC', country: 'PK' }) },
    },
  };
  const providerModel: any = { find: () => chain(opts.providers ?? []) };
  return new BookingSlotsService(db, providerModel);
}
const day = new Date(Date.now() + 5 * 86_400_000);
const base = { _id: 'svc1', storeId: 's1', durationMinutes: 60, capacityPerSlot: 1, bufferMinutes: 0, minNoticeHours: 0, maxAdvanceDays: 90 };
const times = (l: any[]) => l.map((s) => s.startTime);

describe('travel time', () => {
  it('is added after each visit when the service is visit-only', async () => {
    const eng = make({});
    const list = await eng.slots({ ...base, locationTypes: ['customer_address'], travelMinutes: 30 }, day);
    expect(times(list)).toEqual(['10:00', '11:30']);
  });
  it('is ignored when customers can also come to the place', async () => {
    const eng = make({});
    const list = await eng.slots({ ...base, locationTypes: ['in_person', 'customer_address'], travelMinutes: 30 }, day);
    expect(times(list)).toEqual(['10:00', '11:00', '12:00']);
  });
});

describe('rooms and equipment', () => {
  const svc = { ...base, locationTypes: ['in_person'], resourceIds: ['r1'] };
  it('hides a time while the only room is used by ANOTHER service', async () => {
    const eng = make({ day: [{ serviceId: 'other', startTime: '11:00', endTime: '12:00', resourceId: 'r1', providerId: null }] });
    expect(times(await eng.slots(svc, day))).toEqual(['10:00', '12:00']);
  });
  it('keeps the time when a second room is free and offers that room', async () => {
    const eng = make({ day: [{ serviceId: 'other', startTime: '11:00', endTime: '12:00', resourceId: 'r1', providerId: null }] });
    const list = await eng.slots({ ...svc, resourceIds: ['r1', 'r2'] }, day);
    expect(times(list)).toEqual(['10:00', '11:00', '12:00']);
    expect(list.find((s) => s.startTime === '11:00')!.resourceIds).toEqual(['r2']);
  });
  it('a booking that overlaps part of a time also blocks it', async () => {
    const eng = make({ day: [{ serviceId: 'other', startTime: '10:30', endTime: '11:30', resourceId: 'r1', providerId: null }] });
    expect(times(await eng.slots(svc, day))).toEqual(['12:00']);
  });
  it('findSlot returns the free room', async () => {
    const eng = make({ day: [] });
    const slot = await eng.findSlot({ ...svc, resourceIds: ['r1', 'r2'] }, day, '10:00');
    expect((slot as any).resourceId).toBe('r1');
  });
});

describe('a staff member is not double-booked across services', () => {
  it('drops a time when the only staff member is busy with a different service', async () => {
    const providers = [{ _id: 'p1', name: 'Sara', weeklyRules: [0, 1, 2, 3, 4, 5, 6].map((d) => ({ dayOfWeek: d, startTime: '10:00', endTime: '13:00' })), exceptions: [] }];
    const eng = make({ providers, day: [{ serviceId: 'other', startTime: '10:00', endTime: '11:00', providerId: 'p1', resourceId: null }] });
    expect(times(await eng.slots({ ...base, locationTypes: ['in_person'] }, day))).toEqual(['11:00', '12:00']);
  });
  it('keeps the time through another free staff member', async () => {
    const rules = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ dayOfWeek: d, startTime: '10:00', endTime: '13:00' }));
    const providers = [{ _id: 'p1', name: 'Sara', weeklyRules: rules, exceptions: [] }, { _id: 'p2', name: 'Ali', weeklyRules: rules, exceptions: [] }];
    const eng = make({ providers, day: [{ serviceId: 'other', startTime: '10:00', endTime: '11:00', providerId: 'p1', resourceId: null }] });
    const first = (await eng.slots({ ...base, locationTypes: ['in_person'] }, day))[0];
    expect(first.startTime).toBe('10:00');
    expect(first.providerIds).toEqual(['p2']);
  });
});
