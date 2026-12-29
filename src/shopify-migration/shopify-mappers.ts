/* eslint-disable prettier/prettier */
/**
 * Pure Shopify → Solvexo mappings for the store move. No database here: the importer supplies the ids of records
 * already brought over (products, variants, customers) and writes what these return.
 */
import { gidTail } from './shopify-client';
import type { MovedShipping, MovedShippingZone } from '../common/store-move/store-move-shipping';
import { SEO_LIMITS } from '../seo/seo-limits';

export const MAX_VARIANTS = 100;
const money = (x: any) => { const n = Number(x?.shopMoney?.amount ?? x?.amount ?? x); return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0; };
const str = (x: any) => (typeof x === 'string' ? x.trim() : '');

/** Shopify HTML → plain-text heading / paragraph rows (the editors here hold text, not HTML). */
export function htmlToTextBlocks(html: string, maxParagraph = 2000): { type: 'heading' | 'paragraph'; text: string }[] {
  const decode = (s: string) => s
    .replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"')
    .replace(/&#39;|&rsquo;|&lsquo;/gi, '\'').replace(/&ldquo;|&rdquo;/gi, '"').replace(/&amp;/gi, '&');
  const marked = String(html ?? '')
    .replace(/<\s*(script|style)[^>]*>[\s\S]*?<\/\s*\1\s*>/gi, '')
    .replace(/<\s*h[1-6][^>]*>/gi, '\n\n\u0001').replace(/<\/\s*h[1-6]\s*>/gi, '\n\n')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '\n• ')
    .replace(/<\/\s*li\s*>/gi, '').replace(/<\/\s*(p|div|ul|ol|blockquote|tr|table|section)\s*>/gi, '\n\n')
    .replace(/<[^>]*>/g, '');
  const out: { type: 'heading' | 'paragraph'; text: string }[] = [];
  for (const raw of decode(marked).replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const heading = raw.trimStart().startsWith('\u0001');
    let text = raw.replace(/\u0001/g, '').split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join(heading ? ' ' : '\n');
    if (!text) continue;
    if (heading) { out.push({ type: 'heading', text: text.slice(0, 200) }); continue; }
    while (text.length) {
      let chunk = text.slice(0, maxParagraph);
      if (text.length > maxParagraph) { const cut = chunk.lastIndexOf(' '); if (cut > maxParagraph / 2) chunk = chunk.slice(0, cut); }
      out.push({ type: 'paragraph', text: chunk.trim() });
      text = text.slice(chunk.length).trim();
    }
  }
  return out;
}

const WEIGHT_UNIT: Record<string, string> = { KILOGRAMS: 'kg', GRAMS: 'g', POUNDS: 'lb', OUNCES: 'oz' };

export interface MappedVariant {
  shopifyId: string;
  input: {
    price: number; compareAtPrice: number | null; sku?: string; barcode?: string; options: { name: string; value: string }[];
    stock: number; allowBackorder: boolean; taxable: boolean; shippingWeight: string | null; images: string[]; unlimitedStock: false; isDefault?: true;
  };
  /** Shopify image url of this variant (re-hosted by the importer). */
  imageUrl: string | null;
}

export interface MappedProduct {
  shopifyId: string;
  handle: string;
  /** Its Shopify product type (to place it under the store's own categories). */
  categoryNames: string[];
  product: { name: string; description: string; tags: string[]; status: 'active' | 'draft' | 'inactive'; vendor?: string };
  seo: { metaTitle?: string; metaDescription?: string } | null;
  imageUrls: string[];
  variants: MappedVariant[];
  problems: string[];
}

/**
 * One Shopify product. `takenSkus` holds SKUs already used by OTHER products in the store (lower case): a clashing or
 * repeated SKU is dropped (the store then makes one up) and reported, since SKUs must be unique here and Shopify
 * allows duplicates.
 */
