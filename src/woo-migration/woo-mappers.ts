/* eslint-disable prettier/prettier */
/**
 * Pure WooCommerce → Solvexo mappings for the store move. No database here: the importer supplies the ids of records
 * already brought over and writes what these return. The shapes they return are the same the Shopify move writes
 * (product body, variant input, order document, coupon), so both go through the same writers.
 *
 * Products from the product CSV upload arrive here in the REST API's shape (see woo-files.ts), so the two ways in map alike.
 */
import { isoExponent, roundMoney } from '../common/money-minor.util';
import { MovedAddress, MovedCoupon } from '../common/store-move/store-move-writers';
import { MovedShipping, MovedShippingZone, parsePlainPrice } from '../common/store-move/store-move-shipping';
import { htmlToTextBlocks, mapAddress } from '../shopify-migration/shopify-mappers';
import { decodeEntities } from './woo-client';
import { SEO_LIMITS } from '../seo/seo-limits';

export const MAX_VARIANTS = 100;
const str = (x: any) => (typeof x === 'string' ? x.trim() : typeof x === 'number' ? String(x) : '');

/**
 * A WooCommerce price ("19.99", "1,250.00", "12,50", "", null) → a number rounded to the currency's decimals, or null
 * when there is none. The REST API always writes a dot decimal; edited CSV files may not, so both are read.
 */
export function parseWooPrice(raw: unknown, exp = 2): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? roundMoney(raw, exp) : null;
  let s = String(raw).replace(/[\s\u00A0']/g, '').replace(/[^\d.,-]/g, '');
  if (!/\d/.test(s)) return null;
  const lastComma = s.lastIndexOf(','), lastDot = s.lastIndexOf('.');
  if (lastComma > -1 && lastDot > -1) {
    // Both: the later one is the decimal mark ("1.250,50" / "1,250.50").
    s = lastComma > lastDot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (lastComma > -1) {
    s = /^-?\d{1,3}(,\d{3})+$/.test(s) && !/^-?0,/.test(s) ? s.replace(/,/g, '') : s.replace(',', '.');
  } else if (/^-?\d{1,3}(\.\d{3}){2,}$/.test(s)) {
    s = s.replace(/\./g, ''); // "1.250.000"
  }
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? roundMoney(n, exp) : null;
}

const WEIGHT_UNIT: Record<string, string> = { kg: 'kg', g: 'g', lbs: 'lb', lb: 'lb', oz: 'oz' };
const CM_PER: Record<string, number> = { cm: 1, m: 100, mm: 0.1, in: 2.54, yd: 91.44 };

/** The old page's path on the WordPress site (what a redirect is made from), or null. */
export function wooPath(link: unknown): string | null {
  const s = str(link);
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.search && /[?&](p|page_id|product|product_cat)=/.test(u.search)) return null; // "plain" permalinks: no path to redirect
    const p = u.pathname.replace(/\/+$/, '');
    return p && p !== '/' ? p : null;
  } catch { return null; }
}

export interface WooUnits { weight: string; dimension: string }

export interface MappedWooVariant {
  wooId: string;
  input: {
    price: number; compareAtPrice: number | null; sku?: string; options: { name: string; value: string }[];
    stock: number; unlimitedStock: boolean; allowBackorder: boolean; taxable: boolean; shippingWeight: string | null;
    length?: number; width?: number; height?: number; images: string[]; isDefault?: true;
  };
  imageUrl: string | null;
}

export interface MappedWooProduct {
  wooId: string;
  path: string | null;
  categoryKeys: string[];
  /** The names of its WooCommerce categories (to place it under the store's own categories). */
  categoryNames: string[];
  product: { name: string; description: string; shortDescription?: string; tags: string[]; status: 'active' | 'draft' };
  seo: { metaTitle?: string; metaDescription?: string } | null;
  imageUrls: string[];
  variants: MappedWooVariant[];
  problems: string[];
  /** Why the product cannot come over at all (grouped, external…), or null. */
  skip: string | null;
}

