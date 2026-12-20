/* eslint-disable prettier/prettier */
/**
 * A small Shopify Admin GraphQL client for moving a seller's Shopify store into Solvexo.
 *
 * Two ways to connect (Shopify stopped new "legacy custom apps" with a fixed key on 1 Jan 2026):
 *  - client credentials: the seller creates an app for their own store in Shopify's Dev Dashboard and gives us its
 *    Client ID + secret; we exchange them for a short-lived access token (about 24 hours) and get a new one when it lapses;
 *  - a fixed Admin API access token (`shpat_…`) from a legacy custom app the store already has.
 *
 * Only `*.myshopify.com` hosts are ever called, so a typed domain can never point the server at another host.
 */

export const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION?.trim() || '2026-07';

/** Read access the move needs. The first three are required; the rest only switch a part of the move on. */
export const REQUIRED_SCOPES = ['read_products', 'read_customers', 'read_orders'] as const;
export const OPTIONAL_SCOPES = {
  read_all_orders: 'orders older than 60 days',
  read_content: 'pages and blog posts',
  read_online_store_pages: 'pages',
  read_discounts: 'discount codes',
  read_gift_cards: 'gift card balances',
  read_inventory: 'stock levels',
  read_shipping: 'shipping zones and rates',
} as const;

export class ShopifyConnectError extends Error {}

/** "my-store", "my-store.myshopify.com", "https://my-store.myshopify.com/admin" → "my-store.myshopify.com"; else null. */
export function normalizeShopDomain(input: string): string | null {
  let s = String(input ?? '').trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^https?:\/\//, '').split(/[/?#]/)[0];
  // admin.shopify.com/store/<handle> is not reachable this way; only the myshopify domain is.
  if (!s.includes('.')) s = `${s}.myshopify.com`;
  const m = /^([a-z0-9][a-z0-9-]{0,62})\.myshopify\.com$/.exec(s);
  return m ? `${m[1]}.myshopify.com` : null;
}

export type ShopifyAuth =
  | { kind: 'token'; accessToken: string }
  | { kind: 'client'; clientId: string; clientSecret: string };

