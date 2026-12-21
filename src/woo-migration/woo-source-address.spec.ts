/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import { WooClient, WooConnectError } from './woo-client';

jest.mock('dns/promises', () => ({ lookup: jest.fn() }));
jest.mock('./woo-importer', () => {
  const step = () => jest.fn(async () => undefined);
  return {
    importWooProducts: step(), importWooCategories: step(), importWooCustomers: step(), importWooOrders: step(),
    importWooPages: step(), importWooPosts: step(), importWooRedirects: step(), importWooCoupons: step(), importWooShipping: step(),
  };
});
import { lookup } from 'dns/promises';
import { WooMigrationService, resolveSourceIps } from './woo-migration.service';

process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY = 'k'.repeat(64);

const storeId = new Types.ObjectId().toString();
const DAY = 24 * 3_600_000;
const lean = (v: any) => ({ lean: async () => v, select: () => ({ lean: async () => v }) });
const seller = { kind: 'seller' as const, sellerId: 'seller1' };
const KEY = 'ck_0123456789abcdef0123456789abcdef01234567';
const SECRET = 'cs_0123456789abcdef0123456789abcdef01234567';
const describeOk = { name: 'Shop', currency: 'PKR', wcVersion: '9', wpVersion: '6', weightUnit: 'kg', dimensionUnit: 'cm', counts: { products: 1 } };

const dnsAnswer = (...addresses: string[]) => (lookup as unknown as jest.Mock).mockResolvedValue(addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));

function setup(opts: { store?: any; moves?: any[]; initial?: any } = {}) {
  let saved: any = opts.initial ?? null;
  const merge = (u: any) => {
    const next = { ...(saved ?? {}), ...(saved ? {} : u.$setOnInsert ?? {}) };
    for (const [k, v] of Object.entries(u.$set ?? {})) next[k] = v;
    return next;
  };
  const migrations: any = {
    exists: jest.fn(async () => null),
    findOne: jest.fn(() => lean(saved)),
    find: jest.fn(() => ({ select: () => ({ limit: () => ({ lean: async () => opts.moves ?? [] }) }) })),
    findOneAndUpdate: jest.fn((_f: any, u: any) => { saved = merge(u); return lean(saved); }),
    updateOne: jest.fn(async (_f: any, u: any) => { if (u.$set) saved = merge(u); }),
    deleteOne: jest.fn(async () => { saved = null; }),
  };
  const store = opts.store ?? { _id: storeId, sellerId: 'seller1', status: 'active', baseCurrency: 'PKR', customDomains: [] };
  const db: any = { repositories: { storeModel: { findOne: jest.fn(() => lean(store)) } } };
  const queue: any = { add: jest.fn(async () => undefined) };
  const svc = new WooMigrationService(migrations, {} as any, {} as any, db, {} as any, queue);
  return { svc, migrations, queue, saved: () => saved };
}

describe('resolveSourceIps', () => {
  afterEach(() => jest.clearAllMocks());
  it('keeps only public addresses, once each, at most four', async () => {
    dnsAnswer('203.0.113.10', '203.0.113.10', '10.0.0.4', '127.0.0.1', '198.51.100.7', '198.51.100.8', '198.51.100.9', '192.0.2.1');
    expect(await resolveSourceIps('https://shop.pk')).toEqual(['203.0.113.10', '198.51.100.7', '198.51.100.8', '198.51.100.9']);
  });
  it('is empty when the name cannot be resolved', async () => {
    (lookup as unknown as jest.Mock).mockRejectedValue(new Error('ENOTFOUND'));
    expect(await resolveSourceIps('https://shop.pk')).toEqual([]);
  });
});

describe('connecting remembers the old shop’s server address', () => {
  afterEach(() => { jest.restoreAllMocks(); jest.clearAllMocks(); });
  it('saves what the shop’s name points to once the keys worked', async () => {
    jest.spyOn(WooClient.prototype, 'describe').mockResolvedValue(describeOk);
    dnsAnswer('203.0.113.10');
    const { svc, saved } = setup();
    await svc.connect(storeId, seller, { siteUrl: 'shop.example.com', consumerKey: KEY, consumerSecret: SECRET });
    expect(saved()).toMatchObject({ sourceIps: ['203.0.113.10'], sourceIpFrom: 'dns' });
  });
  it('saves nothing when the keys did not work (the name may not be the shop at all)', async () => {
    jest.spyOn(WooClient.prototype, 'describe').mockRejectedValue(new WooConnectError('WooCommerce did not accept these keys.'));
    dnsAnswer('203.0.113.10');
    const { svc, saved } = setup();
    await expect(svc.connect(storeId, seller, { siteUrl: 'shop.example.com', consumerKey: KEY, consumerSecret: SECRET })).rejects.toBeInstanceOf(BadRequestException);
    expect(saved()).toBeNull();
  });
});