const imageSrc = (img: any) => { const u = str(img?.src); return /^https?:\/\//i.test(u) ? u : null; };

function stockOf(manage: any, qty: any, status: any, backorders: any) {
  const allowBackorder = !!backorders && backorders !== 'no' && backorders !== '0' && backorders !== 0;
  if (manage === true || manage === 'parent') return { stock: Math.max(0, Math.trunc(Number(qty) || 0)), unlimitedStock: false, allowBackorder };
  // Not tracked in WooCommerce: in stock = always sellable here; out of stock = 0; on backorder = 0 with backorders.
  if (status === 'outofstock') return { stock: 0, unlimitedStock: false, allowBackorder: false };
  if (status === 'onbackorder') return { stock: 0, unlimitedStock: false, allowBackorder: true };
  return { stock: 0, unlimitedStock: true, allowBackorder };
}

function seoOf(meta: any[]): { metaTitle?: string; metaDescription?: string } | null {
  const get = (...keys: string[]) => {
    for (const k of keys) {
      const v = str((meta ?? []).find((m: any) => m?.key === k)?.value);
      if (v && !v.includes('%%') && !/%[a-z_]+%/i.test(v)) return v; // template variables ("%%title%%") are not a title
    }
    return '';
  };
  const title = get('_yoast_wpseo_title', 'rank_math_title', '_aioseo_title');
  const desc = get('_yoast_wpseo_metadesc', 'rank_math_description', '_aioseo_description');
  return title || desc ? { ...(title ? { metaTitle: title.slice(0, SEO_LIMITS.title.max) } : {}), ...(desc ? { metaDescription: desc.slice(0, SEO_LIMITS.description.max) } : {}) } : null;
}

const textOf = (html: string) => htmlToTextBlocks(stripWp(html)).map((b) => b.text).join('\n\n');

/** WordPress block comments and shortcodes are not content. */
export function stripWp(html: string): string {
  return String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\[\/?(?:[a-z][a-z0-9]*[_-][a-z0-9_-]*|gallery|caption|embed|video|audio|playlist|vc_\w+|et_pb_\w+)(?:\s[^\]]*)?\]/gi, '');
}

/**
 * One WooCommerce product (REST shape, variations attached as `_variations`). `takenSkus` holds SKUs already used by
 * OTHER products in the store (lower case): a clashing or repeated SKU is dropped (the store then makes one up) and
 * reported, since SKUs must be unique here.
 */
