/* eslint-disable prettier/prettier */
/**
 * A small WooCommerce REST API client for moving a seller's WooCommerce store into Solvexo.
 *
 * The seller makes a Read-only key in WooCommerce → Settings → Advanced → REST API and gives us the site address, the
 * Consumer key (ck_…) and the Consumer secret (cs_…). Calls go to https://<site>/wp-json/wc/v3/… with HTTP Basic auth.
 * Many hosts strip the Authorization header; WooCommerce then answers 401 `woocommerce_rest_cannot_view`, and we send the
 * key as `consumer_key` / `consumer_secret` query parameters instead (https only, so they are never sent in the clear).
 * Sites with "plain" permalinks have no /wp-json/ path; they are reached with ?rest_route=/… instead.
 *
 * The site address is typed by a user and fetched by the server, so every request goes through `safeHttpsGet`
 * (https only, public addresses only, redirects never followed blindly: only to the same host).
 */
import { SafeFetchError, SafeResponse, safeHttpsGet } from '../common/safe-https-fetch.util';

export class WooConnectError extends Error {}
/** The key works, but cannot read this kind of data (its WordPress user lacks the permission). */
export class WooAccessError extends Error {}

export type WooFetch = (url: string, init: { headers: Record<string, string> }) => Promise<SafeResponse>;
export interface WooAuth { consumerKey: string; consumerSecret: string }
export type WooAuthMode = 'header' | 'query';
export type WooRouteMode = 'pretty' | 'plain';

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/i;

/**
 * "myshop.com", "https://myshop.com/", "https://myshop.com/store/wp-admin/" → "https://myshop.com" or
 * "https://myshop.com/store". A plain http address, an IP address, a port or a user:password is refused with a reason.
 */
