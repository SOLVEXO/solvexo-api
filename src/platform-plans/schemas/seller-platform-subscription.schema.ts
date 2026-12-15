/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { syncStorePlanCache } from '../store-plan-sync.util';
import { Document } from 'mongoose';

export type SellerPlatformSubscriptionDocument = SellerPlatformSubscription & Document;

/**
 * One store's subscription to a PlatformPlan. Scoped by `storeId` (source of
 * truth), `sellerId` denormalized for the cross-store Seller Overview
 * Dashboard — exact same pattern as the buyer-facing `Subscription` schema,
 * deliberately, for consistency across the codebase's two subscription systems.
 */
@Schema({ timestamps: true, optimisticConcurrency: true })
export class SellerPlatformSubscription {
  @Prop({ type: String, required: true }) storeId: string;
  @Prop({ type: String, required: true }) sellerId: string;
  // Null for as long as this store is trialing — trial is a standalone
  // concept (see `PlatformTrialSettings`), never "the [some plan]'s trial".
  // Only ever set once a real plan is actually purchased/assigned (mid-trial
  // or at trial-end "choose a plan"), or for a non-trialing subscription.
  @Prop({ type: String, default: null }) platformPlanId: string | null;

  @Prop({ type: String, enum: ['monthly', 'yearly'], default: 'monthly' }) billingInterval: string;
  @Prop({ type: Number, required: true }) amountUSD: number; // snapshot, immune to later plan price edits

  @Prop({
    type: String,
    // 'trial_ended' — the trial's `durationDays` elapsed with no plan ever
    // purchased (mid-trial or otherwise). Distinct from 'locked' (paid
    // billing failed/ended after a real plan was in play) purely for
    // seller-facing copy/framing — "choose a plan to continue" reads very
    // differently from "your payment failed" — but restricts
    // selling/checkout access exactly the same way (see BillingAccessGuard).
    // 'locked' — trial expired with no successful conversion under the OLD
    // per-plan-trial model, or paid billing terminally failed/ended with no
    // successful conversion. Selling/checkout access is restricted (see
    // BillingAccessGuard) but all seller/store data is untouched and
    // billing/account routes stay reachable so the seller can pay and
    // unlock. Only ever reached for `legacyFreeEligible: false` stores —
    // see that field's comment.
    enum: ['trialing', 'trial_ended', 'active', 'past_due', 'locked', 'canceled', 'development'],
    default: 'trialing',
  })
  status: string;

  @Prop({ type: Date, required: true }) startedAt: Date;
  @Prop({ type: Date, default: null }) trialEndsAt: Date | null;
  // The plan this store's trial is FOR (plan-wise trial): its limits/features apply while trialing. `platformPlanId` still
  // stays null until a plan is actually bought. Null on older trials = the old open-access trial.
  @Prop({ type: String, default: null }) trialPlanId: string | null;
  @Prop({ type: Boolean, default: false }) trialReminderSent: boolean;
  // Dedup for the "you'll be charged $X in N days" reminder on a real PAID
  // (non-trial) subscription — stores the exact `nextBillingDate` the
  // reminder was already sent for, so it fires exactly once per billing
  // cycle even though `nextBillingDate` itself changes every renewal (a
  // plain boolean would need a separate reset step; comparing against the
  // billing date it was sent for needs none).
  @Prop({ type: Date, default: null }) renewalReminderSentForDate: Date | null;