export function mapWooProduct(p: any, takenSkus: Set<string>, ctx: { currency: string; units: WooUnits }): MappedWooProduct {
  const exp = isoExponent(ctx.currency);
  const problems: string[] = [];
  const type = str(p.type) || 'simple';
  const base = {
    wooId: str(p.id), path: wooPath(p.permalink),
    categoryKeys: (p.categories ?? []).map((c: any) => (c?.id ? String(c.id) : c?._key ? String(c._key) : '')).filter(Boolean),
    categoryNames: (p.categories ?? []).map((c: any) => decodeEntities(str(c?.name)).slice(0, 120)).filter(Boolean),
  };
  const name = decodeEntities(str(p.name)) || 'Untitled product';
  const empty = (skip: string): MappedWooProduct => ({ ...base, product: { name, description: name, tags: [], status: 'draft' }, seo: null, imageUrls: [], variants: [], problems, skip });
  if (type === 'grouped') return empty('Grouped products are not supported; the products in the group came over on their own.');
  if (type === 'external') return empty('External (affiliate) products link to another shop and are not supported; not brought over.');
  if (type !== 'simple' && type !== 'variable') return empty(`Product type "${type}" is not supported; not brought over.`);
  if (p.downloadable) problems.push('Is a downloadable product; its files were not brought over. Add them to the product here.');

  const weight = (raw: any) => {
    const w = parseWooPrice(raw, 3);
    const unit = WEIGHT_UNIT[String(ctx.units.weight).toLowerCase()];
    return w && w > 0 && unit ? `${w} ${unit}` : null;
  };
  const dims = (d: any) => {
    const f = CM_PER[String(ctx.units.dimension).toLowerCase()];
    const one = (x: any) => { const n = parseWooPrice(x, 3); return n && n > 0 && f ? Math.round(n * f * 10) / 10 : undefined; };
    const out: { length?: number; width?: number; height?: number } = {};
    const l = one(d?.length), w = one(d?.width), h = one(d?.height);
    if (l) out.length = l; if (w) out.width = w; if (h) out.height = h;
    return out;
  };
  const priceOf = (x: any): { price: number | null; compareAtPrice: number | null } => {
    const regular = parseWooPrice(x.regular_price, exp);
    const sale = parseWooPrice(x.sale_price, exp);
    // `price` is what WooCommerce charges now (a scheduled sale that has not started is not in it).
    const now = parseWooPrice(x.price, exp) ?? sale ?? regular;
    return { price: now, compareAtPrice: regular != null && now != null && regular > now ? regular : null };
  };
  const seenSkus = new Set<string>();
  const skuOf = (raw: any) => {
    let sku = str(raw);
    if (/\s/.test(sku)) {
      // SKUs cannot have spaces here: the spaces become dashes (the same for every run, so the link holds).
      const fixed = sku.replace(/\s+/g, '-');
      problems.push(`SKU "${sku}" has spaces; saved as ${fixed}.`);
      sku = fixed;
    }
    if (sku && (takenSkus.has(sku.toLowerCase()) || seenSkus.has(sku.toLowerCase()))) {
      problems.push(`SKU ${sku} is used more than once; this copy got a new SKU.`);
      sku = '';
    }
    if (sku) seenSkus.add(sku.toLowerCase());
    return sku;
  };
  const taxable = (x: any) => (x?.tax_status ?? p.tax_status) !== 'none';

  const variants: MappedWooVariant[] = [];
  if (type === 'simple') {
    const pr = priceOf(p);
    if (pr.price == null) return empty('Has no price in WooCommerce; not brought over.');
    const sku = skuOf(p.sku);
    variants.push({
      wooId: base.wooId, imageUrl: null,
      input: { price: pr.price, compareAtPrice: pr.compareAtPrice, ...(sku ? { sku } : {}), options: [], ...stockOf(p.manage_stock, p.stock_quantity, p.stock_status, p.backorders), taxable: taxable(p), shippingWeight: weight(p.weight), ...dims(p.dimensions), images: [], isDefault: true },
    });
  } else {
    const optionNames: string[] = (p.attributes ?? []).filter((a: any) => a?.variation !== false).map((a: any) => decodeEntities(str(a.name))).filter(Boolean);
    const raw: any[] = [...(p._variations ?? [])].sort((a, b) => Number(a.menu_order ?? 0) - Number(b.menu_order ?? 0));
    if (!raw.length) return empty('Is a variable product with no variations; not brought over.');
    if (raw.length > MAX_VARIANTS) problems.push(`Has ${raw.length} variations; the first ${MAX_VARIANTS} were brought over.`);
    const combos = new Set<string>();
    let anyNote = false, sharedStock = false;
    for (const v of raw.slice(0, MAX_VARIANTS)) {
      const vRef = str(v.sku) || `#${str(v.id)}`;
      if (v.status === 'private') { problems.push(`Variation ${vRef} is turned off in WooCommerce; skipped.`); continue; }
      const pr = priceOf(v);
      if (pr.price == null) { problems.push(`Variation ${vRef} has no price; skipped.`); continue; }
      const attrs: any[] = v.attributes ?? [];
      const names = optionNames.length ? optionNames : attrs.map((a: any) => decodeEntities(str(a.name))).filter(Boolean);
      const options = names.map((n) => {
        const a = attrs.find((x: any) => decodeEntities(str(x.name)).toLowerCase() === n.toLowerCase());
        const value = decodeEntities(str(a?.option));
        if (!value) anyNote = true;
        return { name: n.slice(0, 100), value: (value || 'Any').slice(0, 100) };
      });
      const key = options.map((o) => `${o.name.toLowerCase()}=${o.value.toLowerCase()}`).join('|');
      if (combos.has(key)) { problems.push(`Variation ${vRef} repeats the options of another variation; skipped.`); continue; }
      combos.add(key);
      if (v.manage_stock === 'parent') sharedStock = true;
      const stock = v.manage_stock === 'parent' ? stockOf(true, p.stock_quantity, p.stock_status, p.backorders) : stockOf(v.manage_stock, v.stock_quantity, v.stock_status, v.backorders);
      const sku = skuOf(v.sku);
      variants.push({
        wooId: str(v.id), imageUrl: imageSrc(v.image),
        input: { price: pr.price, compareAtPrice: pr.compareAtPrice, ...(sku ? { sku } : {}), options, ...stock, taxable: taxable(v), shippingWeight: weight(str(v.weight) || p.weight), ...dims(v.dimensions?.length || v.dimensions?.width || v.dimensions?.height ? v.dimensions : p.dimensions), images: [], ...(variants.length === 0 ? { isDefault: true as const } : {}) },
      });
    }
    if (!variants.length) return empty('None of its variations could be brought over.');
    if (anyNote) problems.push('Some variations match "any" value of an option in WooCommerce; here they are a variation named "Any".');
    if (sharedStock) problems.push('Its variations share one stock count in WooCommerce; here each variation got that count. Check the stock.');
  }
  const status = p.status === 'publish' ? 'active' : 'draft';
  let description = String(p.description ?? '').trim();
  if (description.length > 50_000) {
    problems.push('The description was too long and was cut.');
    description = textOf(description).slice(0, 49_000);
  }
  const short = textOf(String(p.short_description ?? '')).replace(/\s+/g, ' ').trim();
  return {
    ...base,
    product: {
      name: name.slice(0, 250),
      description: description || short || name,
      ...(short ? { shortDescription: short.slice(0, 500) } : {}),
      tags: (p.tags ?? []).map((t: any) => decodeEntities(str(t?.name ?? t))).filter(Boolean).slice(0, 50),
      status,
    },
    seo: seoOf(p.meta_data ?? []),
    imageUrls: (p.images ?? []).map(imageSrc).filter(Boolean).slice(0, 20) as string[],
    variants,
    problems,
    skip: null,
  };
}

