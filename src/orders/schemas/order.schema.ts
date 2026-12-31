import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import { emitOrderChanged, updateTouchesPaymentOrStatus } from '../../common/order-events';
import { FxSnapshot, FxSnapshotSchema } from '../../exchange-rate/schemas/exchange-rate.schema';

export type OrderDocument = HydratedDocument<Order>;

/** Shippo RETURN label bought by the seller for an approved return (buyer -> store). Cost/rate id are seller-only. */
@Schema({ _id: false })
export class ReturnLabel {
  @Prop({ type: String, default: null }) labelUrl: string | null;
  @Prop({ type: String, default: null }) trackingNumber: string | null;
  @Prop({ type: String, default: null }) trackingUrl: string | null;
  @Prop({ type: String, default: null }) carrier: string | null;
  @Prop({ type: Number, default: null }) cost: number | null;
  @Prop({ type: String, default: null }) currency: string | null;
  @Prop({ type: String, default: null }) rateId: string | null;
  @Prop({ type: Date, default: null }) purchasedAt: Date | null;
}

export const ReturnLabelSchema = SchemaFactory.createForClass(ReturnLabel);

@Schema({ _id: true })
export class OrderItem {
  /** L3: units of this line returned at a till (cross-channel return). Additive; storefront code never reads it. */
  @Prop({ type: Number, default: 0 })
  posReturnedQty: number;

  @Prop({ type: String, required: true })
  productId: string;

  @Prop({ type: String, default: null })
  variantId: string | null;

  // A draft order's custom item: not a catalog product (no stock, no reviews).
  @Prop({ type: Boolean, default: false })
  custom?: boolean;

  // Product bundles (common/bundle.util.ts): snapshot of the components at purchase time (per ONE bundle).
  @Prop({ type: [{ _id: false, productId: String, variantId: String, quantity: Number, name: { type: String, default: null } }], default: [] })
  bundleComponents: { productId: string; variantId: string; quantity: number; name?: string | null }[];

  // Pre-order (variant `preorder`): this unit was sold as a pre-order; the expected date/message are snapshots.
  @Prop({ type: Boolean, default: false })
  isPreorder: boolean;

  @Prop({ type: Date, default: null })
  preorderExpectedDate: Date | null;

  @Prop({ type: String, default: null })
  preorderMessage: string | null;


  @Prop({ type: String, enum: ['physical', 'digital'], required: true })
  type: string;

  // The product's own category — 'educational' collapses to `type: 'digital'` above
  // for fulfillment purposes, but is kept here too so order history/labels can
  // still say "Educational" instead of a generic "Digital". Absent on orders
  // placed before this field existed — display code must fall back to `type`.
  @Prop({
    type: String,
    enum: ['physical', 'digital', 'educational'],
    default: null,
  })
  productType: string | null;

  // snapshot fields
  @Prop({ type: String, required: true })
  name: string;

  @Prop({ type: String, default: null })
  image: string | null;

  @Prop({ type: String, default: null })
  sku: string | null;

  @Prop({ type: [{ name: String, value: String }], default: [] })
  options: { name: string; value: string }[];

  @Prop({ type: String, default: null })
  licenseType: string | null;

  @Prop({ required: true })
  quantity: number;

  @Prop({ required: true })
  price: number;

  @Prop({ required: true })
  totalPrice: number;

  // Quantity offer that priced this line ("2 PCS"), kept for receipts.
  @Prop({ type: String, default: null })
  quantityOfferLabel: string | null;

  @Prop({ type: Number, default: 0 })
  quantityOfferDiscountUSD: number;

  // Set only when a subscriber discount was applied at checkout — kept for
  // order-history display ("member savings: $X") and seller analytics.
  @Prop({ type: Number, default: null })
  originalPrice: number | null;

  @Prop({ type: Number, default: 0 })
  subscriberDiscountUSD: number;

  // Coupon discount allocated to this line at checkout — see
  // CheckoutItem.couponDiscountUSD, copied through at order creation.
  @Prop({ type: Number, default: 0 })
  couponDiscountUSD: number;

  // Gift card discount allocated to this line at checkout — see
  // Gift card product line: the face value of each card (see CheckoutItem.giftCardValue).
  @Prop({ type: Number, default: null })
  giftCardValue: number | null;

  @Prop({ type: { _id: false, recipientEmail: String, recipientName: String, message: String, sendOn: String }, default: null })
  giftRecipient: { recipientEmail: string; recipientName: string | null; message: string | null; sendOn: string | null } | null;

  // CheckoutItem.giftCardDiscountUSD, copied through at order creation.
  @Prop({ type: Number, default: 0 })
  giftCardDiscountUSD: number;

