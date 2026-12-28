/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type PlatformPlanDocument = PlatformPlan & Document;

/**
 * Admin-managed platform access tier (Starter/Professional/Business/Enterprise
 * on the pricing page) — what a SELLER pays SOLVEXO for platform access,
 * scoped per STORE (not per seller account: a seller with multiple stores can
 * put each on a different tier — see SellerPlatformSubscription).
 *
 * This is a completely separate system from `SubscriptionPlan` (the buyer-
 * facing VIP/membership plans a seller builds for their own customers) —
 * different collection, different subscribers, different money flow.
 */
@Schema({ timestamps: true })
export class PlatformPlan {
  // Stable identity of a plan that is defined in code (see platform-plan.catalog.ts):
  // 'basic' | 'grow' | 'advanced' | 'enterprise'. Null for any other plan (legacy /
  // admin-made). Never shown to sellers; renaming a plan never changes its key.
  @Prop({ type: String, default: null }) key: string | null;
  // The catalog version this document's limits were last aligned to (0 = never).
  @Prop({ type: Number, default: 0 }) catalogVersion: number;
  @Prop({ type: String, required: true }) name: string;
  @Prop({ type: String, default: null }) description: string | null;
  @Prop({ type: String, default: null }) badge: string | null; // e.g. "Popular" / "Recommended"
  @Prop({ type: Number, default: 0 }) sortOrder: number;
  // Lets an admin keep a plan assignable (e.g. a negotiated legacy/grandfathered
  // tier) without it appearing on the public pricing page's self-serve list —
  // distinct from `status`, which controls whether the plan can be used at all.
  @Prop({ type: Boolean, default: true }) isPubliclyVisible: boolean;

  // ── Billing ───────────────────────────────────────────────────────────────
  @Prop({ type: Boolean, default: false }) isFree: boolean;
  // Enterprise-style "Contact Sales" — no self-serve checkout, no fixed price.
  @Prop({ type: Boolean, default: false }) isCustomPricing: boolean;
  @Prop({ type: Number, default: null }) monthlyPriceUSD: number | null;
  @Prop({ type: Number, default: null }) yearlyPriceUSD: number | null;
  // @deprecated — no longer read by `ensureDefaultSubscription` (trial is a
  // standalone platform-wide policy now, see `PlatformTrialSettings`). Kept
  // on the schema only so a pre-existing plan document with a real value
  // here isn't silently data-lost; no code path writes or reads it any more.
  @Prop({ type: Number, default: 0 }) trialDays: number;

  // ── Intro/promotional pricing (Shopify-style — e.g. "$1/mo for 3 months,
  // then $39/mo") — a PLAN-level promotional price, separate from the
  // platform-wide trial. Monthly billing only (mirrors Shopify's own real
  // constraint — verified against their live pricing page: "The $1 offer
  // only applies to monthly billing"), implemented as a Stripe repeating
  // Coupon applied on top of the plan's real full price — never a second
  // Price object or a Subscription Schedule, so the existing webhook/
  // invoice/proration machinery (which all key off a plain Subscription)
  // needs no changes at all. ─────────────────────────────────────────────
  @Prop({ type: Boolean, default: false }) introOfferEnabled: boolean;
  @Prop({ type: Number, default: null }) introPriceUSD: number | null;
  @Prop({ type: Number, default: null }) introDurationCycles: number | null; // whole months

  @Prop({ type: [String], default: [] }) featureBullets: string[]; // marketing copy only, cosmetic

  // "Was" prices, shown crossed out on the pricing page next to the real price
  // (e.g. ~~$49~~ $29). Display only: checkout always charges monthlyPriceUSD /
  // yearlyPriceUSD. null = no strike-through. Must be higher than the real price.
  @Prop({ type: Number, default: null }) compareAtMonthlyPriceUSD: number | null;
  @Prop({ type: Number, default: null }) compareAtYearlyPriceUSD: number | null;
  /** Set once the launch discount (see LAUNCH_DISCOUNT in platform-plan.catalog.ts) has been applied to this plan. */
  @Prop({ type: Boolean, default: false }) launchDiscountApplied: boolean;

  // How many days a LOCKED (dunning-exhausted) or TRIAL_ENDED (never
  // converted) store's storefront stays fully browsable/purchasable-looking
  // before it's actually gated (Store.privacyMode -> 'coming_soon' — see
  // SellerPlatformSubscriptionsService.expireGracePeriods()). Checkout is
  // ALREADY blocked immediately on lock (BillingAccessGuard), independent of
  // this — this field only controls how long BROWSING stays open, giving a
  // seller a short honest window to fix payment before buyers stop seeing
  // their store at all. 0 = gate immediately, no grace window.
  @Prop({ type: Number, default: 3 }) gracePeriodDays: number;