/** A WooCommerce address (billing / shipping) in the shape the Shopify address mapper reads. */
function asShopifyAddress(a: any) {
  if (!a) return null;
  return { firstName: a.first_name, lastName: a.last_name, company: a.company, address1: a.address_1, address2: a.address_2, city: a.city, province: a.state, zip: a.postcode, phone: a.phone, countryCodeV2: a.country };
}

/** The address to keep: shipping when it has a street, else billing; null when it lacks what an address needs here. */
export function mapWooAddress(o: { shipping?: any; billing?: any }, fallback: { name?: string; phone?: string } = {}): MovedAddress | null {
  const phone = str(o.shipping?.phone) || str(o.billing?.phone) || str(fallback.phone);
  const pick = str(o.shipping?.address_1) ? o.shipping : o.billing;
  return mapAddress(asShopifyAddress(pick), { name: fallback.name, phone });
}

export interface MappedWooCustomer { wooId: string; email: string | null; phone: string | null; name: string; address: MovedAddress | null }

export function mapWooCustomer(c: any): MappedWooCustomer {
  const email = (str(c.email) || str(c.billing?.email)).toLowerCase() || null;
  const phone = str(c.billing?.phone) || null;
  const name = [str(c.first_name), str(c.last_name)].filter(Boolean).join(' ')
    || [str(c.billing?.first_name), str(c.billing?.last_name)].filter(Boolean).join(' ')
    || str(c.username) || email || phone || 'Customer';
  return {
    wooId: str(c.id),
    email: email && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? email : null,
    phone,
    name: name.slice(0, 200),
    address: mapWooAddress(c, { name, phone: phone ?? undefined }),
  };
}

/** WooCommerce order statuses that are not orders (an unfinished checkout, the bin). */
export const SKIPPED_ORDER_STATUSES = ['checkout-draft', 'trash', 'auto-draft'];