export interface ShopifyToken { accessToken: string; expiresAt: Date | null; scopes: string[] }

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  status: number;
  ok: boolean;
  json: () => Promise<any>;
  text: () => Promise<string>;
}>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ShopifyClient {
  private token: ShopifyToken | null = null;

  constructor(
    readonly shop: string,
    private readonly auth: ShopifyAuth,
    private readonly opts: { fetch?: FetchLike; sleep?: (ms: number) => Promise<void>; onToken?: (t: ShopifyToken) => void; cachedToken?: ShopifyToken | null } = {},
  ) {
    if (!normalizeShopDomain(shop) || normalizeShopDomain(shop) !== shop) throw new ShopifyConnectError('Enter your store address ending in .myshopify.com.');
    this.token = opts.cachedToken ?? null;
  }

  private get fetch(): FetchLike { return this.opts.fetch ?? (globalThis.fetch as unknown as FetchLike); }
  private wait(ms: number) { return (this.opts.sleep ?? sleep)(ms); }

  /** A usable access token: the fixed one, a cached one with 5+ minutes left, or a fresh one from the client credentials. */
  async accessToken(): Promise<string> {
    if (this.auth.kind === 'token') return this.auth.accessToken;
    if (this.token && (!this.token.expiresAt || this.token.expiresAt.getTime() - Date.now() > 5 * 60_000)) return this.token.accessToken;
    const res = await this.fetch(`https://${this.shop}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: this.auth.clientId, client_secret: this.auth.clientSecret }).toString(),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      if (/shop_not_permitted/i.test(body)) throw new ShopifyConnectError('This app belongs to a different Shopify organisation than the store. Create the app from this store’s own Shopify account.');
      if (res.status === 400 || res.status === 401) throw new ShopifyConnectError('Shopify did not accept the Client ID and secret. Check them and that the app is installed on this store.');
      if (res.status === 404) throw new ShopifyConnectError('No Shopify store was found at that address.');
      throw new ShopifyConnectError(`Shopify could not be reached (${res.status}). Try again in a minute.`);
    }
    const j = await res.json();
    if (!j?.access_token) throw new ShopifyConnectError('Shopify did not return an access token.');
    this.token = {
      accessToken: j.access_token,
      expiresAt: j.expires_in ? new Date(Date.now() + Number(j.expires_in) * 1000) : null,
      scopes: String(j.scope ?? '').split(',').map((s: string) => s.trim()).filter(Boolean),
    };
    this.opts.onToken?.(this.token);
    return this.token.accessToken;
  }

  /** One GraphQL call, waiting out Shopify's rate limit and retrying server errors a few times. */
  async graphql<T = any>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.accessToken();
      const res = await this.fetch(`https://${this.shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Shopify-Access-Token': token },
        body: JSON.stringify({ query, variables }),
      });
      if (res.status === 401) {
        if (this.auth.kind === 'client' && attempt === 0) { this.token = null; continue; }
        throw new ShopifyConnectError('Shopify no longer accepts this connection. Connect the store again.');
      }
      if (res.status === 402 || res.status === 423) throw new ShopifyConnectError('This Shopify store is frozen or locked, so its data cannot be read.');
      if (res.status === 429 || res.status >= 500) {
        if (attempt >= 6) throw new Error(`Shopify kept failing (${res.status}).`);
        await this.wait(Math.min(30_000, 1000 * 2 ** attempt));
        continue;
      }
      if (!res.ok) throw new Error(`Shopify returned ${res.status}.`);
      const j = await res.json();
      const errors: any[] = j?.errors ?? [];
      if (errors.some((e) => e?.extensions?.code === 'THROTTLED')) {
        const t = j?.extensions?.cost?.throttleStatus;
        const need = Number(j?.extensions?.cost?.requestedQueryCost ?? 100);
        const ms = t ? Math.ceil(Math.max(0, need - Number(t.currentlyAvailable)) / Math.max(1, Number(t.restoreRate))) * 1000 + 500 : 2000;
        if (attempt >= 10) throw new Error('Shopify rate limit did not clear.');
        await this.wait(ms);
        continue;
      }
      if (errors.length) {
        const msg = errors.map((e) => e?.message).filter(Boolean).join('; ');
        if (/access denied|ACCESS_DENIED/i.test(msg + JSON.stringify(errors.map((e) => e?.extensions?.code)))) throw new ShopifyAccessError(msg || 'Access denied');
        throw new Error(`Shopify: ${msg || 'query failed'}`);
      }
      // Stay well inside the bucket: slow down when it runs low.
      const t = j?.extensions?.cost?.throttleStatus;
      if (t && Number(t.currentlyAvailable) < 200) await this.wait(1000);
      return j.data as T;
    }
  }

  /** Every node of a paginated connection. `path` is the connection's field name at the top of `data`. */
  async *paginate<N = any>(query: string, path: string, variables: Record<string, unknown> = {}): AsyncGenerator<N> {
    let after: string | null = null;
    for (;;) {
      const data = await this.graphql(query, { ...variables, after });
      const conn = data?.[path];
      for (const edge of conn?.edges ?? []) yield (edge.node ?? edge) as N;
      for (const node of conn?.nodes ?? []) yield node as N;
      if (!conn?.pageInfo?.hasNextPage) return;
      after = conn.pageInfo.endCursor;
    }
  }

  /** The store's basics and the access this connection has. */
  async describe() {
    const data = await this.graphql(`{
      shop { name email currencyCode ianaTimezone myshopifyDomain primaryDomain { url host } plan { displayName } }
      currentAppInstallation { accessScopes { handle } }
      productsCount { count } customersCount { count } ordersCount(limit: null) { count }
    }`);
    const scopes: string[] = (data?.currentAppInstallation?.accessScopes ?? []).map((s: any) => s.handle);
    return {
      shop: data.shop,
      scopes,
      counts: { products: data?.productsCount?.count ?? null, customers: data?.customersCount?.count ?? null, orders: data?.ordersCount?.count ?? null },
    };
  }
}

export class ShopifyAccessError extends Error {}

/**
 * Turns a bulk-operation JSONL stream into whole records: each top-level object with its nested connections attached
 * as arrays (Shopify writes a child line after its parent, with `__parentId`). `childKey` names the array a child goes
 * into, from its `__typename` or id ("gid://shopify/ProductVariant/1" → "ProductVariant").
 */
