/* eslint-disable prettier/prettier */
/**
 * Switch-over helpers for the Shopify move (pure): old Shopify links → redirects to the new pages, and the
 * "set your password" email for imported customers (Shopify never lets anyone copy passwords).
 */

export type LinkedKind = 'product' | 'collection' | 'page' | 'blogPost';

/** Shopify's URL for a record, from its handle. A blog post's handle is stored as "<blog handle>/<article handle>". */
export function shopifyPath(kind: LinkedKind, handle: string): string | null {
  const h = String(handle ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!h) return null;
  switch (kind) {
    case 'product': return `/products/${h}`;
    case 'collection': return `/collections/${h}`;
    case 'page': return `/pages/${h}`;
    case 'blogPost': return h.includes('/') ? `/blogs/${h}` : null;
  }
}

/** The new store's URL for a record (storefront routes: /product/:slug, /collections/:slug, /:pageSlug, /blogs/:blog/:post). */
export function solvexoPath(kind: LinkedKind, slug: string, blogSlug?: string | null): string | null {
  if (!slug) return null;
  switch (kind) {
    case 'product': return `/product/${slug}`;
    case 'collection': return `/collections/${slug}`;
    case 'page': return `/${slug}`;
    case 'blogPost': return blogSlug ? `/blogs/${blogSlug}/${slug}` : `/blog/${slug}`;
  }
}

/** Redirects to create: old path → new path, skipping any that would point at itself. */
export function redirectPairs(rows: { kind: LinkedKind; handle: string | null; slug: string | null; blogSlug?: string | null }[]) {
  const out: { source: string; destination: string }[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const source = r.handle ? shopifyPath(r.kind, r.handle) : null;
    const destination = r.slug ? solvexoPath(r.kind, r.slug, r.blogSlug) : null;
    if (!source || !destination || source.toLowerCase() === destination.toLowerCase() || seen.has(source.toLowerCase())) continue;
    seen.add(source.toLowerCase());
    out.push({ source, destination });
  }
  return out;
}

const esc = (s: string) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[c]!));

/** The invite: the store has moved; set a password with "Forgot password" (the store's normal one-time-code reset). */
export function inviteEmail(p: { storeName: string; origin: string; name: string | null; email: string }) {
  const store = esc(p.storeName || 'our store');
  const link = `${p.origin.replace(/\/+$/, '')}/forgot-password`;
  const hello = p.name && !p.name.includes('@') ? `Hi ${esc(p.name.split(' ')[0])},` : 'Hello,';
  const subject = `${p.storeName || 'Our store'} has a new home: set your password`;
  const html = `
<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#222;max-width:560px">
  <p>${hello}</p>
  <p>${store} has moved to a new online store. Your account came with us, including your past orders and saved address.</p>
  <p>For your security, passwords could not be moved. To sign in, set a new password:</p>
  <p style="margin:24px 0"><a href="${esc(link)}" style="background:#222;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;display:inline-block">Set your password</a></p>
  <p>On that page, enter <b>${esc(p.email)}</b> and we will email you a code.</p>
  <p style="color:#666;font-size:13px">Didn’t shop with ${store}? You can ignore this email; nothing changes unless you set a password.</p>
</div>`;
  return { subject, html, link };
}

/** Adds one Shopify order to the run's totals (test orders are not sales). */
export function tallyOrder(t: { orders: number; sales: Record<string, number> }, o: { test?: boolean; currencyCode?: string; totalPriceSet?: any }) {
  if (o.test) return t;
  const cur = String(o.currencyCode ?? 'USD');
  const amt = Number(o.totalPriceSet?.shopMoney?.amount ?? 0) || 0;
  t.orders += 1;
  t.sales[cur] = Math.round(((t.sales[cur] ?? 0) + amt) * 100) / 100;
  return t;
}