/** WooCommerce order status → the order's status and payment status here. Custom statuses (from plugins) go by whether it was paid. */
export function wooOrderStatus(o: any): { orderStatus: string; payment: 'unpaid' | 'paid' | 'refunded' | 'failed'; custom: boolean } {
  const s = String(o.status ?? '');
  const refunded = (o.refunds ?? []).reduce((t: number, r: any) => t + Math.abs(Number(r?.total) || 0), 0);
  const total = Number(o.total) || 0;
  const partly = refunded > 0 && refunded < total;
  switch (s) {
    case 'pending': return { orderStatus: 'pending', payment: 'unpaid', custom: false };
    case 'on-hold': return { orderStatus: 'pending', payment: o.date_paid || o.date_paid_gmt ? 'paid' : 'unpaid', custom: false };
    case 'processing': return { orderStatus: partly ? 'partially_refunded' : 'processing', payment: 'paid', custom: false };
    case 'completed': return { orderStatus: partly ? 'partially_refunded' : 'completed', payment: 'paid', custom: false };
    case 'cancelled': return { orderStatus: 'cancelled', payment: 'unpaid', custom: false };
    case 'refunded': return { orderStatus: 'refunded', payment: 'refunded', custom: false };
    case 'failed': return { orderStatus: 'cancelled', payment: 'failed', custom: false };
    default: {
      const paid = !!(o.date_paid || o.date_paid_gmt);
      return { orderStatus: paid ? 'processing' : 'pending', payment: paid ? 'paid' : 'unpaid', custom: true };
    }
  }
}

