import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';
import { FxSnapshot, FxSnapshotSchema } from '../exchange-rate/schemas/exchange-rate.schema';

export type CheckoutDocument = Checkout & Document;

@Schema({ _id: false })
export class CheckoutItem {
  @Prop({ type: String, required: true })
  productId: string;

  @Prop({ type: String, required: true })
  variantId: string;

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


  @Prop({ type: String, required: true })
  sellerId: string;

  @Prop({ type: String, default: null })
  sellerName: string | null;

  @Prop({ type: Boolean, default: false })
  sellerVerified: boolean;

  @Prop({ type: String, required: true })
  storeId: string;

  @Prop({ type: String, enum: ['physical', 'digital'], required: true })
  type: string;

  // Product's own category (educational collapses into `type: 'digital'` above
  // for fulfillment) — carried through to the placed Order so history/labels
  // can distinguish it later.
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

  // The currency `price`/`totalPrice` below are denominated in — this
  // item's OWNING SELLER'S Store.baseCurrency at the moment it was added to
  // this checkout, independent of the buyer's chosen checkout currency
  // above. A mixed-seller cart can have items in different native
  // currencies; each is converted into the checkout currency individually
  // (see CheckoutService.createCheckout) rather than summed raw. Nullable
  // only so checkouts created before this field existed remain readable —
  // those predate any real seller-currency distinction (implicitly 'USD').
  @Prop({ type: String, default: null })
  currency: string | null;

  @Prop({ required: true })
  price: number;

  @Prop({ required: true })
  totalPrice: number;

  @Prop({ type: String, default: null })
  quantityOfferLabel: string | null;

  @Prop({ type: Number, default: 0 })
  quantityOfferDiscountUSD: number;

  @Prop({ type: Number, default: null })
  quantityOfferRatio: number | null;

  // Set only when a subscriber discount was applied server-side. `price`/
  // `totalPrice` above already reflect the discounted amount — these are
  // kept for receipt display ("you saved $X") and analytics.
  @Prop({ type: Number, default: null })
  originalPrice: number | null;

  @Prop({ type: Number, default: 0 })
  subscriberDiscountUSD: number;

  // Coupon discount allocated to this line (only set for items belonging to
  // the coupon's store — see CheckoutService.applyCoupon). `price`/
  // `totalPrice` above already reflect the discount; these two "before"
  // fields are the pre-coupon baseline so removing/replacing a coupon can
  // cleanly revert without compounding.
  @Prop({ type: Number, default: 0 })
  couponDiscountUSD: number;

  @Prop({ type: Number, default: null })
  priceBeforeCoupon: number | null;

  @Prop({ type: Number, default: null })
  totalPriceBeforeCoupon: number | null;

  // Same "before" pattern as the coupon fields above, but for a GiftCard's
  // balance applied at checkout (see CheckoutService.applyGiftCard) — kept
  // fully independent since a gift card and a coupon can be applied to the
  // same checkout together (see Checkout.giftCardCode).
  @Prop({ type: Number, default: 0 })
  giftCardDiscountUSD: number;

  // Set only on a gift card product line: the value (store currency) each issued card is worth. Such a line is never discounted or taxed.
  @Prop({ type: Number, default: null })
  giftCardValue: number | null;

  @Prop({ type: { _id: false, recipientEmail: String, recipientName: String, message: String, sendOn: String }, default: null })
  giftRecipient: { recipientEmail: string; recipientName: string | null; message: string | null; sendOn: string | null } | null;

  @Prop({ type: Number, default: null })
  priceBeforeGiftCard: number | null;

  @Prop({ type: Number, default: null })
  totalPriceBeforeGiftCard: number | null;

  // Same "before" pattern again, for STORE CREDIT (the outermost layer: applied after any
  // coupon / gift card, peeled off first whenever those change, then re-applied — see
  // CheckoutService.settleStoreCredit). Amounts are in the selling store's own currency.
  @Prop({ type: Number, default: 0 })
  storeCreditDiscountUSD: number;

  @Prop({ type: Number, default: null })
  priceBeforeStoreCredit: number | null;

  @Prop({ type: Number, default: null })
  totalPriceBeforeStoreCredit: number | null;

  // Automatic platform-campaign discount (see MarketingService's active-campaign
  // lookup) — resolved once at checkout-creation time from the item's store's
  // active campaign, same "computed server-side, never client-supplied" rule as
  // subscriberDiscountUSD. `price`/`totalPrice` above already reflect it.
  @Prop({ type: String, default: null })
  campaignId: string | null;

