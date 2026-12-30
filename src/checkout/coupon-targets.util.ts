import { toCountryCode } from '../common/country-code.util';
import { attachRuleVariants, extraRuleChecks, RULE_PRODUCT_FIELDS, type CollectionRuleSet, type RuleProduct } from '../common/collection-rules.util';

/**
 * Shopify discount-code types, as pure rules: which cart lines a code applies to, what "Buy X get Y" takes off, what a
 * fixed amount on products is worth, and when a free-shipping code may zero a delivery rate.
 */
export type CouponAppliesTo = 'order' | 'products' | 'collections';

export interface TargetProduct extends RuleProduct {
  id: string;
  categoryId?: string | null;
  subCategoryId?: string | null;
  tags?: string[];
  name?: string;
}

export interface TargetCollection {
  _id?: unknown;
  type?: string;
  productIds?: string[];
  rules?: CollectionRuleSet | null;
}

/** Same membership rules as the storefront collection page (CollectionsService.resolveProductIds). */
export function productInCollection(product: TargetProduct, collection: TargetCollection): boolean {
  if (collection.type !== 'automatic') return (collection.productIds ?? []).map(String).includes(product.id);
  const rules = collection.rules ?? {};
  const all = rules.matchType === 'all';
  const checks: boolean[] = [];
  if (rules.categoryId) {
    const wanted = String(rules.categoryId);
    checks.push(String(product.categoryId ?? '') === wanted || String(product.subCategoryId ?? '') === wanted);
  }
  const ruleTags = rules.tags ?? [];
  if (ruleTags.length > 0) {
    const tags = new Set(product.tags ?? []);
    checks.push(all ? ruleTags.every((t) => tags.has(t)) : ruleTags.some((t) => tags.has(t)));
  }
  const title = rules.titleContains?.trim();
  if (title) checks.push((product.name ?? '').toLowerCase().includes(title.toLowerCase()));
  checks.push(...extraRuleChecks(rules, product));
  // An automatic collection with no rules holds every product (the collection page does the same).
  if (checks.length === 0) return true;
  return all ? checks.every(Boolean) : checks.some(Boolean);
}

/** The set of product ids (from this cart) a "specific products / specific collections" target covers. */
export function targetedProductIds(
  target: { appliesTo?: CouponAppliesTo | null; productIds?: string[]; collectionIds?: string[] },
  products: TargetProduct[],
  collections: TargetCollection[],
): Set<string> {
  if (target.appliesTo === 'products') {
    const wanted = new Set((target.productIds ?? []).map(String));
    return new Set(products.filter((p) => wanted.has(p.id)).map((p) => p.id));
  }
  if (target.appliesTo === 'collections') {
    const wanted = new Set((target.collectionIds ?? []).map(String));
    const chosen = collections.filter((c) => wanted.has(String(c._id)));
    return new Set(products.filter((p) => chosen.some((c) => productInCollection(p, c))).map((p) => p.id));
  }
  return new Set(products.map((p) => p.id));
}

export interface PricedLine {
  quantity: number;
  totalPrice: number;
}

/** Fixed amount on specific products: off every eligible unit (Shopify default), or once per order. */
export function fixedProductDiscounts(lines: PricedLine[], amount: number, oncePerOrder: boolean, round: (n: number) => number): number[] {
  if (oncePerOrder) {
    const total = lines.reduce((s, l) => s + l.totalPrice, 0);
    const off = Math.min(amount, total);
    let left = round(off);
    return lines.map((l, i) => {
      const share = i === lines.length - 1 ? left : total > 0 ? round(off * (l.totalPrice / total)) : 0;
      left = round(left - share);
      return share;
    });
  }
  return lines.map((l) => round(Math.min(amount * l.quantity, l.totalPrice)));
}

/**
 * "Buy X get Y": every full group of `buyQuantity` bought units unlocks `getQuantity` discounted units. A unit is never
 * both the bought one and the discounted one. The cheapest "get" units are discounted. Returns the amount per line.
 */
export function buyXGetYDiscounts<T extends PricedLine>(
  lines: T[],
  isBuy: (line: T) => boolean,
  isGet: (line: T) => boolean,
  rule: { buyQuantity: number; getQuantity: number; percent: number; maxUsesPerOrder?: number | null },
  round: (n: number) => number,
): number[] {
  const out = lines.map(() => 0);
  if (rule.buyQuantity < 1 || rule.getQuantity < 1) return out;
  const units: { line: number; price: number; buy: boolean; get: boolean; used: boolean }[] = [];
  lines.forEach((l, line) => {
    const qty = Math.floor(l.quantity);
    for (let i = 0; i < qty; i++) units.push({ line, price: l.totalPrice / l.quantity, buy: isBuy(l), get: isGet(l), used: false });
  });
  const maxUses = rule.maxUsesPerOrder ?? Number.POSITIVE_INFINITY;
  for (let use = 0; use < maxUses; use++) {
    // Spend as "bought" the units that could not be the free ones first, then the most expensive.
    const buys = units.filter((u) => !u.used && u.buy).sort((a, b) => Number(a.get) - Number(b.get) || b.price - a.price).slice(0, rule.buyQuantity);
    if (buys.length < rule.buyQuantity) break;
    buys.forEach((u) => (u.used = true));
    const gets = units.filter((u) => !u.used && u.get).sort((a, b) => a.price - b.price).slice(0, rule.getQuantity);
    if (gets.length < rule.getQuantity) break;
    for (const u of gets) {
      u.used = true;
      out[u.line] = out[u.line] + u.price * (rule.percent / 100);
    }
  }
  return out.map((n) => round(n));
}

