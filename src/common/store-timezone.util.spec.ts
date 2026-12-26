import { formatStoreDate, resolveStoreTimeZone, storeDayKey, storeStartOfMonth, storeStartOfToday, storeToday } from './store-timezone.util';

describe('store time zone', () => {
  it('uses the chosen zone, else the only zone of the country, else UTC', () => {
    expect(resolveStoreTimeZone({ timezone: 'Asia/Dubai', country: 'PK' })).toBe('Asia/Dubai');
    expect(resolveStoreTimeZone({ country: 'PK' })).toBe('Asia/Karachi');
    expect(resolveStoreTimeZone({ country: 'US' })).toBe('UTC');
  });

  it('prints the calendar day of the store, not of the server', () => {
    const lateUtc = new Date('2026-12-26T21:00:00Z');
    expect(formatStoreDate(lateUtc, { country: 'PK' })).toBe('27 Dec 2026');
    expect(formatStoreDate(lateUtc, { country: 'US' })).toBe('26 Dec 2026');
  });

  it("starts today and the month at the store's own midnight", () => {
    const now = new Date('2026-12-31T21:00:00.500Z'); // already 1 Jan 2027 in Karachi
    expect(storeStartOfToday({ country: 'PK' }, now).toISOString()).toBe('2026-12-31T19:00:00.000Z');
    expect(storeToday({ country: 'PK' }, now).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(storeStartOfMonth({ country: 'PK' }, now).toISOString()).toBe('2026-12-31T19:00:00.000Z');
  });

  it("keeps a picked calendar date on the same day in every zone", () => {
    const picked = new Date('2026-12-31');
    expect(formatStoreDate(picked, { timezone: 'America/New_York' })).toBe('31 Dec 2026');
    expect(storeDayKey(picked, { timezone: 'America/New_York' })).toBe('2026-12-31');
  });
});
