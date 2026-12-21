import { AFTER_SWITCH_SYNC_MS, autoSyncAllowed, buildGoLiveChecklist, moveHealth, movedSiteSwitchedAt } from './store-move.util';
import { deriveDefaultZone, ensureDefaultShippingZone } from './store-move-default-zone';
import { makePinnedLookup, safeHttpsGet } from '../safe-https-fetch.util';

const DAY = 24 * 3_600_000;
const NOW = Date.parse('2026-12-21T10:00:00Z');
const live = (verifiedAt: string | null, domain = 'www.shop.pk') => ({ customDomain: null, customDomainStatus: 'unverified', customDomains: [{ domain, status: 'verified', verifiedAt }] });

describe('autoSyncAllowed (does the sync keep looking at the old shop?)', () => {
  it('always before the switch-over', () => {
    const store = { customDomains: [{ domain: 'shop.pk', status: 'pending' }] };
    expect(autoSyncAllowed(store, 'https://shop.pk', false, NOW)).toBe(true);
    expect(autoSyncAllowed(store, 'https://shop.pk', true, NOW)).toBe(true);
  });
  it('after it: only for the first week, and only when the old shop can still be reached', () => {
    const at = new Date(NOW - 2 * DAY).toISOString();
    expect(autoSyncAllowed(live(at), 'https://shop.pk', true, NOW)).toBe(true);
    expect(autoSyncAllowed(live(at), 'https://shop.pk', false, NOW)).toBe(false);
    const old = new Date(NOW - (AFTER_SWITCH_SYNC_MS + DAY)).toISOString();
    expect(autoSyncAllowed(live(old), 'https://shop.pk', true, NOW)).toBe(false);
  });
  it('a legacy domain with no date counts as long ago', () => {
    const legacy = { customDomain: 'shop.pk', customDomainStatus: 'verified', customDomains: [] };
    expect(movedSiteSwitchedAt(legacy, 'https://www.shop.pk')?.getTime()).toBe(0);
    expect(autoSyncAllowed(legacy, 'https://shop.pk', true, NOW)).toBe(false);
  });
  it('a verified domain that is NOT the old shop address changes nothing', () => {
    expect(movedSiteSwitchedAt(live(new Date(NOW).toISOString(), 'other.pk'), 'https://shop.pk')).toBeNull();
  });
});

