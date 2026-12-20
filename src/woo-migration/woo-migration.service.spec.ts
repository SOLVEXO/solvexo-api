/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Types } from 'mongoose';
import { WooClient, WooConnectError } from './woo-client';
import { WOO_CSV, WXR } from './woo-fixtures.testspec';

jest.mock('./woo-importer', () => {
  const step = () => jest.fn(async () => undefined);
  return {
    importWooProducts: step(), importWooCategories: step(), importWooCustomers: step(), importWooOrders: step(),
    importWooPages: step(), importWooPosts: step(), importWooRedirects: step(), importWooCoupons: step(),
  };
});
import * as importer from './woo-importer';
import { WooMigrationService, sourcesFor } from './woo-migration.service';
import { MoveInterruptedError, setMoveShutdown } from '../common/store-move/store-move.util';

process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY = 'k'.repeat(64);

const storeId = new Types.ObjectId().toString();
const lean = (v: any) => ({ lean: async () => v, select: () => ({ lean: async () => v }) });
const seller = { kind: 'seller' as const, sellerId: 'seller1' };
const admin = { kind: 'admin' as const, adminId: 'adm', name: 'Sara' };
const KEY = 'ck_0123456789abcdef0123456789abcdef01234567';
const SECRET = 'cs_0123456789abcdef0123456789abcdef01234567';

function setup(store: any = { _id: storeId, sellerId: 'seller1', status: 'active', baseCurrency: 'PKR' }, initial: any = null) {
  let saved: any = initial;
  const sets: any[] = [];
  const merge = (u: any) => {
    const next = { ...(saved ?? {}), ...(saved ? {} : u.$setOnInsert ?? {}) };
    for (const [k, v] of Object.entries(u.$set ?? {})) {
      if (k.includes('.')) { const [a, b] = k.split('.'); next[a] = { ...(next[a] ?? {}), [b]: v }; } else next[k] = v;
    }
    return next;
  };
  const migrations: any = {
    exists: jest.fn(async () => (saved && ['queued', 'running'].includes(saved.status) ? { _id: 1 } : null)),
    findOne: jest.fn(() => lean(saved)),
    findOneAndUpdate: jest.fn((_f: any, u: any) => { saved = merge(u); return lean(saved); }),
    updateOne: jest.fn(async (_f: any, u: any) => { sets.push(u.$set); if (u.$set) saved = merge(u); }),
    deleteOne: jest.fn(async () => { saved = null; }),
  };
  const records: any[] = [];
  const uploadRecords: any = {
    deleteMany: jest.fn(async (q: any) => { for (let i = records.length - 1; i >= 0; i--) if (!q.file || records[i].file === q.file) records.splice(i, 1); }),
    insertMany: jest.fn(async (rows: any[]) => { records.push(...rows); }),
  };
  const db: any = { repositories: { storeModel: { findOne: jest.fn(() => lean(store)) } } };
  const queue: any = { add: jest.fn(async () => undefined) };
  const svc = new WooMigrationService(migrations, {} as any, uploadRecords, db, {} as any, queue);
  return { svc, migrations, queue, records, sets, saved: () => saved };
}

const describeOk = { name: 'Pens & Co', currency: 'PKR', wcVersion: '9.4.1', wpVersion: '6.7', weightUnit: 'kg', dimensionUnit: 'cm', counts: { products: 10, customers: 5, orders: 40, coupons: 2, pages: 3, posts: 4 } };
const file = (name: string, text: string) => ({ originalname: name, buffer: Buffer.from(text), size: text.length });

