/* eslint-disable prettier/prettier */
import { BookingsService } from './bookings.service';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

/** Door check-in: one atomic claim, refusals with a reason, undo, and codes for older bookings. */
describe('door check-in', () => {
  const rows: any[] = [];
  const bookingModel: any = {
    findOne: (f: any) => ({ lean: async () => rows.find((r) => r.storeId === f.storeId && r.checkInCode === f.checkInCode) ?? null }),
    findById: (id: any) => {
      const r = rows.find((x) => x._id === id);
      const q: any = { lean: async () => r ?? null, select: () => q };
      return q;
    },
    // the conditional claim: only matches while checkedInAt is still null and the status is admit-able
    findOneAndUpdate: (f: any, u: any) => ({
      lean: async () => {
        const r = rows.find((x) => x._id === f._id && x.storeId === f.storeId && x.checkedInAt === f.checkedInAt && f.status.$in.includes(x.status));
        if (!r) return null;
        Object.assign(r, u.$set);
        return { ...r };
      },
    }),
    updateOne: async (f: any, u: any) => {
      const r = rows.find((x) => x._id === f._id && x.checkInCode === f.checkInCode);
      if (!r) return { modifiedCount: 0 };
      Object.assign(r, u.$set);
      return { modifiedCount: 1 };
    },
  };
  const serviceModel: any = { findById: () => ({ select: () => ({ lean: async () => ({ name: 'Haircut' }) }) }) };
  const storeModel: any = { findOne: async (f: any) => (f._id === 'st1' && f.sellerId === 'sel1' ? { _id: 'st1' } : null) };
  const svc: any = new (BookingsService as any)({ repositories: { bookingModel, bookableServiceModel: serviceModel, storeModel } }, {}, {}, {}, {}, {});

  const add = (over: any = {}) => {
    const r = { _id: 'b' + (rows.length + 1), storeId: 'st1', serviceId: 's1', status: 'confirmed', checkInCode: 'BK-AAAA-BBBB', checkedInAt: null, startTime: '10:00', endTime: '10:30', date: new Date(), balanceDue: 0, ...over };
    rows.push(r);
    return r;
  };
  beforeEach(() => { rows.length = 0; });

  it('admits a confirmed booking, whatever case or spacing the code was typed in', async () => {
    add();
    const r = await svc.checkIn('sel1', 'st1', 'bk aaaa bbbb', 'staff1');
    expect(r.data.result).toBe('ok');
    expect(r.data.booking.serviceName).toBe('Haircut');
    expect(rows[0].checkedInBy).toBe('staff1');
  });

  it('a second scan says already used, and shows when', async () => {
    add();
    await svc.checkIn('sel1', 'st1', 'BK-AAAA-BBBB', 's1');
    const again = await svc.checkIn('sel1', 'st1', 'BK-AAAA-BBBB', 's2');
    expect(again.data.result).toBe('already_used');
    expect(again.data.booking.checkedInAt).toBeTruthy();
  });

  it('refuses cancelled, unpaid and no-show bookings with a reason', async () => {
    for (const status of ['cancelled_by_buyer', 'cancelled_by_seller', 'pending_payment', 'no_show']) {
      rows.length = 0;
      add({ status });
      const r = await svc.checkIn('sel1', 'st1', 'BK-AAAA-BBBB', 'x');
      expect(r.data.result).toBe('void');
      expect(r.data.status).toBe(status);
      expect(rows[0].checkedInAt).toBe(null);
    }
  });

  it('unknown codes, junk and codes of another store are not found', async () => {
    add({ storeId: 'st2' });
    expect((await svc.checkIn('sel1', 'st1', 'BK-AAAA-BBBB', 'x')).data.result).toBe('not_found');
    expect((await svc.checkIn('sel1', 'st1', 'nonsense', 'x')).data.result).toBe('not_found');
    expect((await svc.checkIn('sel1', 'st1', '', 'x')).data.result).toBe('not_found');
  });

  it('only the store owner may check in', async () => {
    add();
    await expect(svc.checkIn('other', 'st1', 'BK-AAAA-BBBB', 'x')).rejects.toThrow('Store not found or unauthorized');
  });

  it('staff linked to another person cannot admit this booking', async () => {
    add({ providerId: 'p1' });
    await expect(svc.checkIn('sel1', 'st1', 'BK-AAAA-BBBB', 'x', 'p2')).rejects.toThrow('belongs to someone else');
    expect((await svc.checkIn('sel1', 'st1', 'BK-AAAA-BBBB', 'x', 'p1')).data.result).toBe('ok');
  });

  it('an old booking gets a code the first time it is asked for, and keeps it', async () => {
    const r = add({ checkInCode: null });
    const code = await svc.ensureCheckInCode(r);
    expect(code).toMatch(/^BK-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(rows[0].checkInCode).toBe(code);
    expect(await svc.ensureCheckInCode(r)).toBe(code);
  });
});
