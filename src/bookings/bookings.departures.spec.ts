/* eslint-disable prettier/prettier */
import { BookingDeparturesService, departureStart } from './booking-departures.service';

/** A tiny in-memory stand-in for the three collections the service touches. */
function setup(opts: { seatsBooked?: number } = {}) {
  const deps: any[] = [];
  let seq = 0;
  const q = (arr: any[]) => ({
    sort: () => q(arr), limit: () => q(arr), select: () => q(arr),
    lean: async () => arr,
    then: (res: any, rej: any) => Promise.resolve(arr).then(res, rej),
  });
  const match = (d: any, f: any) => Object.entries(f).every(([k, v]: any) => {
    if (v && typeof v === 'object' && '$gte' in v) return new Date(d[k]).getTime() >= new Date(v.$gte).getTime();
    return String(d[k]) === String(v);
  });
  const model: any = {
    create: async (x: any) => { const d = { _id: `d${++seq}`.padStart(24, '0'), status: 'open', cutoffHours: 24, isDelete: false, label: '', endDate: null, ...x }; d.toObject = () => ({ ...d }); d.save = async () => d; deps.push(d); return d; },
    find: (f: any) => q(deps.filter((d) => match(d, f))),
    findOne: (f: any) => { const r = deps.find((d) => match(d, f)); const p: any = Promise.resolve(r ? Object.assign(r, { lean: undefined }) : null); p.lean = async () => (r ? { ...r } : null); p.select = () => p; return p; },
    findById: (id: string) => { const r = deps.find((d) => d._id === id); const p: any = Promise.resolve(r); p.select = () => ({ lean: async () => (r ? { ...r } : null) }); return p; },
  };
  let seats = opts.seatsBooked ?? 0;
  const bookingModel: any = { aggregate: async () => (seats ? [{ _id: deps[0]?._id, seats }] : []) };
  const serviceModel: any = { findOne: () => ({ select: () => ({ lean: async () => ({ _id: 's1', bookingMode: 'departures' }) }) }) };
  const storeModel: any = { findOne: () => ({ lean: async () => ({ _id: 'st1', sellerId: 'seller1' }) }), findById: () => ({ lean: async () => ({ _id: 'st1', sellerId: 'seller1' }) }) };
  const db: any = { repositories: { bookingModel, bookableServiceModel: serviceModel, storeModel } };
  const svc = new (BookingDeparturesService as any)(db, model) as BookingDeparturesService;
  return { svc, deps, setSeats: (n: number) => { seats = n; } };
}

const future = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

describe('departures', () => {
  const service = { _id: 's1', storeId: 'st1' };

  it('starts at the day plus the start time', () => {
    const at = departureStart({ date: new Date('2030-05-04T00:00:00.000Z'), startTime: '07:30' });
    expect(at.toISOString()).toBe('2030-05-04T07:30:00.000Z');
  });

  it('can be booked while seats are left', async () => {
    const { svc } = setup();
    const created: any = await (svc as any).model.create({ storeId: 'st1', serviceId: 's1', date: new Date(`${future(10)}T00:00:00.000Z`), startTime: '09:00', capacity: 10 });
    const dep = await svc.assertBookable(service, String(created._id), 4);
    expect(dep.capacity).toBe(10);
  });

  it('refuses more people than seats left, and says how many are left', async () => {
    const { svc, setSeats } = setup();
    const created: any = await (svc as any).model.create({ storeId: 'st1', serviceId: 's1', date: new Date(`${future(10)}T00:00:00.000Z`), startTime: '09:00', capacity: 10 });
    setSeats(8);
    await expect(svc.assertBookable(service, String(created._id), 3)).rejects.toThrow(/Only 2 seat/);
    setSeats(10);
    await expect(svc.assertBookable(service, String(created._id), 1)).rejects.toThrow(/full/);
  });

  it('refuses a closed, cancelled or unknown date', async () => {
    const { svc } = setup();
    const created: any = await (svc as any).model.create({ storeId: 'st1', serviceId: 's1', date: new Date(`${future(10)}T00:00:00.000Z`), startTime: '09:00', capacity: 5, status: 'closed' });
    await expect(svc.assertBookable(service, String(created._id), 1)).rejects.toThrow(/not available/);
    await expect(svc.assertBookable(service, 'nope', 1)).rejects.toThrow(/choose a date/);
    await expect(svc.assertBookable(service, 'f'.repeat(24), 1)).rejects.toThrow(/not available/);
  });

  it('closes booking after the cut-off', async () => {
    const { svc } = setup();
    const created: any = await (svc as any).model.create({ storeId: 'st1', serviceId: 's1', date: new Date(`${future(1)}T00:00:00.000Z`), startTime: '00:00', capacity: 5, cutoffHours: 72 });
    await expect(svc.assertBookable(service, String(created._id), 1)).rejects.toThrow(/closed/);
  });

  it('refuses a date that belongs to another service', async () => {
    const { svc } = setup();
    const created: any = await (svc as any).model.create({ storeId: 'st1', serviceId: 'other', date: new Date(`${future(10)}T00:00:00.000Z`), startTime: '09:00', capacity: 5 });
    await expect(svc.assertBookable(service, String(created._id), 1)).rejects.toThrow(/not available/);
  });

  it('validates what the seller adds', async () => {
    const { svc } = setup();
    await expect(svc.create('seller1', 'st1', 's1', { date: 'tomorrow', startTime: '09:00', capacity: 5 })).rejects.toThrow(/valid date/);
    await expect(svc.create('seller1', 'st1', 's1', { date: future(5), startTime: '9am', capacity: 5 })).rejects.toThrow(/start time/);
    await expect(svc.create('seller1', 'st1', 's1', { date: future(5), startTime: '09:00', capacity: 0 })).rejects.toThrow(/Seats/);
    await expect(svc.create('seller1', 'st1', 's1', { date: future(5), endDate: future(3), startTime: '09:00', capacity: 5 })).rejects.toThrow(/last day/);
  });

  it('adds a multi-day date with seats left', async () => {
    const { svc } = setup();
    const r: any = await svc.create('seller1', 'st1', 's1', { date: future(20), endDate: future(24), startTime: '06:00', capacity: 12, label: 'Hunza 5 days' });
    expect(r.data.capacity).toBe(12);
    expect(r.data.seatsLeft).toBe(12);
    expect(r.data.label).toBe('Hunza 5 days');
    expect(new Date(r.data.endDate).toISOString().slice(0, 10)).toBe(future(24));
  });

  it('does not let seats drop below what is booked, or delete a date that has bookings', async () => {
    const { svc, setSeats } = setup();
    const r: any = await svc.create('seller1', 'st1', 's1', { date: future(20), startTime: '06:00', capacity: 12 });
    setSeats(7);
    await expect(svc.update('seller1', 'st1', 's1', String(r.data._id), { capacity: 5 })).rejects.toThrow(/7 seat/);
    await expect(svc.remove('seller1', 'st1', 's1', String(r.data._id))).rejects.toThrow(/7 seat/);
    setSeats(0);
    expect((await svc.remove('seller1', 'st1', 's1', String(r.data._id))).success).toBe(true);
  });

  it('knows when two customers raced past the capacity', async () => {
    const { svc, setSeats } = setup();
    const r: any = await svc.create('seller1', 'st1', 's1', { date: future(20), startTime: '06:00', capacity: 4 });
    setSeats(4);
    expect(await svc.isOverbooked(String(r.data._id))).toBe(false);
    setSeats(5);
    expect(await svc.isOverbooked(String(r.data._id))).toBe(true);
  });
});