  @Prop({ type: Number, default: 0 })
  campaignDiscountUSD: number;

  // A seller's own no-code automatic discount (see DiscountsService) —
  // resolved the same pass as campaignId/campaignDiscountUSD above, right
  // after it, on top of the (already campaign-discounted) totalPrice. Never
  // set on an item that already got a campaignDiscountUSD (same "not
  // combinable with an active sale" rule a manually-typed Coupon follows).
  @Prop({ type: String, default: null })
  autoDiscountId: string | null;

  @Prop({ type: Number, default: 0 })
  autoDiscountUSD: number;

  // Who bears campaignDiscountUSD's cost — see Campaign.sponsorType. Carried
  // onto the placed Order so PaymentService/OrdersService know, without a
  // lookup, whether to restore the seller's payout for this line.
  @Prop({ type: String, enum: ['seller', 'platform'], default: null })
  campaignSponsorType: 'seller' | 'platform' | null;

  // This line's share of its STORE's tax (see CheckoutService's tax block,
  // right after `items` is fully built) — the store-level tax amount is
  // distributed across that store's items proportionally by `totalPrice`,
  // in this item's own native currency, the same convention every other
  // per-item charge here follows. Real money the buyer is actually charged
  // (already folded into Checkout.totalAmount) — this field is what lets
  // that same amount also reach the seller's own payout (see
  // PaymentService.buildSellerOrders/SellerOrder.taxAmount) instead of
  // silently going untracked once the order/ledger no longer has the
  // checkout's own aggregate `taxAmount` to read from.
  @Prop({ type: Number, default: 0 })
  taxUSD: number;

  // Part of `taxUSD` that is tax on the SHIPPING fee (Store.taxShipping), in this item's native currency.
  // Tracked separately so re-picking a shipping option can replace it without touching the item tax.
  @Prop({ type: Number, default: 0 })
  shippingTaxUSD: number;

  // This line's item tax (EXCLUDING shippingTaxUSD) before any coupon/voucher lowered its price; stamped
  // lazily by CheckoutService.requoteItemTax so removing the coupon restores it. null = not stamped yet
  // (falls back to taxUSD - shippingTaxUSD). Native item currency.
  @Prop({ type: Number, default: null })
  itemTaxBeforeDiscountUSD: number | null;

  // TAX-INCLUSIVE pricing (Store.taxPricesIncludeTax / region override): tax already CONTAINED in this line's price
  // (and in its share of the shipping fee), native item currency. NEVER added to the total — display / receipts /
  // tax reports only; `taxUSD` stays "tax added on top" (0 for an inclusive line).
  @Prop({ type: Number, default: 0 })
  includedTaxUSD: number;

  // Part of `includedTaxUSD` that sits inside the SHIPPING fee (replaced whenever the shipping option changes).
  @Prop({ type: Number, default: 0 })
  shippingIncludedTaxUSD: number;

  // Item part (excl. shipping) of `includedTaxUSD` before any coupon/voucher; same lazy stamp as itemTaxBeforeDiscountUSD.
  @Prop({ type: Number, default: null })
  includedTaxBeforeDiscountUSD: number | null;
}

export const CheckoutItemSchema = SchemaFactory.createForClass(CheckoutItem);

@Schema({ timestamps: true })
export class Checkout {
  @Prop({ type: String, required: true })
  userId: string;

  @Prop({ type: String, default: null })
  addressId: string | null;

  // The currency the buyer is actually being charged in — server-resolved
  // and validated at checkout creation (CheckoutService.createCheckout)
  // against the buyer's currencyPreference, never client-trusted beyond
  // that validation. No schema-level default anymore: every NEW checkout
  // must set this explicitly. Existing pre-migration checkouts (which relied
  // on the old implicit 'USD' default) are transient/expired documents and
  // are left exactly as they were written — never touched by this change.
  @Prop({ type: String })
  currency: string;

  // One entry per distinct currency actually involved in this checkout (the
  // checkout currency itself, plus every seller/store currency present
  // among `items`) — immutable the instant this document is created.
  // Refunds and seller settlement replay these exact rates; they never
  // re-read today's ExchangeRate table. Absent on any checkout created
  // before this field existed.
  // Shopify Markets — the market the buyer's country resolved to (null = the store has no markets), the country used
  // and the storefront language, copied onto the Order. Informational: prices were already fixed at creation.
  @Prop({ type: String, default: null })
  marketId: string | null;

  @Prop({ type: String, default: null })
  marketCountry: string | null;

  @Prop({ type: String, default: null })
  locale: string | null;

