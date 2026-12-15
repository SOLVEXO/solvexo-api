/* eslint-disable prettier/prettier */
import { BookingGoogleCalendarService } from './booking-google-calendar.service';
import { BookingMailerService } from './booking-mailer.service';
import { signCalendarState, verifyCalendarState } from './utils/google-calendar-state.util';
import { encryptCredential } from '../common/credential-encryption.util';

process.env.JWT_SECRET = 'test-secret';
process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY = 'test-integrations-key';
process.env.GOOGLE_OAUTH_CLIENT_ID = 'cid';
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'csecret';
process.env.API_PUBLIC_URL = 'https://api.example.com';

const STORE = 'store-1';
type Call = { method: string; url: string; body: any };

function setup(conn: any | null = {}) {
  const row: any = conn === null ? null : { storeId: STORE, sellerId: 'sel', refreshTokenEnc: encryptCredential('refresh-1', 'INTEGRATIONS'), calendarId: 'primary', blockBusy: true, createMeet: true, status: 'active', ...conn };
  const store: any = { _id: STORE, sellerId: 'sel', timezone: 'Asia/Karachi', country: 'PK', name: 'Glow Salon' };
  const bookingUpdates: any[] = [];
  const model: any = {
    findOne: (f: any) => { const r = row && f.storeId === row.storeId ? row : null; const p: any = Promise.resolve(r); p.select = () => p; p.lean = () => Promise.resolve(r); return p; },
    findOneAndUpdate: async (f: any, u: any) => { if (row) Object.assign(row, u.$set); return row; },
    updateOne: async (f: any, u: any) => { if (row) Object.assign(row, u.$set); return {}; },
    deleteOne: async () => ({}),
  };
  const db: any = { repositories: {
    bookingModel: { updateOne: async (f: any, u: any) => { bookingUpdates.push(u.$set); return {}; } },
    storeModel: { findById: () => ({ select: () => ({ lean: async () => store }) }), findOne: async () => store },
  } };
  const kv = new Map<string, string>();
  const redis: any = { get: async (k: string) => kv.get(k) ?? null, set: async (k: string, v: string) => { kv.set(k, v); }, del: async () => undefined };
  const calls: Call[] = [];
  let respond: (c: Call) => { status?: number; json?: any } = () => ({ json: {} });
  (globalThis as any).fetch = async (url: string, init: any) => {
    const c: Call = { method: init?.method ?? 'GET', url, body: init?.body && String(init.headers?.['content-type']).includes('json') ? JSON.parse(init.body) : init?.body };
    calls.push(c);
    if (url.startsWith('https://oauth2.googleapis.com/token')) return { status: 200, json: async () => ({ access_token: 'at-1', expires_in: 3600 }) };
    const r = respond(c);
    return { status: r.status ?? 200, json: async () => r.json ?? {} };
  };
  const svc = new BookingGoogleCalendarService(db, model, redis);
  return { svc, row, calls, bookingUpdates, redis, setRespond: (f: any) => { respond = f; } };
}
const booking = (over: any = {}): any => ({ _id: 'b1', storeId: STORE, status: 'confirmed', date: new Date('2030-01-15T00:00:00Z'), startTime: '10:00', endTime: '11:00', locationType: 'in_person', customerName: 'Sara', customerEmail: 'sara@example.com', googleEventId: null, meetingLink: null, ...over });

describe('Google Calendar state token', () => {
  it('round-trips, and a forged or expired one is refused', () => {
    const t = signCalendarState('s1', 'u1');
    expect(verifyCalendarState(t)).toEqual({ storeId: 's1', sellerId: 'u1' });
    expect(verifyCalendarState(t.slice(0, -2) + 'xx')).toBe(null);
    expect(verifyCalendarState('garbage')).toBe(null);
    expect(verifyCalendarState(signCalendarState('s1', 'u1', -1000))).toBe(null);
  });
});

