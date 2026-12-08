/* eslint-disable prettier/prettier */
import { SafeFetchError } from '../common/safe-https-fetch.util';
import { WooClient, WooConnectError, decodeEntities, normalizeSiteUrl } from './woo-client';

/** A fake HTTP answer in the shape safeHttpsGet returns. */
const res = (status: number, body: any, headers: Record<string, string> = {}) => ({
  status, ok: status >= 200 && status < 300,
  headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  json: async () => body,
});
const AUTH = { consumerKey: 'ck_test', consumerSecret: 'cs_test' };
const SITE = 'https://shop.example.com';
const collect = async (g: AsyncIterable<any>) => { const out: any[] = []; for await (const x of g) out.push(x); return out; };
const noSleep = async () => undefined;

describe('WooCommerce client: site address', () => {
  it('normalises what sellers type and refuses what cannot be fetched safely', () => {
    expect(normalizeSiteUrl('Shop.Example.com')).toEqual({ url: 'https://shop.example.com' });
    expect(normalizeSiteUrl('https://shop.example.com/store/wp-admin/edit.php')).toEqual({ url: 'https://shop.example.com/store' });
    expect(normalizeSiteUrl('https://shop.example.com/wp-json/wc/v3/')).toEqual({ url: 'https://shop.example.com' });
    expect(normalizeSiteUrl('http://shop.example.com')).toEqual({ error: expect.stringMatching(/https/) });
    expect(normalizeSiteUrl('https://10.0.0.5')).toEqual({ error: expect.stringMatching(/domain name/) });
    expect(normalizeSiteUrl('https://shop.example.com:8080')).toEqual({ error: expect.stringMatching(/port/) });
    expect(normalizeSiteUrl('https://admin:pw@shop.example.com')).toEqual({ error: expect.stringMatching(/username/) });
    expect(normalizeSiteUrl('')).toEqual({ error: expect.stringMatching(/site address/) });
    expect(() => new WooClient('http://shop.example.com', AUTH)).toThrow(WooConnectError);
  });

  it('decodes WordPress entities in names', () => {
    expect(decodeEntities('Tom &amp; Jerry&#8217;s &#x2013; Shop')).toBe('Tom & Jerry’s – Shop');
  });
});

