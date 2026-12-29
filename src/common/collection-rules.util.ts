/**
 * The automatic-collection conditions that are not category / tag / title: vendor, product type, price and stock.
 * One definition, so the collection page, discount codes and tax overrides always agree on who is a member.
 */
import { availableStock } from './stock-availability.util';

export interface CollectionRuleSet {
  categoryId?: string | null;
  tags?: string[];
  matchType?: 'all' | 'any';
  titleContains?: string | null;
  vendor?: string | null;
  productType?: string | null;
  priceMin?: number | null;
  priceMax?: number | null;
  inStock?: boolean | null;
}

export interface RuleVariant {
  productId?: string; price?: number | null; unlimitedStock?: boolean | null; stock?: number | null; committedStock?: number | null;
  damagedStock?: number | null; inTransitStock?: number | null; expiredStock?: number | null; expiryBuckets?: any[] | null;
}
export interface RuleProduct { vendor?: string | null; merchantType?: string | null; variants?: RuleVariant[] }

/** Fields to load for the checks below. */
export const RULE_PRODUCT_FIELDS = 'vendor merchantType';
export const RULE_VARIANT_FIELDS = 'productId price unlimitedStock stock committedStock damagedStock inTransitStock expiredStock expiryBuckets';

const same = (a: unknown, b: unknown) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
const isNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

export const hasPriceRule = (r: CollectionRuleSet) => isNum(r.priceMin) || isNum(r.priceMax);
export const needsVariants = (r: CollectionRuleSet | null | undefined) => !!r && (hasPriceRule(r) || r.inStock === true);

export const variantInStock = (v: RuleVariant) => v.unlimitedStock === true || availableStock(v) > 0;

/** One true/false per condition the seller set. A price range is one condition: some variant lies inside it. */
export function extraRuleChecks(rules: CollectionRuleSet, product: RuleProduct): boolean[] {
  const checks: boolean[] = [];
  if (rules.vendor?.trim()) checks.push(same(product.vendor, rules.vendor));
  if (rules.productType?.trim()) checks.push(same(product.merchantType, rules.productType));
  if (hasPriceRule(rules)) {
    checks.push((product.variants ?? []).some((v) => isNum(v.price) && (!isNum(rules.priceMin) || v.price >= rules.priceMin) && (!isNum(rules.priceMax) || v.price <= rules.priceMax)));
  }
  if (rules.inStock === true) checks.push((product.variants ?? []).some(variantInStock));
  return checks;
}

/** Loads variants onto the products, only when one of these collections asks about price or stock. */
export async function attachRuleVariants<T extends RuleProduct>(variantModel: any, products: { id: string; facts: T }[], collections: { type?: string; rules?: CollectionRuleSet | null }[]): Promise<void> {
  if (!variantModel || !products.length || !collections.some((c) => c.type === 'automatic' && needsVariants(c.rules))) return;
  const rows: RuleVariant[] = await variantModel.find({ productId: { $in: products.map((p) => p.id) }, isDelete: false }).select(RULE_VARIANT_FIELDS).lean();
  const byProduct = new Map<string, RuleVariant[]>();
  for (const v of rows) byProduct.set(String(v.productId), [...(byProduct.get(String(v.productId)) ?? []), v]);
  for (const p of products) p.facts.variants = byProduct.get(p.id) ?? [];
}