  // Store credit allocated to this line at checkout — see CheckoutItem.storeCreditDiscountUSD.
  @Prop({ type: Number, default: 0 })
  storeCreditDiscountUSD: number;

  // Automatic platform-campaign discount allocated to this line at checkout —
  // see CheckoutItem.campaignId/campaignDiscountUSD, copied through as-is.
  @Prop({ type: String, default: null })
  campaignId: string | null;

  @Prop({ type: Number, default: 0 })
  campaignDiscountUSD: number;

  // A seller's own no-code automatic discount (DiscountsService) allocated
  // to this line at checkout — see CheckoutItem.autoDiscountId/autoDiscountUSD.
  @Prop({ type: String, default: null })
  autoDiscountId: string | null;

  @Prop({ type: Number, default: 0 })
  autoDiscountUSD: number;

  // This line's share of its store's tax, copied through from
  // CheckoutItem.taxUSD at order-creation time — see that field's own doc
  // comment. Included in SellerOrder.taxAmount/settlementAmount so the
  // seller actually receives the tax money they're responsible for
  // remitting to their own government (Solvexo has no tax-filing engine of
  // its own — same real-world division of responsibility as Shopify).
  @Prop({ type: Number, default: 0 })
  taxUSD: number;

  // Tax already CONTAINED in this line's price (tax-inclusive store) — see CheckoutItem.includedTaxUSD. Not added to totals.
  @Prop({ type: Number, default: 0 })
  includedTaxUSD: number;

  // Who bears campaignDiscountUSD — see Campaign.sponsorType /
  // CheckoutItem.campaignSponsorType. 'platform' means this line's discount
  // was reimbursed to the seller (see SellerOrder.platformSponsoredDiscountUSD),
  // not absorbed out of their own payout.
  @Prop({ type: String, enum: ['seller', 'platform'], default: null })
  campaignSponsorType: 'seller' | 'platform' | null;

  // cancel/refund item-level pe
  @Prop({
    type: String,
    enum: [
      'pending',
      'processing',
      'shipped',
      'delivered',
      'completed',
      'cancelled',
      'refunded',
    ],
    default: 'pending',
  })
  status: string;

  @Prop({ type: Date, default: null })
  cancelledAt: Date | null;

  @Prop({ type: String, default: null })
  cancelReason: string | null;

  @Prop({ default: 0 })
  refundedAmount: number;

  @Prop({ default: 0 })
  downloadCount!: number;

  // return fields
  @Prop({
    type: String,
    // Shopify flow: requested -> approved -> received -> refunded | exchanged (rejected / closed end it early).
    // Pre-flow data: `approved` + refundedAmount>0 (or exchangeOrderId) = already refunded (see common/return-status.util.ts).
    enum: ['none', 'requested', 'approved', 'rejected', 'received', 'refunded', 'exchanged', 'closed'],
    default: 'none',
  })
  returnStatus!: string;

  // Units the buyer is sending back; null = the whole line.
  @Prop({ type: Number, default: null })
  returnQuantity!: number | null;

  @Prop({ type: Date, default: null })
  returnApprovedAt!: Date | null;

  @Prop({ type: Date, default: null })
  returnReceivedAt!: Date | null;

  // What the seller did with the returned units when marking them received.
  @Prop({ type: String, enum: ['restock', 'damaged', 'none', null], default: null })
  returnRestock!: string | null;

  @Prop({ type: Date, default: null })
  returnResolvedAt!: Date | null;

  @Prop({ type: String, enum: ['refund', 'exchange', 'closed', null], default: null })
  returnResolution!: string | null;

  // Where a refund went: 'original' payment method or 'store_credit'.
  @Prop({ type: String, default: null })
  returnRefundTo!: string | null;

  @Prop({ type: String, default: null })
  returnReason!: string | null;

  @Prop({ type: Date, default: null })
  returnRequestedAt!: Date | null;

  @Prop({ type: String, default: null })
  returnRejectReason!: string | null;

  @Prop({ type: ReturnLabelSchema, default: null })
  returnLabel!: ReturnLabel | null;

  // Shopify exchange: set when this return line was resolved by an EXCHANGE (the replacement order's id / number).
  @Prop({ type: String, default: null })
  exchangeOrderId!: string | null;

  @Prop({ type: String, default: null })
  exchangeOrderNumber!: string | null;
}

export const OrderItemSchema = SchemaFactory.createForClass(OrderItem);

@Schema({ _id: false })
export class OrderTracking {
  @Prop({ type: String, default: null })
  carrier: string | null;

  @Prop({ type: String, default: null })
  trackingNumber: string | null;