describe('WooCommerce client: requests', () => {
  it('uses Basic auth first, then the query parameters when the host strips the Authorization header', async () => {
    const calls: { url: string; headers: any }[] = [];
    const fetch = jest.fn(async (url: string, init: any) => {
      calls.push({ url, headers: init.headers });
      if (init.headers.Authorization) return res(401, { code: 'woocommerce_rest_cannot_view', message: 'Sorry, you cannot list resources.' });
      return res(200, [{ id: 1 }], { 'x-wp-total': '1', 'x-wp-totalpages': '1' });
    });
    const onModes = jest.fn();
    const c = new WooClient(SITE, AUTH, { fetch, sleep: noSleep, onModes });
    const out = await c.get('wc/v3/products', { per_page: 1 });
    expect(out).toEqual({ data: [{ id: 1 }], total: 1, totalPages: 1 });
    expect(calls[0].headers.Authorization).toBe(`Basic ${Buffer.from('ck_test:cs_test').toString('base64')}`);
    expect(calls[0].url).toBe('https://shop.example.com/wp-json/wc/v3/products?per_page=1');
    expect(calls[1].url).toBe('https://shop.example.com/wp-json/wc/v3/products?per_page=1&consumer_key=ck_test&consumer_secret=cs_test');
    expect(c.authMode).toBe('query');
    expect(onModes).toHaveBeenCalledWith({ authMode: 'query', routeMode: 'pretty' });
    // Remembered: the next call goes straight to the query parameters.
    await c.get('wc/v3/orders');
    expect(calls[2].headers.Authorization).toBeUndefined();
  });

  it('never sends the key to WordPress’ own routes', async () => {
    const fetch = jest.fn(async () => res(200, []));
    const c = new WooClient(SITE, AUTH, { fetch, authMode: 'query' });
    await c.get('wp/v2/pages', { status: 'publish' }, { auth: false });
    const [url, init] = (fetch.mock.calls[0] as any[]);
    expect(url).not.toContain('consumer_');
    expect(init.headers.Authorization).toBeUndefined();
  });

  it('reads every page until X-WP-TotalPages', async () => {
    const fetch = jest.fn(async (url: string) => {
      const page = Number(new URL(url).searchParams.get('page'));
      expect(new URL(url).searchParams.get('per_page')).toBe('100');
      return res(200, [{ id: page * 10 }, { id: page * 10 + 1 }], { 'x-wp-total': '6', 'x-wp-totalpages': '3' });
    });
    const c = new WooClient(SITE, AUTH, { fetch });
    expect((await collect(c.list('wc/v3/customers', { role: 'all' }))).map((x) => x.id)).toEqual([10, 11, 20, 21, 30, 31]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('waits and retries when the site is busy (429 / 5xx), honouring Retry-After', async () => {
    let n = 0;
    const fetch = jest.fn(async () => (++n === 1 ? res(429, { code: 'too_many' }, { 'retry-after': '3' }) : n === 2 ? res(503, 'busy') : res(200, [])));
    const sleep = jest.fn(async () => undefined);
    const c = new WooClient(SITE, AUTH, { fetch, sleep });
    await expect(c.get('wc/v3/products')).resolves.toMatchObject({ data: [] });
    expect(sleep).toHaveBeenNthCalledWith(1, 3000);
    expect(sleep).toHaveBeenNthCalledWith(2, 2000);
  });

  it('falls back to ?rest_route= when the site has plain permalinks (no /wp-json/)', async () => {
    const fetch = jest.fn(async (url: string) => (url.includes('/wp-json/') ? res(404, '<html>Not found</html>') : res(200, [{ id: 1 }])));
    const c = new WooClient(SITE, AUTH, { fetch, authMode: 'query' });
    await c.get('wc/v3/products', { page: 2 });
    expect(fetch.mock.calls[1][0]).toBe('https://shop.example.com/?rest_route=/wc/v3/products&page=2&consumer_key=ck_test&consumer_secret=cs_test');
    expect(c.routeMode).toBe('plain');
  });

  it('gives a plain reason for each way connecting can fail', async () => {
    const run = (answer: any, route = 'wc/v3/products') => new WooClient(SITE, AUTH, { fetch: async () => answer, sleep: noSleep, routeMode: 'plain', authMode: 'query' }).get(route);
    await expect(run(res(401, { code: 'woocommerce_rest_authentication_error', message: 'Consumer key is invalid.' }))).rejects.toThrow(/did not accept these keys/);
    await expect(run(res(401, { code: 'woocommerce_rest_authentication_error', message: 'The API key provided does not have read permissions.' }))).rejects.toThrow(/Read permission/);
    await expect(run(res(404, { code: 'rest_no_route', message: 'No route was found' }))).rejects.toThrow(/WooCommerce was not found/);
    await expect(run(res(403, '<html>Blocked by firewall</html>'))).rejects.toThrow(/security settings blocked us/);
    await expect(run(res(404, '<html>Not found</html>'))).rejects.toThrow(/REST API is turned off or blocked/);
    const unreachable = new WooClient(SITE, AUTH, { fetch: async () => { throw new SafeFetchError('unreachable', 'x'); } });
    await expect(unreachable.get('wc/v3/products')).rejects.toThrow(/could not reach your site/);
    const privateHost = new WooClient(SITE, AUTH, { fetch: async () => { throw new SafeFetchError('blocked', 'x'); } });
    await expect(privateHost.get('wc/v3/products')).rejects.toThrow(/not allowed/);
  });

  it('follows a redirect on the same site but never sends the key to another host', async () => {
    const same = jest.fn()
      .mockResolvedValueOnce(res(301, '', { location: '/wp-json/wc/v3/products/?per_page=1' }))
      .mockResolvedValueOnce(res(200, []));
    await expect(new WooClient(SITE, AUTH, { fetch: same }).get('wc/v3/products', { per_page: 1 })).resolves.toMatchObject({ data: [] });
    expect(same.mock.calls[1][0]).toBe('https://shop.example.com/wp-json/wc/v3/products/?per_page=1');
    const other = jest.fn(async () => res(301, '', { location: 'https://www.shop.example.com/wp-json/wc/v3/products' }));
    await expect(new WooClient(SITE, AUTH, { fetch: other }).get('wc/v3/products')).rejects.toThrow(/Enter https:\/\/www\.shop\.example\.com/);
    expect(other).toHaveBeenCalledTimes(1);
    const toHttp = jest.fn(async () => res(302, '', { location: 'http://shop.example.com/wp-json/wc/v3/products' }));
    await expect(new WooClient(SITE, AUTH, { fetch: toHttp }).get('wc/v3/products')).rejects.toThrow(/insecure/);
  });

  it('describes the store: name, currency, version, units and counts', async () => {
    const fetch = jest.fn(async (url: string) => {
      const u = new URL(url);
      const route = u.pathname.replace('/wp-json/', '');
      if (route === '') return res(200, { name: 'Pens &amp; Co', namespaces: ['wp/v2', 'wc/v3'] });
      if (route === 'wc/v3/system_status') return res(200, { environment: { version: '9.4.1', wp_version: '6.7' }, settings: { currency: 'PKR' } });
      if (route === 'wc/v3/settings/products') return res(200, [{ id: 'woocommerce_weight_unit', value: 'g' }, { id: 'woocommerce_dimension_unit', value: 'mm' }]);
      const totals: Record<string, string> = { 'wc/v3/products': '120', 'wc/v3/customers': '40', 'wc/v3/orders': '900', 'wc/v3/coupons': '3', 'wp/v2/pages': '6', 'wp/v2/posts': '12' };
      return res(200, [{}], { 'x-wp-total': totals[route] ?? '0', 'x-wp-totalpages': '1' });
    });
    const info = await new WooClient(SITE, AUTH, { fetch }).describe();
    expect(info).toEqual({ name: 'Pens & Co', currency: 'PKR', wcVersion: '9.4.1', wpVersion: '6.7', weightUnit: 'g', dimensionUnit: 'mm', counts: { products: 120, customers: 40, orders: 900, coupons: 3, pages: 6, posts: 12 } });
  });

  it('says WooCommerce is missing when the site has no wc/v3 routes', async () => {
    const fetch = jest.fn(async () => res(200, { name: 'Blog', namespaces: ['wp/v2', 'oembed/1.0'] }));
    await expect(new WooClient(SITE, AUTH, { fetch }).describe()).rejects.toThrow(/WooCommerce was not found/);
  });
});
