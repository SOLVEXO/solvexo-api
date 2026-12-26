/* eslint-disable prettier/prettier */
import { createHash } from 'crypto';
import { buildTikTokPurchase, buildTikTokRequest, buildTikTokUser, hasTikTokMatchable, validTtclid, validTtp } from './tiktok-events.util';

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

describe('buildTikTokUser', () => {
  it('hashes email, phone (E.164 with +) and external id; sends ip, user agent, ttp and ttclid as they are', () => {
    const u = buildTikTokUser(
      { email: '  Ali@Example.COM ', phone: '0300 1234567', country: 'PK', externalId: 'user-1' },
      { ip: '203.0.113.9', userAgent: 'UA/1', ttp: 'abcdefghij1234567890', ttclid: 'E.C.P.abc123' },
    );
    expect(u.email).toBe(sha('ali@example.com'));
    expect(u.phone).toBe(sha('+923001234567'));
    expect(u.external_id).toBe(sha('user-1'));
    expect(u.ip).toBe('203.0.113.9');
    expect(u.user_agent).toBe('UA/1');
    expect(u.ttp).toBe('abcdefghij1234567890');
    expect(u.ttclid).toBe('E.C.P.abc123');
  });

  it('leaves out what it cannot use instead of sending a wrong value', () => {
    const u = buildTikTokUser({ email: 'not-an-email', phone: '03001234567' }, {}, null); // local number, country unknown
    expect(u.email).toBe(undefined);
    expect(u.phone).toBe(undefined);
    expect(hasTikTokMatchable(u)).toBe(false);
  });

  it('drops a ttp / ttclid that is not made of plain token characters', () => {
    expect(validTtp('short')).toBe(null);
    expect(validTtp('has space in it 12345')).toBe(null);
    expect(validTtp('<script>alert(1)</script>')).toBe(null);
    expect(validTtp(undefined)).toBe(null);
    expect(validTtclid('E.C.P.abc-123_x')).toBe('E.C.P.abc-123_x');
    expect(validTtclid('a b')).toBe(null);
    const u = buildTikTokUser({ email: 'a@b.co' }, { ttp: 'bad value!!', ttclid: '"><x' });
    expect(u.ttp).toBe(undefined);
    expect(u.ttclid).toBe(undefined);
  });

  it('one identifier is enough to match', () => {
    expect(hasTikTokMatchable({ ttp: 'x' })).toBe(true);
    expect(hasTikTokMatchable({ email: 'h' })).toBe(true);
    expect(hasTikTokMatchable({})).toBe(false);
  });
});

describe('buildTikTokPurchase / buildTikTokRequest', () => {
  const base = {
    eventId: 'ORD-1', eventTimeSec: 1_700_000_000.9, sourceUrl: 'https://shop.solvexo.store/checkout/done', orderId: 'ORD-1',
    value: 1000.456, currency: 'pkr', buyer: { email: 'a@b.co' }, req: {},
    items: [{ id: 'v1', quantity: 2, price: 500 }, { id: '', quantity: 1, price: 1 }, { id: 'v2', quantity: 0, price: 9 }],
  };

  it('is a Purchase with the same event id the browser pixel sends, whole seconds, a rounded value and only real lines', () => {
    const e: any = buildTikTokPurchase(base);
    expect(e.event).toBe('Purchase');
    expect(e.event_id).toBe('ORD-1');
    expect(e.event_time).toBe(1_700_000_000);
    expect(e.properties.value).toBe(1000.46);
    expect(e.properties.currency).toBe('PKR');
    expect(e.properties.order_id).toBe('ORD-1');
    expect(e.properties.content_type).toBe('product');
    expect(e.properties.contents).toEqual([{ content_id: 'v1', quantity: 2, price: 500 }]);
    expect(e.page.url).toBe('https://shop.solvexo.store/checkout/done');
  });

  it('an order with no usable lines still reports the value, without content fields', () => {
    const e: any = buildTikTokPurchase({ ...base, items: [] });
    expect(e.properties.contents).toBe(undefined);
    expect(e.properties.content_type).toBe(undefined);
    expect(e.properties.value).toBe(1000.46);
  });

  it('wraps the event for the track endpoint, with the test code only when given', () => {
    const e = buildTikTokPurchase(base);
    expect(buildTikTokRequest('C4A1B2C3D4E5', e)).toEqual({ event_source: 'web', event_source_id: 'C4A1B2C3D4E5', data: [e] });
    expect((buildTikTokRequest('C4A1B2C3D4E5', e, 'TEST42') as any).test_event_code).toBe('TEST42');
  });
});
