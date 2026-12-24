/* eslint-disable prettier/prettier */
import '../../common/schema-types/minor-money';
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { attachResourceHooks, stockUpdateMatters } from '../../common/resource-events';
import { Document } from 'mongoose';

export type ProductVariantDocument = ProductVariant & Document;

@Schema({ timestamps: true })
export class ProductVariant {

  @Prop({ type: String, required: true })
  productId: string;

  /**
   * The owning store, copied from the product (a variant used to be reachable only through its product, so "is this SKU
   * already used in my store?" needed a join). Required on every NEW variant; older rows are filled in at boot by
   * CatalogIntegrityService. Never client-supplied.
   */
  @Prop({ type: String, default: null })
  storeId: string | null;

  @Prop({ required: true })
  sku: string;

  @Prop({ type: String, default: null })
  barcode: string | null;

  /** The barcode an ARCHIVED variant had (archiving releases it from the store-unique index; nothing reads it for selling). */
  @Prop({ type: String, default: null })
  archivedBarcode?: string | null;

  @Prop({ required: true })
  price: number;

  // Denominated in the owning Store's baseCurrency at the moment this
  // variant was created — stamped server-side by
  // ProductVariantsService/ProductsService, never client-supplied, and
  // immutable afterwards (a store's currency itself is locked once its
  // first product exists — see StoreService.createStore). Nullable at the
  // schema level only so pre-existing variants created before this field
  // existed remain readable/writable without a forced migration; the
  // one-time backfill sets them all to 'PKR' (see migration script —
  // Solvexo was Pakistan-only until this field was introduced, so this is a
  // label, never a numeric reinterpretation of `price`).
  @Prop({ type: String, default: null })
  currency: string | null;

  @Prop({ type: Number, default: null })
  compareAtPrice!: number | null;

  // physical only — arbitrary seller-defined attributes (Color, Size,
  // Material, etc). Every active (isDelete:false) variant on a given
  // product must use the same set of attribute names — enforced in
  // ProductVariantsService/ProductsService, not at the schema level.
  @Prop({ type: [{ name: String, value: String }], default: [] })
  options!: { name: string; value: string }[];

  @Prop({ default: 0 })
  stock: number;

  // Real-time "already reserved by a paid-but-not-yet-shipped order" pool —
  // added alongside the reserve-at-checkout / decrement-at-shipment model
  // (see PaymentService.createOrder and OrdersService.updateSellerOrderStatus).
  // `stock` itself only ever decreases once the seller marks an order
  // "shipped" — until then, the reserved quantity lives here instead, so
  // `stock` still reflects genuine on-hand inventory. Everywhere that needs
  // "can this still be sold right now" must read `stock - committedStock`
  // (the Inventory page's "Available" column), never raw `stock` alone.
  @Prop({ default: 0 })
  committedStock: number;

  // Units physically on-hand but NOT sellable — damaged-on-receipt (see
  // PurchaseOrdersService.receive), or a return marked "damaged" instead of
  // restocked (see RefundRequestService.approve). Kept as a real, visible
  // bucket rather than just deleting the units on a negative adjustment, so
  // a seller can later file a supplier-return claim or do an explicit
  // "write off" (its own audited action) instead of the loss being
  // untraceable. `available` = stock - committedStock - damagedStock.
  @Prop({ default: 0 })
  damagedStock: number;

  // Units shipped out of a source location but not yet received at their
  // destination (InventoryService.shipTransfer/receiveTransfer) — genuinely
  // owned, genuinely not sitting in any location's sellable row right now.
  // `stock` (the aggregate total) INCLUDES this — it's still real on-hand
  // inventory, just physically in transit — so the true invariant is
  // `stock = sum(VariantLocationStock rows for this variant) + inTransitStock`,
  // and `available = stock - committedStock - damagedStock - inTransitStock`.
  @Prop({ default: 0 })
  inTransitStock: number;

  // Units sitting in lots whose expiry date has passed (kept by common/expired-stock.util.ts). Still on-hand until written off,
  // but never sellable: subtracted in common/stock-availability.util.ts like damagedStock.
  @Prop({ default: 0 })
  expiredStock: number;