describe('WooCommerce move: connecting with REST API keys', () => {
  afterEach(() => jest.restoreAllMocks());

  it('checks the keys, stores them encrypted and never returns them', async () => {
    jest.spyOn(WooClient.prototype, 'describe').mockResolvedValue(describeOk);
    const { svc, saved } = setup();
    const view: any = await svc.connect(storeId, seller, { siteUrl: 'Shop.Example.com/', consumerKey: KEY, consumerSecret: SECRET });
    expect(view).toMatchObject({
      connected: true, siteUrl: 'https://shop.example.com', status: 'connected', storeCurrency: 'PKR',
      api: { siteUrl: 'https://shop.example.com', keyHint: 'ck_…4567', authMode: 'header', routeMode: 'pretty', site: describeOk },
      uploads: { productsCsv: null, wordpressXml: null },
      sources: { products: 'api', customers: 'api', orders: 'api', pages: 'api', discounts: 'api', redirects: 'links' },
    });
    expect(view.uploadCannotBring.map((x: any) => x.step)).toEqual(['customers', 'orders', 'discounts', 'shipping', 'redirects']);
    const json = JSON.stringify(view);
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain(KEY);
    expect(saved().secretEnc).toBeTruthy();
    expect(saved().secretEnc).not.toContain(SECRET.slice(3));
    expect(saved().keyEnc).not.toContain(KEY.slice(3));
  });

  it('refuses another seller’s store, plain http, and keys that are not WooCommerce keys', async () => {
    const { svc } = setup();
    await expect(svc.connect(storeId, { kind: 'seller', sellerId: 'someone-else' }, { siteUrl: 'shop.example.com', consumerKey: KEY, consumerSecret: SECRET })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.connect(storeId, seller, { siteUrl: 'http://shop.example.com', consumerKey: KEY, consumerSecret: SECRET })).rejects.toThrow(/https/);
    await expect(svc.connect(storeId, seller, { siteUrl: 'shop.example.com', consumerKey: 'hello', consumerSecret: SECRET })).rejects.toThrow(/ck_/);
    await expect(svc.connect(storeId, seller, { siteUrl: 'shop.example.com', consumerKey: SECRET, consumerSecret: KEY })).rejects.toThrow(/swapped/);
  });

  it('passes on the site’s problem in plain words', async () => {
    jest.spyOn(WooClient.prototype, 'describe').mockRejectedValue(new WooConnectError('WooCommerce did not accept these keys. Check the Consumer key and Consumer secret, and that the key has not been revoked.'));
    const { svc } = setup();
    await expect(svc.connect(storeId, admin, { siteUrl: 'shop.example.com', consumerKey: KEY, consumerSecret: SECRET })).rejects.toThrow(/did not accept these keys/);
  });

  it('says in words when accepted keys cannot be saved, instead of a bare server error', async () => {
    jest.spyOn(WooClient.prototype, 'describe').mockResolvedValue(describeOk);
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const keyEnv = process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY;
    delete process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY;
    try {
      const { svc, saved } = setup();
      const noKey = svc.connect(storeId, seller, { siteUrl: 'shop.example.com', consumerKey: KEY, consumerSecret: SECRET });
      await expect(noKey).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(noKey).rejects.toThrow(/encryption key/);
      expect(saved()).toBeNull();
    } finally {
      process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY = keyEnv;
    }
    const { svc, migrations } = setup();
    migrations.findOneAndUpdate = jest.fn(() => ({ lean: () => Promise.reject(new Error('db down')) }));
    await expect(svc.connect(storeId, seller, { siteUrl: 'shop.example.com', consumerKey: KEY, consumerSecret: SECRET })).rejects.toThrow(/could not be saved/);
    expect(logged.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/db down/);
  });
});