describe('Google Calendar: bookings become events', () => {
  it('creates an event with the store time zone and our booking id, and remembers its id', async () => {
    const t = setup();
    t.setRespond(() => ({ json: { id: 'ev1' } }));
    const b = booking();
    await t.svc.syncBooking(b, { name: 'Haircut' });
    const post = t.calls.find((c) => c.method === 'POST' && c.url.includes('/events'))!;
    expect(post.body.summary).toBe('Haircut — Sara');
    expect(post.body.start.timeZone).toBe('Asia/Karachi');
    expect(post.body.start.dateTime).toBe('2030-01-15T05:00:00.000Z'); // 10:00 Karachi
    expect(post.body.extendedProperties.private.solvexoBookingId).toBe('b1');
    expect(post.url.includes('sendUpdates=none')).toBe(true);
    expect(b.googleEventId).toBe('ev1');
    expect(t.bookingUpdates[0].googleEventId).toBe('ev1');
  });
  it('moving the booking patches the same event; a deleted event is created again', async () => {
    const t = setup();
    t.setRespond((c) => (c.method === 'PATCH' ? { status: 404 } : { json: { id: 'ev2' } }));
    const b = booking({ googleEventId: 'ev1' });
    await t.svc.syncBooking(b, { name: 'Haircut' });
    expect(t.calls.some((c) => c.method === 'PATCH' && c.url.includes('/events/ev1'))).toBe(true);
    expect(b.googleEventId).toBe('ev2');
  });
  it('a video appointment gets a Meet link, an in-person one does not ask for it', async () => {
    const t = setup();
    t.setRespond(() => ({ json: { id: 'ev1', hangoutLink: 'https://meet.google.com/abc-defg-hij' } }));
    const v = booking({ locationType: 'virtual' });
    await t.svc.syncBooking(v, { name: 'Consult' });
    const post = t.calls.find((c) => c.method === 'POST' && c.url.includes('/events'))!;
    expect(post.url.includes('conferenceDataVersion=1')).toBe(true);
    expect(post.body.conferenceData.createRequest.conferenceSolutionKey.type).toBe('hangoutsMeet');
    expect(v.meetingLink).toBe('https://meet.google.com/abc-defg-hij');
    const t2 = setup();
    t2.setRespond(() => ({ json: { id: 'ev1' } }));
    await t2.svc.syncBooking(booking(), { name: 'Cut' });
    expect(t2.calls.find((c) => c.method === 'POST' && c.url.includes('/events'))!.url.includes('conferenceDataVersion')).toBe(false);
  });
  it('keeps the seller\'s own meeting link and respects the Meet switch', async () => {
    const t = setup({ createMeet: false });
    t.setRespond(() => ({ json: { id: 'ev1', hangoutLink: 'https://meet.google.com/x' } }));
    const v = booking({ locationType: 'virtual' });
    await t.svc.syncBooking(v, null);
    expect(v.meetingLink).toBe(null);
    const t2 = setup();
    t2.setRespond(() => ({ json: { id: 'ev1', hangoutLink: 'https://meet.google.com/x' } }));
    const own = booking({ locationType: 'virtual', meetingLink: 'https://zoom.us/j/1' });
    await t2.svc.syncBooking(own, null);
    expect(own.meetingLink).toBe('https://zoom.us/j/1');
  });
  it('a cancelled booking removes its event; a pending one never creates one', async () => {
    const t = setup();
    await t.svc.syncBooking(booking({ status: 'cancelled_by_buyer', googleEventId: 'ev1' }), null);
    expect(t.calls.some((c) => c.method === 'DELETE' && c.url.includes('/events/ev1'))).toBe(true);
    const t2 = setup();
    await t2.svc.syncBooking(booking({ status: 'pending_payment' }), null);
    expect(t2.calls.filter((c) => c.url.includes('/events')).length).toBe(0);
  });
  it('does nothing without a connection, and never throws when Google fails', async () => {
    const none = setup(null);
    await none.svc.syncBooking(booking(), null);
    expect(none.calls.length).toBe(0);
    const bad = setup();
    bad.setRespond(() => ({ status: 500, json: { error: { message: 'boom' } } }));
    await bad.svc.syncBooking(booking(), null);
    expect(bad.row.lastError).toBe('boom');
    expect(bad.row.status).toBe('active');
  });
  it('a revoked login flips the connection to "needs attention"', async () => {
    const t = setup();
    t.setRespond(() => ({ status: 401, json: { error: { message: 'Invalid Credentials' } } }));
    await t.svc.syncBooking(booking(), null);
    expect(t.row.status).toBe('error');
  });
});

describe('Google Calendar: busy times', () => {
  const day = '2030-01-15';
  it('returns busy periods, skipping our own events, free events and cancelled ones; all-day counts', async () => {
    const t = setup();
    t.setRespond(() => ({ json: { items: [
      { start: { dateTime: '2030-01-15T05:00:00Z' }, end: { dateTime: '2030-01-15T06:00:00Z' } },
      { start: { dateTime: '2030-01-15T07:00:00Z' }, end: { dateTime: '2030-01-15T08:00:00Z' }, extendedProperties: { private: { solvexoBookingId: 'x' } } },
      { start: { dateTime: '2030-01-15T09:00:00Z' }, end: { dateTime: '2030-01-15T10:00:00Z' }, transparency: 'transparent' },
      { start: { dateTime: '2030-01-15T11:00:00Z' }, end: { dateTime: '2030-01-15T12:00:00Z' }, status: 'cancelled' },
      { start: { date: '2030-01-16' }, end: { date: '2030-01-17' } },
    ] } }));
    const r = await t.svc.busyRanges(STORE, day, 'Asia/Karachi');
    expect(r.length).toBe(2);
    expect(r[0]).toEqual([Date.parse('2030-01-15T05:00:00Z'), Date.parse('2030-01-15T06:00:00Z')]);
  });
  it('is cached for a minute, off when the seller switched it off, and open when Google fails', async () => {
    const t = setup();
    t.setRespond(() => ({ json: { items: [] } }));
    await t.svc.busyRanges(STORE, day, 'UTC');
    await t.svc.busyRanges(STORE, day, 'UTC');
    expect(t.calls.filter((c) => c.url.includes('/events?')).length).toBe(1);
    const off = setup({ blockBusy: false });
    expect(await off.svc.busyRanges(STORE, day, 'UTC')).toEqual([]);
    expect(off.calls.length).toBe(0);
    const bad = setup();
    bad.setRespond(() => ({ status: 500, json: {} }));
    expect(await bad.svc.busyRanges(STORE, day, 'UTC')).toEqual([]);
  });
});