  @Prop({ type: String, default: null })
  trackingUrl: string | null;

  // Merchant-only shipping-label details (Shippo purchase). Stripped from every
  // buyer-facing order response (see toBuyerSafeOrder). Absent on older orders.
  @Prop({ type: String, default: null })
  labelUrl?: string | null;

  @Prop({ type: String, default: null })
  labelRateId?: string | null;

  @Prop({ type: Number, default: null })
  labelCost?: number | null;

  @Prop({ type: String, default: null })
  labelCurrency?: string | null;

  @Prop({ type: Date, default: null })
  labelPurchasedAt?: Date | null;
}

export const OrderTrackingSchema = SchemaFactory.createForClass(OrderTracking);

/** One line of a shipment: which order line (OrderItem._id) and how many units of it. */
@Schema({ _id: false })
export class ShipmentItem {
  @Prop({ type: String, required: true })
  itemId: string;

  @Prop({ type: Number, required: true, min: 1 })
  quantity: number;
}

export const ShipmentItemSchema = SchemaFactory.createForClass(ShipmentItem);

/** Shopify "fulfillment": a subset (or all) of a sub-order's unit quantities leaving together with one tracking record. */
@Schema({ _id: true })
export class Shipment {
  @Prop({ type: [ShipmentItemSchema], default: [] })
  items: ShipmentItem[];

  @Prop({ type: OrderTrackingSchema, default: null })
  tracking: OrderTracking | null;

  @Prop({ type: Date, default: null })
  shippedAt: Date | null;

  @Prop({ type: Date, default: null })
  deliveredAt: Date | null;

  @Prop({ type: Date, default: null })
  createdAt: Date | null;
}

export const ShipmentSchema = SchemaFactory.createForClass(Shipment);

// ek store ka hissa — status items se derive hota hai
@Schema({ _id: true })
export class SellerOrder {
  @Prop({ type: String, required: true })
  sellerId: string;

  @Prop({ type: String, required: true })
  storeId: string;

  @Prop({
    type: String,
    enum: ['physical', 'digital', 'mixed'],
    required: true,
  })
  fulfillmentType: string;

  @Prop({ type: [OrderItemSchema], required: true })
  items: OrderItem[];

  @Prop({ required: true, default: 0 })
  subtotal: number;

  // Gift card products inside `subtotal`: money for a future sale, so it is not counted as sales or ledger revenue now (it is when the card is spent).
  @Prop({ type: Number, default: 0 })
  giftCardSalesSubtotal: number;

  // Sum of this store's items' campaignDiscountUSD where campaignSponsorType
  // is 'platform' — the amount FinanceService.recordSale credits back on top
  // of `subtotal` so a platform-sponsored discount never reduces this
  // seller's own payout (see FinanceService.recordSale's saleAmount param).
  @Prop({ type: Number, default: 0 })
  platformSponsoredDiscountUSD: number;

  // Sum of this store's items' taxUSD — the buyer WAS actually charged this
  // (folded into Checkout.totalAmount at checkout time), and this is what
  // makes that money reach the seller's own payout via `settlementAmount`
  // below, instead of being charged to the buyer but never credited
  // anywhere (the real, previously-undetected bug this field fixes). Same
  // real-world split as Shopify: the platform never keeps sales tax, the
  // seller receives it and is responsible for remitting it themselves.
  @Prop({ type: Number, default: 0 })
  taxAmount: number;

  // Sum of this store's items' includedTaxUSD (+ shipping share is on the Order) — informational, already in subtotal.
  @Prop({ type: Number, default: 0 })
  includedTaxAmount: number;

  // What this specific seller is actually credited, in THEIR OWN
  // Store.baseCurrency — independent of the buyer's checkout currency
  // (Order.currency above). Computed once at order-creation time
  // (OrdersService) from the parent Order's fxSnapshots and never
  // recomputed later; refunds/chargebacks reverse against this same
  // snapshotted figure. Null on orders created before this field existed
  // and on any sellerOrder whose settlement leg hasn't been computed yet.
  @Prop({ type: String, default: null })
  settlementCurrency: string | null;

  @Prop({ type: Number, default: null })
  settlementAmount: number | null;

  // True when this seller's charge was routed directly to their own
  // connected Stripe account (StripeConnectService) at payment time — see
  // PaymentTransaction.settledViaConnect. When true, OrdersService's
  // recordSale (fulfillment-triggered internal-ledger credit) is skipped
  // entirely for this sellerOrder: the money already reached the seller's
  // own bank account via Stripe's own payout schedule, so crediting the
  // internal ledger too would let them draw a SECOND, duplicate payout
  // through the platform's own payout-request flow.
  @Prop({ type: Boolean, default: false })
  settledViaConnect: boolean;