describe('WooCommerce move: uploading export files', () => {
  it('reads the product CSV and the WordPress export, keeps their records, and explains what files cannot bring', async () => {
    const { svc, records } = setup();
    const v1: any = await svc.upload(storeId, seller, file('wc-product-export.csv', WOO_CSV), 'products_csv');
    expect(v1).toMatchObject({ connected: true, api: null, uploads: { productsCsv: { fileName: 'wc-product-export.csv', counts: { products: 3, variations: 2, categories: 4 } } } });
    expect(v1.sources).toEqual({ products: 'upload', collections: 'upload', customers: null, orders: null, pages: null, blogs: null, redirects: 'links', discounts: null, shipping: null });
    expect(records.filter((r) => r.kind === 'product')).toHaveLength(3);
    const v2: any = await svc.upload(storeId, seller, file('site.WordPress.2026-01-01.xml', WXR), 'wordpress_xml');
    expect(v2.uploads.wordpressXml).toMatchObject({ counts: { pages: 1, posts: 1, categories: 1 } });
    expect(v2.sources).toMatchObject({ pages: 'upload', blogs: 'upload' });
    // A new product file replaces the last one; the WordPress export stays.
    await svc.upload(storeId, seller, file('again.csv', WOO_CSV), 'products_csv');
    expect(records.filter((r) => r.kind === 'product')).toHaveLength(3);
    expect(records.filter((r) => r.kind === 'page')).toHaveLength(1);
  });

  it('refuses the wrong file, the wrong kind, and another seller', async () => {
    const { svc } = setup();
    await expect(svc.upload(storeId, seller, file('x.xml', WXR), 'products_csv')).rejects.toThrow(/\.csv/);
    await expect(svc.upload(storeId, seller, file('x.csv', 'Handle,Title\na,b'), 'products_csv')).rejects.toThrow(/not a WooCommerce product export/);
    await expect(svc.upload(storeId, seller, file('x.csv', WOO_CSV), 'customers_csv')).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.upload(storeId, seller, undefined, 'products_csv')).rejects.toThrow(/Choose a file/);
    await expect(svc.upload(storeId, { kind: 'seller', sellerId: 'x' }, file('x.csv', WOO_CSV), 'products_csv')).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('WooCommerce move: starting and running', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => jest.restoreAllMocks());

  it('an admin can start it for the store; it runs in the background with every step pending', async () => {
    jest.spyOn(WooClient.prototype, 'describe').mockResolvedValue(describeOk);
    const { svc, queue, saved } = setup();
    await svc.connect(storeId, admin, { siteUrl: 'shop.example.com', consumerKey: KEY, consumerSecret: SECRET });
    await svc.start(storeId, admin);
    expect(queue.add).toHaveBeenCalledWith('move-woo-store', { storeId, catchUp: false }, expect.anything());
    expect(saved()).toMatchObject({ status: 'queued', startedBy: { kind: 'admin', id: 'adm', name: 'Sara' } });
    expect(Object.keys(saved().steps)).toEqual(['products', 'collections', 'customers', 'orders', 'pages', 'blogs', 'redirects', 'discounts', 'shipping']);
  });

  it('a move the worker never took can be started again; a fresh one cannot', async () => {
    const connected = { storeId, siteUrl: 'https://shop.example.com', keyEnc: 'x', secretEnc: 'y', uploads: {}, steps: {} };
    const fresh = setup(undefined, { ...connected, status: 'queued', updatedAt: new Date() });
    await expect(fresh.svc.start(storeId, seller)).rejects.toThrow(/already running/);
    expect((await fresh.svc.get(storeId, seller) as any).stuck).toBe(false);
    const neverTaken = setup(undefined, { ...connected, status: 'queued', updatedAt: new Date(Date.now() - 6 * 60_000) });
    expect((await neverTaken.svc.get(storeId, seller) as any).stuck).toBe(true);
    await neverTaken.svc.start(storeId, seller);
    expect(neverTaken.queue.add).toHaveBeenCalledTimes(1);
    const quiet = setup(undefined, { ...connected, status: 'running', updatedAt: new Date(Date.now() - 10 * 60_000) });
    await expect(quiet.svc.start(storeId, seller)).rejects.toThrow(/already running/); // running and quiet for under 20 minutes: still working
  });

  it('a run that fails is recorded on the move, not left waiting', async () => {
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { svc, saved } = setup(undefined, { storeId, siteUrl: 'https://shop.example.com', keyEnc: 'not-encrypted', secretEnc: 'nope', uploads: {}, steps: {}, status: 'queued' });
    await svc.run(storeId, false);
    expect(saved()).toMatchObject({ status: 'failed' });
    expect(saved().error).toMatch(/^The move could not finish: /);
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it('a job that dies outside the run is recorded with its reason once BullMQ gives it up, never while it will retry', async () => {
    const running = { storeId, status: 'running', jobId: 'woo-1', steps: {} };
    const retry = setup(undefined, { ...running });
    await retry.svc.jobFailed(storeId, 'woo-1', 'killed', true);
    expect(retry.saved()).toMatchObject({ status: 'running' });
    const final = setup(undefined, { ...running });
    await final.svc.jobFailed(storeId, 'woo-1', 'job stalled more than allowable limit', false);
    expect(final.saved()).toMatchObject({ status: 'failed' });
    expect(final.saved().error).toMatch(/^The background work stopped: job stalled more than allowable limit\. Start the move again/);
    expect(final.migrations.updateOne).toHaveBeenCalledWith({ storeId, jobId: { $in: ['woo-1', null] }, status: { $in: ['queued', 'running'] } }, expect.anything());
  });

  it('a run a deploy interrupts leaves the move running with its step marked, and the job goes back to the queue', async () => {
    const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const m = { storeId, status: 'queued', uploads: { products_csv: { counts: {} } }, steps: {}, startedAt: new Date(), jobId: 'woo-1' };
    const { svc, saved } = setup(undefined, m);
    const progress = jest.fn(async () => undefined);
    async function* records() { yield { id: 1 }; yield { id: 2 }; }
    jest.spyOn(svc, 'depsFor').mockReturnValue({ progress, fetch: records } as any);
    let handled = 0;
    (importer.importWooProducts as jest.Mock).mockImplementationOnce(async (deps: any) => {
      for await (const _ of deps.fetch('products', null)) { handled++; setMoveShutdown(true); }
    });
    try {
      await expect(svc.run(storeId, false, 'woo-1')).rejects.toBeInstanceOf(MoveInterruptedError);
    } finally {
      setMoveShutdown(false);
      warned.mockRestore();
    }
    expect(handled).toBe(1);
    expect(saved()).toMatchObject({ status: 'running', jobId: 'woo-1' });
    expect(saved().error ?? null).toBeNull();
    expect(importer.importWooCategories).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalledWith('products', expect.objectContaining({ status: 'failed' }));
  });

  it('a record whose store id was saved as text: the run writes its status, steps and heartbeat through the record\'s own id', async () => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const _id = new Types.ObjectId();
    const { svc, migrations, saved } = setup(undefined, { _id, storeId, siteUrl: 'https://shop.example.com', uploads: { products_csv: { fileName: 'p.csv' } }, steps: {}, status: 'queued', jobId: 'j1' });
    // By ObjectId nothing matches (the stored value is text); the text lookup finds it.
    migrations.findOne.mockImplementation((f: any) => lean(f?.$expr ? saved() : null));
    (importer.importWooProducts as jest.Mock).mockImplementationOnce(async () => { await jest.advanceTimersByTimeAsync(61_000); });
    try {
      await svc.run(storeId, false, 'j1');
    } finally { jest.useRealTimers(); }
    const filters = migrations.updateOne.mock.calls.map((c: any[]) => c[0]);
    expect(migrations.updateOne).toHaveBeenCalledWith({ _id }, { $set: { storeId: new Types.ObjectId(storeId) } }); // repaired on read
    expect(filters.filter((f: any) => f._id === _id && !f.jobId).length).toBeGreaterThan(2); // status + steps by _id
    expect(filters).toContainEqual({ _id, jobId: { $in: ['j1', null] } }); // heartbeat, done
    expect(filters.some((f: any) => f.storeId && !f._id)).toBe(false); // never by the miscast store id alone
    expect(saved()).toMatchObject({ status: 'done', steps: expect.objectContaining({ products: 'done' }) }); // the mock flattens steps.<step>.status
  });

  it('a job run again after its run already finished leaves the result alone', async () => {
    const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { svc, saved } = setup(undefined, { storeId, status: 'done', jobId: 'woo-1', uploads: { products_csv: { counts: {} } }, steps: {}, finishedAt: new Date() });
    await svc.run(storeId, false, 'woo-1');
    expect(saved()).toMatchObject({ status: 'done' });
    expect(importer.importWooProducts).not.toHaveBeenCalled();
    expect(warned.mock.calls.some(([m]) => /already finished \(done\)/.test(String(m)))).toBe(true);
    warned.mockRestore();
  });

  it('an older job stops when a newer start replaced it, and leaves the move alone', async () => {
    const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { svc, saved } = setup(undefined, { storeId, siteUrl: 'https://shop.example.com', keyEnc: 'x', secretEnc: 'y', uploads: {}, steps: {}, status: 'queued', jobId: 'woo-new' });
    await svc.run(storeId, false, 'woo-old');
    expect(saved()).toMatchObject({ status: 'queued', jobId: 'woo-new' });
    expect(warned.mock.calls.some(([m]) => /woo-old stopped .* replaced it/.test(String(m)))).toBe(true);
    warned.mockRestore();
  });

  it('a run a newer start replaces mid-step stops at its next record and leaves the move alone', async () => {
    const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const m = { storeId, status: 'queued', uploads: { products_csv: { counts: {} } }, steps: {}, startedAt: new Date(), jobId: 'woo-old' };
    const { svc, saved, migrations } = setup(undefined, m);
    // Like Mongo: a write filtered to a run that is no longer the move's current one matches nothing.
    const write = migrations.updateOne;
    migrations.updateOne = jest.fn(async (f: any, u: any) => {
      if (f?.jobId?.$in && !f.jobId.$in.includes(saved().jobId)) return { matchedCount: 0 };
      await write(f, u);
      return { matchedCount: 1 };
    });
    const progress = jest.fn(async () => undefined);
    async function* records() { yield { id: 1 }; yield { id: 2 }; }
    jest.spyOn(svc, 'depsFor').mockReturnValue({ progress, fetch: records } as any);
    let handled = 0;
    (importer.importWooProducts as jest.Mock).mockImplementationOnce(async (deps: any) => {
      for await (const _ of deps.fetch('products', null)) {
        handled++;
        await migrations.updateOne({ storeId }, { $set: { jobId: 'woo-new', status: 'queued' } });
        await jest.advanceTimersByTimeAsync(61_000);
      }
    });
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      await svc.run(storeId, false, 'woo-old');
    } finally {
      jest.useRealTimers();
    }
    expect(handled).toBe(1);
    expect(importer.importWooCategories).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalledWith('products', expect.objectContaining({ status: expect.stringMatching(/failed|done/) }));
    expect(saved()).toMatchObject({ status: 'queued', jobId: 'woo-new' });
    expect(warned.mock.calls.some(([x]) => /woo-old stopped .* replaced it/.test(String(x)))).toBe(true);
    warned.mockRestore();
  });

  it('start records the queued job as the move\'s current run', async () => {
    const { svc, saved, queue } = setup(undefined, { storeId, siteUrl: 'https://shop.example.com', keyEnc: 'x', secretEnc: 'y', uploads: {}, steps: {} });
    await svc.start(storeId, seller);
    const jobId = queue.add.mock.calls[0][2].jobId;
    expect(jobId).toMatch(/^woo-/);
    expect(saved().jobId).toBe(jobId);
  });

  it('a catch-up brings only orders and customers, and keeps the problems the seller has not read', async () => {
    const { svc, saved, queue } = setup(undefined, { storeId, siteUrl: 'https://shop.example.com', keyEnc: 'x', secretEnc: 'y', uploads: {}, steps: {}, syncedFrom: new Date('2026-12-12'), problems: [{ step: 'products', ref: 'A', message: 'm' }] });
    await svc.start(storeId, seller, { catchUp: true });
    expect(queue.add.mock.calls[0][1]).toEqual({ storeId, catchUp: true, ordersOnly: true });
    expect(saved().problems).toHaveLength(1);
  });

  it('will not start with nothing to bring, on an inactive store, or a catch-up without keys or a full run', async () => {
    await expect(setup().svc.start(storeId, seller)).rejects.toThrow(/Connect/);
    await expect(setup({ _id: storeId, sellerId: 'seller1', status: 'pending' }).svc.start(storeId, seller)).rejects.toBeInstanceOf(BadRequestException);
    const filesOnly = setup();
    await filesOnly.svc.upload(storeId, seller, file('p.csv', WOO_CSV), 'products_csv');
    await expect(filesOnly.svc.start(storeId, seller, { catchUp: true })).rejects.toThrow(/needs the REST API keys/);
    jest.spyOn(WooClient.prototype, 'describe').mockResolvedValue(describeOk);
    const keys = setup();
    await keys.svc.connect(storeId, seller, { siteUrl: 'shop.example.com', consumerKey: KEY, consumerSecret: SECRET });
    await expect(keys.svc.start(storeId, seller, { catchUp: true })).rejects.toThrow(/full move/);
  });

  it('a files-only run brings what the files hold and explains the rest; it sets no catch-up point', async () => {
    const m = { storeId, status: 'queued', uploads: { products_csv: { counts: {} } }, steps: {}, startedAt: new Date() };
    const { svc, sets } = setup(undefined, m);
    const progress = jest.fn(async () => undefined);
    jest.spyOn(svc, 'depsFor').mockReturnValue({ progress } as any);
    await svc.run(storeId, false);
    expect(importer.importWooProducts).toHaveBeenCalledTimes(1);
    expect(importer.importWooCategories).toHaveBeenCalledTimes(1);
    expect(importer.importWooRedirects).toHaveBeenCalledTimes(1);
    expect(importer.importWooCustomers).not.toHaveBeenCalled();
    expect(importer.importWooOrders).not.toHaveBeenCalled();
    expect(progress).toHaveBeenCalledWith('orders', { status: 'skipped', note: expect.stringMatching(/Only with the REST API keys/) });
    expect(progress).toHaveBeenCalledWith('products', { status: 'running', note: 'From the uploaded file.' });
    const done = sets.find((s) => s?.status === 'done');
    expect(done.syncedFrom).toBeUndefined();
  });

  it('picks up after a restart: finished steps are skipped and the catch-up point stays the original start', async () => {
    const startedAt = new Date('2026-12-01T10:00:00Z');
    const m = { storeId, status: 'running', keyEnc: 'x', secretEnc: 'y', siteUrl: 'https://shop.example.com', startedAt, steps: { products: { status: 'done' }, collections: { status: 'done' }, customers: { status: 'running' } } };
    const { svc, sets } = setup(undefined, m);
    jest.spyOn(svc as any, 'clientFor').mockReturnValue({});
    const progress = jest.fn(async () => undefined);
    jest.spyOn(svc, 'depsFor').mockReturnValue({ progress } as any);
    await svc.run(storeId, false);
    expect(importer.importWooProducts).not.toHaveBeenCalled();
    expect(importer.importWooCustomers).toHaveBeenCalledTimes(1);
    expect(importer.importWooCoupons).toHaveBeenCalledTimes(1);
    expect(progress).toHaveBeenCalledWith('customers', { note: 'Picked up again after a restart.' });
    expect(sets.find((s) => s?.status === 'done').syncedFrom).toEqual(startedAt);
  });

  it('uses an uploaded WordPress export for pages and posts even with keys (it also has drafts)', () => {
    expect(sourcesFor({ keyEnc: 'x', uploads: { wordpress_xml: {} } })).toMatchObject({ products: 'api', pages: 'upload', blogs: 'upload', orders: 'api' });
    expect(sourcesFor(null)).toMatchObject({ products: null, orders: null, redirects: 'links' });
  });
});

describe('WooCommerce move: Sales Ops list and report', () => {
  it('sums each move and flags one that has gone quiet', async () => {
    const quiet = new Date(Date.now() - 45 * 60_000);
    const rows = [
      { storeId: new Types.ObjectId(), siteUrl: 'https://a.example', siteInfo: { name: 'A' }, keyEnc: 'x', uploads: { wordpress_xml: {} }, status: 'running', updatedAt: quiet, steps: { products: { created: 10, updated: 2, failed: 1 } }, problems: [{}], startedBy: { kind: 'admin', id: 'adm', name: 'Sara' } },
      { storeId: new Types.ObjectId(), siteUrl: null, uploads: { products_csv: {} }, status: 'done', updatedAt: quiet, steps: {} },
    ];
    const migrations: any = { find: () => ({ sort: () => ({ limit: () => ({ lean: async () => rows }) }) }) };
    const db: any = { repositories: { storeModel: { find: () => ({ select: () => ({ lean: async () => [{ _id: rows[0].storeId, name: 'Paper Mill' }] }) }) } } };
    const list = await new WooMigrationService(migrations, {} as any, {} as any, db, {} as any).listAll();
    expect(list[0]).toMatchObject({ storeName: 'Paper Mill', siteUrl: 'https://a.example', siteName: 'A', via: { api: true, uploads: ['wordpress_xml'] }, brought: 12, notBrought: 1, problems: 1, stuck: true, startedBy: { kind: 'admin', name: 'Sara' } });
    expect(list[1]).toMatchObject({ storeName: null, via: { api: false, uploads: ['products_csv'] }, stuck: false });
  });

  it('puts WooCommerce’s counts and sales next to what came over', async () => {
    const counts: Record<string, number> = { product: 118, customer: 40, collection: 5, page: 3, blogPost: 7, coupon: 2 };
    const links: any = { countDocuments: jest.fn(async (q: any) => counts[q.kind] ?? 0), find: () => lean([{ handle: '/product/a/' }, { handle: '/about' }]) };
    const migrations: any = { findOne: () => lean({ storeId, siteUrl: 'https://shop.example.com', keyEnc: 'x', siteInfo: { counts: { products: 120, customers: 40, orders: 901, coupons: 3, pages: 3, posts: 7 } }, wooTotals: { orders: 900, sales: { PKR: 1250.5 } }, problems: [{}, {}] }) };
    const repos: any = {
      storeModel: { findOne: () => lean({ _id: storeId, sellerId: 's1', status: 'active' }) },
      seoRedirectModel: { countDocuments: jest.fn(async () => 2) },
      orderModel: { aggregate: jest.fn(async () => [{ _id: 'PKR', orders: 900, sales: 1250.5 }]) },
    };
    const svc = new WooMigrationService(migrations, links, {} as any, { repositories: repos } as any, {} as any);
    jest.spyOn(svc as any, 'clientFor').mockReturnValue({ describe: async () => { throw new Error('offline'); } }); // falls back to the counts from connecting
    const r: any = await svc.report(storeId, { kind: 'seller', sellerId: 's1' });
    expect(r.rows.find((x: any) => x.id === 'products')).toMatchObject({ woocommerce: 120, solvexo: 118 });
    expect(r.rows.find((x: any) => x.id === 'orders')).toMatchObject({ woocommerce: 900, solvexo: 900 });
    expect(r.rows.find((x: any) => x.id === 'discounts')).toMatchObject({ woocommerce: 3, solvexo: 2 });
    expect(r.rows.find((x: any) => x.id === 'redirects')).toMatchObject({ solvexo: 2 });
    expect(r.sales).toEqual({ woocommerce: { PKR: 1250.5 }, solvexo: { PKR: 1250.5 } });
    expect(r).toMatchObject({ problems: 2, notAvailable: [] });
    expect(repos.seoRedirectModel.countDocuments.mock.calls[0][0]).toEqual({ storeId, isDelete: false, sourceKey: { $in: ['/product/a', '/about'] } });
    expect(repos.orderModel.aggregate.mock.calls[0][0][0].$match).toEqual({ 'sellerOrders.storeId': storeId, 'importedFrom.source': 'woocommerce' });
  });
});
