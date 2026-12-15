/* eslint-disable prettier/prettier */
import { Types } from 'mongoose';
import { inviteEmail, redirectPairs, shopifyPath, solvexoPath, tallyOrder } from './shopify-switchover';
import { ShopifyMigrationService } from './shopify-migration.service';

process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY = 'k'.repeat(64);

describe('Shopify move: old links', () => {
  it('maps Shopify URLs to the new store’s', () => {
    expect(shopifyPath('product', 'blue-pen')).toBe('/products/blue-pen');
    expect(shopifyPath('blogPost', 'news/spring-sale')).toBe('/blogs/news/spring-sale');
    expect(shopifyPath('blogPost', 'no-blog')).toBeNull();
    expect(solvexoPath('page', 'about-us')).toBe('/about-us');
    expect(solvexoPath('blogPost', 'spring-sale', 'news')).toBe('/blogs/news/spring-sale');
  });

  it('builds one redirect per old link, never to itself and never twice', () => {
    expect(redirectPairs([
      { kind: 'product', handle: 'blue-pen', slug: 'blue-pen' },
      { kind: 'collection', handle: 'pens', slug: 'pens' }, // same path on both sides: nothing to do
      { kind: 'page', handle: 'about', slug: 'about-us' },
      { kind: 'product', handle: 'BLUE-PEN', slug: 'blue-pen-2' },
      { kind: 'product', handle: null, slug: 'x' },
    ])).toEqual([
      { source: '/products/blue-pen', destination: '/product/blue-pen' },
      { source: '/pages/about', destination: '/about-us' },
    ]);
  });
});

describe('Shopify move: invite email and totals', () => {
  it('points the customer at the store’s own "Forgot password" and escapes what it shows', () => {
    const e = inviteEmail({ storeName: 'Pens & <Co>', origin: 'https://pens.solvexo.store/', name: 'Ali Khan', email: 'ali@example.com' });
    expect(e.link).toBe('https://pens.solvexo.store/forgot-password');
    expect(e.subject).toBe('Pens & <Co> has a new home: set your password');
    expect(e.html).toContain('Hi Ali,');
    expect(e.html).toContain('Pens &amp; &lt;Co&gt;');
    expect(e.html).toContain('<b>ali@example.com</b>');
  });

  it('counts real orders and sales per currency, leaving test orders out', () => {
    const t = { orders: 0, sales: {} as Record<string, number> };
    tallyOrder(t, { currencyCode: 'PKR', totalPriceSet: { shopMoney: { amount: '100.10' } } });
    tallyOrder(t, { currencyCode: 'PKR', totalPriceSet: { shopMoney: { amount: '0.20' } } });
    tallyOrder(t, { currencyCode: 'USD', totalPriceSet: { shopMoney: { amount: '5' } }, test: true });
    expect(t).toEqual({ orders: 2, sales: { PKR: 100.3 } });
  });
});

const lean = (v: any) => ({ lean: async () => v, select: () => ({ lean: async () => v }) });
const storeId = new Types.ObjectId().toString();