  @Prop({ type: String, default: null })
  stripeConnectedAccountId: string | null;

  // What the buyer paid to ship THIS store's parcel (order currency). Absent on orders created before this field:
  // a single-store order then reads `Order.shippingFee` (see refund-cap.util.ts#sellerShippingFee).
  @Prop({ type: Number })
  shippingFee?: number;

  // The buyer's tip for this store (order currency). Refundable like shipping, never part of the ledger sale.
  @Prop({ type: Number, default: 0 })
  tipAmount?: number;

  // Running total refunded on this sub-order through EVERY mechanism (cancel, standalone refund, return, refund request,
  // order edit) — the single shared refund budget, capped at subtotal + tax (see common/refund-cap.util.ts). Absent on
  // older orders (derived on first use).
  @Prop({ type: Number })
  refundedTotal: number;

  // True when real `stock` was already decremented when this sub-order was created (Draft Orders complete
  // against real stock directly, with no checkout reservation) — shipping/completing it must NOT decrement again.
  @Prop({ type: Boolean, default: false })
  stockAlreadyDeducted: boolean;

  // Cumulative total of standalone "Refund $X" actions issued against this
  // sellerOrder (OrdersService.refundOrderAsSeller) — in the BUYER's
  // checkout currency (Order.currency), same denomination `item.totalPrice`/
  // `executeCancellation`'s `totalBuyerRefund` already use, so refund caps
  // can be compared apples-to-apples. Deliberately separate from each
  // item's own `refundedAmount` (set only by cancellation/return) — a
  // standalone refund is never tied to cancelling or returning an item
  // (e.g. a goodwill partial refund, a shipping-fee waiver after the fact),
  // so it needed its own running total rather than overloading item-level
  // bookkeeping.
  @Prop({ type: Number, default: 0 })
  manualRefundedAmount: number;

  // Derived — see `order-status.util.ts#deriveSellerOrderStatus`, the ONE
  // function that computes this value; never hand-set independently.
  // `partially_cancelled`/`partially_refunded`/`partially_shipped` added
  // alongside that util (previously this enum had no way to represent a
  // seller order whose items were only partly cancelled/refunded, which is
  // exactly the state a partial buyer cancellation used to leave silently
  // stale at 'processing' or whatever it was before).
  @Prop({
    enum: [
      'pending',
      'processing',
      'shipped',
      'delivered',
      'completed',
      'cancelled',
      'refunded',
      'partially_cancelled',
      'partially_refunded',
      'partially_shipped',
    ],
    default: 'pending',
  })
  status: string;

  // Legacy single tracking — always mirrors the LATEST shipment's tracking so older readers keep working.
  @Prop({ type: OrderTrackingSchema, default: null })
  tracking: OrderTracking | null;

  // Shopify "fulfillments" — empty/absent on orders that never used the shipment flow (use `tracking` then).
  @Prop({ type: [ShipmentSchema], default: [] })
  shipments: Shipment[];

  // Local-pickup orders: when the seller marked the order "ready for pickup" (status 'shipped' semantics, no tracking).
  @Prop({ type: Date, default: null })
  pickupReadyAt: Date | null;

  @Prop({ type: Date, default: null })
  shippedAt: Date | null;

  @Prop({ type: Date, default: null })
  deliveredAt: Date | null;

  @Prop({ type: Date, default: null })
  cancelledAt: Date | null;

  @Prop({ type: String, default: null })
  cancelReason: string | null;

  @Prop({
    type: String,
    enum: [
      'none',
      'partial_requested',
      'requested',
      'partial_approved',
      'approved',
      'partial_received',
      'received',
      'resolved',
      'rejected',
    ],
    default: 'none',
  })
  returnStatus!: string;
}

export const SellerOrderSchema = SchemaFactory.createForClass(SellerOrder);

@Schema({ _id: false })
export class OrderShippingAddress {
  @Prop({ type: String, required: true })
  recipientName: string;

  @Prop({ type: String, required: true })
  phoneNumber: string;

  @Prop({ type: String, required: true })
  addressLine1: string;

  @Prop({ type: String, default: null })
  addressLine2: string | null;

  @Prop({ type: String, required: true })
  city: string;

  // Not every country has a state or a postal code: the buyer may leave them
  // blank (same as Address), so the order must accept that too.
  @Prop({ type: String, default: '' })
  state: string;

  @Prop({ type: String, default: '' })
  zipCode: string;