export function mapProduct(p: any, takenSkus: Set<string>): MappedProduct {
  const problems: string[] = [];
  const variantsRaw: any[] = [...(p.ProductVariants ?? [])].sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0));
  if (variantsRaw.length > MAX_VARIANTS) problems.push(`Has ${variantsRaw.length} variants; the first ${MAX_VARIANTS} were brought over.`);
  const seenSkus = new Set<string>();
  const variants: MappedVariant[] = variantsRaw.slice(0, MAX_VARIANTS).map((v, i) => {
    const opts = (v.selectedOptions ?? [])
      .map((o: any) => ({ name: str(o.name), value: str(o.value) }))
      .filter((o: any) => o.name && o.value && !(o.name === 'Title' && o.value === 'Default Title'));
    let sku = str(v.sku);
    if (sku && (takenSkus.has(sku.toLowerCase()) || seenSkus.has(sku.toLowerCase()))) {
      problems.push(`SKU ${sku} is used more than once in Shopify; this copy got a new SKU.`);
      sku = '';
    }
    if (sku) seenSkus.add(sku.toLowerCase());
    const w = v.inventoryItem?.measurement?.weight;
    const weight = w && Number(w.value) > 0 && WEIGHT_UNIT[w.unit] ? `${Number(w.value)} ${WEIGHT_UNIT[w.unit]}` : null;
    const compare = v.compareAtPrice != null ? money(v.compareAtPrice) : null;
    return {
      shopifyId: gidTail(v.id),
      imageUrl: v.image?.url ?? null,
      input: {
        price: money(v.price),
        compareAtPrice: compare && compare > money(v.price) ? compare : null,
        ...(sku ? { sku } : {}),
        ...(str(v.barcode) ? { barcode: str(v.barcode) } : {}),
        options: opts,
        stock: Math.max(0, Math.trunc(Number(v.inventoryQuantity ?? 0)) || 0),
        allowBackorder: v.inventoryPolicy === 'CONTINUE',
        taxable: v.taxable !== false,
        shippingWeight: weight,
        images: [],
        unlimitedStock: false,
        ...(i === 0 ? { isDefault: true as const } : {}),
      },
    };
  });
  // Every variant needs the same option names: a product whose variants disagree keeps only the first variant's.
  if (variants.length > 1) {
    const names = variants[0].input.options.map((o) => o.name).join('|');
    if (variants.some((v) => v.input.options.map((o) => o.name).join('|') !== names)) problems.push('Variants use different option names.');
  }
  const status = p.status === 'ACTIVE' ? 'active' : p.status === 'ARCHIVED' ? 'inactive' : 'draft';
  const title = str(p.title) || 'Untitled product';
  const seoTitle = str(p.seo?.title), seoDesc = str(p.seo?.description);
  return {
    shopifyId: gidTail(p.id),
    handle: str(p.handle),
    categoryNames: str(p.productType) ? [str(p.productType).slice(0, 120)] : [],
    product: {
      name: title.slice(0, 250),
      description: str(p.descriptionHtml) || title,
      tags: (p.tags ?? []).map(str).filter(Boolean).slice(0, 50),
      status,
      ...(str(p.vendor) ? { vendor: str(p.vendor).slice(0, 120) } : {}),
    },
    seo: seoTitle || seoDesc ? { ...(seoTitle ? { metaTitle: seoTitle.slice(0, SEO_LIMITS.title.max) } : {}), ...(seoDesc ? { metaDescription: seoDesc.slice(0, SEO_LIMITS.description.max) } : {}) } : null,
    imageUrls: (p.MediaImages ?? []).map((m: any) => m.image?.url).filter((u: any) => typeof u === 'string' && /^https:\/\//.test(u)).slice(0, 20),
    variants,
    problems,
  };
}

export interface MappedAddress {
  recipientName: string; phoneNumber: string; addressLine1: string; addressLine2: string | null; city: string; state: string; zipCode: string; country: string | null;
}

/** A Shopify address, or null when it lacks what a Solvexo address needs (street, city, region, postcode, phone). */
export function mapAddress(a: any, fallback: { name?: string; phone?: string } = {}): MappedAddress | null {
  if (!a) return null;
  const name = [str(a.firstName), str(a.lastName)].filter(Boolean).join(' ') || str(a.company) || str(fallback.name);
  const phone = str(a.phone) || str(fallback.phone);
  const line1 = str(a.address1), city = str(a.city), state = str(a.province) || str(a.provinceCode) || city, zip = str(a.zip);
  if (!name || !phone || !line1 || !city || !state || !zip) return null;
  return { recipientName: name, phoneNumber: phone, addressLine1: line1, addressLine2: str(a.address2) || null, city, state, zipCode: zip, country: str(a.countryCodeV2) || str(a.country) || null };
}