  @Prop({ type: [FxSnapshotSchema], default: [] })
  fxSnapshots: FxSnapshot[];

  @Prop({ type: [CheckoutItemSchema], default: [] })
  items: CheckoutItem[];

  @Prop({ type: String, default: null })
  shippingZoneId: string | null;

  // Set when the chosen delivery is a store's own local delivery (not a carrier). Copied onto the order.
  @Prop({ type: Boolean, default: false })
  localDelivery: boolean;

  // Total taken off by the store's own checkout rules (already inside the item totals); labels shown to the buyer.
  @Prop({ type: Number, default: 0 })
  ruleDiscountTotal: number;

  @Prop({ type: [String], default: [] })
  ruleDiscountLabels: string[];

  // Delivery window text of the chosen local-delivery zone (e.g. "Same day, 2-4 pm"), snapshotted.
  @Prop({ type: String, default: null, maxlength: 120 })
  localDeliveryEta: string | null;

  // One selected rate per shipping-profile group (Shopify). `shippingZoneId` above mirrors the first entry for
  // legacy readers. Empty on checkouts that never picked a flat zone.
  @Prop({
    type: [{ _id: false, profileId: { type: String, default: null }, shippingZoneId: { type: String, required: true }, fee: { type: Number, default: 0 } }],
    default: [],
  })
  shippingSelections: { profileId: string | null; shippingZoneId: string; fee: number }[];

  // Set INSTEAD of shippingZoneId when the buyer picked a real live carrier
  // rate (Shippo) rather than the store's flat per-zone price — see
  // CheckoutService.addShippingInCheckout's live-rate branch. Never both at
  // once. `liveShippingCarrier`/`liveShippingService` are display-only
  // (e.g. "DHL Express"), captured at selection time so the order/receipt
  // can show what was actually booked without a second Shippo lookup later.
  @Prop({ type: String, default: null })
  liveShippingRateId: string | null;

  @Prop({ type: String, default: null })
  liveShippingCarrier: string | null;

  @Prop({ type: String, default: null })
  liveShippingService: string | null;

  @Prop({ type: String, enum: ['cash_on_delivery', 'stripe', 'manual_bank_transfer', 'store_credit', 'free', 'manual', 'b2b_terms'], default: null })
  paymentType: string | null;

  @Prop({ type: String, default: null })
  paymentMethodId: string | null;

  @Prop({ default: 0 })
  subtotal: number;

  @Prop({ default: 0 })
  shippingFee: number;

  // Tip in the checkout currency, part of totalAmount; percent is set when the buyer picked one of the store's options.
  @Prop({ default: 0 })
  tipAmount: number;

  @Prop({ type: Number, default: null })
  tipPercent: number | null;

  @Prop({ default: 0 })
  taxAmount: number;

  // Part of `taxAmount` that is tax on the shipping fee (checkout currency); 0 unless Store.taxShipping.
  @Prop({ default: 0 })
  shippingTaxAmount: number;

  // Tax already inside the prices/shipping fee (tax-inclusive stores) in checkout currency — informational,
  // NOT part of totalAmount (checkoutTotal only adds `taxAmount`).
  @Prop({ default: 0 })
  includedTaxAmount: number;

  // Part of `includedTaxAmount` that sits inside the shipping fee.
  @Prop({ default: 0 })
  shippingIncludedTaxAmount: number;

  // Shopify billing address when it differs from the shipping address; null = same as shipping.
  @Prop({ type: Object, default: null })
  billingAddress: Record<string, any> | null;

  // Buyer ticked "order updates on WhatsApp" at checkout. Order messages are sent only when true (Meta opt-in rule).
  @Prop({ type: Boolean, default: false })
  whatsappUpdates: boolean;

  // Shopify cart note: what the buyer asks of the seller (gift message, delivery hint); copied onto the order.
  @Prop({ type: String, default: '', maxlength: 500 })
  customerNote: string;

  // Answers to the seller's extra checkout questions (field id -> value).
  @Prop({ type: Object, default: {} })
  customFields: Record<string, string>;

  // 'pickup' when the chosen shipping zone is local pickup — no delivery address is needed then.
  @Prop({ type: String, enum: ['ship', 'pickup'], default: 'ship' })
  fulfillmentMethod: 'ship' | 'pickup';

  @Prop({ type: { _id: false, name: { type: String, default: null }, address: { type: String, default: null }, instructions: { type: String, default: null } }, default: null })
  pickupLocation: { name: string | null; address: string | null; instructions: string | null } | null;

