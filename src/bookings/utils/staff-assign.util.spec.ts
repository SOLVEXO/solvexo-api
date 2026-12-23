/* eslint-disable prettier/prettier */
import { cleanMeetingUrl, pickLeastBusy } from './staff-assign.util';

describe('round robin', () => {
  it('gives the next booking to the person with the fewest', () => {
    const rows = [{ providerId: 'a', createdAt: '2026-01-01' }, { providerId: 'a', createdAt: '2026-01-02' }, { providerId: 'b', createdAt: '2026-01-03' }];
    expect(pickLeastBusy(['a', 'b', 'c'], rows)).toBe('c');
    expect(pickLeastBusy(['a', 'b'], rows)).toBe('b');
  });
  it('on a tie the one booked longest ago goes first, and a crew booking counts for everyone in it', () => {
    expect(pickLeastBusy(['a', 'b'], [{ providerId: 'a', createdAt: '2026-01-05' }, { providerId: 'b', createdAt: '2026-01-02' }])).toBe('b');
    expect(pickLeastBusy(['a', 'b'], [{ providerId: 'x', providerIds: ['a'], createdAt: '2026-01-02' }])).toBe('b');
    expect(pickLeastBusy(['a', 'b'], [])).toBe('a');
  });
});

describe('meeting link', () => {
  it('accepts a clean https address and clears an empty one', () => {
    expect(cleanMeetingUrl('https://zoom.us/j/123')).toBe('https://zoom.us/j/123');
    expect(cleanMeetingUrl('  ')).toBe(null);
  });
  it('refuses anything else', () => {
    expect(() => cleanMeetingUrl('http://zoom.us/j/1')).toThrow('https');
    expect(() => cleanMeetingUrl('https://user:pw@zoom.us/j/1')).toThrow('https');
    expect(() => cleanMeetingUrl('not a url')).toThrow('web address');
    expect(() => cleanMeetingUrl('javascript:alert(1)')).toThrow();
  });
});