export interface MappedCustomer {
  shopifyId: string; email: string | null; phone: string | null; name: string; tags: string[]; note: string;
  emailMarketing: boolean; smsMarketing: boolean; address: MappedAddress | null; createdAt: string | null;
}

export function mapCustomer(c: any): MappedCustomer {
  const email = str(c.defaultEmailAddress?.emailAddress).toLowerCase() || null;
  const phone = str(c.defaultPhoneNumber?.phoneNumber) || null;
  const name = [str(c.firstName), str(c.lastName)].filter(Boolean).join(' ') || email || phone || 'Customer';
  const addresses: any[] = c.MailingAddresss ?? c.addressesV2 ?? [];
  const def = addresses.find((a) => a.id && a.id === c.defaultAddress?.id) ?? addresses[0] ?? null;
  return {
    shopifyId: gidTail(c.id),
    email: email && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? email : null,
    phone,
    name: name.slice(0, 200),
    tags: (c.tags ?? []).map(str).filter(Boolean).slice(0, 50),
    note: str(c.note).slice(0, 2000),
    emailMarketing: c.defaultEmailAddress?.marketingState === 'SUBSCRIBED',
    smsMarketing: c.defaultPhoneNumber?.marketingState === 'SUBSCRIBED',
    address: mapAddress(def, { name, phone: phone ?? undefined }),
    createdAt: c.createdAt ?? null,
  };
}

/** Shopify order state → the order's status here. */
export function orderStatusOf(o: any): string {
  if (o.cancelledAt) return 'cancelled';
  if (o.displayFinancialStatus === 'REFUNDED') return 'refunded';
  if (o.displayFinancialStatus === 'PARTIALLY_REFUNDED') return 'partially_refunded';
  switch (o.displayFulfillmentStatus) {
    case 'FULFILLED': return 'completed';
    case 'PARTIALLY_FULFILLED': return 'partially_shipped';
    case 'IN_PROGRESS': case 'PENDING_FULFILLMENT': case 'OPEN': case 'SCHEDULED': case 'ON_HOLD': return 'processing';
    default: return ['PAID', 'PARTIALLY_PAID'].includes(o.displayFinancialStatus) ? 'processing' : 'pending';
  }
}

export function paymentStatusOf(o: any): 'unpaid' | 'partially_paid' | 'paid' | 'refunded' {
  switch (o.displayFinancialStatus) {
    case 'PAID': case 'PARTIALLY_REFUNDED': return 'paid';
    case 'PARTIALLY_PAID': return 'partially_paid';
    case 'REFUNDED': return 'refunded';
    default: return 'unpaid';
  }
}

export interface OrderLinks {
  storeId: string; sellerId: string; userId: string;
  productOf: (shopifyProductId: string) => string | null;
  variantOf: (shopifyVariantId: string) => string | null;
}

/**
 * One Shopify order as a Solvexo order document (history). Its number is "SHOPIFY-<id>" (Shopify order ids are unique
 * across Shopify), and `importedFrom.name` keeps the number the seller and customer knew ("#1001").
 */
