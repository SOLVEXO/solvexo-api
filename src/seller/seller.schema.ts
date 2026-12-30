/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type SellerDocument = Seller & Document;

@Schema({ timestamps: true })
export class Seller {


 @Prop()                 
  name: string;

  // lowercase+trim: defense-in-depth so every write path (not just
  // signup/socialLogin, which now normalize explicitly too) stores this
  // consistently — auth.service.ts's emailScope() is what makes every
  // lookup match it back.
  @Prop({ required: true, unique: true, lowercase: true, trim: true })
  email: string;

  @Prop({ required: false})
  providerId: string;
  
  @Prop({ required: false  })
  authProvider: string;

  @Prop()
  phone: string;

  @Prop()
  address: string;


  @Prop()
  password: string;

  /** Wrong-password streak and the temporary lock it causes (see auth/login-lockout.util). */
  @Prop({ type: Number, default: 0 })
  failedLoginCount: number;

  @Prop({ type: Date, default: null })
  lockedUntil: Date | null;

  @Prop()
  otp: string;
  
   @Prop()
   otpExpiresAt: Date;

  // Wrong-guess counter for the current OTP (see common/otp.util.ts); reset when a code is issued.
  @Prop({ default: 0 })
  otpAttempts: number;

  @Prop({ default: false })
  isVerified: boolean;


  @Prop({ default: null })
  profileImage: string;


  @Prop({required: false })
  fcmToken: string;

  @Prop({required: false , default: "active" })
  status: string;

  // Account deletion (see account-deletion/): requested → pending_deletion → purged (personal data de-identified)
  @Prop({ type: Date, default: null })
  deletionRequestedAt: Date | null;

  @Prop({ type: Date, default: null })
  deletionScheduledFor: Date | null;

  @Prop({ type: Date, default: null })
  anonymizedAt: Date | null;

  /** Sign in with Apple, no-email case: `email` is a unique non-deliverable placeholder — no mail path may send to it. */
  @Prop({ type: Boolean, default: false })
  emailIsPlaceholder: boolean;

  /** Apple refresh token from the authorization-code exchange, AES-256-GCM encrypted (versioned envelope). Never selected by default, never returned. */
  @Prop({ type: String, select: false, default: null })
  appleRefreshTokenEnc: string | null;

  /** Apple `client_id` (bundle id or Services ID) the token was issued for — needed again to revoke it. */
  @Prop({ type: String, select: false, default: null })
  appleClientId: string | null;

  /** Revocation bookkeeping (no secrets): status pending → done | failed(gave up). */
  @Prop({ type: Object, default: null })
  appleRevocation: { status: 'pending' | 'done' | 'failed'; attempts: number; nextAttemptAt: Date | null; lastError: string | null; doneAt?: Date | null } | null;

    @Prop({required: true})
  role: string;


    @Prop({ default: false })
    isDelete: boolean;

    @Prop({ default: null })
    storeId!: string;

    @Prop({ default: false })
    isOnboarded!: boolean;

    // Stripe Customer for PLATFORM-PLAN billing (seller paying Solvexo) — a
    // completely separate Stripe customer from any `User.stripeCustomerId`
    // the same person might also have as a buyer of someone else's VIP plan.
    @Prop({ type: String, default: null })
    stripeCustomerId: string | null;

    // Flips true once SellerPlatformSubscriptionsService.confirmOnboardingPaymentMethod
    // has verified (server-side, against Stripe) that this seller completed the
    // onboarding wizard's Payment step with a real card on file — StoreService.createStore
    // uses this to skip the pending/admin-review Leads queue entirely and activate a
    // self-serve seller's store immediately, Shopify-style (they've already paid/put a
    // card down, so there's nothing left for an admin to gate).
    @Prop({ type: Boolean, default: false })
    hasPlatformPaymentMethod: boolean;

    // Set the first time ANY store this seller owns is ever given a
    // no-card-required trial (see SellerPlatformSubscriptionsService.
    // ensureDefaultSubscription) — one 3-day introductory trial per SELLER
    // account, not per store. A seller who already used it and then creates
    // an additional store gets that new store locked immediately (real
    // dashboard/data access, no selling) instead of a second free trial,
    // closing the "create another store to get another trial" gap. Anchored
    // to the Seller document itself (not email) since that's the strongest
    // identity this data model actually has — there's no separate
    // business/company entity to key off instead. Null for every
    // grandfathered pre-trial-model seller; never backfilled, since giving
    // them this field retroactively has no effect (they never enter the
    // trialing code path at all — see legacyFreeEligible).
    @Prop({ type: Date, default: null })
    platformTrialUsedAt: Date | null;

    // Stripe Connect (Express) account for RECEIVING buyer payments directly
    // — a seller's "own payment gateway", completely separate from
    // `stripeCustomerId` above (that one is the seller PAYING Solvexo for
    // their platform plan; this one is Solvexo routing a BUYER's payment
    // straight to the seller). See StripeConnectService.
    @Prop({ type: String, default: null })
    stripeConnectedAccountId: string | null;