  // true only for a subscription that already existed before the trial-based
  // billing model shipped (backfilled once by migrate-legacy-free-eligible.ts).
  // Every subscription created after that point is `false`. This is the one
  // explicit signal `applyDunningFailure`/`finalizeScheduledCancellations`/the
  // `customer.subscription.deleted` webhook use to decide `downgradeToFree()`
  // (legacy — grandfathered, unaffected by this migration) vs `lockStore()`
  // (new-model — no permanent free fallback). Deliberately NOT inferred from
  // current plan/state, since a legacy free seller who later upgrades to a
  // paid plan must still land on the free plan on failure, not get locked.
  @Prop({ type: Boolean, default: false }) legacyFreeEligible: boolean;
  @Prop({ type: Date, required: true }) currentPeriodStart: Date;
  @Prop({ type: Date, required: true }) currentPeriodEnd: Date;
  @Prop({ type: Date, required: true }) nextBillingDate: Date;
  @Prop({ type: Date, default: null }) canceledAt: Date | null;
  // "Cancel Subscription" schedules a downgrade to the free plan at currentPeriodEnd
  // rather than revoking paid access mid-period the seller already paid for — the
  // same convention Stripe/Shopify/Paddle all use. finalizeScheduledCancellations()
  // executes it once the period actually ends; reactivateSubscription() undoes it.
  @Prop({ type: Boolean, default: false }) cancelAtPeriodEnd: boolean;
  @Prop({ type: String, default: null }) cancelReason: string | null;

  @Prop({ type: Number, default: 0 }) totalPaidUSD: number;
  @Prop({ type: Number, default: 0 }) failedPaymentAttempts: number;
  @Prop({ type: Number, default: 0 }) creditBalanceUSD: number;
  // Dedup marker for the `invoice.payment_failed` webhook — Stripe's Smart
  // Retries fire this event multiple times for the SAME unpaid invoice as it
  // retries over several days; without this, each retry re-incremented
  // `failedPaymentAttempts`, so a store could hit MAX_RENEWAL_ATTEMPTS from
  // Stripe's own retries on ONE invoice instead of genuinely separate
  // billing-cycle failures. Mirrors the dedup `invoice.payment_succeeded`
  // already does via `PlatformPlanInvoice.stripeInvoiceId` — that path can't
  // be reused here since a failed invoice never creates one.
  @Prop({ type: String, default: null }) lastFailedStripeInvoiceId: string | null;
  // When the store first entered 'past_due' (first failed renewal payment).
  // The daily `lockOverduePastDue()` job locks the store this many days later
  // (PAST_DUE_LOCK_DAYS) — Stripe/manual retries keep running meanwhile and a
  // successful payment clears it. Null whenever the store is not past due.
  @Prop({ type: Date, default: null }) pastDueSince: Date | null;

  // Set the moment this store enters 'locked'/'trial_ended' (now + the
  // plan's — or, for 'trial_ended', a fallback default — gracePeriodDays).
  // `expireGracePeriods()`'s cron flips Store.privacyMode to 'coming_soon'
  // once this passes and the store is still in one of those two states.
  // Cleared back to null the moment the store becomes sellable again
  // (reactivated/paid/moved to free) so a stale date can never leak into a
  // later lock. Independent of `BillingAccessGuard`, which already blocks
  // checkout immediately on lock regardless of this field.
  @Prop({ type: Date, default: null }) gracePeriodEndsAt: Date | null;
  // Timestamp of the actual gate action (privacyMode flip) — lets the cron's
  // own query be idempotent (only acts on rows where this is still null)
  // without re-deriving "already gated" from privacyMode itself, which the
  // seller could have manually changed for an unrelated reason.
  @Prop({ type: Date, default: null }) storefrontGatedAt: Date | null;

  // Shopify's plans are pre-paid: a move to a CHEAPER plan (or yearly → monthly) takes effect at the end of
  // the current billing cycle, with no refund or credit, and the current plan's features stay until then.
  // Set by changePlan() for such a downgrade; applied by applyScheduledPlanChange() at renewal.
  @Prop({ type: Object, default: null }) scheduledPlanChange: {
    planId: string; planName: string; interval: 'monthly' | 'yearly'; amountUSD: number; scheduledAt: Date;
  } | null;