export function mapOrder(o: any, links: OrderLinks) {
  const id = gidTail(o.id);
  const status = orderStatusOf(o);
  const payment = paymentStatusOf(o);
  const items = (o.LineItems ?? []).map((li: any) => {
    const pid = li.product?.id ? links.productOf(gidTail(li.product.id)) : null;
    const vid = li.variant?.id ? links.variantOf(gidTail(li.variant.id)) : null;
    const qty = Math.max(1, Math.trunc(Number(li.quantity) || 1));
    const unit = money(li.originalUnitPriceSet);
    const paid = li.discountedUnitPriceAfterAllDiscountsSet ? money(li.discountedUnitPriceAfterAllDiscountsSet) : unit;
    return {
      // A product deleted in Shopify keeps a readable placeholder id: the line still shows, with its name and price.
      productId: pid ?? `shopify:${li.product?.id ? gidTail(li.product.id) : 'deleted'}`,
      variantId: vid,
      type: 'physical',
      name: str(li.name) || str(li.title) || 'Item',
      sku: str(li.sku) || null,
      image: li.image?.url ?? null,
      quantity: qty,
      price: unit,
      totalPrice: Math.round(paid * qty * 100) / 100,
    };
  });
  const subtotal = money(o.subtotalPriceSet);
  const total = money(o.totalPriceSet);
  const refunded = money(o.totalRefundedSet);
  const shipping = money(o.totalShippingPriceSet);
  const tax = money(o.totalTaxSet);
  const discount = money(o.totalDiscountsSet);
  const when = new Date(o.processedAt || o.createdAt);
  const customerName = [str(o.shippingAddress?.firstName), str(o.shippingAddress?.lastName)].filter(Boolean).join(' ');
  const shippingAddress = mapAddress(o.shippingAddress, { name: customerName, phone: str(o.phone) });
  const paid = payment === 'paid' || payment === 'refunded';
  return {
    orderNumber: `SHOPIFY-${id}`,
    userId: links.userId,
    customerId: links.userId,
    checkoutId: `shopify-${id}`,
    sellerOrders: [{
      sellerId: links.sellerId,
      storeId: links.storeId,
      fulfillmentType: 'physical',
      items,
      subtotal,
      status,
      settlementCurrency: o.currencyCode,
      settlementAmount: total,
      refundedTotal: refunded,
      // Shopify already took these units out of its stock count (which is what came over): shipping one here must
      // not take them again, and cancelling one puts them back.
      stockAlreadyDeducted: true,
    }],
    subtotal,
    shippingFee: shipping,
    taxAmount: tax,
    totalAmount: total,
    currency: o.currencyCode,
    paymentType: 'manual',
    paymentStatus: payment,
    isPaid: paid,
    paidAt: paid ? when : null,
    orderStatus: status,
    shippingAddress,
    ...(discount > 0 ? { couponDiscountTotal: discount } : {}),
    ...((o.discountCodes ?? [])[0] ? { couponCode: String(o.discountCodes[0]).toUpperCase() } : {}),
    customerNote: str(o.note) || null,
    importedFrom: {
      source: 'shopify' as const,
      id,
      name: str(o.name) || `#${id}`,
      financialStatus: o.displayFinancialStatus ?? null,
      fulfillmentStatus: o.displayFulfillmentStatus ?? null,
      gateways: (o.paymentGatewayNames ?? []).slice(0, 5),
    },
    createdAt: when,
    updatedAt: new Date(o.closedAt || o.cancelledAt || o.processedAt || o.createdAt),
  };
}

export type CouponInput = {
  code: string; discountType: 'percentage' | 'fixed'; discountValue: number; minOrderAmount?: number; minQuantity?: number;
  usageLimit?: number; oncePerCustomer?: boolean; startsAt?: string; expiresAt?: string;
};

/** A Shopify code discount → one coupon per code, or the reason it cannot come over. */
export function mapDiscount(node: any): { coupons: CouponInput[]; skip: string | null; title: string } {
  const d = node.codeDiscount ?? {};
  const title = str(d.title) || 'Discount';
  if (d.status === 'EXPIRED') return { coupons: [], skip: 'expired', title };
  if (d.__typename !== 'DiscountCodeBasic') return { coupons: [], skip: d.__typename === 'DiscountCodeFreeShipping' ? 'free-shipping codes are not supported as coupons yet' : 'this kind of discount (buy X get Y, app discounts) is not supported', title };
  if (d.customerGets?.items?.__typename !== 'AllDiscountItems') return { coupons: [], skip: 'applies to specific products or collections only', title };
  const v = d.customerGets?.value ?? {};
  let discountType: 'percentage' | 'fixed', discountValue: number;
  if (v.__typename === 'DiscountPercentage') { discountType = 'percentage'; discountValue = Math.round(Number(v.percentage) * 10000) / 100; }
  else if (v.__typename === 'DiscountAmount' && !v.appliesOnEachItem) { discountType = 'fixed'; discountValue = money(v.amount); }
  else return { coupons: [], skip: 'a per-item amount off is not supported', title };
  if (!(discountValue > 0)) return { coupons: [], skip: 'no discount value', title };
  const min = d.minimumRequirement ?? {};
  const base: Omit<CouponInput, 'code'> = {
    discountType, discountValue,
    ...(min.__typename === 'DiscountMinimumSubtotal' ? { minOrderAmount: money(min.greaterThanOrEqualToSubtotal) } : {}),
    ...(min.__typename === 'DiscountMinimumQuantity' ? { minQuantity: Number(min.greaterThanOrEqualToQuantity) } : {}),
    ...(d.usageLimit ? { usageLimit: Number(d.usageLimit) } : {}),
    ...(d.appliesOncePerCustomer ? { oncePerCustomer: true } : {}),
    ...(d.startsAt ? { startsAt: d.startsAt } : {}),
    ...(d.endsAt ? { expiresAt: d.endsAt } : {}),
  };
  const codes: string[] = (d.codes?.nodes ?? []).map((c: any) => str(c.code)).filter(Boolean);
  return { coupons: codes.map((code) => ({ code, ...base })), skip: codes.length ? null : 'has no codes', title };
}