export function normalizeSiteUrl(input: string): { url: string } | { error: string } {
  let s = String(input ?? '').trim();
  if (!s) return { error: 'Enter your WordPress site address, for example https://myshop.com.' };
  if (/^http:\/\//i.test(s)) return { error: 'Your site must use https (a secure address starting with https://). Turn on https for the site, or upload export files instead.' };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try { u = new URL(s); } catch { return { error: 'That is not a valid web address.' }; }
  if (u.protocol !== 'https:') return { error: 'Enter an https address, for example https://myshop.com.' };
  if (u.username || u.password) return { error: 'Enter the site address without a username or password.' };
  if (u.port && u.port !== '443') return { error: 'Enter the site address without a port number.' };
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!HOST.test(host) || /^\d+(\.\d+){3}$/.test(host)) return { error: 'Enter your site’s domain name, for example https://myshop.com.' };
  let path = decodeURIComponent(u.pathname).replace(/\/(wp-admin|wp-json|wp-login\.php|index\.php)(\/.*)?$/i, '').replace(/\/+$/, '');
  if (path && !/^\/[\w\-./~%]*$/.test(path)) path = '';
  return { url: `https://${host}${path}` };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What WooCommerce said, as a short seller-facing sentence. */
function authProblem(code: string, message: string): WooConnectError {
  if (/read permission/i.test(message)) return new WooConnectError('This key cannot read data. In WooCommerce, create a key with Read permission and connect again.');
  if (code === 'woocommerce_rest_authentication_error' || code === 'woocommerce_rest_cannot_view' || code === 'woocommerce_rest_authentication_missing_parameter')
    return new WooConnectError('WooCommerce did not accept these keys. Check the Consumer key and Consumer secret, and that the key has not been revoked.');
  return new WooConnectError('Your site refused the request. Check the keys, or upload export files instead.');
}

export interface WooPage<T = any> { data: T; total: number | null; totalPages: number | null }

export class WooClient {
  authMode: WooAuthMode;
  routeMode: WooRouteMode;

  constructor(
    readonly siteUrl: string,
    private readonly auth: WooAuth,
    private readonly opts: { fetch?: WooFetch; sleep?: (ms: number) => Promise<void>; connectIp?: string | null; authMode?: WooAuthMode; routeMode?: WooRouteMode; onModes?: (m: { authMode: WooAuthMode; routeMode: WooRouteMode }) => void } = {},
  ) {
    const n = normalizeSiteUrl(siteUrl);
    if ('error' in n || n.url !== siteUrl) throw new WooConnectError('error' in n ? n.error : 'The site address is not in its normal form.');
    this.authMode = opts.authMode ?? 'header';
    this.routeMode = opts.routeMode ?? 'pretty';
  }

  private get fetch(): WooFetch { return this.opts.fetch ?? ((url, init) => safeHttpsGet(url, { headers: init.headers, connectIp: this.opts.connectIp ?? null })); }
  private wait(ms: number) { return (this.opts.sleep ?? sleep)(ms); }

  /** The URL of a REST route ('' = the API index), in the current route mode. */
  urlFor(route: string, params: Record<string, string | number | boolean> = {}, withQueryAuth = false): string {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) q.set(k, String(v));
    if (withQueryAuth) { q.set('consumer_key', this.auth.consumerKey); q.set('consumer_secret', this.auth.consumerSecret); }
    const qs = q.toString();
    if (this.routeMode === 'plain') return `${this.siteUrl}/?rest_route=/${route}${qs ? `&${qs}` : ''}`;
    return `${this.siteUrl}/wp-json/${route}${qs ? `?${qs}` : ''}`;
  }

  /**
   * One GET of a REST route, with what a polite client does: sequential, retries 429 / 5xx / timeouts with backoff,
   * the auth fallback (header → query) and the route fallback (/wp-json/ → ?rest_route=).
   * `auth: false` sends no key at all (WordPress' own routes do not take WooCommerce keys).
   */
  async get<T = any>(route: string, params: Record<string, string | number | boolean> = {}, o: { auth?: boolean } = {}): Promise<WooPage<T>> {
    const useAuth = o.auth !== false;
    let triedPlain = this.routeMode === 'plain';
    let triedQuery = this.authMode === 'query';
    let redirects = 0;
    let overrideUrl: string | null = null;
    for (let attempt = 0; ; attempt++) {
      const queryAuth = useAuth && this.authMode === 'query';
      const url = overrideUrl ?? this.urlFor(route, params, queryAuth);
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (useAuth && this.authMode === 'header') headers.Authorization = `Basic ${Buffer.from(`${this.auth.consumerKey}:${this.auth.consumerSecret}`).toString('base64')}`;
      let res: SafeResponse;
      try {
        res = await this.fetch(url, { headers });
      } catch (e: any) {
        if (e instanceof SafeFetchError) {
          if (e.kind === 'timeout' && attempt < 3) { await this.wait(2000 * 2 ** attempt); continue; }
          throw new WooConnectError(({
            blocked: 'That address is not allowed. Enter your shop’s public web address.',
            not_found: 'We could not find that site. Check the address.',
            unreachable: 'We could not reach your site. Check the address and that the site is online.',
            timeout: 'Your site took too long to answer. Try again later.',
            tls: 'Your site’s security certificate (https) is not valid, so we cannot connect safely.',
            too_large: 'Your site sent more data than expected. Try again, or upload export files instead.',
            bad_url: 'That is not a valid site address.',
          } as Record<string, string>)[e.kind] ?? 'We could not reach your site.');
        }
        throw new WooConnectError('We could not reach your site. Check the address and that the site is online.');
      }
      const status = res.status;
      if (status >= 300 && status < 400) {
        const loc = res.headers.get('location');
        if (!loc || ++redirects > 3) throw new WooConnectError('Your site keeps redirecting. Check the site address.');
        let next: URL;
        try { next = new URL(loc, url); } catch { throw new WooConnectError('Your site sent an invalid redirect.'); }
        const here = new URL(this.siteUrl);
        if (next.protocol !== 'https:') throw new WooConnectError('Your site redirects to an insecure (http) address. Turn on https for the whole site.');
        // Never follow to another host: the key would go with it. Tell the seller the address to use instead.
        if (next.hostname.toLowerCase() !== here.hostname) throw new WooConnectError(`Your site address moves to ${next.hostname}. Enter https://${next.hostname} as the site address.`);
        overrideUrl = next.toString();
        continue;
      }
      overrideUrl = null;
      if (status === 429 || status >= 500) {
        if (attempt >= 5) throw new Error(`Your site kept failing (${status}). Try again later.`);
        const retryAfter = Number(res.headers.get('retry-after'));
        await this.wait(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(60_000, retryAfter * 1000) : Math.min(30_000, 1000 * 2 ** attempt));
        continue;
      }
      const text = await res.text();
      let body: any;
      let isJson = true;
      try { body = text.trim() ? JSON.parse(text.replace(/^\uFEFF/, '')) : null; } catch { isJson = false; }
      if (!isJson) {
        // No JSON at all: an HTML page. Either pretty links are off (no /wp-json/), or the REST API is blocked.
        if (!triedPlain && (status === 404 || status === 200)) { triedPlain = true; this.routeMode = 'plain'; this.notify(); continue; }
        if (status === 401 || status === 403) throw new WooConnectError('Your site’s security settings blocked us (a security plugin or firewall). Allow the WooCommerce REST API, or upload export files instead.');
        throw new WooConnectError('The WordPress REST API is turned off or blocked on this site. Turn it on, or upload export files instead.');
      }
      const code = String(body?.code ?? '');
      const message = String(body?.message ?? '');
      if (status === 401 && useAuth && !triedQuery && this.authMode === 'header' && code === 'woocommerce_rest_cannot_view') {
        // The host dropped the Authorization header: send the key in the query instead (https only).
        triedQuery = true; this.authMode = 'query'; this.notify(); continue;
      }
      if (status === 404 && code === 'rest_no_route') {
        if (route.startsWith('wc/')) throw new WooConnectError('WooCommerce was not found on this site. Check that the WooCommerce plugin is installed and active.');
        throw new WooAccessError(`Your site has no ${route} route.`);
      }
      if ((status === 401 || status === 403) && useAuth) {
        if (code.startsWith('woocommerce_rest_authentication') || /read permission/i.test(message)) throw authProblem(code, message);
        if (status === 401) throw authProblem(code, message);
        throw new WooAccessError(message || 'Your site did not allow this.');
      }
      if (status === 401 || status === 403) throw new WooAccessError(message || 'Your site did not allow this.');
      if (status === 400 && !useAuth) throw new WooAccessError(message || 'Your site refused the request.');
      if (status < 200 || status >= 300) throw new Error(`Your site returned an error (${status})${message ? `: ${message.slice(0, 200)}` : ''}.`);
      const total = res.headers.get('x-wp-total');
      const pages = res.headers.get('x-wp-totalpages');
      return { data: body as T, total: total != null && total !== '' ? Number(total) : null, totalPages: pages != null && pages !== '' ? Number(pages) : null };
    }
  }

  private notify() { this.opts.onModes?.({ authMode: this.authMode, routeMode: this.routeMode }); }

  /** Every record of a list route, 100 per page, until X-WP-TotalPages. */
  async *list<T = any>(route: string, params: Record<string, string | number | boolean> = {}, o: { auth?: boolean } = {}): AsyncGenerator<T> {
    for (let page = 1; page <= 10_000; page++) {
      const res = await this.get<T[]>(route, { ...params, per_page: 100, page }, o);
      const rows = Array.isArray(res.data) ? res.data : [];
      for (const r of rows) yield r;
      if (res.totalPages != null ? page >= res.totalPages : rows.length < 100) return;
      if (!rows.length) return;
    }
  }

  /** The number of records a list route has (X-WP-Total of a one-record page). */
  async count(route: string, params: Record<string, string | number | boolean> = {}, o: { auth?: boolean } = {}): Promise<number | null> {
    const res = await this.get(route, { ...params, per_page: 1 }, o);
    return res.total ?? (Array.isArray(res.data) ? res.data.length : null);
  }

  /**
   * The store's basics, checked the way a seller would want: the keys work (a product count), WooCommerce is there,
   * the currency and version (system status), units, and how much there is to move.
   */
  async describe() {
    let siteName: string | null = null;
    try {
      const idx = await this.get('', {}, { auth: false });
      siteName = typeof idx.data?.name === 'string' ? decodeEntities(idx.data.name) : null;
      const ns: string[] = Array.isArray(idx.data?.namespaces) ? idx.data.namespaces : [];
      if (ns.length && !ns.includes('wc/v3')) throw new WooConnectError('WooCommerce was not found on this site. Check that the WooCommerce plugin is installed and active.');
    } catch (e) {
      if (e instanceof WooConnectError) throw e;
      // The index can be hidden while the WooCommerce routes still answer: carry on.
    }
    const products = await this.count('wc/v3/products'); // the first keyed call: proves the keys work
    let currency: string | null = null, wcVersion: string | null = null, wpVersion: string | null = null;
    try {
      const st = (await this.get('wc/v3/system_status')).data;
      currency = st?.settings?.currency ?? null;
      wcVersion = st?.environment?.version ?? null;
      wpVersion = st?.environment?.wp_version ?? null;
    } catch (e) {
      if (e instanceof WooConnectError) throw e;
      try { currency = (await this.get('wc/v3/data/currencies/current')).data?.code ?? null; } catch { /* not essential */ }
    }
    let weightUnit = 'kg', dimensionUnit = 'cm';
    try {
      const settings: any[] = (await this.get('wc/v3/settings/products')).data ?? [];
      weightUnit = settings.find((x) => x?.id === 'woocommerce_weight_unit')?.value || weightUnit;
      dimensionUnit = settings.find((x) => x?.id === 'woocommerce_dimension_unit')?.value || dimensionUnit;
    } catch (e) { if (e instanceof WooConnectError) throw e; }
    const soft = async (route: string, params: Record<string, string> = {}, o: { auth?: boolean } = {}) => { try { return await this.count(route, params, o); } catch (e) { if (e instanceof WooConnectError) throw e; return null; } };
    const counts = {
      products,
      customers: await soft('wc/v3/customers', { role: 'all' }),
      orders: await soft('wc/v3/orders'),
      coupons: await soft('wc/v3/coupons'),
      pages: await soft('wp/v2/pages', {}, { auth: false }),
      posts: await soft('wp/v2/posts', {}, { auth: false }),
    };
    return { name: siteName, currency, wcVersion, wpVersion, weightUnit, dimensionUnit, counts };
  }
}

/** WordPress sends titles with HTML entities ("Tom &amp; Jerry", "&#8217;"). */
export function decodeEntities(s: string): string {
  return String(s ?? '')
    .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#039;|&apos;/gi, '\'')
    .replace(/&hellip;/gi, '…').replace(/&ndash;/gi, '–').replace(/&mdash;/gi, '—').replace(/&rsquo;|&lsquo;/gi, '\'').replace(/&ldquo;|&rdquo;/gi, '"')
    .replace(/&amp;/gi, '&');
}

/** "2026-03-01T10:00:00.000Z" → "2026-03-01T10:00:00" (WooCommerce's date filters, read as UTC with dates_are_gmt). */
export const wooDate = (d: Date) => d.toISOString().slice(0, 19);
