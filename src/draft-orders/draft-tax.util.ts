/**
 * Shopify "calculate tax automatically" for a draft order: the store's own tax settings applied the way checkout
 * applies them (regions, overrides, tax-inclusive prices, per-variant "charge tax", tax on shipping, exempt customers).
 */
import {
  baseTaxRate, collectionIdsForProduct, isTaxCollectionOff, pricesIncludeTaxFor, resolveItemTaxRate, splitLineTax,
  type StoreTaxConfig, type TaxItemContext,
} from '../tax/tax-rules.util';
import { attachRuleVariants, RULE_PRODUCT_FIELDS } from '../common/collection-rules.util';
import { taxExemptStoreIds } from '../common/tax-exempt.util';

export interface DraftTaxInput {
  items: { productId: string; variantId?: string | null; custom?: boolean; taxable?: boolean; unitPrice: number; quantity: number }[];
  discountAmount: number;
  shippingAmount: number;
  customerId?: string | null;
  shippingAddress?: { country?: string | null; state?: string | null } | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** The address's country, else the store's own (stored as a code; tax regions are saved by name). */
export function draftTaxAddress(store: { country?: string | null }, address?: DraftTaxInput['shippingAddress']) {
  if (address?.country) return { country: address.country, state: address.state ?? null };
  let name: string | null = null;
  try { name = store.country ? new Intl.DisplayNames(['en'], { type: 'region' }).of(store.country) ?? null : null; } catch { name = null; }
  return { country: name, state: address?.state ?? null };
}

export async function computeDraftTax(repos: any, storeId: string, input: DraftTaxInput): Promise<{ taxAmount: number; includedTaxAmount: number }> {
  const none = { taxAmount: 0, includedTaxAmount: 0 };
  const store: any = await repos.storeModel.findById(storeId).select('taxRate taxRegions taxPricesIncludeTax taxOverrides taxRegistered taxShipping country').lean();
  if (!store || isTaxCollectionOff(store)) return none;
  if ((await taxExemptStoreIds(repos.storeCustomerMetaModel, input.customerId, [storeId])).size) return none;

  const cfg = store as StoreTaxConfig;
  const address = draftTaxAddress(store, input.shippingAddress);
  const included = pricesIncludeTaxFor(cfg, address);
  const real = input.items.filter((i) => !i.custom);
  const variantIds = [...new Set(real.map((i) => i.variantId).filter(Boolean))];
  const variants: any[] = variantIds.length ? await repos.productVariantModel.find({ _id: { $in: variantIds } }).select('taxable').lean() : [];
  const nonTaxable = new Set(variants.filter((v) => v.taxable === false).map((v) => String(v._id)));

  const info = new Map<string, TaxItemContext>();
  if ((cfg.taxOverrides ?? []).length > 0 && real.length > 0) {
    const [products, collections]: any[][] = await Promise.all([
      repos.productModel.find({ _id: { $in: real.map((i) => i.productId) } }).select(`categoryId subCategoryId name tags ${RULE_PRODUCT_FIELDS}`).lean(),
      repos.collectionModel.find({ storeId, isDelete: false }).select('storeId productIds type rules').lean(),
    ]);
    const facts = products.map((p: any) => ({ id: String(p._id), categoryId: p.categoryId ? String(p.categoryId) : null, subCategoryId: p.subCategoryId ? String(p.subCategoryId) : null, name: p.name ?? '', tags: p.tags ?? [], vendor: p.vendor, merchantType: p.merchantType }));
    await attachRuleVariants(repos.productVariantModel, facts.map((f) => ({ id: f.id, facts: f })), collections);
    for (const product of facts) {
      info.set(product.id, { categoryId: product.categoryId, subCategoryId: product.subCategoryId, collectionIds: collectionIdsForProduct(product, collections) });
    }
  }

  // The discount is shared over the lines by value, so tax is worked out on what is really charged.
  const gross = input.items.reduce((s, i) => s + i.unitPrice * i.quantity, 0);
  const keep = gross > 0 ? Math.max(0, gross - input.discountAmount) / gross : 0;
  let added = 0;
  let inside = 0;
  for (const item of input.items) {
    const taxable = item.custom ? item.taxable !== false : !nonTaxable.has(String(item.variantId));
    const rate = resolveItemTaxRate(cfg, address, { ...(info.get(String(item.productId)) ?? {}), taxable });
    const split = splitLineTax(r2(item.unitPrice * item.quantity * keep), rate, included);
    added += split.added;
    inside += split.included;
  }
  if (store.taxShipping && input.shippingAmount > 0) {
    const split = splitLineTax(input.shippingAmount, baseTaxRate(cfg, address), included);
    added += split.added;
    inside += split.included;
  }
  return { taxAmount: r2(added), includedTaxAmount: r2(inside) };
}
