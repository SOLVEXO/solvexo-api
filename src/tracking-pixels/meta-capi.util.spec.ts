/* eslint-disable prettier/prettier */
import { buildPurchaseEvent, buildUserData, hasMatchableUserData, normEmail, normPhone, safeSourceUrl, sha256, splitName, validFbc, validFbp } from './meta-capi.util';

describe('Meta Conversions API helpers', () => {
  it("hashes exactly like Meta's own documented examples", () => {
    // Values below are the examples printed in Meta's "customer information parameters" page.
    expect(sha256(normEmail(' John_Smith@gmail.com ')!)).toBe('62a14e44f765419d10fea99367361a727c12365e2520f32218d505ed9aa0f62f');
    expect(sha256(normPhone('(650)555-1212', 'US')!)).toBe('e323ec626319ca94ee8bff2e4c87cf613be6ea19919ed1364124e16807ab3176');
    expect(sha256('us')).toBe('79adb2a2fce5c6ba215fe5f27f532d4e7edbac4b6a5e09e1ef3a08084a904621');
  });

  it('phone: adds the store country code to a local number and never doubles it', () => {
    expect(normPhone('0300-1234567', 'PK')).toBe('923001234567');
    expect(normPhone('+92 300 1234567', 'PK')).toBe('923001234567');
    expect(normPhone('0092 300 1234567', 'PK')).toBe('923001234567');
    expect(normPhone('923001234567', 'PK')).toBe('923001234567');
  });

  it('phone: a local number with no known country is not sent (a wrong value would be worse)', () => {
    expect(normPhone('0300-1234567', null)).toBeNull();
    expect(normPhone('0300-1234567', 'ZZ')).toBeNull();
    expect(normPhone('123', 'PK')).toBeNull();
    expect(normPhone('', 'PK')).toBeNull();
  });

  it('email must look like an email', () => {
    expect(normEmail('not an email')).toBeNull();
    expect(normEmail('A@B.co')).toBe('a@b.co');
  });

  it('names are lowercase letters only; one word gives no last name', () => {
    expect(splitName("Ali  Raza-Khan, Jr.")).toEqual({ fn: 'ali', ln: 'jr' });
    expect(splitName('Madonna')).toEqual({ fn: 'madonna', ln: null });
    expect(splitName('  ')).toEqual({ fn: null, ln: null });
  });

  it('user data: hashed fields are arrays of hashes, ip / user agent / fbp stay plain', () => {
    const ud = buildUserData(
      { email: 'a@b.co', phone: '0300 1234567', name: 'Ali Raza', city: 'Lahore ', zip: '54 000', country: 'PK', externalId: 'u1' },
      { ip: '1.2.3.4', userAgent: 'UA/1', fbp: 'fb.1.1700000000000.1234567890', fbc: 'fb.1.1700000000000.AbCdEfGh123' },
      'PK',
    ) as Record<string, any>;
    expect(ud.em).toEqual([sha256('a@b.co')]);
    expect(ud.ph).toEqual([sha256('923001234567')]);
    expect(ud.fn).toEqual([sha256('ali')]);
    expect(ud.ln).toEqual([sha256('raza')]);
    expect(ud.ct).toEqual([sha256('lahore')]);
    expect(ud.zp).toEqual([sha256('54000')]);
    expect(ud.country).toEqual([sha256('pk')]);
    expect(ud.external_id).toEqual([sha256('u1')]);
    expect(ud.client_ip_address).toBe('1.2.3.4');
    expect(ud.client_user_agent).toBe('UA/1');
    expect(ud.fbp).toBe('fb.1.1700000000000.1234567890');
    expect(ud.fbc).toBe('fb.1.1700000000000.AbCdEfGh123');
    // nothing personal is ever sent unhashed
    expect(JSON.stringify(ud).includes('a@b.co')).toBe(false);
    expect(JSON.stringify(ud).includes('Ali')).toBe(false);
  });

  it('a made-up fbp / fbc from the browser is dropped, not forwarded', () => {
    expect(validFbp('x; drop table')).toBeNull();
    expect(validFbc('<script>')).toBeNull();
    const ud = buildUserData({}, { fbp: 'nope', fbc: 'nope', userAgent: 'UA' }) as Record<string, unknown>;
    expect(ud.fbp).toBe(undefined);
    expect(ud.fbc).toBe(undefined);
  });

  it('event_source_url must be https on one of the store\'s own hosts', () => {
    const hosts = ['shop.solvexo.store'];
    expect(safeSourceUrl('https://shop.solvexo.store/checkout/done#x', hosts)).toBe('https://shop.solvexo.store/checkout/done');
    expect(safeSourceUrl('http://shop.solvexo.store/', hosts)).toBeNull();
    expect(safeSourceUrl('https://evil.example.com/', hosts)).toBeNull();
    expect(safeSourceUrl('javascript:alert(1)', hosts)).toBeNull();
  });

  it('builds a Purchase with the same id the browser uses, order value, currency and contents', () => {
    const ev = buildPurchaseEvent({
      eventId: 'ORD-1001', eventTimeSec: 1_700_000_000.9, sourceUrl: 'https://shop.solvexo.store/', orderId: 'ORD-1001',
      value: 150.456, currency: 'usd', items: [{ id: 'p1', quantity: 2, price: 50 }, { id: '', quantity: 1, price: 1 }, { id: 'p2', quantity: 0, price: 5 }],
      buyer: { email: 'a@b.co' }, req: { userAgent: 'UA' },
    }) as Record<string, any>;
    expect(ev.event_name).toBe('Purchase');
    expect(ev.event_id).toBe('ORD-1001');
    expect(ev.event_time).toBe(1_700_000_000);
    expect(ev.action_source).toBe('website');
    expect(ev.custom_data.value).toBe(150.46);
    expect(ev.custom_data.currency).toBe('USD');
    expect(ev.custom_data.content_ids).toEqual(['p1']);
    expect(ev.custom_data.num_items).toBe(2);
    expect(ev.custom_data.contents).toEqual([{ id: 'p1', quantity: 2, item_price: 50 }]);
  });

  it('a purchase with no items still carries value and currency (Meta requires both)', () => {
    const ev = buildPurchaseEvent({ eventId: 'o', eventTimeSec: 1, sourceUrl: 'https://s/', orderId: 'o', value: 10, currency: 'PKR', items: [], buyer: {}, req: {} }) as Record<string, any>;
    expect(ev.custom_data).toEqual({ value: 10, currency: 'PKR', order_id: 'o' });
  });

  it('matchable only with at least one customer identifier', () => {
    expect(hasMatchableUserData({ client_user_agent: 'UA' })).toBe(false);
    expect(hasMatchableUserData({ client_user_agent: 'UA', em: ['x'] })).toBe(true);
    expect(hasMatchableUserData({ client_user_agent: 'UA', client_ip_address: '1.1.1.1' })).toBe(true);
  });
});