  // Nullable — mirrors Address.country (optional/added later; a pre-existing
  // address saved before that field existed has none). Required for a real
  // live carrier label purchase (ShippingRatesService.purchaseLabel) but not
  // for anything else this schema is used for, so it stays optional here
  // too rather than breaking every historical order without it.
  @Prop({ type: String, default: null })
  country: string | null;
}

export const OrderShippingAddressSchema =
  SchemaFactory.createForClass(OrderShippingAddress);

@Schema({ timestamps: true })
export class Order {
  @Prop({ type: String, required: true, unique: true })
  orderNumber: string;

  @Prop({ type: String, required: true })
  userId: string;

  @Prop({ type: String, required: true })
  checkoutId: string;

  // The currency the buyer was actually charged, copied verbatim from
  // Checkout.currency at order-creation time — permanent once set, never
  // recomputed. No schema-level default anymore (see Checkout.currency's
  // comment); existing historical orders keep whatever value they already
  // have, including the old implicit 'USD' default, forever.
  @Prop({ type: String })
  currency: string;

  // Copied verbatim from Checkout.fxSnapshots at order-creation time —
  // immutable. This is what lets a refund, a settlement recomputation, or
  // an audit reproduce exactly what happened without depending on today's
  // ExchangeRate table. Absent on orders created before this field existed.
  @Prop({ type: [FxSnapshotSchema], default: [] })
  fxSnapshots: FxSnapshot[];

  // Units of `currency` (above) per 1 USD — same semantics as
  // FxSnapshot.ratePerUSD, captured once at order-creation from this order's
  // OWN immutable `fxSnapshots` (1 when `currency` is already 'USD', never a
  // fresh/live rate). Every amount on this Order and its sellerOrders
  // (subtotal, item totals, refunds, tax, shipping) is denominated in this
  // single `currency` — never mixed within one order — so ANY such field can
  // be normalized to USD via `amountUSD = amount / ratePerUSD`. This is what
  // lets analytics sum revenue ACROSS orders placed in different currencies
  // without silently blending PKR and USD figures into one meaningless
  // number (see admin-analytics/analytics order-aggregation.util.ts#toUSD).
  // null on an order whose `currency` is non-USD and has no matching
  // fxSnapshots entry — a genuine historical gap (an order placed before
  // this field existed, or before fxSnapshots existed) that must be
  // EXCLUDED from USD-normalized totals, never guessed at. Purely
  // additive: does not change `subtotal`/`totalAmount`/`settlementAmount`/
  // any other existing field on this document.
  @Prop({ type: Number, default: null })
  ratePerUSD: number | null;

  // har store ka hissa
  @Prop({ type: [SellerOrderSchema], required: true })
  sellerOrders: SellerOrder[];

  // digital-only order me null
  @Prop({ type: OrderShippingAddressSchema, default: null })
  shippingAddress: OrderShippingAddress | null;

  // Shopify billing address when it differs from the shipping address; null = same as shipping.
  @Prop({ type: Object, default: null })
  billingAddress: Record<string, any> | null;

  // Shopify local pickup: 'pickup' orders have no shippingAddress; the pickup point is snapshotted here.
  @Prop({ type: String, enum: ['ship', 'pickup'], default: 'ship' })
  fulfillmentMethod: 'ship' | 'pickup';

  // Local delivery by the store itself (Shopify "Local delivery" order tag) + the promised window.
  @Prop({ type: Boolean, default: false })
  localDelivery: boolean;

  /** L3: where the order was created. null/absent = the storefront (unchanged); 'pos' = created at a till. Additive. */
  @Prop({ type: String, default: null })
  channel: string | null;

  /**
   * L3: the POS fulfilment record. Additive and optional — storefront orders have none until a till touches them.
   * `{ stage, locationId, requestId?, createdBy?, payment?, deliveryFee?, log:[{stage, at, employeeId, requestId}] }`.
   * `stage`: new | preparing | ready | out_for_delivery | handed_over | delivered | cancelled (the underlying seller-order status keeps its own words).
   */
  /**
   * L3.1: the store location this order is fulfilled from / picked up at (a StoreLocation id). Stock leaves THAT location when the order is
   * fulfilled, never another one. Set by the till for till-created orders (`posFulfillment.locationId`); a storefront checkout may set it too.
   * Absent = the old behaviour (pickupLocation name is matched to a location; otherwise the location with the most stock).
   */
  @Prop({ type: String, default: null })
  fulfilmentLocationId: string | null;

  @Prop({ type: Object, default: null })
  posFulfillment: Record<string, any> | null;

  @Prop({ type: String, default: null, maxlength: 120 })
  localDeliveryEta: string | null;

  @Prop({ type: { _id: false, name: { type: String, default: null }, address: { type: String, default: null }, instructions: { type: String, default: null } }, default: null })
  pickupLocation: { name: string | null; address: string | null; instructions: string | null } | null;

