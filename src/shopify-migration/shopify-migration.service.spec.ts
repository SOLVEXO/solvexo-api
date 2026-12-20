/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import { ShopifyMigrationService } from './shopify-migration.service';
import { ShopifyClient } from './shopify-client';

process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY = 'k'.repeat(64);

const storeId = new Types.ObjectId().toString();
const lean = (v: any) => ({ lean: async () => v, select: () => ({ lean: async () => v }) });

function setup(store: any = { _id: storeId, sellerId: 'seller1', status: 'active', baseCurrency: 'PKR' }) {
  let saved: any = null;
  const migrations: any = {
    exists: jest.fn(async () => null),
    findOne: jest.fn(() => lean(saved)),
    findOneAndUpdate: jest.fn((_f: any, u: any) => { saved = { ...(saved ?? {}), ...u.$setOnInsert, ...u.$set }; return lean(saved); }),
    updateOne: jest.fn(async (_f: any, u: any) => { saved = { ...saved, ...u.$set }; }),
    deleteOne: jest.fn(async () => { saved = null; }),
  };
  const db: any = { repositories: { storeModel: { findOne: jest.fn(() => lean(store)) } } };
  const queue: any = { add: jest.fn(async () => undefined) };
  const svc = new ShopifyMigrationService(migrations, {} as any, db, {} as any, queue);
  return { svc, migrations, queue, saved: () => saved };
}

const describeOk = { shop: { name: 'Pens & Co', currencyCode: 'PKR', primaryDomain: { host: 'pens.pk' }, plan: { displayName: 'Basic' } }, scopes: ['read_products', 'read_customers', 'read_orders', 'read_all_orders'], counts: { products: 10, customers: 5, orders: 40 } };

describe('Shopify move: connecting', () => {
  afterEach(() => jest.restoreAllMocks());

  it('checks the connection, stores the secret encrypted and never returns it', async () => {
    jest.spyOn(ShopifyClient.prototype, 'describe').mockResolvedValue(describeOk as any);
    const { svc, saved } = setup();
    const view: any = await svc.connect(storeId, { kind: 'seller', sellerId: 'seller1' }, { shopDomain: 'Pens-Co', clientId: 'cid', secret: 'very-secret' });
    expect(view).toEqual(expect.objectContaining({ connected: true, shopDomain: 'pens-co.myshopify.com', authKind: 'client', status: 'connected' }));
    expect(view.missingOptional.map((m: any) => m.scope)).toContain('read_discounts');
    expect(JSON.stringify(view)).not.toContain('very-secret');
    expect(saved().secretEnc).toBeTruthy();
    expect(saved().secretEnc).not.toContain('very-secret');
  });

  it('refuses another seller’s store, a non-Shopify address and a pasted non-token', async () => {
    const { svc } = setup();
    await expect(svc.connect(storeId, { kind: 'seller', sellerId: 'someone-else' }, { shopDomain: 'a', secret: 'x' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.connect(storeId, { kind: 'seller', sellerId: 'seller1' }, { shopDomain: 'evil.com', secret: 'x' })).rejects.toThrow(/myshopify/);
    await expect(svc.connect(storeId, { kind: 'seller', sellerId: 'seller1' }, { shopDomain: 'pens', secret: 'hello' })).rejects.toThrow(/shpat_/);
  });

  it('explains which access is missing', async () => {
    jest.spyOn(ShopifyClient.prototype, 'describe').mockResolvedValue({ ...describeOk, scopes: ['read_products'] } as any);
    const { svc } = setup();
    await expect(svc.connect(storeId, { kind: 'admin', adminId: 'adm' }, { shopDomain: 'pens', secret: 'shpat_abc' })).rejects.toThrow(/read_customers, read_orders/);
  });

  it('lets an admin act for the store, and starts the move in the background', async () => {
    jest.spyOn(ShopifyClient.prototype, 'describe').mockResolvedValue(describeOk as any);
    const { svc, queue, saved } = setup();
    await svc.connect(storeId, { kind: 'admin', adminId: 'adm', name: 'Sara' }, { shopDomain: 'pens', secret: 'shpat_abc' });
    await svc.start(storeId, { kind: 'admin', adminId: 'adm', name: 'Sara' });
    expect(queue.add).toHaveBeenCalledWith('move-shopify-store', { storeId, catchUp: false }, expect.anything());
    expect(saved()).toEqual(expect.objectContaining({ status: 'queued', startedBy: { kind: 'admin', id: 'adm', name: 'Sara' } }));
    expect(Object.keys(saved().steps)).toEqual(['products', 'collections', 'customers', 'orders', 'pages', 'blogs', 'redirects', 'discounts', 'giftCards', 'shipping']);
  });

  it('will not start without a connection, on an inactive store, or a catch-up before a full run', async () => {
    const a = setup();
    await expect(a.svc.start(storeId, { kind: 'seller', sellerId: 'seller1' })).rejects.toThrow(/Connect/);
    const b = setup({ _id: storeId, sellerId: 'seller1', status: 'pending' });
    await expect(b.svc.start(storeId, { kind: 'seller', sellerId: 'seller1' })).rejects.toBeInstanceOf(BadRequestException);
    jest.spyOn(ShopifyClient.prototype, 'describe').mockResolvedValue(describeOk as any);
    const c = setup();
    await c.svc.connect(storeId, { kind: 'seller', sellerId: 'seller1' }, { shopDomain: 'pens', secret: 'shpat_abc' });
    await expect(c.svc.start(storeId, { kind: 'seller', sellerId: 'seller1' }, { catchUp: true })).rejects.toThrow(/full move/);
  });
});