describe('buildGoLiveChecklist', () => {
  const base = {
    physicalProducts: 10, shippingZones: 1, defaultZone: null,
    payments: { cod: true, online: 0, manual: 0 }, source: null, imported: null, contactPhone: '0300', now: NOW,
    sync: { switchedOver: false, canSyncAfterSwitch: true, syncedUpTo: new Date(NOW - 5 * 60_000), canCatchUp: true },
  };
  const get = (items: any[], id: string) => items.find((i) => i.id === id);

  it('is all clear for a store that can ship, take payment and is synced', () => {
    const items = buildGoLiveChecklist(base as any);
    expect(items.every((i) => i.ok)).toBe(true);
  });
  it('flags a store with physical products and no shipping zone (the Zam Zam case), with the fix button', () => {
    const items = buildGoLiveChecklist({ ...base, shippingZones: 0 } as any);
    expect(get(items, 'shipping')).toMatchObject({ ok: false, severity: 'warning', fix: 'default_zone' });
  });
  it('needs no zone when nothing ships', () => {
    expect(get(buildGoLiveChecklist({ ...base, physicalProducts: 0, shippingZones: 0 } as any), 'shipping').ok).toBe(true);
  });
  it('flags a store with no way to pay', () => {
    const items = buildGoLiveChecklist({ ...base, payments: { cod: false, online: 0, manual: 0 } } as any);
    expect(get(items, 'payment')).toMatchObject({ ok: false, severity: 'warning', fix: 'open_payments' });
    expect(get(buildGoLiveChecklist({ ...base, payments: { cod: false, online: 0, manual: 1 } } as any), 'payment').ok).toBe(true);
    expect(get(buildGoLiveChecklist({ ...base, payments: { cod: false, online: 1, manual: 0 } } as any), 'payment').ok).toBe(true);
  });
  it('flags pages / posts that did not come over, and ignores a source with none', () => {
    const items = buildGoLiveChecklist({ ...base, source: { pages: 42, posts: 13 }, imported: { pages: 0, posts: 0 } } as any);
    expect(get(items, 'pages')).toMatchObject({ ok: false, severity: 'warning' });
    expect(get(items, 'posts')).toMatchObject({ ok: false });
    const some = buildGoLiveChecklist({ ...base, source: { pages: 42, posts: 0 }, imported: { pages: 30, posts: 0 } } as any);
    expect(get(some, 'pages').ok).toBe(true);
    expect(get(some, 'posts')).toBeUndefined();
  });
  it('a made zone stays a note until the seller has looked at it', () => {
    const open = buildGoLiveChecklist({ ...base, defaultZone: { price: 220, basis: 'x', confirmed: false } } as any);
    expect(get(open, 'shipping_rate')).toMatchObject({ ok: false, severity: 'info', fix: 'open_shipping' });
    const done = buildGoLiveChecklist({ ...base, defaultZone: { price: 220, basis: 'x', confirmed: true } } as any);
    expect(get(done, 'shipping_rate')).toBeUndefined();
  });
  it('before the switch-over a stale sync is a note with the final-sync button; after it, an unreachable shop is a warning', () => {
    const stale = buildGoLiveChecklist({ ...base, sync: { ...base.sync, syncedUpTo: new Date(NOW - 3 * 3_600_000) } } as any);
    expect(get(stale, 'final_sync')).toMatchObject({ ok: false, severity: 'info', fix: 'final_sync' });
    const switched = buildGoLiveChecklist({ ...base, sync: { switchedOver: true, canSyncAfterSwitch: false, syncedUpTo: null, canCatchUp: true } } as any);
    expect(get(switched, 'sync_after_switch')).toMatchObject({ ok: false, severity: 'warning', fix: 'source_address' });
    const fine = buildGoLiveChecklist({ ...base, sync: { switchedOver: true, canSyncAfterSwitch: true, syncedUpTo: null, canCatchUp: true } } as any);
    expect(get(fine, 'sync_after_switch').ok).toBe(true);
  });
  it('leaves out what could not be counted instead of reporting it as a problem', () => {
    const items = buildGoLiveChecklist({ ...base, physicalProducts: null, shippingZones: null, payments: null, contactPhone: null } as any);
    expect(get(items, 'shipping')).toBeUndefined();
    expect(get(items, 'payment')).toBeUndefined();
    expect(get(items, 'phone')).toBeUndefined();
  });
});