    // 'not_connected' until the seller starts onboarding; 'pending' while
    // Stripe still needs more info/verification; 'active' once both
    // chargesEnabled and payoutsEnabled are true on the Stripe account.
    // Synced from Stripe (StripeConnectService.syncAccountStatus), never
    // set directly from client input.
    @Prop({ type: String, enum: ['not_connected', 'pending', 'active', 'restricted'], default: 'not_connected' })
    stripeConnectStatus: 'not_connected' | 'pending' | 'active' | 'restricted';

    // Set once the legacy per-seller account above has been copied onto each of the seller's stores
    // (StripeConnectService.migrateLegacySellerAccounts). Stores created afterwards connect their OWN account.
    @Prop({ type: Date, default: null })
    stripeConnectMigratedToStoresAt: Date | null;

    @Prop({ type: Boolean, default: false })
    stripeConnectChargesEnabled: boolean;

    @Prop({ type: Boolean, default: false })
    stripeConnectPayoutsEnabled: boolean;

    // Bumped whenever this account is suspended/deactivated so any
    // already-issued JWT is invalidated on its next request — see
    // JwtAuthGuard, which rejects a token whose tokenVersion claim doesn't
    // match this current DB value.
    @Prop({ default: 0 })
    tokenVersion: number;

  /** Devices that signed in before (hashed), for the new sign-in email. */
  @Prop({ type: [String], default: [], select: false })
  knownDevices: string[];

    // Language preference for the admin UI. Defaults to 'en'.
    @Prop({ type: String, default: 'en' })
    languagePreference: string;

    // Snapshot of the store ids this seller's own OWNED stores that were
    // auto-suspended as a side effect of THIS seller being suspended (see
    // AdminUsersService.suspend/unsuspend and AdminModerationService.remove).
    // Only these stores are restored to 'active' on unsuspend — a store that
    // was already suspended for an unrelated reason before this seller was
    // suspended is never in this list, so it's correctly left untouched.
    @Prop({ type: [String], default: [] })
    cascadeSuspendedStoreIds: string[];

    // In-progress /onboard wizard state (step + form fields), so a page
    // reload/lost connection/different device resumes exactly where the
    // seller left off instead of losing everything back to step 1. Cleared
    // (set back to null) once StoreService.createStore actually creates the
    // store — there's nothing left to resume once onboarding is done.
    @Prop({ type: Object, default: null })
    onboardingDraft: { step: number; maxReached: number; form: Record<string, unknown> } | null;

    // Phase 9 — Merchant Acquisition Tracking. Captured ONCE, at signup, from
    // a UTM/referrer snapshot the frontend takes client-side (see
    // src/utils/sellerAcquisitionAttribution.ts — same "capture on landing,
    // read back at conversion" pattern as promotionAttribution.ts, and the
    // same "snapshot once at the moment that matters, immutable after" as
    // AffiliateReferral/fxSnapshots elsewhere in this codebase). Never
    // written to again after signup. All null = organic/direct traffic, OR
    // this seller signed up before this tracking existed — those two cases
    // are indistinguishable at the data level and MUST be disclosed as such
    // by any analytics reading these fields (see
    // seller-acquisition-aggregation.util.ts). Deliberately UNRELATED to
    // Order.attributionSource, which is buyer-side/checkout-time/self-
    // reported and answers a completely different question — never derive
    // one from the other.
    @Prop({ type: String, default: null })
    acquisitionSource: string | null;

    @Prop({ type: String, default: null })
    acquisitionMedium: string | null;

    @Prop({ type: String, default: null })
    acquisitionCampaign: string | null;

    @Prop({ type: String, default: null })
    acquisitionLandingPage: string | null;

    // Set only when at least one of the fields above was actually captured
    // (non-null) — this is what distinguishes "we have real attribution
    // data" from "all fields are null." Never set retroactively/backfilled.
    @Prop({ type: Date, default: null })
    acquisitionCapturedAt: Date | null;

    // Sales Ops partners: the referral code on the link the seller signed up
    // through (solvexo.store/?partner=CODE), upper-case. Captured once at
    // signup like the fields above; SalesPartnersService credits the partner.
    @Prop({ type: String, default: null, index: true })
    acquisitionPartnerCode: string | null;
}



export const SellerSchema = SchemaFactory.createForClass(Seller);

// This schema had zero indexes beyond the implicit `email: unique` before
// this — every `isDelete: false` filter (every seller-count/list query in
// this codebase, including AdminAnalyticsService's dashboards and
// getSellerRegistrationTrends' dated aggregate) was a full collection scan.
// isDelete first (the near-universal equality predicate), createdAt second
// so the date-ranged registration-trends aggregate can also use it directly.
SellerSchema.index({ isDelete: 1, createdAt: -1 });