  // Total subscriber-benefit savings applied server-side (line-item discounts
  // + shipping waiver). Shown to the buyer as "you saved $X with your membership".
  @Prop({ default: 0 })
  subscriberSavingsUSD: number;

  // Store-scoped coupon applied via CheckoutService.applyCoupon — a coupon
  // only ever discounts the items belonging to its own store, even in a
  // multi-store cart. `couponStoreId` records which store's items the
  // discount was distributed across (see CheckoutItem.couponDiscountUSD).
  // Distinct from subscriberSavingsUSD, which is a membership benefit, not
  // a code the buyer typed in.
  @Prop({ type: String, default: null })
  couponCode: string | null;

  @Prop({ type: String, default: null })
  couponStoreId: string | null;

  // Every applied discount code (couponCode is their joined label), and which of them is the free-shipping one.
  @Prop({ type: [String], default: [] })
  couponCodes: string[];

  @Prop({ type: String, default: null })
  couponShippingCode: string | null;

  // Distinguishes a real Coupon from a LoyaltyReward redemption voucher
  // sharing this same couponCode/couponStoreId slot — see
  // CheckoutService.applyCoupon's reward-voucher fallback and
  // PaymentService.createOrder's usage-marking branch.
  @Prop({ type: String, enum: ['coupon', 'reward_voucher'], default: 'coupon' })
  couponSourceType: 'coupon' | 'reward_voucher';

  @Prop({ default: 0 })
  couponDiscountTotalUSD: number;

  // A GiftCard is balance-based (partial spend across multiple orders), a
  // fundamentally different mechanic from a single-use Coupon/RewardVoucher
  // — it gets its own checkout slot so a buyer can stack a gift card AND a
  // coupon/reward on the same order (real stores commonly allow this),
  // unlike coupon vs. reward-voucher which share one slot (see
  // couponSourceType above) since only one "promo code" is ever typed in at
  // a time. See CheckoutService.applyGiftCard/removeGiftCard.
  @Prop({ type: String, default: null })
  giftCardCode: string | null;

  // A free-shipping discount code is applied: the delivery fee is zeroed when a shipping option is priced.
  @Prop({ type: Boolean, default: false })
  couponFreeShipping: boolean;

  // Several gift cards can pay one order: how much each one covers (store currency). `giftCardCode` is their joined label.
  @Prop({ type: [{ _id: false, code: String, amount: Number }], default: [] })
  giftCards: { code: string; amount: number }[];

  @Prop({ type: String, default: null })
  giftCardStoreId: string | null;

  @Prop({ default: 0 })
  giftCardDiscountTotalUSD: number;

  // Store credit (Shopify-style): the buyer toggles it on and it is applied automatically, up to
  // their balance, whenever the checkout changes. `storeCreditDiscountTotalUSD` is the amount
  // currently applied (store currency). Spent for real at order placement.
  @Prop({ type: Boolean, default: false })
  storeCreditApplied: boolean;

  @Prop({ type: String, default: null })
  storeCreditStoreId: string | null;

  @Prop({ default: 0 })
  storeCreditDiscountTotalUSD: number;

  // Sum of every item's campaignDiscountUSD — a multi-store cart can have a
  // different active campaign per store, so (unlike couponCode/couponStoreId)
  // there's no single "the" campaign at the checkout level, only this total.
  @Prop({ default: 0 })
  campaignDiscountTotalUSD: number;

  // Sum of every item's autoDiscountUSD — same "no single id at checkout
  // level" reasoning as campaignDiscountTotalUSD above (a multi-store cart
  // can have a different seller automatic discount per store).
  @Prop({ default: 0 })
  autoDiscountTotalUSD: number;

  // Set client-side from whichever promotional banner the buyer clicked
  // through (localStorage attribution token, short TTL) — copied onto the
  // resulting Order(s) at placeOrder so promotion analytics can attribute
  // conversions/revenue, same convention as couponCode above. `attributedBannerId`
  // covers the platform `Banner` collection (admin-authored AND
  // PromotionRequest-derived banners are both stored there, same id space);
  // `attributedStoreBannerId` covers a seller's own `StoreBanner`. Never a
  // PromotionRequest id directly — buyers never see/click that document,
  // only the Banner row it produces once approved+paid.
  @Prop({ type: String, default: null })
  attributedBannerId: string | null;

  @Prop({ type: String, default: null })
  attributedStoreBannerId: string | null;