describe('moveHealth (go-live list from the store)', () => {
  const repos = (o: { products?: number; zones?: number; online?: number; manual?: number; zone?: any }) => ({
    productModel: { countDocuments: jest.fn(async () => o.products ?? 5) },
    shippingZoneModel: { countDocuments: jest.fn(async () => o.zones ?? 0), findById: jest.fn(() => ({ select: () => ({ lean: async () => o.zone ?? null }) })) },
    storeIntegrationModel: { countDocuments: jest.fn(async () => o.online ?? 0) },
    manualPaymentMethodModel: { countDocuments: jest.fn(async () => o.manual ?? 0) },
  });
  const store = { codEnabled: true, contactPhone: '' };

  it('not ready: no zone', async () => {
    const h = await moveHealth(repos({ zones: 0 }), 's1', store, { syncedFrom: new Date(NOW) }, 'https://shop.pk', true, { now: NOW, canCatchUp: true });
    expect(h.readyToSell).toBe(false);
    expect(h.checkout).toEqual({ physicalProducts: 5, shippingZones: 0, ready: false });
  });
  it('ready with a zone and COD; the missing phone is only a note', async () => {
    const h = await moveHealth(repos({ zones: 1 }), 's1', store, { syncedFrom: new Date(NOW) }, 'https://shop.pk', true, { now: NOW, canCatchUp: true });
    expect(h.readyToSell).toBe(true);
    expect(h.checklist.find((c) => c.id === 'phone')).toMatchObject({ ok: false, severity: 'info' });
  });
  it('COD switched off and nothing else: not ready', async () => {
    const h = await moveHealth(repos({ zones: 1 }), 's1', { ...store, codEnabled: false }, { syncedFrom: new Date(NOW) }, 'https://shop.pk', true, { now: NOW });
    expect(h.readyToSell).toBe(false);
  });
  it('the made zone counts as confirmed only after the seller edited it', async () => {
    const created = new Date(NOW - 10 * 60_000);
    const untouched = { createdAt: created, updatedAt: created, shippingPrice: 220 };
    const edited = { createdAt: created, updatedAt: new Date(created.getTime() + 60_000), shippingPrice: 250 };
    const dz = { zoneId: 'z1', price: 220, basis: 'x' };
    const a = await moveHealth(repos({ zones: 1, zone: untouched }), 's1', store, {}, null, false, { now: NOW, defaultZone: dz });
    expect(a.checklist.find((c) => c.id === 'shipping_rate')).toBeDefined();
    const b = await moveHealth(repos({ zones: 1, zone: edited }), 's1', store, {}, null, false, { now: NOW, defaultZone: dz });
    expect(b.checklist.find((c) => c.id === 'shipping_rate')).toBeUndefined();
  });
  it('after the switch-over the sync is "auto" only with a reachable old shop', async () => {
    const sw = live(new Date(NOW - DAY).toISOString(), 'shop.pk');
    const withIp = await moveHealth(repos({ zones: 1 }), 's1', { ...store, ...sw }, { syncedFrom: new Date(NOW) }, 'https://shop.pk', true, { now: NOW, canSyncAfterSwitch: true });
    expect(withIp.sync).toMatchObject({ switchedOver: true, auto: true });
    const noIp = await moveHealth(repos({ zones: 1 }), 's1', { ...store, ...sw }, { syncedFrom: new Date(NOW) }, 'https://shop.pk', true, { now: NOW, canSyncAfterSwitch: false });
    expect(noIp.sync).toMatchObject({ switchedOver: true, auto: false });
    expect(noIp.readyToSell).toBe(false);
  });
  it('a failing count never throws', async () => {
    const broken: any = { productModel: { countDocuments: async () => { throw new Error('db'); } }, shippingZoneModel: { countDocuments: async () => 0 }, storeIntegrationModel: { countDocuments: async () => { throw new Error('db'); } }, manualPaymentMethodModel: { countDocuments: async () => 0 } };
    const h = await moveHealth(broken, 's1', store, {}, null, false, { now: NOW });
    expect(h.checkout).toBeUndefined();
    expect(h.checklist.find((c) => c.id === 'shipping')).toBeUndefined();
  });
});