/** A free-shipping code zeroes a delivery fee only for the chosen countries and only up to the rate limit. */
export function freeShippingApplies(
  coupon: { shippingCountries?: string[]; maxShippingRate?: number | null },
  destinationCountry: string | null | undefined,
  feeInCouponCurrency: number,
): boolean {
  const countries = coupon.shippingCountries ?? [];
  const destination = toCountryCode(destinationCountry); // an address holds the country's name, the code list holds ISO codes
  if (countries.length > 0 && !(destination && countries.includes(destination))) return false;
  if (coupon.maxShippingRate != null && feeInCouponCurrency > coupon.maxShippingRate) return false;
  return true;
}

/** Which of `productIds` belong to any of these collections of the store (database-backed form of the rule above). */
export async function productsInCollections(
  models: { productModel: any; collectionModel: any; productVariantModel?: any },
  storeId: string,
  collectionIds: string[],
  productIds: string[],
): Promise<Set<string>> {
  if (!collectionIds.length || !productIds.length) return new Set();
  const [products, collections] = await Promise.all([
    models.productModel.find({ _id: { $in: productIds } }).select(`categoryId subCategoryId tags name ${RULE_PRODUCT_FIELDS}`).lean(),
    models.collectionModel.find({ _id: { $in: collectionIds }, storeId, isDelete: false }).select('type productIds rules').lean(),
  ]);
  const facts: TargetProduct[] = (products as any[]).map((p) => ({ id: String(p._id), categoryId: p.categoryId, subCategoryId: p.subCategoryId, tags: p.tags, name: p.name, vendor: p.vendor, merchantType: p.merchantType }));
  await attachRuleVariants(models.productVariantModel, facts.map((f) => ({ id: f.id, facts: f })), collections as TargetCollection[]);
  return targetedProductIds({ appliesTo: 'collections', collectionIds }, facts, collections as TargetCollection[]);
}

// ── Combining codes (Shopify "Combinations") ─────────────────────────────────
export type CouponClass = 'product' | 'order' | 'shipping';

export interface CombinableCoupon {
  code?: string;
  scope?: string;
  storeId?: string | null;
  discountType: string;
  appliesTo?: string | null;
  combinesWithProduct?: boolean;
  combinesWithOrder?: boolean;
  combinesWithShipping?: boolean;
}

export function couponClass(c: CombinableCoupon): CouponClass {
  if (c.discountType === 'free_shipping') return 'shipping';
  if (c.discountType === 'bogo' || (c.appliesTo && c.appliesTo !== 'order')) return 'product';
  return 'order';
}

const allows = (c: CombinableCoupon, other: CouponClass) =>
  (other === 'product' ? c.combinesWithProduct : other === 'order' ? c.combinesWithOrder : c.combinesWithShipping) === true;

/** A new code joins the applied ones only when every pair allows each other (same store; never two shipping codes; 5 + 1). */
export function canCombineCodes(applied: CombinableCoupon[], next: CombinableCoupon): boolean {
  if (applied.length === 0) return true;
  const kind = couponClass(next);
  const all = [...applied, next];
  if (all.some((c) => c.scope === 'platform' || String(c.storeId) !== String(next.storeId))) return false;
  if (all.filter((c) => couponClass(c) === 'shipping').length > 1) return false;
  if (all.filter((c) => couponClass(c) !== 'shipping').length > 5) return false;
  return applied.every((c) => allows(c, kind) && allows(next, couponClass(c)));
}

/** Product discounts first, then order discounts (on what is left), then shipping. */
export function sortByClass<T extends CombinableCoupon>(coupons: T[]): T[] {
  const rank = { product: 0, order: 1, shipping: 2 };
  return [...coupons].sort((a, b) => rank[couponClass(a)] - rank[couponClass(b)]);
}

/** The codes on a checkout or order (older rows only have the single `couponCode`). */
export function appliedCodes(row: { couponCodes?: string[] | null; couponCode?: string | null } | null | undefined): string[] {
  if (row?.couponCodes?.length) return [...row.couponCodes];
  return row?.couponCode ? [row.couponCode] : [];
}
