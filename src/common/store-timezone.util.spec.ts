import { formatStoreDate, resolveStoreTimeZone } from './store-timezone.util';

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
});