const gmt = (d: any, fallback?: any): Date | null => {
  const s = str(d);
  if (s) { const x = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`); if (!isNaN(x.getTime())) return x; }
  const f = str(fallback);
  if (f) { const x = new Date(f); if (!isNaN(x.getTime())) return x; }
  return null;
};

export interface WooOrderLinks {
  storeId: string; sellerId: string; userId: string;
  productOf: (wooProductId: string) => string | null;
  variantOf: (wooVariantId: string) => string | null;
}

/** The order number here: "WOO-<store tag>-<id>". WooCommerce ids repeat across sites, so the store is part of it. */
export const wooOrderNumber = (storeId: string, wooId: string | number) => `WOO-${String(storeId).slice(-6).toUpperCase()}-${wooId}`;

/** One WooCommerce order as a Solvexo order document (history), the same shape the Shopify move writes. */
export function mapWooOrder(o: any, links: WooOrderLinks) {
  const id = str(o.id);
  const currency = str(o.currency).toUpperCase() || 'USD';
  const exp = isoExponent(currency);
  const m = (x: any) => parseWooPrice(typeof x === 'string' && x.trim().startsWith('-') ? x.trim().slice(1) : x, exp) ?? 0;
  const st = wooOrderStatus(o);
  const items = (o.line_items ?? []).map((li: any) => {
    const productId = Number(li.product_id) > 0 ? String(li.product_id) : null;
    const variationId = Number(li.variation_id) > 0 ? String(li.variation_id) : productId;
    const pid = productId ? links.productOf(productId) : null;
    const vid = variationId ? links.variantOf(variationId) : null;
    const qty = Math.max(1, Math.trunc(Math.abs(Number(li.quantity)) || 1));
    const lineSubtotal = m(li.subtotal);
    const lineTotal = m(li.total);
    return {
      // A product deleted in WooCommerce keeps a readable placeholder id: the line still shows, with its name and price.
      productId: pid ?? `woocommerce:${productId ?? 'deleted'}`,
      variantId: vid,
      type: 'physical',
      name: decodeEntities(str(li.name)) || 'Item',
      sku: str(li.sku) || null,
      image: imageSrc(li.image),
      quantity: qty,
      price: roundMoney(lineSubtotal / qty, exp),
      totalPrice: lineTotal,
    };
  });
  for (const f of o.fee_lines ?? []) {
    const amount = m(f.total);
    if (!amount) continue;
    items.push({ productId: 'woocommerce:fee', variantId: null, type: 'physical', name: `Fee: ${decodeEntities(str(f.name)) || 'fee'}`.slice(0, 200), sku: null, image: null, quantity: 1, price: amount, totalPrice: amount });
  }
  const subtotal = roundMoney(items.reduce((t: number, it: any) => t + it.price * it.quantity, 0), exp);
  const total = m(o.total);
  const refunded = roundMoney((o.refunds ?? []).reduce((t: number, r: any) => t + m(r?.total), 0), exp);
  const discount = m(o.discount_total);
  const when = gmt(o.date_created_gmt, o.date_created) ?? new Date();
  const paidAt = gmt(o.date_paid_gmt, o.date_paid);
  const name = [str(o.shipping?.first_name) || str(o.billing?.first_name), str(o.shipping?.last_name) || str(o.billing?.last_name)].filter(Boolean).join(' ');
  const paid = st.payment === 'paid' || st.payment === 'refunded';
  const coupon = (o.coupon_lines ?? []).map((c: any) => str(c.code)).find(Boolean);
  return {
    orderNumber: wooOrderNumber(links.storeId, id),
    userId: links.userId,
    customerId: links.userId,
    checkoutId: `woocommerce-${links.storeId}-${id}`,
    sellerOrders: [{
      sellerId: links.sellerId,
      storeId: links.storeId,
      fulfillmentType: 'physical',
      items,
      subtotal,
      status: st.orderStatus,
      settlementCurrency: currency,
      settlementAmount: total,
      refundedTotal: refunded,
      // WooCommerce already took these units out of its stock count (which is what came over): shipping one here must
      // not take them again, and cancelling one puts them back.
      stockAlreadyDeducted: true,
    }],
    subtotal,
    shippingFee: m(o.shipping_total),
    taxAmount: m(o.total_tax),
    totalAmount: total,
    currency,
    paymentType: 'manual',
    paymentStatus: st.payment,
    isPaid: paid,
    paidAt: paid ? (paidAt ?? when) : null,
    orderStatus: st.orderStatus,
    shippingAddress: mapWooAddress(o, { name, phone: str(o.billing?.phone) }),
    ...(discount > 0 ? { couponDiscountTotal: discount } : {}),
    ...(coupon ? { couponCode: coupon.toUpperCase() } : {}),
    customerNote: str(o.customer_note) || null,
    importedFrom: {
      source: 'woocommerce' as const,
      id,
      name: `#${str(o.number) || id}`,
      financialStatus: str(o.status) || null,
      fulfillmentStatus: null,
      gateways: [str(o.payment_method_title) || str(o.payment_method)].filter(Boolean).slice(0, 5),
    },
    createdAt: when,
    updatedAt: gmt(o.date_completed_gmt, o.date_completed) ?? gmt(o.date_modified_gmt, o.date_modified) ?? when,
  };
}

/** Adds one WooCommerce order to the run's totals (unfinished checkouts and the bin are not orders). */
export function tallyWooOrder(t: { orders: number; sales: Record<string, number> }, o: { status?: string; currency?: string; total?: any }) {
  if (SKIPPED_ORDER_STATUSES.includes(String(o.status ?? ''))) return t;
  const cur = String(o.currency || 'USD').toUpperCase();
  const amt = parseWooPrice(o.total, isoExponent(cur)) ?? 0;
  t.orders += 1;
  t.sales[cur] = roundMoney((t.sales[cur] ?? 0) + amt, isoExponent(cur));
  return t;
}

/**
 * A WooCommerce coupon → a discount code here, or the reason it cannot come over. `notes` lists restrictions that were
 * left behind (the code still came over).
 */