  // Set client-side from a `?ref=CODE` referral link (localStorage
  // attribution token, same convention as attributedBannerId above) — copied
  // onto the resulting Order(s) at placeOrder so AffiliateService can
  // attribute a commission to whichever affiliate's code this was. A code
  // belongs to one specific store's affiliate program, so on a multi-store
  // cart only that store's portion of the order counts (see
  // AffiliateService.recordConversion).
  @Prop({ type: String, default: null })
  attributedAffiliateCode: string | null;

  @Prop({ required: true })
  totalAmount: number;

  @Prop({
    type: String,
    enum: ['pending', 'payment_pending', 'completed', 'expired', 'cancelled'],
    default: 'pending',
  })
  status: string;

  /** Set atomically while an order is being created from this checkout (PaymentService.createOrder) so two parallel placements cannot both create one. Stale after 2 minutes. */
  @Prop({ type: Date, default: null })
  orderPlacementClaimedAt?: Date | null;

  /** Wholesale buyer snapshot taken at checkout creation (company, PO number, allowed payment methods, terms, tax exemption). Null = retail. */
  @Prop({ type: Object, default: null })
  b2b?: Record<string, any> | null;

  @Prop({ type: Date, default: null })
  expiredAt: Date | null;

  // Marketing attribution — client-reported (mobile app has no meaningful
  // Referer/UTM headers), captured at checkout-creation time and copied onto
  // the resulting Order(s) for analytics. Defaults to 'other' when the
  // client doesn't send one; never inferred/fabricated server-side.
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

  // The online-store visit (StorefrontSession.sessionId) this checkout started in — marks the session converted
  // when the order is placed (Shopify conversion funnel). Null when the storefront sent none.
  @Prop({ type: String, default: null })
  analyticsSessionId: string | null;

  @Prop({ default: false })
  isDelete: boolean;

  // ── Abandoned Cart Recovery — see AbandonedCartService ──────────────────
  // A checkout is "abandoned" once it sits at status 'pending'/'payment_pending'
  // past a store's own configured delay with no further activity. These
  // fields are the whole state machine: null → sent → (clicked) →
  // (recovered, set the moment PaymentService.createOrder places a real
  // order off THIS checkout). Never reset once set — they're a permanent
  // record of what happened to this one abandoned attempt, not a live flag.

  /** Opaque token embedded in the recovery email's link (`/api/abandoned-cart/click/:token`)
   *  — set the moment the reminder email is sent, doubles as the idempotency
   *  guard so the same checkout is never emailed twice. */
  @Prop({ type: String, default: null })
  abandonedRecoveryToken: string | null;

  @Prop({ type: Date, default: null })
  abandonedEmailSentAt: Date | null;

  /** Set when the optional second reminder went out (never more than one). */
  @Prop({ type: Date, default: null })
  abandonedSecondEmailSentAt: Date | null;

  /** The store whose plan the recovery mail counts against (a cart can hold several stores, but only one mail goes out). */
  @Prop({ type: String, default: null })
  abandonedEmailStoreId: string | null;

  /** Set instead of abandonedEmailSentAt when the shopper had unsubscribed
   *  from the store's emails — takes the checkout out of the recovery scan
   *  for good without counting it as a sent reminder in the stats. */
  @Prop({ type: Date, default: null })
  abandonedEmailSuppressedAt: Date | null;

  @Prop({ type: Date, default: null })
  abandonedClickedAt: Date | null;

  /** Set once this exact checkout goes on to place a real order, but ONLY
   *  when abandonedEmailSentAt was already set — i.e. this is a genuine
   *  "recovery", not just every normal purchase. */
  @Prop({ type: Date, default: null })
  recoveredAt: Date | null;
}

export const CheckoutSchema = SchemaFactory.createForClass(Checkout);

CheckoutSchema.index({ userId: 1 });
CheckoutSchema.index({ status: 1 });
CheckoutSchema.index({ createdAt: -1 });
CheckoutSchema.index({ 'items.sellerId': 1 });
CheckoutSchema.index({ 'items.storeId': 1 });
CheckoutSchema.index({ status: 1, abandonedEmailSentAt: 1, updatedAt: 1 });
CheckoutSchema.index({ abandonedRecoveryToken: 1 }, { sparse: true });
// Monthly marketing-email count of a store (recovery mails sent this month).
CheckoutSchema.index({ abandonedEmailStoreId: 1, abandonedEmailSentAt: 1 }, { sparse: true });
// Abandoned-cart cron: newest-first scan of not-yet-emailed, not-yet-suppressed checkouts (see AbandonedCartService).
CheckoutSchema.index({ status: 1, isDelete: 1, abandonedEmailSentAt: 1, abandonedEmailSuppressedAt: 1, updatedAt: -1 });