  // A paid plan purchase that has been STARTED but not yet PAID. The plan (platformPlanId/amountUSD/limits/Store.plan)
  // is applied only once the payment succeeds (invoice.payment_succeeded, or the confirmed 3DS charge) — never before.
  // Cleared on success, on incomplete_expired/abandon, and when the trial-end charge fails.
  @Prop({ type: Object, default: null }) pendingPlanChange: {
    kind: 'first_purchase' | 'trial_conversion' | 'upgrade';
    planId: string; interval: 'monthly' | 'yearly'; amountUSD: number;
    stripeSubscriptionId?: string | null; paymentIntentId?: string | null; invoiceId?: string | null;
    chargedUSD?: number; subtotalUSD?: number; taxUSD?: number;
    lineItems?: Array<{ kind: 'plan' | 'credit' | 'discount' | 'tax' | 'other'; label: string; amountUSD: number }>;
    createdAt: Date;
  } | null;
  // Why the last payment attempt failed — shown on the billing page / "Select a plan" gate. Cleared on a successful payment.
  @Prop({ type: String, default: null }) lastBillingError: string | null;
  // Set when the plan change succeeded but pointing the Stripe subscription at the new price failed (needs reconciling).
  @Prop({ type: String, default: null }) billingSyncError: string | null;

  // A plan an ADMIN gave this store without charging (partner, test account, goodwill...). While set, renewals never
  // charge it, it never goes past_due / locks, and the seller sees "Provided by Solvexo support". It is cleared when the
  // seller pays for a real plan or the admin removes it. `reviewAt` = when an admin should decide to keep or remove it
  // (null = no review date); `reminderSoonFor` / `reminderDueFor` remember the reviewAt a reminder was already sent for.
  @Prop({ type: Object, default: null }) complimentary: {
    grantedBy: string; grantedByName: string | null; grantedAt: Date; reason: string;
    reviewAt: Date | null; planPriceUSD: number;
    reminderSoonFor?: Date | null; reminderDueFor?: Date | null;
  } | null;

  @Prop({ type: [Object], default: [] }) planHistory: Array<{
    // Null for the very first plan a store ever buys — moving FROM the
    // trial (no plan attached) TO a real one.
    fromPlanId: string | null; fromPlanName: string; toPlanId: string; toPlanName: string;
    proratedAmountUSD: number; changedAt: Date;
    // The new plan's price and interval at the time of the change, so MRR history (admin SaaS metrics) doesn't
    // depend on today's plan prices. Absent on entries written before these fields existed.
    amountUSD?: number; interval?: 'monthly' | 'yearly';
    // 'admin' for a plan given/removed by support (shown as "Assigned by Solvexo support"); the reason is admin-only.
    source?: 'admin'; reason?: string | null;
  }>;
  // When the store was last locked (unpaid / canceled with no free fallback). MRR history uses it as the end of
  // paid revenue; older locked rows without it fall back to gracePeriodEndsAt.
  @Prop({ type: Date, default: null }) lockedAt: Date | null;

  // 'bank_transfer': paid by bank transfer + receipt (Pakistan, src/plan-bank-transfer). Never charged by the renewal job;
  // renewed when the seller uploads the next receipt.
  @Prop({ type: String, enum: ['manual', 'stripe', 'bank_transfer'], default: 'manual' }) paymentProvider: string;
  @Prop({ type: String, default: null }) providerSubscriptionId: string | null;
  @Prop({ type: String, default: null }) stripeCustomerId: string | null;

  @Prop({ default: false }) isDelete: boolean;
}

export const SellerPlatformSubscriptionSchema = SchemaFactory.createForClass(SellerPlatformSubscription);
SellerPlatformSubscriptionSchema.index({ storeId: 1 }, { unique: true }); // one active platform plan per store, ever
SellerPlatformSubscriptionSchema.index({ sellerId: 1 });
SellerPlatformSubscriptionSchema.index({ platformPlanId: 1 });
SellerPlatformSubscriptionSchema.index({ nextBillingDate: 1, status: 1 });
SellerPlatformSubscriptionSchema.index({ providerSubscriptionId: 1 });

// Keep the denormalised `Store.plan` cache aligned with this (the ONLY) platform-billing system on every
// save (create included, incl. transactional saves). Idempotent; never throws. Raw `updateOne` paths in the
// service do not change the plan, so they need no hook.
SellerPlatformSubscriptionSchema.post('save', async function (doc: any) {
  try {
    await syncStorePlanCache(
      { storeModel: doc.model('Store'), planModel: doc.model('PlatformPlan') },
      doc,
      typeof doc.$session === 'function' ? doc.$session() : undefined,
    );
  } catch { /* cache only */ }
});