describe('Shopify move: redirects and invites (service)', () => {
  it('adds redirects for old links and leaves the seller’s own redirects alone', async () => {
    const p1 = new Types.ObjectId(), pg = new Types.ObjectId();
    const links: any = { find: () => lean([{ kind: 'product', handle: 'blue-pen', localId: p1 }, { kind: 'page', handle: 'about', localId: pg }]) };
    const upserts: any[] = [];
    const repos: any = {
      productModel: { find: () => lean([{ _id: p1, slug: 'blue-pen' }]) },
      collectionModel: { find: () => lean([]) },
      storePageModel: { find: () => lean([{ _id: pg, slug: 'about-us' }]) },
      blogPostModel: { find: () => lean([]) },
      blogModel: { find: () => lean([]) },
      seoRedirectModel: { updateOne: jest.fn(async (f: any, u: any) => { upserts.push([f, u]); return { upsertedCount: u.$setOnInsert.source === '/pages/about' ? 0 : 1 }; }) },
    };
    const svc = new ShopifyMigrationService({} as any, links, { repositories: repos } as any, {} as any);
    await expect(svc.createRedirects(storeId)).resolves.toEqual({ created: 1, kept: 1, problems: [] });
    // Insert-only: an existing redirect for the same old path is never overwritten.
    expect(upserts[0][1]).toEqual({ $setOnInsert: expect.objectContaining({ source: '/products/blue-pen', destination: '/product/blue-pen', statusCode: 301 }) });
    expect(upserts[0][1].$set).toBeUndefined();
  });

  it('emails each imported customer once, through the store, and records who was invited', async () => {
    const u1 = new Types.ObjectId(), u2 = new Types.ObjectId();
    let invited = new Set<string>();
    const links: any = {
      find: () => lean([u1, u2].filter((u) => !invited.has(String(u))).map((u) => ({ localId: u }))),
      updateOne: jest.fn(async (f: any) => { invited.add(String(f.localId)); }),
    };
    const repos: any = {
      userModel: { find: (q: any) => lean([{ _id: u1, name: 'Ali', email: 'ali@example.com' }, { _id: u2, name: 'Guest', email: 'x@guest.invalid' }].filter((u) => q._id.$in.some((id: any) => String(id) === String(u._id)))) },
      storeModel: { findOne: () => lean({ name: 'Pens', slug: 'pens' }) },
    };
    const migrations: any = { updateOne: jest.fn(async () => undefined) };
    const sendMail = jest.fn(async () => true);
    const moduleRef: any = { get: () => ({ sendMail }) };
    const svc = new ShopifyMigrationService(migrations, links, { repositories: repos } as any, moduleRef);
    await svc.runInvites(storeId, { gapMs: 0 });
    expect(sendMail).toHaveBeenCalledTimes(1); // the .invalid address is never mailed
    expect(sendMail).toHaveBeenCalledWith('ali@example.com', 'Pens has a new home: set your password', expect.stringContaining('https://pens.solvexo.store/forgot-password'), null, undefined, undefined, 'Pens', storeId);
    expect(links.updateOne).toHaveBeenCalledWith({ storeId, kind: 'customer', localId: u1 }, { $set: { invitedAt: expect.any(Date) } });
    expect(migrations.updateOne).toHaveBeenLastCalledWith({ storeId }, { $set: { 'invites.status': 'done', 'invites.finishedAt': expect.any(Date) } });
    invited = new Set([String(u1)]);
    sendMail.mockClear();
    await svc.runInvites(storeId, { gapMs: 0 });
    expect(sendMail).not.toHaveBeenCalled(); // nobody twice
  });
});

describe('Shopify move: check report', () => {
  it('puts Shopify’s counts and sales next to what came over', async () => {
    const counts: Record<string, number> = { product: 118, customer: 40, collection: 5, page: 3, blogPost: 7, coupon: 2 };
    const links: any = { countDocuments: jest.fn(async (q: any) => counts[q.kind] ?? 0) };
    const migrations: any = { findOne: () => lean({ storeId, shopDomain: 'pens.myshopify.com', authKind: 'token', secretEnc: 'x', shopInfo: { counts: { products: 120, customers: 40, orders: 901 } }, shopifyTotals: { orders: 900, sales: { PKR: 1250.5 } }, problems: [{}, {}], giftCardsToReissue: [{}] }) };
    const repos: any = {
      storeModel: { findOne: () => lean({ _id: storeId, sellerId: 's1', status: 'active' }) },
      seoRedirectModel: { countDocuments: jest.fn(async () => 130) },
      orderModel: { aggregate: jest.fn(async () => [{ _id: 'PKR', orders: 900, sales: 1250.5 }]) },
    };
    const svc = new ShopifyMigrationService(migrations, links, { repositories: repos } as any, {} as any);
    jest.spyOn(svc as any, 'clientFor').mockReturnValue({ describe: async () => { throw new Error('offline'); } }); // falls back to the counts from connecting
    const r: any = await svc.report(storeId, { kind: 'seller', sellerId: 's1' });
    expect(r.rows.find((x: any) => x.id === 'products')).toMatchObject({ shopify: 120, solvexo: 118 });
    expect(r.rows.find((x: any) => x.id === 'orders')).toMatchObject({ shopify: 900, solvexo: 900 });
    expect(r.rows.find((x: any) => x.id === 'redirects')).toMatchObject({ solvexo: 130 });
    expect(r.sales).toEqual({ shopify: { PKR: 1250.5 }, solvexo: { PKR: 1250.5 } });
    expect(r).toMatchObject({ problems: 2, giftCardsToReissue: 1 });
    expect(repos.orderModel.aggregate.mock.calls[0][0][0].$match).toEqual({ 'sellerOrders.storeId': storeId, 'importedFrom.source': 'shopify' });
  });
});