describe('automatic sync after the shop’s address moved to Solvexo', () => {
  const move = (o: any = {}) => ({ storeId, siteUrl: 'https://shop.example.com', sourceIps: ['203.0.113.10'], ...o });
  const switched = (daysAgo: number) => ({ _id: storeId, customDomains: [{ domain: 'shop.example.com', status: 'verified', verifiedAt: new Date(Date.now() - daysAgo * DAY) }] });
  const run = async (m: any, store: any) => {
    const { svc, queue } = setup({ moves: [m], store, initial: { _id: 'm1', storeId, siteUrl: m.siteUrl, keyEnc: 'k', syncedFrom: new Date(), status: 'done' } });
    jest.spyOn(svc as any, 'start').mockResolvedValue(undefined);
    const r = await svc.autoSyncDue();
    return { r, start: (svc as any).start as jest.Mock, queue };
  };
  afterEach(() => jest.restoreAllMocks());

  it('keeps going for the first week when the old server address is saved', async () => {
    const { r, start } = await run(move(), switched(2));
    expect(r.queued).toBe(1);
    expect(start).toHaveBeenCalledWith(storeId, expect.objectContaining({ kind: 'admin' }), { catchUp: true, ordersOnly: true });
  });
  it('stops after a week', async () => {
    const { r, start } = await run(move(), switched(9));
    expect(r.queued).toBe(0);
    expect(start).not.toHaveBeenCalled();
  });
  it('stops at once with no saved address (the old shop cannot be reached by its name any more)', async () => {
    const { r } = await run(move({ sourceIps: [] }), switched(1));
    expect(r.queued).toBe(0);
  });
  it('is always on before the switch-over', async () => {
    const { r } = await run(move({ sourceIps: [] }), { _id: storeId, customDomains: [] });
    expect(r.queued).toBe(1);
  });
});

describe('entering the server address by hand', () => {
  afterEach(() => jest.restoreAllMocks());
  const connected = { _id: 'm1', storeId, siteUrl: 'https://shop.example.com', keyEnc: 'x', secretEnc: 'y', status: 'done', sourceIps: [] };

  it('saves it only after the shop answers there, and talks to that address, not the name', async () => {
    const seen: (string | null | undefined)[] = [];
    jest.spyOn(WooClient.prototype, 'describe').mockImplementation(async function (this: any) { seen.push(this.opts?.connectIp); return describeOk; });
    const { svc, saved } = setup({ initial: connected });
    jest.spyOn(svc as any, 'clientFor').mockImplementation((_m: any, _s: any, ip: any) => new WooClient('https://shop.example.com', { consumerKey: KEY, consumerSecret: SECRET }, { connectIp: ip }));
    await svc.setSourceAddress(storeId, seller, { ip: '203.0.113.10' });
    expect(seen).toEqual(['203.0.113.10']);
    expect(saved()).toMatchObject({ sourceIps: ['203.0.113.10'], sourceIpFrom: 'manual' });
  });
  it('refuses text that is not an address, and private addresses', async () => {
    const { svc } = setup({ initial: connected });
    await expect(svc.setSourceAddress(storeId, seller, { ip: 'my-hosting' })).rejects.toThrow(/numbers/);
    await expect(svc.setSourceAddress(storeId, seller, { ip: '192.168.1.5' })).rejects.toThrow(/public/);
    await expect(svc.setSourceAddress(storeId, seller, { ip: '' })).rejects.toThrow(/numbers/);
  });
  it('saves nothing when the shop does not answer there', async () => {
    jest.spyOn(WooClient.prototype, 'describe').mockRejectedValue(new WooConnectError('We could not reach your site.'));
    const { svc, saved } = setup({ initial: connected });
    await expect(svc.setSourceAddress(storeId, seller, { ip: '203.0.113.10' })).rejects.toThrow(/did not answer at that address/);
    expect(saved().sourceIps).toEqual([]);
  });
  it('needs the REST API keys first, and not another seller’s store', async () => {
    const noKeys = setup({ initial: { ...connected, keyEnc: null } });
    await expect(noKeys.svc.setSourceAddress(storeId, seller, { ip: '203.0.113.10' })).rejects.toThrow(/Connect with WooCommerce/);
    const other = setup({ initial: connected });
    await expect(other.svc.setSourceAddress(storeId, { kind: 'seller', sellerId: 'someone-else' }, { ip: '203.0.113.10' })).rejects.toThrow(/Not your store/);
  });
});
