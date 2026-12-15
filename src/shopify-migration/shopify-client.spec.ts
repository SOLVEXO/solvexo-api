/* eslint-disable prettier/prettier */
import { ShopifyClient, ShopifyConnectError, assembleBulkLines, normalizeShopDomain, runBulkQuery, scopeReport } from './shopify-client';

const res = (status: number, body: any) => ({ status, ok: status >= 200 && status < 300, json: async () => body, text: async () => JSON.stringify(body) });
async function* linesOf(...l: string[]) { for (const x of l) yield x; }
const collect = async (g: AsyncIterable<any>) => { const out: any[] = []; for await (const x of g) out.push(x); return out; };

describe('Shopify client', () => {
  it('accepts only myshopify addresses', () => {
    expect(normalizeShopDomain('My-Store')).toBe('my-store.myshopify.com');
    expect(normalizeShopDomain('https://my-store.myshopify.com/admin/products')).toBe('my-store.myshopify.com');
    expect(normalizeShopDomain('evil.com')).toBeNull();
    expect(normalizeShopDomain('my-store.myshopify.com.evil.com')).toBeNull();
    expect(normalizeShopDomain('169.254.169.254')).toBeNull();
    expect(() => new ShopifyClient('evil.com', { kind: 'token', accessToken: 'x' })).toThrow(ShopifyConnectError);
  });

  it('exchanges the Client ID and secret for a token, then reuses it', async () => {
    const calls: string[] = [];
    const fetch = jest.fn(async (url: string, init: any) => {
      calls.push(url);
      if (url.endsWith('/admin/oauth/access_token')) {
        expect(init.body).toContain('grant_type=client_credentials');
        return res(200, { access_token: 'tok1', scope: 'read_products,read_orders', expires_in: 86399 });
      }
      expect(init.headers['X-Shopify-Access-Token']).toBe('tok1');
      return res(200, { data: { ok: 1 } });
    });
    const onToken = jest.fn();
    const c = new ShopifyClient('s.myshopify.com', { kind: 'client', clientId: 'id', clientSecret: 'sec' }, { fetch, onToken });
    await c.graphql('{a}');
    await c.graphql('{b}');
    expect(calls.filter((u) => u.endsWith('access_token'))).toHaveLength(1);
    expect(onToken).toHaveBeenCalledWith(expect.objectContaining({ accessToken: 'tok1', scopes: ['read_products', 'read_orders'] }));
  });

  it('says plainly when the app belongs to another organisation', async () => {
    const fetch = jest.fn(async () => res(400, { error: 'shop_not_permitted' }));
    const c = new ShopifyClient('s.myshopify.com', { kind: 'client', clientId: 'id', clientSecret: 'sec' }, { fetch });
    await expect(c.graphql('{a}')).rejects.toThrow(/different Shopify organisation/);
  });

  it('waits out the rate limit and retries', async () => {
    let n = 0;
    const fetch = jest.fn(async () => (++n === 1
      ? res(200, { errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }], extensions: { cost: { requestedQueryCost: 500, throttleStatus: { currentlyAvailable: 100, restoreRate: 100 } } } })
      : res(200, { data: { shop: { name: 'S' } } })));
    const sleep = jest.fn(async () => undefined);
    const c = new ShopifyClient('s.myshopify.com', { kind: 'token', accessToken: 'shpat_x' }, { fetch, sleep });
    await expect(c.graphql('{shop{name}}')).resolves.toEqual({ shop: { name: 'S' } });
    expect(sleep).toHaveBeenCalledWith(4500);
  });

  it('reports missing access', () => {
    const r = scopeReport(['read_products', 'write_customers', 'read_orders', 'read_inventory']);
    expect(r.ok).toBe(true);
    expect(r.missingOptional.map((m) => m.scope)).toContain('read_all_orders');
    expect(scopeReport(['read_products']).missingRequired).toEqual(['read_customers', 'read_orders']);
  });

  it('assembles bulk export lines into records with their children', async () => {
    const out = await collect(assembleBulkLines(linesOf(
      '{"id":"gid://shopify/Product/1","title":"A"}',
      '{"id":"gid://shopify/ProductVariant/11","sku":"A1","__parentId":"gid://shopify/Product/1"}',
      '{"id":"gid://shopify/MediaImage/5","image":{"url":"https://x/a.jpg"},"__parentId":"gid://shopify/Product/1"}',
      '',
      '{"id":"gid://shopify/Product/2","title":"B"}',
    )));
    expect(out).toEqual([
      { id: 'gid://shopify/Product/1', title: 'A', ProductVariants: [{ id: 'gid://shopify/ProductVariant/11', sku: 'A1' }], MediaImages: [{ id: 'gid://shopify/MediaImage/5', image: { url: 'https://x/a.jpg' } }] },
      { id: 'gid://shopify/Product/2', title: 'B' },
    ]);
  });

  it('runs a bulk export: starts, polls until done, then reads the file', async () => {
    let polls = 0;
    const fetch = jest.fn(async (_url: string, init: any) => {
      const q = JSON.parse(init.body).query as string;
      if (q.includes('bulkOperationRunQuery')) return res(200, { data: { bulkOperationRunQuery: { bulkOperation: { id: 'gid://shopify/BulkOperation/9', status: 'CREATED' }, userErrors: [] } } });
      polls++;
      return res(200, { data: { node: polls < 2 ? { status: 'RUNNING', objectCount: '3' } : { status: 'COMPLETED', objectCount: '4', url: 'https://storage.example/x.jsonl' } } });
    });
    const c = new ShopifyClient('s.myshopify.com', { kind: 'token', accessToken: 'shpat_x' }, { fetch });
    const progress: any[] = [];
    const out = await collect(runBulkQuery(c, '{products{edges{node{id}}}}', {
      sleep: async () => undefined,
      onProgress: (p) => { progress.push(p); },
      download: async (url) => { expect(url).toBe('https://storage.example/x.jsonl'); return linesOf('{"id":"gid://shopify/Product/1"}'); },
    }));
    expect(out).toEqual([{ id: 'gid://shopify/Product/1' }]);
    expect(progress.map((p) => p.status)).toEqual(['RUNNING', 'COMPLETED']);
  });
});