describe('deriveDefaultZone', () => {
  const o = (shippingFee: number, subtotal: number) => ({ shippingFee, subtotal });
  it('takes the most common paid fee and the smallest free basket (Zam Zam-like orders)', () => {
    const orders = [
      ...Array.from({ length: 52 }, (_, i) => o(220, 100 + i * 40)),
      ...Array.from({ length: 44 }, (_, i) => o(350, 99 + i * 50)),
      ...Array.from({ length: 66 }, (_, i) => o(0, 3000 + i * 400)),
    ];
    expect(deriveDefaultZone(orders)).toMatchObject({ price: 220, freeAbove: 3000 });
  });
  it('a tie goes to the higher fee', () => {
    expect(deriveDefaultZone([o(200, 10), o(200, 20), o(200, 30), o(300, 10), o(300, 20), o(300, 30)]).price).toBe(300);
  });
  it('no usable history: free shipping, so checkout works, with the reason spelled out', () => {
    const r = deriveDefaultZone([]);
    expect(r).toMatchObject({ price: 0, freeAbove: null });
    expect(r.basis).toMatch(/free until you set a rate/);
    expect(deriveDefaultZone([o(220, 100), o(220, 100)]).price).toBe(0); // fewer than 3 paid orders is not a pattern
  });
  it('no "free above" from a handful of free orders, nor from a free-only history', () => {
    expect(deriveDefaultZone([...Array.from({ length: 5 }, () => o(220, 100)), o(0, 5000), o(0, 6000)]).freeAbove).toBeNull();
    expect(deriveDefaultZone(Array.from({ length: 10 }, (_, i) => o(0, 500 + i))).freeAbove).toBeNull();
  });
  it('ignores rows with no usable fee', () => {
    expect(deriveDefaultZone([{ shippingFee: null, subtotal: 10 }, { shippingFee: NaN as any, subtotal: 10 }]).price).toBe(0);
  });
});

describe('ensureDefaultShippingZone', () => {
  const deps = (o: { physical?: number; zones?: number; country?: string | null; orders?: any[] } = {}) => {
    const create = jest.fn(async () => 'zone-1');
    return { create, d: {
      physicalProducts: async () => o.physical ?? 3, zoneCount: async () => o.zones ?? 0, recentOrders: async () => o.orders ?? [],
      country: async () => (o.country === undefined ? 'PK' : o.country), create,
    } };
  };
  it('makes one zone for a store that ships and has none', async () => {
    const { d, create } = deps({ orders: [{ shippingFee: 200, subtotal: 100 }, { shippingFee: 200, subtotal: 150 }, { shippingFee: 200, subtotal: 90 }] });
    const made = await ensureDefaultShippingZone(d);
    expect(made).toMatchObject({ zoneId: 'zone-1', price: 200 });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ country: 'Pakistan', price: 200 }));
  });
  it('never touches a store that already has a zone, or sells nothing that ships', async () => {
    const a = deps({ zones: 1 }); expect(await ensureDefaultShippingZone(a.d)).toBeNull(); expect(a.create).not.toHaveBeenCalled();
    const b = deps({ physical: 0 }); expect(await ensureDefaultShippingZone(b.d)).toBeNull(); expect(b.create).not.toHaveBeenCalled();
  });
  it('makes nothing when the store country is unknown (no guessed country)', async () => {
    const a = deps({ country: null }); expect(await ensureDefaultShippingZone(a.d)).toBeNull(); expect(a.create).not.toHaveBeenCalled();
    const b = deps({ country: 'ZZ' }); expect(await ensureDefaultShippingZone(b.d)).toBeNull();
  });
});

describe('pinned server address', () => {
  it('a pinned lookup answers with the fixed address, in both forms Node asks for', () => {
    const lk = makePinnedLookup('203.0.113.10');
    const single = jest.fn(); lk('shop.pk', {}, single);
    expect(single).toHaveBeenCalledWith(null, '203.0.113.10', 4);
    const all = jest.fn(); lk('shop.pk', { all: true }, all);
    expect(all).toHaveBeenCalledWith(null, [{ address: '203.0.113.10', family: 4 }]);
  });
  it('refuses a private or invalid address before connecting anywhere', async () => {
    await expect(safeHttpsGet('https://shop.pk/', { connectIp: '10.0.0.5' })).rejects.toMatchObject({ kind: 'blocked' });
    await expect(safeHttpsGet('https://shop.pk/', { connectIp: '169.254.169.254' })).rejects.toMatchObject({ kind: 'blocked' });
    await expect(safeHttpsGet('https://shop.pk/', { connectIp: 'not-an-ip' })).rejects.toMatchObject({ kind: 'bad_url' });
  });
});