  @Prop({ required: true, default: 0 })
  subtotal: number;

  // poore order ka single shipping (destination city rate)
  @Prop({ required: true, default: 0 })
  shippingFee: number;

  @Prop({ type: Number, default: 0 })
  tipAmount?: number;

  @Prop({ required: true, default: 0 })
  taxAmount: number;

  // Tax already inside the item prices + shipping fee (tax-inclusive store) — informational, NOT added to totalAmount.
  @Prop({ default: 0 })
  includedTaxAmount: number;

  // Total subscriber-benefit savings across all items in this order —
  // powers seller analytics ("revenue from subscribers", "benefit usage").
  @Prop({ default: 0 })
  subscriberDiscountTotal: number;

  // Sum of each item's couponDiscountUSD (already applied per-item at
  // checkout time — see CheckoutService.distributeCouponDiscount), copied
  // through at order-creation time for receipt display and seller analytics.
  @Prop({ type: String, default: null })
  couponCode: string | null;

  // Every discount code used on the order (couponCode is their joined label); the free-shipping one separately.
  @Prop({ type: [String], default: [] })
  couponCodes: string[];

  @Prop({ type: String, default: null })
  shippingCouponCode: string | null;

  @Prop({ default: 0 })
  couponDiscountTotal: number;

  // Same convention as couponCode/couponDiscountTotal above, but for a
  // GiftCard's balance applied at checkout — see Checkout.giftCardCode.
  @Prop({ type: String, default: null })
  giftCardCode: string | null;

  @Prop({ default: 0 })
  giftCardDiscountTotal: number;

  // Store credit the buyer spent on this order — see Checkout.storeCreditDiscountTotalUSD.
  @Prop({ default: 0 })
  storeCreditDiscountTotal: number;

  // Sum of every sellerOrder item's campaignDiscountUSD — see
  // Checkout.campaignDiscountTotalUSD for why there's no single order-level
  // campaignId (a multi-store order can carry a different campaign per store).
  @Prop({ default: 0 })
  campaignDiscountTotal: number;

  // Sum of every item's autoDiscountUSD — see Checkout.autoDiscountTotalUSD
  // for why there's no single order-level discount id (same multi-store
  // reasoning as campaignDiscountTotal above).
  @Prop({ default: 0 })
  autoDiscountTotal: number;

  // Sum of every sellerOrder's platformSponsoredDiscountUSD — how much of
  // campaignDiscountTotal above the platform is covering (vs. sellers
  // absorbing it themselves). 0 whenever no participating campaign on this
  // order is sponsorType: 'platform'.
  @Prop({ default: 0 })
  platformSponsoredDiscountTotal: number;

  // Copied from Checkout at placeOrder — which promotional banner (if any)
  // the buyer clicked through before this order, for promotion analytics'
  // conversions/revenue attribution. Same convention as couponCode above.
  // See Checkout.attributedBannerId/attributedStoreBannerId for why these are
  // never a PromotionRequest id directly.
  @Prop({ type: String, default: null })
  attributedBannerId: string | null;

  @Prop({ type: String, default: null })
  attributedStoreBannerId: string | null;

  @Prop({ required: true })
  totalAmount: number;

  // 'safepay'/'jazzcash'/'easypaisa'/'payfast' added for the per-store
  // integrations module (src/integrations) — purely additive, every
  // existing order's value is untouched.
  @Prop({
    enum: [
      'cash_on_delivery',
      'stripe',
      'manual_bank_transfer',
      'store_credit',
      'free',
      'safepay',
      'jazzcash',
      'easypaisa',
      'payfast',
      'manual',
      // Global gateways with the seller's own keys (payment-provider-catalog.ts).
      'stripe_own',
      'stripe_standard',
      'paypal',
      'razorpay',
      'paystack',
      'flutterwave',
      'mollie',
      'b2b_terms',
    ],
    required: true,
  })
  paymentType: string;

  // Seller-defined custom manual payment method (paymentType 'manual'): the name the buyer picked at checkout
  // ("Easypaisa transfer", "Pay at pickup"...). Null for every other payment type.
  @Prop({ type: String, default: null })
  paymentMethodName: string | null;

  // 'pending_verification' — manual bank-transfer order awaiting an admin to
  // review the buyer's uploaded proof (see manual-payments module). Never
  // set for stripe/COD orders. 'partially_paid' — real "Record payments"
  // ledger (OrdersService.recordOrderPayment) has recorded SOME but not yet
  // the full order total; flips to 'paid' automatically once fully covered.
  @Prop({ enum: ['unpaid', 'pending_verification', 'partially_paid', 'paid', 'failed', 'refunded'], default: 'unpaid' })
  paymentStatus: string;

