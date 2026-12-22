/* eslint-disable prettier/prettier */
import { BookingSettingsService } from './booking-settings.service';
import { BookingStartersService, STARTERS } from './booking-starters.service';
import { BookingsService } from './bookings.service';
import { BookingSlotsService } from './booking-slots.service';

/** A tiny in-memory stand-in for the settings collection (one row per store). */
function settingsFixture(initial: any = null, bookingsOnDay = 0) {
  let row: any = initial;
  const model: any = {
    findOne: (q: any) => ({
      lean: async () => (row && (!q['closedDays.date'] || row.closedDays?.some((d: any) => d.date === q['closedDays.date'])) ? row : null),
      select: () => ({ lean: async () => (row && row.closedDays?.some((d: any) => d.date === q['closedDays.date']) ? { _id: 1 } : null) }),
    }),
    updateOne: async (_q: any, upd: any) => { row = { ...(row ?? {}), ...upd.$set }; },
  };
  const db: any = { repositories: { storeModel: { findOne: () => ({ lean: async () => ({ _id: 's1', sellerId: 'sel' }) }), findById: async () => ({ _id: 's1', sellerId: 'sel' }) }, bookingModel: { countDocuments: async () => bookingsOnDay } } };
  return { svc: new BookingSettingsService(db, model), get row() { return row; } };
}

describe('booking settings: guest rules', () => {
  it('defaults: guests are off', async () => {
    const { svc } = settingsFixture();
    await expect(svc.assertGuestMayBook('s1', { name: 'A', phone: '1', email: 'a@b.co' })).rejects.toThrow('does not take guest bookings');
  });

  it('allowed: requires exactly what the seller asked for', async () => {
    const { svc } = settingsFixture({ allowGuest: true, guestName: 'required', guestPhone: 'optional' });
    await expect(svc.assertGuestMayBook('s1', { name: 'Guest', phone: '', email: '' })).rejects.toThrow('your name, your email');
    expect(await svc.assertGuestMayBook('s1', { name: 'Ali', phone: '', email: 'a@b.co' })).toBe(undefined);
  });

  it('the email is always required and the phone box can not be hidden', async () => {
    const { svc } = settingsFixture();
    await expect(svc.update('sel', 's1', { guestEmail: 'optional' })).rejects.toThrow('always give an email');
    await expect(svc.update('sel', 's1', { guestPhone: 'hidden' })).rejects.toThrow('required or optional');
  });

  it('rejects unknown field rules', async () => {
    const { svc } = settingsFixture();
    await expect(svc.update('sel', 's1', { guestName: 'maybe' })).rejects.toThrow('required, optional or hidden');
  });
});

describe('booking settings: store-wide holidays', () => {
  it('saves sorted, de-duplicated days and reports appointments already on them', async () => {
    const f = settingsFixture(null, 2);
    const res: any = await f.svc.update('sel', 's1', { closedDays: [{ date: '2099-12-26', reason: 'Boxing' }, { date: '2099-12-25', reason: ' Eid ' }, { date: '2099-12-25', reason: 'Eid' }] });
    expect(res.data.closedDays.map((d: any) => d.date)).toEqual(['2099-12-25', '2099-12-26']);
    expect(res.data.closedDays[0].reason).toBe('Eid');
    expect(res.conflicts.length).toBe(2);
    expect(await f.svc.isClosed('s1', '2099-12-25')).toBe(true);
    expect(await f.svc.isClosed('s1', '2099-12-27')).toBe(false);
  });

  it('refuses a bad date', async () => {
    const { svc } = settingsFixture();
    await expect(svc.update('sel', 's1', { closedDays: [{ date: '25-12-2099' }] })).rejects.toThrow('valid date');
  });

  it('a holiday gives no times for any service', async () => {
    const f = settingsFixture({ closedDays: [{ date: '2099-12-25', reason: '' }] });
    const slots = new BookingSlotsService({ repositories: {} } as any, {} as any, f.svc);
    expect(await slots.slots({ _id: 'x', storeId: 's1', durationMinutes: 30 }, new Date('2099-12-25T00:00:00Z'))).toEqual([]);
  });

  it('public view hides the reasons and past days', async () => {
    const f = settingsFixture({ allowGuest: true, closedDays: [{ date: '2001-01-01', reason: 'x' }, { date: '2099-12-25', reason: 'private' }] });
    const v: any = await f.svc.publicView('s1');
    expect(v.closedDays).toEqual(['2099-12-25']);
    expect(v.allowGuest).toBe(true);
    expect(JSON.stringify(v)).not.toContain('private');
  });
});