export function mapWooCoupon(c: any, currency: string): { code: string; coupon: MovedCoupon | null; skip: string | null; silent: boolean; notes: string[] } {
  const code = str(c.code).toUpperCase();
  const out = (skip: string, silent = false) => ({ code, coupon: null, skip, silent, notes: [] as string[] });
  if (!code) return out('has no code');
  if (c.status && c.status !== 'publish') return out('is not published in WooCommerce');
  const expires = gmt(c.date_expires_gmt, c.date_expires);
  if (expires && expires < new Date()) return out('expired', true);
  const usageLimit = Number(c.usage_limit) || 0;
  if (usageLimit && Number(c.usage_count) >= usageLimit) return out('has been used up', true);
  if ((c.product_ids ?? []).length || (c.product_categories ?? []).length) return out('applies to specific products or categories only, which discount codes here do not support yet');
  const exp = isoExponent(currency);
  const amount = parseWooPrice(c.amount, exp) ?? 0;
  let discountType: 'percentage' | 'fixed';
  if (c.discount_type === 'percent') discountType = 'percentage';
  else if (c.discount_type === 'fixed_cart') discountType = 'fixed';
  else if (c.discount_type === 'fixed_product') return out('takes an amount off each product, which is not supported yet');
  else return out(`its type "${str(c.discount_type)}" is not supported`);
  if (!(amount > 0)) return out(c.free_shipping ? 'free-shipping codes are not supported as coupons yet' : 'has no discount amount');
  const notes: string[] = [];
  if ((c.excluded_product_ids ?? []).length || (c.excluded_product_categories ?? []).length) notes.push('excluded products or categories');
  if ((c.email_restrictions ?? []).length) notes.push('allowed e-mails');
  if (parseWooPrice(c.maximum_amount, exp)) notes.push('maximum spend');
  if (c.exclude_sale_items) notes.push('"exclude sale items"');
  if (c.individual_use) notes.push('"individual use only"');
  if (c.free_shipping) notes.push('free shipping');
  if (Number(c.limit_usage_to_x_items) > 0) notes.push('item limit');
  const perUser = Number(c.usage_limit_per_user) || 0;
  if (perUser > 1) notes.push(`a limit of ${perUser} uses per customer`);
  const min = parseWooPrice(c.minimum_amount, exp) ?? 0;
  const remaining = usageLimit ? usageLimit - (Number(c.usage_count) || 0) : 0;
  return {
    code, skip: null, silent: false, notes,
    coupon: {
      code, discountType, discountValue: discountType === 'percentage' ? Math.min(100, amount) : amount,
      ...(min > 0 ? { minOrderAmount: min } : {}),
      ...(remaining > 0 ? { usageLimit: remaining } : {}),
      ...(perUser === 1 ? { oncePerCustomer: true } : {}),
      ...(expires ? { expiresAt: expires.toISOString() } : {}),
    },
  };
}

/** A page or post from WordPress (the REST API or the WXR export), in one shape. */
export interface WpEntry {
  id: string;
  type: 'page' | 'post';
  slug: string;
  path: string | null;
  status: string;
  title: string;
  html: string;
  excerptHtml: string;
  author: string | null;
  categories: string[];
  tags: string[];
  coverUrl: string | null;
}

/** A WordPress REST page/post (with `_embed`) → WpEntry. */
export function wpEntryFromRest(x: any, type: 'page' | 'post'): WpEntry {
  const terms: any[][] = x?._embedded?.['wp:term'] ?? [];
  const flat = terms.flat().filter(Boolean);
  return {
    id: str(x.id), type, slug: str(x.slug), path: wooPath(x.link), status: str(x.status) || 'publish',
    title: decodeEntities(str(x.title?.rendered ?? x.title)),
    html: String(x.content?.rendered ?? ''),
    excerptHtml: String(x.excerpt?.rendered ?? ''),
    author: str(x._embedded?.author?.[0]?.name) || null,
    categories: flat.filter((t) => t.taxonomy === 'category').map((t) => decodeEntities(str(t.name))).filter((n) => n && n.toLowerCase() !== 'uncategorized'),
    tags: flat.filter((t) => t.taxonomy === 'post_tag').map((t) => decodeEntities(str(t.name))).filter(Boolean),
    coverUrl: imageSrc({ src: x._embedded?.['wp:featuredmedia']?.[0]?.source_url }),
  };
}