  // The next upcoming lot expiries ([{ at, units }], earliest first — common/expired-stock.util.ts). Units whose `at` has passed are
  // treated as expired by the availability expression at that very moment (via $$NOW), without waiting for a refresh.
  @Prop({ type: [{ _id: false, at: Date, units: Number }], default: [] })
  expiryBuckets: { at: Date; units: number }[];

  // Per-SKU override of the store's single `lowStockThreshold` — null falls
  // back to the store-wide value (same nullable-override convention as
  // Store.enabledCurrencies). Lets a fast-moving SKU and a slow-moving one
  // each get a threshold that actually matches their own sell-through rate.
  @Prop({ type: Number, default: null })
  reorderPoint: number | null;

  // Weighted-average unit cost — recomputed on every Purchase Order receipt
  // (`newAvgCost = (existingQty*existingCost + receivedQty*unitCost) /
  // (existingQty+receivedQty)`), never simply overwritten with the latest
  // receipt's cost — a single "last cost" field would misstate valuation/
  // margin the moment two receipts at different prices exist. Also
  // manually editable (Edit Product) for a seller who never uses Purchase
  // Orders. Null until a cost is ever recorded — inventory valuation only
  // sums SKUs that actually have one, never assumes 0.
  @Prop({ type: Number, default: null })
  costPrice: number | null;

  // G3.0 integer twin of `costPrice` (minor units of the store's currency) — dual-written wherever costPrice is written
  @Prop({ type: 'MinorMoney', default: null })
  costPriceMinor: number | null;

  // physical only — when true, `stock` is ignored everywhere (cart, checkout,
  // payment, POS, inventory dashboard) and the product is always purchasable.
  @Prop({ default: false })
  unlimitedStock: boolean;

  // L7: sold by weight/volume — the POS may sell a fractional quantity (up to 3 decimals, e.g. 0.350 kg) of this variant. Default false: ordinary items sell whole units.
  @Prop({ default: false })
  soldByWeight: boolean;

  // digital "versions" only — indexes into product.digital.files that this version delivers (Basic / Pro ...).
  // Empty = every file (products without versions, and all older data). See common/digital-file-scope.util.ts.
  @Prop({ type: [Number], default: [] })
  digitalFileIndexes: number[];

  // Real business-policy toggle (Shopify's "Continue selling when out of
  // stock" equivalent) — deliberately scoped to the ONLINE CHECKOUT
  // reservation path only (see PaymentService.createOrder's reserve step
  // and CheckoutService's pre-flight checks), never to manual Inventory-page
  // adjustments (those stay strict, non-negative, everywhere — a seller
  // correcting/counting stock has no "backorder" concept) and never to POS
  // (an in-person sale hands over a physical item that must actually be
  // there — allowing a POS sale to go negative would misrepresent a real
  // handoff). When true, a checkout reservation is allowed to push
  // `committedStock` past `stock` — the order's affected line item(s) are
  // flagged `isBackordered: true` (see Order/SellerOrder item schema) so the
  // seller/buyer both see it was oversold on purpose, not by a bug. Default
  // false reproduces the platform's original strict-everywhere behavior for
  // every existing variant.
  @Prop({ default: false })
  allowBackorder: boolean;

  // Pre-order (Shopify purchase-option parity, no deposits): sellable at 0 stock until `expectedDate`; `sold` counts units
  // sold under it (race-safe $inc against `limit`). null on every pre-existing variant.
  @Prop({ type: Object, default: null })
  preorder: { enabled: boolean; expectedDate: Date | null; limit: number | null; message: string | null; sold: number } | null;

  // Opt-in real batch/lot tracking (see StockLot schema) — when true,
  // Purchase Order receiving creates real lot rows instead of only updating
  // this variant's weighted-average `costPrice`, and stock-leaving actions
  // (manual adjustment, sale-time decrement) consume the oldest lot(s)
  // first (FIFO/FEFO). Default false preserves the existing weighted-
  // average-only behavior for every variant that doesn't need this.
  @Prop({ default: false })
  trackLots: boolean;

  // Opt-in real per-unit serial-number tracking (see StockUnit schema) —
  // when true, Purchase Order receiving asks for one serial number per
  // unit received. Default false — most SKUs are fungible and never need
  // per-unit identity.
  @Prop({ default: false })
  trackSerials: boolean;

  @Prop({ type: String, default: null })
  shippingWeight!: string | null;