  /** Set while a manual payment is being recorded, so two requests cannot both record it. */
  @Prop({ type: Date, default: null })
  paymentClaimedAt: Date | null;

  @Prop({ default: false })
  isPaid: boolean;

  @Prop({ type: Date, default: null })
  paidAt: Date | null;

  // Real Shopify-equivalent payment terms — carried over from a Draft Order
  // that had them set (DraftOrder.paymentTerms/dueDate). Null for every
  // buyer-checkout order (payment terms only ever apply to a manually
  // created merchant order).
  @Prop({ type: String, enum: ['due_on_receipt', 'net_15', 'net_30', 'net_60', null], default: null })
  paymentTerms: 'due_on_receipt' | 'net_15' | 'net_30' | 'net_60' | null;

  @Prop({ type: Date, default: null })
  dueDate: Date | null;

  // Real overdue-payment dunning dedup — set once
  // OrdersService.sendOverdueOrderReminders notifies the seller this
  // order's `dueDate` has passed while still unpaid, so the same order
  // never re-notifies on every subsequent daily cron tick.
  @Prop({ type: Date, default: null })
  overdueReminderSentAt: Date | null;

  // Set once the "how was your order?" review-request email was handled for this order (sent, switched off, or no
  // reviewable buyer) so it is never attempted twice.
  @Prop({ type: Date, default: null })
  reviewRequestSentAt: Date | null;

  // Stable customer identity for counting / customer lists (see resolveCustomerId) — differs from `userId` only for
  // guest checkouts, where repeat purchases by the same email collapse into one customer. Null on older orders
  // (readers fall back to `userId`).
  @Prop({ type: String, default: null })
  customerId: string | null;

  // Shopify order TIMELINE: system events (edited, shipped, cancelled, refunded, paid…) and the merchant's own comments.
  // Never shown to the buyer.
  @Prop({ type: [Object], default: [] })
  timeline: Array<{ type: string; message: string; actorId: string | null; actorRole: string | null; createdAt: Date }>;

  // Buyer ticked "order updates on WhatsApp" at checkout. Order messages are sent only when true (Meta opt-in rule).
  @Prop({ type: Boolean, default: false })
  whatsappUpdates: boolean;

  // Note the buyer wrote at checkout (Shopify cart note); visible to the seller, unlike `note` below.
  @Prop({ type: String, default: '', maxlength: 500 })
  customerNote: string;

  // The buyer's answers to the seller's extra checkout questions; the label is frozen at order time.
  @Prop({ type: [Object], default: [] })
  customFields: Array<{ id: string; label: string; value: string }>;

  // Shopify Notes card — merchant-only internal note about this order.
  @Prop({ type: String, default: '' })
  note: string;

  // Set on an EXCHANGE order (Shopify): the original order and the return lines this order replaces.
  @Prop({ type: Object, default: null })
  // `lines`/`credit`/`refundedOut` let a cancelled exchange order reopen the return (order-exchange-reopen.util.ts).
  exchangeOf: {
    orderId: string; orderNumber: string; itemIds: string[];
    credit?: number; refundedOut?: number;
    lines?: Array<{ itemId: string; prevReturnStatus: string; prevRefundedAmount: number; restocked?: boolean; restockChoice?: 'restock' | 'damaged' | null }>;
  } | null;

  // Overall derived status — see `order-status.util.ts#deriveOrderStatus`,
  // the ONE function that computes this value from `sellerOrders[].status`;
  // never hand-set independently. Shares its exact enum with
  // `SellerOrder.status` above (both are rolled up by the same function, at
  // different levels) — `shipped`/`delivered`/`refunded`/
  // `partially_cancelled`/`partially_refunded` are new here: this enum
  // previously had no way to represent those real states at all (a
  // structural gap the buyer-facing order timeline already silently
  // depended on `orderStatus` being able to reach `'shipped'`/`'delivered'`,
  // which it never actually could before this change).
  @Prop({
    enum: [
      'pending',
      'processing',
      'shipped',
      'delivered',
      'completed',
      'cancelled',
      'refunded',
      'partially_cancelled',
      'partially_refunded',
      'partially_shipped',
    ],
    default: 'pending',
  })
  orderStatus: string;

  @Prop({ default: false })
  hasReturnApproved!: boolean;

  // Copied from Checkout.attributionSource at order-creation time — see
  // that field's comment for why this can only ever be client-reported.
  // Absent on every order created before this field existed (never
  // backfilled — analytics must treat missing/'other' as "unknown", not zero).
  @Prop({
    type: String,
    enum: [
      'marketplace_search',
      'direct_link',
      'social_media',
      'email',
      'other',
    ],
    default: 'other',
  })
  attributionSource: string;