// ── Shipping zones ──────────────────────────────────────────────────────────

/**
 * Shopify delivery profiles → flat-rate Solvexo zones. Only the default profile's plain rates come over: a rate with
 * a price (no conditions), or a free rate with a minimum order (becomes the free-shipping threshold). Product-specific
 * profiles, weight rates, carrier-calculated rates, rest-of-world zones and other currencies are reported, not guessed.
 */
export function mapShopifyShipping(profile: any, storeCurrency: string): MovedShipping[] {
  const out: MovedShipping[] = [];
  if (profile?.default === false) {
    return [{ ref: `Shipping profile "${profile?.name ?? ''}"`, zones: [], problems: ['A product-specific shipping profile was not brought over: set its zones in Settings → Shipping.'] }];
  }
  for (const group of profile?.profileLocationGroups ?? []) {
    for (const zn of group?.locationGroupZones?.nodes ?? []) {
      const title = String(zn?.zone?.name ?? 'Shipping zone').trim() || 'Shipping zone';
      const problems: string[] = [];
      let flat: number | null = null, freeAbove: number | null = null, freeEverywhere = false;
      for (const md of zn?.methodDefinitions?.nodes ?? []) {
        if (md?.active === false) continue;
        const rp = md?.rateProvider;
        if (rp?.__typename !== 'DeliveryRateDefinition' || !rp.price) { problems.push(`The rate "${md?.name ?? ''}" is calculated by a carrier, so it was not brought over.`); continue; }
        if (String(rp.price.currencyCode) !== storeCurrency) { problems.push(`The rate "${md?.name ?? ''}" is in ${rp.price.currencyCode}, not ${storeCurrency}: set it in Settings → Shipping.`); continue; }
        const price = Number(rp.price.amount);
        const conds: any[] = md?.methodConditions ?? [];
        if (!conds.length) { if (price === 0) freeEverywhere = true; else if (flat == null || price < flat) flat = price; continue; }
        const minOrder = conds.length === 1 && conds[0]?.field === 'TOTAL_PRICE' && conds[0]?.operator === 'GREATER_THAN_OR_EQUAL_TO' ? Number(conds[0]?.conditionCriteria?.amount) : null;
        if (price === 0 && minOrder && minOrder > 0) freeAbove = minOrder;
        else problems.push(`The rate "${md?.name ?? ''}" depends on weight or order value, so it was not brought over.`);
      }
      let price: number | null = null;
      if (freeEverywhere) price = 0;
      else if (flat != null) price = flat;
      else if (freeAbove != null) { price = 0; problems.push(`Free shipping starts at ${freeAbove} in Shopify and nothing else is offered below it: it came over as free at any amount. Check the price in Settings → Shipping.`); freeAbove = null; }
      const zones: MovedShippingZone[] = [];
      if (price != null) {
        for (const c of zn?.zone?.countries ?? []) {
          if (c?.code?.restOfWorld) { zones.push({ country: 'Rest of world', province: null, name: title, price, freeAbove }); continue; }
          if (!c?.code?.countryCode) { problems.push('A zone entry without a country was not brought over: add the countries you ship to.'); continue; }
          const provinces: any[] = c.provinces ?? [];
          if (provinces.length) for (const p of provinces) zones.push({ country: c.code.countryCode, province: String(p.name ?? p.code), name: title, price, freeAbove });
          else zones.push({ country: c.code.countryCode, province: null, name: title, price, freeAbove });
        }
      } else if (!problems.length) problems.push('No usable rate on this zone.');
      out.push({ ref: `Zone "${title}"`, zones, problems });
    }
  }
  return out;
}