  // Package dimensions in cm (optional) — Shopify variant "Package dimensions".
  @Prop({ type: Number, default: null })
  length!: number | null;

  @Prop({ type: Number, default: null })
  width!: number | null;

  @Prop({ type: Number, default: null })
  height!: number | null;

  // Shopify "Customs information" (optional) — used to build the customs declaration of an
  // international shipping label. ISO-3166 alpha-2 origin + HS code (6-10 digits, dots allowed).
  @Prop({ type: String, default: null })
  countryOfOrigin!: string | null;

  @Prop({ type: String, default: null })
  hsCode!: string | null;

  @Prop({ type: String, default: null })
  customsDescription!: string | null;

  // Shopify "Charge tax on this product": false = never taxed at checkout (no added and no extracted tax).
  @Prop({ type: Boolean, default: true })
  taxable!: boolean;

  @Prop({ type: [String], default: [] })
  images: string[];

  // Optional video for this variant (uploaded file or YouTube / Vimeo link); falls back to the product's video.
  @Prop({ type: String, default: '' })
  videoUrl: string;

  @Prop({ default: false })
  isDefault!: boolean;

  @Prop({ enum: ['active', 'inactive'], default: 'active' })
  status!: string;

  @Prop({ default: false })
  isDelete!: boolean;
}

export const ProductVariantSchema = SchemaFactory.createForClass(ProductVariant);

import { applyPriceHistoryHooks } from '../variant-price-history.hooks';

// keeps a short history of price changes (used to verify prices charged by offline POS sales)
applyPriceHistoryHooks(ProductVariantSchema);

ProductVariantSchema.index({ productId: 1 });
ProductVariantSchema.index({ sku: 1 });
// L1: the till's delta catalogue sync (GET api/pos/sync/:storeId/catalog) reads variants by store + updatedAt
ProductVariantSchema.index({ storeId: 1, updatedAt: 1 });
// A SKU identifies ONE live variant inside a store (Shopify: "SKU must be unique" is the merchant's inventory key). Partial, so
// deleted variants release their SKU and rows that predate `storeId` are not indexed until CatalogIntegrityService fills them in.
ProductVariantSchema.index(
  { storeId: 1, sku: 1 },
  { unique: true, partialFilterExpression: { isDelete: false, storeId: { $type: 'string' }, sku: { $gt: '' } }, name: 'storeId_1_sku_1_unique_live' },
);
// Case-insensitive SKU rule (Shopify treats `sku-1` and `SKU-1` as the same SKU). OPT-IN with env SKU_CASE_INSENSITIVE=on because it
// makes CatalogIntegrityService rename live SKUs that differ only in case (`-D<n>` suffix) before this index can build; the exact-case
// index above stays until the rule is switched on everywhere.
if (process.env.SKU_CASE_INSENSITIVE === 'on') {
  ProductVariantSchema.index(
    { storeId: 1, sku: 1 },
    {
      unique: true,
      collation: { locale: 'en', strength: 2 },
      partialFilterExpression: { isDelete: false, storeId: { $type: 'string' }, sku: { $gt: '' } },
      name: 'storeId_1_sku_1_unique_live_ci',
    },
  );
}
ProductVariantSchema.index({ barcode: 1 }, { sparse: true });
// A barcode identifies ONE live variant inside a store (a scanner must resolve to one item). Partial like the SKU index: deleted variants release
// the code, rows without storeId / barcode are not indexed. The existing duplicates (if any) must be cleaned BEFORE this index can build — run
// `npx ts-node scripts/report-duplicate-barcodes.ts` first (it only reports; it never changes data).
ProductVariantSchema.index(
  { storeId: 1, barcode: 1 },
  { unique: true, partialFilterExpression: { isDelete: false, storeId: { $type: 'string' }, barcode: { $gt: '' } }, name: 'storeId_1_barcode_1_unique_live' },
);
ProductVariantSchema.set('toJSON', { getters: true, virtuals: false }); // G3.0: costPriceMinor (a MinorMoney) serialises as a plain integer
ProductVariantSchema.set('toObject', { getters: true, virtuals: false });

// Merchant webhooks: stock movements signal inventory.changed (common/resource-events.ts).
attachResourceHooks(ProductVariantSchema, 'variant_stock', { matters: stockUpdateMatters, onUpdate: true });