  // Copied from Checkout at order creation — which market the buyer shopped in and in which language (drives the
  // language of this order's customer emails).
  @Prop({ type: String, default: null })
  marketId: string | null;

  @Prop({ type: String, default: null })
  marketCountry: string | null;

  @Prop({ type: String, default: null })
  locale: string | null;

  // Visit traffic type (direct/search/social/email/paid/referral) copied from the storefront session that converted
  // into this order. Null for orders without a tracked visit (consent declined, older orders) — reported as "unknown".
  @Prop({ type: String, default: null })
  trafficSource: string | null;

  /** Cash-on-delivery protection verdict (risk score, reasons, confirmation state). Merchant-only: never sent to buyers. */
  @Prop({ type: Object, default: null })
  codProtection?: Record<string, any> | null;

  /** Wholesale (B2B) buyer + receivable (PO number, payment terms, installments). Null for retail orders. Seller records only: no money moves through Solvexo. */
  @Prop({ type: Object, default: null })
  b2b?: Record<string, any> | null;

  @Prop({ default: false })
  isDelete: boolean;

  /** Set only on orders brought over from another platform (the Shopify / WooCommerce move): sales history, shown in Orders, customer
   *  history and sales reports, but never paid out, posted to the seller's books, sent to a fulfilment service or
   *  announced to webhooks. `id` is the order's id there and `name` its number as the seller knew it (e.g. "#1001"). */
  @Prop({ type: Object, default: null })
  importedFrom: { source: 'shopify' | 'woocommerce'; id: string; name: string; financialStatus?: string | null; fulfillmentStatus?: string | null; gateways?: string[] } | null;

  createdAt?: Date;
  updatedAt?: Date;
}

export const OrderSchema = SchemaFactory.createForClass(Order);

// Digital delivery follows the order: any write that can change paid / cancelled / refunded state raises an event
// (see common/order-events.ts). Updates by filter only signal when the filter pins one _id.
OrderSchema.post('save', function (doc: any) { emitOrderChanged(String(doc._id)); });
OrderSchema.post('findOneAndUpdate', function (doc: any) { if (doc?._id && updateTouchesPaymentOrStatus((this as any).getUpdate?.())) emitOrderChanged(String(doc._id)); });
OrderSchema.post('updateOne', function () {
  const q: any = this as any;
  const id = q.getFilter?.()?._id;
  // the filter is usually { _id: <ObjectId> } (an object) or a plain id string; operator objects such as { $in } are skipped
  const plainId = typeof id === 'string' || (id && typeof id === 'object' && /^[a-f0-9]{24}$/i.test(String(id)));
  if (plainId && updateTouchesPaymentOrStatus(q.getUpdate?.())) emitOrderChanged(String(id));
});

OrderSchema.index({ orderNumber: 1 }, { unique: true });
OrderSchema.index({ userId: 1 });
OrderSchema.index({ attributionSource: 1 });
OrderSchema.index({ checkoutId: 1 });
OrderSchema.index({ 'sellerOrders.sellerId': 1, 'sellerOrders.status': 1 });
OrderSchema.index({ 'sellerOrders.storeId': 1 });
// Store analytics: one store's orders in a date window (sellerOrderMatchStage pre-matches sellerOrders.storeId).
OrderSchema.index({ 'sellerOrders.storeId': 1, isDelete: 1, createdAt: -1 });
OrderSchema.index({ 'sellerOrders.items.status': 1 });
OrderSchema.index({ 'sellerOrders.items.returnStatus': 1 });
OrderSchema.index({ reviewRequestSentAt: 1, 'sellerOrders.deliveredAt': 1 }); // review-request cron // sidebar "returns to review" count (store-badges)
OrderSchema.index({ paymentStatus: 1 });
OrderSchema.index({ 'b2b.companyId': 1, isDelete: 1 }, { sparse: true });
OrderSchema.index({ customerId: 1 });
OrderSchema.index({ createdAt: -1 });
// Every analytics aggregation (order-aggregation.util.ts#sellerOrderMatchStage,
// and every direct orderModel.aggregate() call in admin-analytics/analytics)
// leads with `{ isDelete: false, createdAt: { $gte, $lte } }` as its very
// first $match — a lone `createdAt` index still has to fall back to an
// in-memory filter for `isDelete` on every candidate document. Compound here
// (isDelete first, since it's the equality predicate) lets that first $match
// be satisfied by the index alone.
OrderSchema.index({ isDelete: 1, createdAt: -1 });
