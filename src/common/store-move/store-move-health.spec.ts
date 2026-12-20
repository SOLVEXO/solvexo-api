import { hostKey, moveHealth, movedSiteIsLive } from './store-move.util';

describe('movedSiteIsLive', () => {
  const store = (d: any) => ({ customDomain: null, customDomainStatus: 'unverified', customDomains: [], ...d });
  it('is true when a verified custom domain is the address the shop was moved from (www and case ignored)', () => {
    expect(movedSiteIsLive(store({ customDomains: [{ domain: 'www.ZamZam.pk', status: 'verified' }] }), 'https://zamzam.pk/')).toBe(true);
    expect(movedSiteIsLive(store({ customDomain: 'www.zamzam.pk', customDomainStatus: 'verified' }), 'https://zamzam.pk')).toBe(true);
  });
  it('is false while the domain is unverified, belongs to another address, or there is no source address', () => {
    expect(movedSiteIsLive(store({ customDomains: [{ domain: 'zamzam.pk', status: 'pending' }] }), 'https://zamzam.pk')).toBe(false);
    expect(movedSiteIsLive(store({ customDomains: [{ domain: 'other.pk', status: 'verified' }] }), 'https://zamzam.pk')).toBe(false);
    expect(movedSiteIsLive(store({ customDomains: [{ domain: 'zamzam.pk', status: 'verified' }] }), null)).toBe(false);
  });
  it('hostKey reduces an address to its bare host', () => {
    expect(hostKey('HTTPS://www.Shop.pk/a/b?x=1')).toBe('shop.pk');
  });
});

describe('moveHealth', () => {
  const repos = (products: number, zones: number) => ({
    productModel: { countDocuments: jest.fn(async () => products) },
    shippingZoneModel: { countDocuments: jest.fn(async () => zones) },
  });
  it('warns (ready=false) when there are physical products and no shipping zone', async () => {
    const h = await moveHealth(repos(10, 0), 's1', {}, { syncedFrom: new Date() }, 'https://a.pk', true);
    expect(h.checkout).toEqual({ physicalProducts: 10, shippingZones: 0, ready: false });
    expect(h.sync.auto).toBe(true);
  });
  it('is ready with a zone, or with nothing physical to ship', async () => {
    expect((await moveHealth(repos(10, 1), 's1', {}, {}, null, false)).checkout?.ready).toBe(true);
    expect((await moveHealth(repos(0, 0), 's1', {}, {}, null, false)).checkout?.ready).toBe(true);
  });
  it('auto sync is reported off after the switchover, and a failing count never throws', async () => {
    const live = { customDomains: [{ domain: 'a.pk', status: 'verified' }] };
    const h = await moveHealth(repos(1, 1), 's1', live, { syncedFrom: new Date() }, 'https://www.a.pk', true);
    expect(h.sync).toMatchObject({ switchedOver: true, auto: false });
    const broken: any = { productModel: { countDocuments: async () => { throw new Error('db'); } }, shippingZoneModel: { countDocuments: async () => 0 } };
    const r = await moveHealth(broken, 's1', {}, {}, null, false);
    expect(r.checkout).toBeUndefined();
  });
});