describe('the customer e-mail waits for the Meet link', () => {
  it('syncs the calendar first, so the mail already has the link', async () => {
    const order: string[] = [];
    const calendar: any = { syncBooking: async (b: any) => { order.push('sync'); b.meetingLink = 'https://meet.google.com/q'; }, removeBooking: async () => { order.push('remove'); } };
    const db: any = { repositories: {
      storeModel: { findOne: () => ({ select: () => ({ lean: async () => ({ name: 'Glow', slug: 'glow' }) }) }) },
      userModel: { findOne: () => ({ select: () => ({ lean: async () => null }) }) },
    } };
    const sent: any[] = [];
    const mailer = new (BookingMailerService as any)(db, { sendCustomerEmail: async (a: any) => { order.push('mail'); sent.push(a); } }, calendar);
    await mailer.send('booking_confirmed', { _id: '507f1f77bcf86cd799439011', storeId: 's', buyerId: 'walkin:x', serviceId: 'sv', date: '2030-01-15', startTime: '10:00', locationType: 'virtual', customerEmail: 'a@b.com' }, { name: 'Consult' });
    expect(order).toEqual(['sync', 'mail']);
    expect(sent[0].vars.bookingNote.includes('https://meet.google.com/q')).toBe(true);
    await mailer.send('booking_cancelled', { _id: '507f1f77bcf86cd799439011', storeId: 's', buyerId: 'walkin:x', serviceId: 'sv', date: '2030-01-15', startTime: '10:00', locationType: 'virtual', customerEmail: 'a@b.com' }, { name: 'Consult' });
    expect(order.includes('remove')).toBe(true);
  });
});

import { BookingSlotsService } from './booking-slots.service';
const chain2 = (rows: any) => { const c: any = { select: () => c, sort: () => c, lean: async () => rows, then: (res: any) => Promise.resolve(rows).then(res) }; return c; };

describe('Google Calendar: busy times block slots', () => {
  const dayD = new Date(Date.now() + 5 * 86_400_000);
  const dayStr = dayD.toISOString().slice(0, 10);
  const svcDef = { _id: 'svc1', storeId: 's1', durationMinutes: 60, capacityPerSlot: 1, bufferMinutes: 0, minNoticeHours: 0, maxAdvanceDays: 90 };
  const engine = (busy: [number, number][]) => {
    const db: any = { repositories: {
      bookingModel: { find: () => chain2([]) },
      serviceAvailabilityModel: { findOne: () => chain2({ weeklyRules: [0, 1, 2, 3, 4, 5, 6].map((d) => ({ dayOfWeek: d, startTime: '10:00', endTime: '13:00' })), exceptions: [] }) },
      storeModel: { findById: () => chain2({ timezone: 'UTC', country: 'PK' }) },
    } };
    const calendar: any = { busyRanges: async () => busy };
    return new BookingSlotsService(db, { find: () => chain2([]) } as any, undefined, calendar);
  };
  const at = (hh: number) => Date.parse(`${dayStr}T${String(hh).padStart(2, '0')}:00:00Z`);
  it('a time that is busy in Google is not offered, free ones are', async () => {
    const list = await engine([[at(11), at(12)]]).slots(svcDef, dayD);
    expect(list.map((s) => s.startTime)).toEqual(['10:00', '12:00']);
  });
  it('an event that only overlaps part of a slot still blocks it', async () => {
    const list = await engine([[at(10) + 30 * 60_000, at(10) + 45 * 60_000]]).slots(svcDef, dayD);
    expect(list.map((s) => s.startTime)).toEqual(['11:00', '12:00']);
  });
  it('the seller booking someone by hand may override it', async () => {
    const list = await engine([[at(10), at(13)]]).slots(svcDef, dayD, { skipNotice: true } as any);
    expect(list.length).toBe(3);
  });
});