export async function* assembleBulkLines(lines: AsyncIterable<string>): AsyncGenerator<any> {
  let current: any = null;
  const byId = new Map<string, any>();
  const typeOf = (o: any) => o.__typename || String(o.id ?? '').split('/')[3] || 'Child';
  for await (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const obj = JSON.parse(line);
    const parentId = obj.__parentId;
    if (!parentId) {
      if (current) yield current;
      current = obj;
      byId.clear();
      if (obj.id) byId.set(obj.id, obj);
      continue;
    }
    delete obj.__parentId;
    const parent = byId.get(parentId);
    if (!parent) continue; // a child of a record already passed on (should not happen; Shopify orders children after parents)
    const key = `${typeOf(obj)}s`;
    (parent[key] ??= []).push(obj);
    if (obj.id) byId.set(obj.id, obj);
  }
  if (current) yield current;
}

/** Lines of a text body, streamed. */
async function* bodyLines(body: any): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) { yield buf.slice(0, i); buf = buf.slice(i + 1); }
  }
  buf += decoder.decode();
  if (buf) yield buf;
}

export interface BulkProgress { status: string; objectCount: number }

/** Runs one bulk query (Shopify's export of a whole resource) and yields its records, assembled. */
export async function* runBulkQuery(
  client: ShopifyClient,
  query: string,
  opts: { onProgress?: (p: BulkProgress) => void | Promise<void>; pollMs?: number; download?: (url: string) => Promise<AsyncIterable<string>>; sleep?: (ms: number) => Promise<void> } = {},
): AsyncGenerator<any> {
  const wait = opts.sleep ?? sleep;
  const started = await client.graphql(`mutation($q: String!) { bulkOperationRunQuery(query: $q) { bulkOperation { id status } userErrors { field message } } }`, { q: query });
  const errs = started?.bulkOperationRunQuery?.userErrors ?? [];
  if (errs.length) {
    const msg = errs.map((e: any) => e.message).join('; ');
    // Another export of this store is still running (one per store at a time): wait for it, then try once more.
    if (/already in progress/i.test(msg)) throw new ShopifyBusyError(msg);
    throw new Error(`Shopify export could not start: ${msg}`);
  }
  const id = started?.bulkOperationRunQuery?.bulkOperation?.id;
  if (!id) throw new Error('Shopify export did not start.');
  let url: string | null = null;
  for (;;) {
    await wait(opts.pollMs ?? 3000);
    const d = await client.graphql(`query($id: ID!) { node(id: $id) { ... on BulkOperation { status errorCode objectCount url partialDataUrl } } }`, { id });
    const op = d?.node;
    await opts.onProgress?.({ status: op?.status ?? 'UNKNOWN', objectCount: Number(op?.objectCount ?? 0) });
    if (op?.status === 'COMPLETED') { url = op.url ?? null; break; }
    if (['FAILED', 'CANCELED', 'EXPIRED'].includes(op?.status)) {
      if (op?.errorCode === 'ACCESS_DENIED') throw new ShopifyAccessError('Shopify refused access to this data.');
      throw new Error(`Shopify export ${String(op?.status).toLowerCase()}${op?.errorCode ? ` (${op.errorCode})` : ''}.`);
    }
  }
  if (!url) return; // nothing to export
  if (!/^https:\/\//i.test(url)) throw new Error('Shopify returned an unexpected download link.');
  const lines = opts.download
    ? await opts.download(url)
    : await (async () => {
        const res: any = await globalThis.fetch(url);
        if (!res.ok || !res.body) throw new Error(`Could not download the Shopify export (${res.status}).`);
        return bodyLines(res.body);
      })();
  yield* assembleBulkLines(lines);
}

export class ShopifyBusyError extends Error {}

/** Which parts of the move this connection can do, from its scopes (a write scope includes its read). */
export function scopeReport(scopes: string[]) {
  const has = (s: string) => scopes.includes(s) || scopes.includes(s.replace(/^read_/, 'write_'));
  const missingRequired = REQUIRED_SCOPES.filter((s) => !has(s));
  const missingOptional = Object.entries(OPTIONAL_SCOPES).filter(([s]) => !has(s)).map(([scope, what]) => ({ scope, what }));
  return { ok: missingRequired.length === 0, missingRequired, missingOptional, has };
}

/** "gid://shopify/Product/123" → "123". */
export const gidTail = (gid: string | null | undefined) => String(gid ?? '').split('/').pop() ?? '';
