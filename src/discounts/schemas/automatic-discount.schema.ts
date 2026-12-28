import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type AutomaticDiscountDocument = AutomaticDiscount & Document;

/**
 * A seller's own no-code, auto-applied discount — the piece the manual
 * Coupon system doesn't cover (a buyer never types anything; it's resolved
 * server-side at checkout creation, same layer as an admin platform
 * Campaign — see CheckoutService.createCheckout's discount pass). Scoped
 * to the seller's own store, unlike Campaign (admin-created, seller opts in).
 */
@Schema({ timestamps: true })
export class AutomaticDiscount {
  @Prop({ required: true })
  storeId: string;

  @Prop({ required: true, trim: true })
  name: string;

  // 'bogo'/'free_shipping' were previously 100% unsupported — every seller
  // automatic discount could only ever be a plain percentage/fixed-amount
  // off. 'bogo' uses buyQuantity/getQuantity/getDiscountPercent below;
  // 'free_shipping' ignores discountValue entirely (see checkout.service.ts
  // #addShippingInCheckout, the only place it's actually consumed) and is
  // restricted to target:'store' at creation time — "free shipping if you
  // buy this specific product" isn't a coherent effect since shipping is a
  // whole-checkout amount, not a per-item one.
  @Prop({
    required: true,
    enum: ['percentage', 'fixed', 'bogo', 'free_shipping'],
  })
  discountType: 'percentage' | 'fixed' | 'bogo' | 'free_shipping';

  @Prop({ required: true })
  discountValue: number;

  // Only meaningful when discountType === 'bogo' — e.g. buyQuantity:2,
  // getQuantity:1, getDiscountPercent:100 = "buy 2 get 1 free"; a smaller
  // getDiscountPercent gives a partial discount on the "get" units instead
  // (e.g. 50 = "buy 2 get 1 half off").
  @Prop({ type: Number, default: null })
  buyQuantity: number | null;

  @Prop({ type: Number, default: null })
  getQuantity: number | null;

  @Prop({ type: Number, default: 100 })
  getDiscountPercent: number;

  // Only meaningful when discountType === 'fixed' — the issuing store's own
  // baseCurrency, same convention as Coupon.currency for a seller coupon.
  @Prop({ type: String, default: null })
  currency: string | null;

  @Prop({
    required: true,
    enum: ['store', 'category', 'products', 'collections'],
    default: 'store',
  })
  target: 'store' | 'category' | 'products' | 'collections';

  // Only meaningful when target === 'collections'.
  @Prop({ type: [String], default: [] })
  collectionIds: string[];

  // Only meaningful when target === 'category'.
  @Prop({ type: [String], default: [] })
  categoryIds: string[];

  // Only meaningful when target === 'products'.
  @Prop({ type: [String], default: [] })
  productIds: string[];

  @Prop({ type: Number, default: null })
  minOrderAmount: number | null;

  // null = starts immediately / never ends — same "open-ended" convention as
  // Coupon.expiresAt: null.
  @Prop({ type: Date, default: null })
  startsAt: Date | null;

  @Prop({ type: Date, default: null })
  endsAt: Date | null;

  // Optional customer eligibility: only members of this saved segment get the discount (evaluated at checkout).
  // null = everyone (every pre-existing discount).
  @Prop({ type: String, default: null })
  customerSegmentId: string | null;

  // Shopify "Combinations": true (default, and every discount created before this field) = a discount code may also be used
  // on the items this discount covers. false = those items are skipped by discount codes.
  @Prop({ type: Boolean, default: true })
  combinesWithCoupons: boolean;

  // L5 — till-only promotion rules (see PROMOTIONS_ADMIN_API.md): { kind: 'quantity_tier'|'bundle_price'|'time_window'|'standard', tiers, bundle*, days, fromTime, toTime,
  // exclusive, onlyPos }. null for every pre-existing discount. `onlyPos:true` hides it from the storefront checkout.
  @Prop({ type: Object, default: null })
  pos: Record<string, any> | null;

  @Prop({ type: Boolean, default: true })
  isActive: boolean;

  @Prop({ type: Boolean, default: false })
  isDelete: boolean;
}

export const AutomaticDiscountSchema =
  SchemaFactory.createForClass(AutomaticDiscount);

AutomaticDiscountSchema.index({ storeId: 1, isActive: 1 });
