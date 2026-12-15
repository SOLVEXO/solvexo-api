/* eslint-disable prettier/prettier */
import { Types } from 'mongoose';

jest.mock('./shopify-importer', () => {
  const step = () => jest.fn(async () => undefined);
  return {
    importProducts: step(), importCollections: step(), importCustomers: step(), importOrders: step(), importPages: step(),
    importBlogs: step(), importRedirects: step(), importDiscounts: step(), listGiftCards: step(),
  };
});
import * as importer from './shopify-importer';
import { ShopifyMigrationService } from './shopify-migration.service';

const storeId = new Types.ObjectId().toString();
const lean = (v: any) => ({ lean: async () => v, select: () => ({ lean: async () => v }) });
const ALL = ['read_products', 'read_customers', 'read_orders', 'read_all_orders', 'read_content', 'read_discounts', 'read_gift_cards'];

function setup(m: any) {
  const sets: any[] = [];
  const migrations: any = { findOne: () => lean(m), updateOne: jest.fn(async (_f: any, u: any) => { sets.push(u.$set); }) };
  const db: any = { repositories: { storeModel: { findOne: () => lean({ _id: storeId, sellerId: 's1', baseCurrency: 'PKR', status: 'active' }) } } };
  const svc = new ShopifyMigrationService(migrations, {} as any, db, {} as any);
  jest.spyOn(svc as any, 'clientFor').mockReturnValue({});
  jest.spyOn(svc, 'depsFor').mockReturnValue({ progress: jest.fn(async () => undefined) } as any);
  return { svc, sets };
}

describe('Shopify move: picking up after a restart', () => {
  beforeEach(() => jest.clearAllMocks());

  it('a fresh run does every step and sets the catch-up point to now', async () => {
    const { svc, sets } = setup({ storeId, status: 'queued', scopes: ALL, startedAt: new Date('2026-12-01T10:00:00Z'), steps: {} });
    await svc.run(storeId, false);
    const steps = Object.values(importer).filter((f) => typeof f === 'function');
    expect(steps).toHaveLength(9);
    for (const fn of steps) expect(fn).toHaveBeenCalledTimes(1);
    const done = sets.find((s) => s.status === 'done');
    expect(done.syncedFrom.getTime()).toBeGreaterThan(new Date('2026-12-02').getTime());
  });

  it('a run found still "running" (the worker stopped) skips finished steps and keeps the original start as the catch-up point', async () => {
    const startedAt = new Date('2026-12-01T10:00:00Z');
    const { svc, sets } = setup({
      storeId, status: 'running', scopes: ALL, startedAt,
      steps: { products: { status: 'done' }, collections: { status: 'done' }, customers: { status: 'running' }, orders: { status: 'pending' } },
    });
    await svc.run(storeId, false);
    expect(importer.importProducts).not.toHaveBeenCalled();
    expect(importer.importCollections).not.toHaveBeenCalled();
    expect(importer.importCustomers).toHaveBeenCalledTimes(1); // the step that was cut off runs again (safe: linked by Shopify id)
    expect(importer.importOrders).toHaveBeenCalledTimes(1);
    const progress = (svc.depsFor as jest.Mock).mock.results[0].value.progress as jest.Mock;
    expect(progress).toHaveBeenCalledWith('customers', { note: 'Picked up again after a restart.' });
    expect(sets.find((s) => s.status === 'done').syncedFrom).toEqual(startedAt);
  });
});

describe('Shopify move: Sales Ops list', () => {
  it('sums each move and flags one that has gone quiet', async () => {
    const quiet = new Date(Date.now() - 45 * 60_000), now = new Date();
    const rows = [
      { storeId: new Types.ObjectId(), shopDomain: 'a.myshopify.com', shopInfo: { name: 'A' }, status: 'running', updatedAt: quiet, steps: { products: { created: 10, updated: 2, failed: 1 }, orders: { created: 5, updated: 0, failed: 0 } }, problems: [{}], invites: { status: 'done', sent: 3, total: 3 } },
      { storeId: new Types.ObjectId(), shopDomain: 'b.myshopify.com', status: 'running', updatedAt: now, steps: {} },
    ];
    const migrations: any = { find: () => ({ sort: () => ({ limit: () => ({ lean: async () => rows }) }) }) };
    const db: any = { repositories: { storeModel: { find: () => ({ select: () => ({ lean: async () => [{ _id: rows[0].storeId, name: 'Paper Mill' }] }) }) } } };
    const list = await new ShopifyMigrationService(migrations, {} as any, db, {} as any).listAll();
    expect(list[0]).toMatchObject({ storeName: 'Paper Mill', shopName: 'A', brought: 17, notBrought: 1, problems: 1, stuck: true, invites: { status: 'done', sent: 3, total: 3 } });
    expect(list[1]).toMatchObject({ storeName: null, stuck: false, brought: 0 });
  });
});
