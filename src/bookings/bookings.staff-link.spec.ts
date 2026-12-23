/* eslint-disable prettier/prettier */
import { BookingsController } from './bookings.controller';
import { BookingProvidersService } from './booking-providers.service';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

/** A staff login linked to one team member sees and acts on that person's appointments only. */
describe('staff login linked to a team member', () => {
  const staffReq = { user: { role: 'staff', userId: 'staff1', sellerId: 'sel1' } };
  const ownerReq = { user: { role: 'seller', userId: 'sel1' } };
  const make = (linkedProviderId: string | null) => {
    const seen: any = {};
    const providers: any = { providerIdForStaff: async () => linkedProviderId };
    const bookings: any = {
      listSellerBookings: async (_s: string, _st: string, q: any) => { seen.query = q; return { ok: true }; },
      sellerCreateBooking: async (_s: string, _st: string, dto: any) => { seen.dto = dto; return { ok: true }; },
      confirmBooking: async () => ({ ok: true }),
      assertProviderOwns: async (_st: string, id: string, pid: string) => { if (id !== 'mine' || pid !== linkedProviderId) throw new Error('forbidden'); },
    };
    const reports: any = { report: async () => ({ ok: true }) };
    const ctl: any = new (BookingsController as any)({}, bookings, providers, {}, {}, {}, {}, {}, {}, {}, {}, reports, {}, {}, {}, {}, {}, {}, { openAdvanceId: async () => null });
    return { ctl, seen };
  };

  it('the list is forced to the linked person, whatever the caller asks for', async () => {
    const { ctl, seen } = make('p1');
    await ctl.listSellerBookings(staffReq, 'st1', { providerId: 'someone-else', status: 'confirmed' });
    expect(seen.query).toEqual({ providerId: 'p1', status: 'confirmed' });
  });

  it('a new appointment is booked on the linked person', async () => {
    const { ctl, seen } = make('p1');
    await ctl.sellerCreateBooking(staffReq, 'st1', { serviceId: 's1', providerId: 'someone-else' });
    expect(seen.dto.providerId).toBe('p1');
  });

  it("another person's appointment is refused, an own one passes", async () => {
    const { ctl } = make('p1');
    await expect(ctl.confirmBooking(staffReq, 'st1', 'theirs')).rejects.toThrow();
    await expect(ctl.confirmBooking(staffReq, 'st1', 'mine')).resolves.toBeTruthy();
  });

  it('owner areas (reports) are closed to a linked login', async () => {
    const { ctl } = make('p1');
    await expect(ctl.report(staffReq, 'st1', {})).rejects.toThrow();
  });

  it('the owner and an unlinked staff member are not restricted', async () => {
    const a = make(null);
    await a.ctl.listSellerBookings(staffReq, 'st1', { providerId: 'x' });
    expect(a.seen.query).toEqual({ providerId: 'x' });
    await expect(a.ctl.report(staffReq, 'st1', {})).resolves.toBeTruthy();
    const b = make('p1');
    await b.ctl.listSellerBookings(ownerReq, 'st1', { status: 'confirmed' });
    expect(b.seen.query).toEqual({ status: 'confirmed' });
  });
});

describe('linking a team member to a staff login', () => {
  const make = (staff: any, taken: any) => {
    const db: any = { repositories: { staffMemberModel: { findOne: () => ({ select: () => ({ lean: async () => staff }) }) } } };
    const providerModel: any = { findOne: () => ({ select: () => ({ lean: async () => taken }) }) };
    return new (BookingProvidersService as any)(db, providerModel) as any;
  };
  it('accepts a login of this store that is free', async () => {
    expect(await make({ _id: 's1' }, null).cleanStaffId('st1', 's1')).toBe('s1');
  });
  it('refuses a login from another store, or one already linked to someone else', async () => {
    await expect(make(null, null).cleanStaffId('st1', 's9')).rejects.toThrow();
    await expect(make({ _id: 's1' }, { name: 'Dr. Ali' }).cleanStaffId('st1', 's1')).rejects.toThrow(/already linked/);
  });
  it('an empty value unlinks', async () => {
    expect(await make(null, null).cleanStaffId('st1', '')).toBeNull();
  });
});