  // ── Server-enforced limits/entitlements — the real mechanism ─────────────
  @Prop({
    type: Object,
    required: true,
    default: () => ({
      maxProducts: 10,
      maxStaffAccounts: 0,
      maxPosLocations: 1,
      aiCreditsPerMonth: 0,
      transactionFeeRate: 0.03,
      customDomainAllowed: false,
      whiteLabelAllowed: false,
      loyaltyProgramAllowed: false,
      advancedAnalyticsAllowed: false,
      abandonedCartRecoveryAllowed: false,
      emailCampaignsAllowed: false,
      digitalMembershipsAllowed: true,
      digitalLicensesAllowed: true, b2bWholesaleAllowed: true,
      apiWebhooksAllowed: false,
      dedicatedAccountManager: false,
      prioritySupport: false,
      marketplaceFeaturedBadge: false,
      slaUptimePercent: null,
      advancedSeoToolsAllowed: false,
      seoAiSuggestionsAllowed: false,
      searchConsoleIntegrationAllowed: false,
      customRedirectsAllowed: false,
      maxActiveStoreBanners: 4,
      maxActivePromotions: 1,
      calculatedShippingRatesAllowed: false,
      maxMarkets: 3,
      digitalCoursesAllowed: true,
      rolloutExperimentsAllowed: true,
      posAllowed: true,
      maxB2BCatalogs: 3,
      monthlyEmailSends: 2000,
    }),
  })
  limits: {
    maxProducts: number;              // -1 = unlimited
    maxStaffAccounts: number;         // -1 = unlimited
    maxPosLocations: number;
    aiCreditsPerMonth: number;
    transactionFeeRate: number;       // e.g. 0.03 = 3% — replaces FinanceService's flat PLATFORM_FEE_RATE
    customDomainAllowed: boolean;
    whiteLabelAllowed: boolean;
    loyaltyProgramAllowed: boolean;
    advancedAnalyticsAllowed: boolean;
    abandonedCartRecoveryAllowed: boolean;
    emailCampaignsAllowed: boolean;
    digitalMembershipsAllowed: boolean;
    digitalLicensesAllowed: boolean;
    b2bWholesaleAllowed: boolean;
    apiWebhooksAllowed: boolean;
    dedicatedAccountManager: boolean;
    prioritySupport: boolean;
    marketplaceFeaturedBadge: boolean;
    slaUptimePercent: number | null;
    advancedSeoToolsAllowed: boolean;      // gates SEO Audit, Score Engine, Technical Checklist automation
    seoAiSuggestionsAllowed: boolean;      // gates AI-generated meta suggestions (consumes AiCreditsWallet)
    searchConsoleIntegrationAllowed: boolean; // gates per-store Google Search Console / Bing Webmaster connection
    customRedirectsAllowed: boolean;       // gates seller-managed redirect rules & canonical overrides
    maxActiveStoreBanners: number;         // -1 = unlimited — enforced by EntitlementsService.assertCanCreateStoreBanner
    maxActivePromotions: number;           // -1 = unlimited — enforced by EntitlementsService.assertCanCreatePromotion
    calculatedShippingRatesAllowed: boolean; // live carrier rates (Shippo) — Shopify: "third-party calculated shipping rates"
    maxMarkets: number;                    // -1 = unlimited — max checkout currencies (Store.enabledCurrencies), base included
    digitalCoursesAllowed: boolean;        // gates creating courses (Digital hub)
    rolloutExperimentsAllowed: boolean;    // gates A/B experiments (Rollouts); launches and events are on every plan
    posAllowed: boolean;                   // point of sale (app + web back office); part of the plan, not a separate purchase
    maxB2BCatalogs: number;                // -1 = unlimited — wholesale catalogs per store (Shopify caps non-Plus plans at 3)
    monthlyEmailSends: number;             // marketing emails per calendar month: campaigns, automations (welcome, back in stock, price drop, win-back) and abandoned-cart reminders
  };

  @Prop({ type: String, enum: ['active', 'archived'], default: 'active' }) status: string;
  @Prop({ default: false }) isDelete: boolean;

  // Stripe catalog mirror — same lazy-creation pattern as SubscriptionPlan.
  @Prop({ type: String, default: null }) stripeProductId: string | null;
  @Prop({ type: String, default: null }) stripeMonthlyPriceId: string | null;
  @Prop({ type: String, default: null }) stripeYearlyPriceId: string | null;
  // Lazily-created Stripe Coupon backing the intro offer above — same
  // immutable-cache-then-invalidate-on-edit convention as the two Price ids.
  @Prop({ type: String, default: null }) stripeIntroCouponId: string | null;
}

export const PlatformPlanSchema = SchemaFactory.createForClass(PlatformPlan);
PlatformPlanSchema.index({ status: 1, sortOrder: 1 });
PlatformPlanSchema.index({ isFree: 1 });
// One document per catalog plan. Partial (not sparse) so legacy plans with key null/absent never collide.
PlatformPlanSchema.index({ key: 1 }, { unique: true, partialFilterExpression: { key: { $type: 'string' } } });