/** A page that only holds a WooCommerce shortcode or block (Cart, Checkout, My account, Shop): the store here has its own. */
export function isWooSystemPage(e: WpEntry): boolean {
  const text = htmlToTextBlocks(stripWp(e.html)).map((b) => b.text).join('').trim();
  const hasWoo = /\[woocommerce_|wp:woocommerce\/|wc-block-/i.test(e.html);
  return (hasWoo && !text) || (!text && ['cart', 'checkout', 'my-account', 'shop'].includes(e.slug));
}

export const wpBlocks = (html: string) => htmlToTextBlocks(stripWp(html));

// ── Shipping zones ──────────────────────────────────────────────────────────

/** A WooCommerce shipping zone with its locations and methods (and state names, by "PK:PB" code), as the API gave them. */
export interface WooShippingRaw { zone: any; locations: any[]; methods: any[]; states: Record<string, string> }

/**
 * One WooCommerce zone → flat-rate Solvexo zones, one per country or state it covers. Only what maps honestly comes
 * over: a flat rate with a plain number, free shipping (with its minimum order when it has one). Formulas, shipping
 * classes, pickup, postcode and continent locations are reported, never guessed.
 */
export function mapWooShipping(raw: WooShippingRaw): MovedShipping {
  const title = String(raw.zone?.name ?? `Zone ${raw.zone?.id ?? ''}`).trim() || 'Shipping zone';
  const problems: string[] = [];
  const setting = (m: any, key: string) => m?.settings?.[key]?.value ?? m?.settings?.[key];
  let flat: number | null = null, free = false, freeMin: number | null = null, freeRequires = '';
  for (const m of raw.methods ?? []) {
    if (m?.enabled === false) continue;
    const id = String(m?.method_id ?? m?.id ?? '');
    if (id === 'flat_rate') {
      const price = parsePlainPrice(setting(m, 'cost'));
      if (price == null) problems.push(`Flat rate "${m.title ?? 'Flat rate'}" costs "${String(setting(m, 'cost') ?? '')}": a formula or empty, so it was not brought over. Set the price in Settings → Shipping.`);
      else if (flat == null || price < flat) flat = price;
    } else if (id === 'free_shipping') {
      free = true;
      freeRequires = String(setting(m, 'requires') ?? '');
      freeMin = parsePlainPrice(setting(m, 'min_amount'));
    } else if (id === 'local_pickup') problems.push('Local pickup was not brought over: add a pickup location in Settings → Shipping.');
    else problems.push(`The shipping method "${m?.title ?? id}" (${id}) was not brought over.`);
  }
  let price: number | null = null, freeAbove: number | null = null;
  if (free && (freeRequires === '' || freeRequires === 'either' && freeMin == null)) price = 0;
  else if (flat != null) {
    price = flat;
    if (free && (freeRequires === 'min_amount' || freeRequires === 'either') && freeMin) freeAbove = freeMin;
  } else if (free && freeRequires === 'coupon') problems.push('Free shipping with a coupon was not brought over.');
  else if (free) { price = 0; problems.push(`Free shipping needs a minimum order${freeMin ? ` of ${freeMin}` : ''} in WooCommerce and nothing else is offered below it: it came over as free at any amount. Check the price in Settings → Shipping.`); }
  if (price == null) { if (!problems.length) problems.push('No usable shipping method on this zone.'); return { ref: `Zone "${title}"`, zones: [], problems }; }
  const zones: MovedShippingZone[] = [];
  for (const l of raw.locations ?? []) {
    const type = String(l?.type ?? ''), code = String(l?.code ?? '');
    if (type === 'country') zones.push({ country: code, province: null, name: title, price, freeAbove });
    else if (type === 'state') {
      const [cc] = code.split(':');
      zones.push({ country: cc, province: raw.states?.[code] ?? code.split(':')[1] ?? null, name: title, price, freeAbove });
    } else problems.push(`Location "${code}" (${type || 'unknown'}) is not a country or state, so it was not brought over.`);
  }
  // A zone with no locations at all applied to every buyer in the old shop: hand it over as worldwide.
  if (!zones.length && !(raw.locations ?? []).length) return { ref: `Zone "${title}"`, zones, problems, worldwide: { name: title, price, freeAbove } };
  if (!zones.length && !problems.length) problems.push('This zone covers no country or state.');
  return { ref: `Zone "${title}"`, zones, problems };
}