describe('guest bookings go through the seller rules', () => {
  function make(isGuest: boolean, settings: any) {
    const db: any = { repositories: { userModel: { findById: () => ({ select: () => ({ lean: async () => ({ isGuest, name: 'Sam', contactEmail: 'sam@x.co' }) }) }) } } };
    const f = settingsFixture(settings);
    const svc: any = new BookingsService(db, {} as any, {} as any, {} as any, {} as any, {} as any, undefined, undefined, undefined, undefined, f.svc);
    return svc;
  }
  it('a signed-in customer is not checked', async () => {
    expect(await make(false, null).assertGuestRules('u1', 's1', { startTime: '10:00' })).toBe(undefined);
  });
  it('a guest is refused when the seller has not allowed guests', async () => {
    await expect(make(true, null).assertGuestRules('g1', 's1', { phone: '1' })).rejects.toThrow('guest bookings');
  });
  it('a guest passes with the details asked for', async () => {
    expect(await make(true, { allowGuest: true, guestPhone: 'required' }).assertGuestRules('g1', 's1', { phone: '0300' })).toBe(undefined);
    await expect(make(true, { allowGuest: true, guestPhone: 'required' }).assertGuestRules('g1', 's1', {})).rejects.toThrow('phone');
  });
  it('a guest cannot use a package', async () => {
    await expect(make(true, { allowGuest: true }).assertGuestRules('g1', 's1', { packagePurchaseId: 'p1', phone: '1' })).rejects.toThrow('sign in');
  });
});

describe('ready-made setup', () => {
  function make(existingNames: string[], currency = 'PKR') {
    const created: any[] = []; const hours: any[] = [];
    const db: any = { repositories: { storeModel: { findOne: async () => ({ _id: 's1', sellerId: 'sel', baseCurrency: currency }), findById: async () => ({ _id: 's1', sellerId: 'sel', baseCurrency: currency }) }, bookableServiceModel: { find: () => ({ select: () => ({ lean: async () => existingNames.map((name) => ({ name })) }) }) } } };
    const services: any = {
      createService: async (_s: string, _st: string, dto: any) => { created.push(dto); return { data: { _id: 'svc' + created.length } }; },
      setAvailability: async (_s: string, _st: string, id: string, dto: any) => { hours.push({ id, dto }); },
    };
    return { svc: new BookingStartersService(db, services), created, hours };
  }
  it('knows the ready-made setups', () => {
    expect(Object.keys(STARTERS).sort()).toEqual(['classes', 'clinic', 'dental', 'fitness', 'repair', 'salon', 'skin', 'tutor']);
  });
  it('rejects an unknown setup', async () => {
    await expect(make([]).svc.apply('sel', 's1', 'nope')).rejects.toThrow('Unknown setup');
  });
  it('creates drafts paid at the appointment, with weekly hours, in the store currency', async () => {
    const f = make([]);
    const res: any = await f.svc.apply('sel', 's1', 'salon');
    expect(res.data.created.length).toBe(STARTERS.salon.services.length);
    expect(f.created.every((c) => c.status === 'draft' && c.paymentMode === 'pay_later' && c.currency === 'PKR')).toBe(true);
    expect(f.created[0].price).toBeGreaterThan(1000); // PKR scale, not 15
    expect(f.hours[0].dto.weeklyRules.length).toBe(6);
  });
  it('skips a service the store already has', async () => {
    const f = make(['haircut']);
    const res: any = await f.svc.apply('sel', 's1', 'salon');
    expect(res.data.skipped).toEqual(['Haircut']);
    expect(res.data.created.length).toBe(STARTERS.salon.services.length - 1);
  });
});
