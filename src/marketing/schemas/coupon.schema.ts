import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type CouponDocument = Coupon & Document;

@Schema({ timestamps: true })
export class Coupon {
  // 'platform' coupons (admin-issued, e.g. WELCOME10) have no single store —
  // storeId/sellerId stay null and the code is looked up globally instead.
  @Prop({ type: String, enum: ['seller', 'platform'], default: 'seller' })
  scope: 'seller' | 'platform';

  @Prop({ type: String, default: null })
  storeId: string | null;

  @Prop({ type: String, default: null })
  sellerId: string | null;

  // set only for scope: 'platform' — which admin created it
  @Prop({ type: String, default: null })
  adminId: string | null;

  @Prop({ required: true, uppercase: true, trim: true })
  code: string;

  // 'bogo' = Buy X get Y, 'free_shipping' = free delivery (both keep discountValue 0).
  @Prop({ required: true, enum: ['percentage', 'fixed', 'bogo', 'free_shipping'] })
  discountType: 'percentage' | 'fixed' | 'bogo' | 'free_shipping';

  // What the code applies to. For 'bogo' this is what the customer must BUY.
  @Prop({ type: String, enum: ['order', 'products', 'collections'], default: 'order' })
  appliesTo: 'order' | 'products' | 'collections';

  @Prop({ type: [String], default: [] })
  productIds: string[];

  @Prop({ type: [String], default: [] })
  collectionIds: string[];

  // Fixed amount on products/collections: false = off every eligible item, true = once per order.
  @Prop({ type: Boolean, default: false })
  oncePerOrder: boolean;

  // Buy X get Y
  @Prop({ type: Number, default: null })
  buyQuantity: number | null;

  @Prop({ type: Number, default: null })
  getQuantity: number | null;

  @Prop({ type: Number, default: 100 })
  getDiscountPercent: number;

  @Prop({ type: String, enum: ['products', 'collections'], default: 'products' })
  getAppliesTo: 'products' | 'collections';

  @Prop({ type: [String], default: [] })
  getProductIds: string[];

  @Prop({ type: [String], default: [] })
  getCollectionIds: string[];

  @Prop({ type: Number, default: null })
  maxUsesPerOrder: number | null;

  // Free shipping: ISO country codes (empty = every country) and the highest delivery rate the code covers.
  @Prop({ type: [String], default: [] })
  shippingCountries: string[];

  @Prop({ type: Number, default: null })
  maxShippingRate: number | null;

  @Prop({ required: true })
  discountValue: number;

  // Only meaningful when discountType === 'fixed' (a 'percentage' value is
  // scale-free and needs no currency). For scope:'seller' coupons this is
  // the issuing store's own Store.baseCurrency; for scope:'platform'
  // coupons this is always 'USD' (the platform pivot — see
  // ExchangeRateService). Nullable at the schema level so pre-existing
  // fixed-value coupons (created before this field existed, back when
  // Checkout.currency was implicitly always 'USD') remain valid — the
  // one-time backfill sets any existing fixed-type coupon's currency to
  // 'USD' to match that historical implicit assumption exactly, not a
  // guess.
  @Prop({ type: String, default: null })
  currency: string | null;

  @Prop({ type: Number, default: null })
  minOrderAmount: number | null;

  @Prop({ type: Number, default: null })
  usageLimit: number | null;

  // Optional customer eligibility: only current members of this saved segment may redeem (null = everyone).
  @Prop({ type: String, default: null })
  customerSegmentId: string | null;

  @Prop({ type: Number, default: 0 })
  usageCount: number;

  // Times a buyer tried this code and was refused (expired, used up, not eligible...) - shown to the seller as a warning.
  @Prop({ type: Number, default: 0 })
  failedAttempts: number;

  @Prop({ type: Date, default: null })
  lastFailedAt: Date | null;

  @Prop({ type: String, default: null })
  lastFailReason: string | null;

  // Shopify "Minimum purchase requirements: minimum quantity of items" — counted on the items this coupon can discount.
  @Prop({ type: Number, default: null })
  minQuantity: number | null;

  // Shopify "Limit to one use per customer".
  @Prop({ type: Boolean, default: false })
  oncePerCustomer: boolean;

  // Shopify "Combinations": true (default, and every coupon created before this field) = the code works on items that
  // already carry an automatic discount. false = the code skips those items.
  @Prop({ type: Boolean, default: true })
  combinesWithAutomatic: boolean;

  // Shopify "Combinations" with other discount codes, per kind. A pair combines only when both allow each other.
  @Prop({ type: Boolean, default: false })
  combinesWithProduct: boolean;

  @Prop({ type: Boolean, default: false })
  combinesWithOrder: boolean;

  @Prop({ type: Boolean, default: false })
  combinesWithShipping: boolean;

  // Was previously 100%-missing — a coupon was either active from the
  // moment it was created or not at all, with no way to schedule a future
  // sale's code ahead of time (e.g. creating a Black Friday code in
  // October). null = active immediately, same "open-ended" convention
  // `AutomaticDiscount.startsAt` already uses.
  @Prop({ type: Date, default: null })
  startsAt: Date | null;

  @Prop({ type: Date, default: null })
  expiresAt: Date | null;

  @Prop({ type: Boolean, default: true })
  isActive: boolean;

  // G2.4: usable at the POS till. OFF by default — an existing online coupon is never silently honoured in-store.
  @Prop({ type: Boolean, default: false })
  posEnabled: boolean;

  @Prop({ type: Boolean, default: false })
  isDelete: boolean;
}

export const CouponSchema = SchemaFactory.createForClass(Coupon);

// Uniqueness is scope-specific: a seller's code only needs to be unique within
// their own store; a platform code (storeId null) must be unique globally.
CouponSchema.index(
  { storeId: 1, code: 1 },
  { unique: true, partialFilterExpression: { scope: 'seller' } },
);
CouponSchema.index(
  { code: 1 },
  { unique: true, partialFilterExpression: { scope: 'platform' } },
);
CouponSchema.index({ storeId: 1, isActive: 1 });
