/* eslint-disable prettier/prettier */
import { buildDowngradeWarnings } from './downgrade-warnings.util';
import { EntitlementsService } from './entitlements.service';
import { Injectable, NotFoundException, BadRequestException, ConflictException, ForbiddenException, Logger, Optional } from '@nestjs/common';
import { PlatformTaxService } from '@/platform-tax/platform-tax.service';
import { invoiceTaxSnapshot } from '@/platform-tax/platform-tax.util';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, ClientSession, isValidObjectId } from 'mongoose';
import { DatabaseService } from '@/database/databaseservice';
import { ActivityLogService } from '@/activity-log/activity-log.service';
import { PlatformPlanNotificationsService } from './platform-plan-notifications.service';
import { PaymentGatewayService } from '@/subscriptions/payment-gateway/payment-gateway.service';
import { ensureSellerCustomerId, resolveSubCustomerId } from './stripe-customer.util';
import { verifyStoreOwnershipStrict } from '@/common/store-ownership.util';
import { SubscribePlatformPlanDto, ChangePlatformPlanDto } from './dto/subscribe-platform-plan.dto';
import { ListInvoicesQueryDto } from './dto/list-invoices.dto';
import { NotificationsService } from '@/notifications/notifications.service';
import { NOTIFICATION_TYPES } from '@/notifications/notification.types';
import { CriticalAlertService } from '@/common/critical-alert.service';
import { getInvoiceSubscriptionId, getInvoicePaymentIntentId } from '@/common/stripe-invoice.util';
import { formatStoreDate, loadStoreClock, resolveStoreTimeZone } from '@/common/store-timezone.util';

// Shopify retries a failed subscription bill about every 4 days, 8 times over ~28 days, and only then freezes the store.
const MAX_RENEWAL_ATTEMPTS = 8;
const RETRY_INTERVAL_DAYS = 4;
/**
 * Days a store may stay 'past_due' (unpaid renewal) before it is locked, like Shopify freezing an unpaid store.
 * A Stripe-billed store is NOT locked while Stripe still has a retry scheduled (its own Smart Retries may collect the
 * payment), but never later than PAST_DUE_HARD_LOCK_DAYS. Locking is reversible: a paid invoice reactivates the plan.
 */
export const PAST_DUE_LOCK_DAYS = 5;
/** Upper bound for the Stripe-retry wait above, so a store can never stay open and unpaid for ever. */
export const PAST_DUE_HARD_LOCK_DAYS = 21;
/** Human wording for the overdue period in messages ("5+ days"). */
const OVERDUE_LABEL = `${PAST_DUE_LOCK_DAYS}+ days`;
// Fallback grace period (days a locked/trial-ended store's storefront stays
// browsable before Store.privacyMode gates it — see expireGracePeriods())
// for the one case with no PlatformPlan to read gracePeriodDays from: a
// trial that elapsed with no plan ever attached (markTrialEnded).
const DEFAULT_GRACE_PERIOD_DAYS = 3;
// Every Stripe object created by THIS module is tagged with this so the shared
// webhook processor can tell a platform-plan event apart from a buyer-VIP-plan
// event (both flow through the same Stripe account/webhook endpoint).
export const PLATFORM_PLAN_STRIPE_METADATA_KIND = 'platform_plan';

/** A development store (a developer's free test store) has no plan to buy, change, cancel or pay for. */
export function assertNotDevelopment(sub: { status?: string } | null | undefined): void {
  if (sub?.status === 'development') throw new BadRequestException('This is a development store: it is free and can\'t be put on a paid plan. Create a normal store to sell.');
}

const ACCOUNT_DELETION_REASON = 'account_deletion';

@Injectable()
export class SellerPlatformSubscriptionsService {
  private readonly logger = new Logger(SellerPlatformSubscriptionsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly gateway: PaymentGatewayService,
    private readonly activityLogService: ActivityLogService,
    private readonly notifications: PlatformPlanNotificationsService,
    private readonly notificationsService: NotificationsService,
    private readonly criticalAlerts: CriticalAlertService,
    @InjectConnection() private readonly connection: Connection,
    @Optional() private readonly platformTax?: PlatformTaxService,
    @Optional() private readonly entitlements?: EntitlementsService,
  ) {}

  /**
   * Same convention as FinanceService.withTransaction — MongoDB Atlas is
   * always a replica set, so real multi-document transactions are available
   * in every environment this API runs in. Used wherever a Stripe charge is
   * followed by MORE THAN ONE local write (invoice + subscription state,
   * etc.) — a crash between them would otherwise leave a real charge on
   * Stripe's side with only a PARTIAL local record (e.g. an invoice marked
   * paid but the subscription's own period/amount never updated). This does
   * NOT make the Stripe call itself atomic with the DB (that's structurally
   * impossible across two separate systems) — it only guarantees that once
   * Stripe has responded, every local write for that outcome commits
   * together or not at all.
   */
  private async withTransaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
    return this.connection.transaction(fn);
  }

  private get planModel() { return this.db.repositories.platformPlanModel; }
  private get trialSettingsModel() { return this.db.repositories.platformTrialSettingsModel; }
  private get subModel() { return this.db.repositories.sellerPlatformSubscriptionModel; }
  private get invoiceModel() { return this.db.repositories.platformPlanInvoiceModel; }
  private get attemptModel() { return this.db.repositories.platformPlanPaymentAttemptModel; }
  private get storeModel() { return this.db.repositories.storeModel; }
  private get counterModel() { return this.db.repositories.subscriptionCounterModel; } // reused — generic atomic counter

  private round(n: number) { return Math.round(n * 100) / 100; }

  private addPeriod(date: Date, interval: 'monthly' | 'yearly'): Date {
    const d = new Date(date);
    if (interval === 'monthly') d.setMonth(d.getMonth() + 1);
    else d.setFullYear(d.getFullYear() + 1);
    return d;
  }

  private async generateInvoiceNumber(): Promise<string> {
    const now = new Date();
    const key = `platform-invoice-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
    const counter = await this.counterModel.findOneAndUpdate({ _id: key as any }, { $inc: { seq: 1 } }, { upsert: true, new: true });
    return `PINV-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}-${String(counter.seq).padStart(6, '0')}`;
  }

  // Not private: also called directly by SellerPlatformSubscriptionsController's
  // getEntitlements route, which reads from EntitlementsService rather than this
  // service and otherwise has no ownership check of its own.
  async verifyStoreOwnership(storeId: string, sellerId: string) {
    return verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
  }

  /** Keeps Store.badges in sync with the `marketplaceFeaturedBadge` entitlement — reuses the existing admin-badge-driven marketplace sort/highlight logic verbatim, no changes needed there. */
  private async syncFeaturedBadge(storeId: string, plan: any) {
    try {
      const store = await this.storeModel.findById(storeId);
      if (!store) return;
      const shouldBeFeatured = !!plan?.limits?.marketplaceFeaturedBadge;
      const currentlyFeatured = (store.badges ?? []).includes('featured');
      if (shouldBeFeatured && !currentlyFeatured) {
        store.badges = [...(store.badges ?? []), 'featured'];
        await store.save();
      } else if (!shouldBeFeatured && currentlyFeatured) {
        store.badges = (store.badges ?? []).filter((b: string) => b !== 'featured');
        await store.save();
      }
    } catch (err: any) {
      this.logger.warn(`Featured-badge sync failed for store ${storeId}: ${err?.message}`);
    }
  }

  /**
   * Pure proration math, no side effects — shared by `changePlan` (which acts
   * on it) and `previewChangePlan` (which only shows it to the seller before
   * they confirm). Keeping this in one place is what guarantees the preview
   * the seller sees is EXACTLY what they'll be charged, never an approximation.
   */
  private computeProration(sub: any, newPlan: any, newInterval: 'monthly' | 'yearly') {
    const newAmountUSD = newPlan.isFree
      ? 0
      : (newInterval === 'yearly' ? (newPlan.yearlyPriceUSD ?? this.round((newPlan.monthlyPriceUSD ?? 0) * 12)) : (newPlan.monthlyPriceUSD ?? 0));

    const now = new Date();
    const totalPeriodMs = sub.currentPeriodEnd.getTime() - sub.currentPeriodStart.getTime();
    const remainingMs = Math.max(0, sub.currentPeriodEnd.getTime() - now.getTime());
    const remainingRatio = totalPeriodMs > 0 ? Math.min(1, remainingMs / totalPeriodMs) : 0;
    // Credit only for a period that was actually PAID: an unpaid/pending/past_due plan has nothing to credit back.
    const periodWasPaid = sub.status === 'active' && (sub.totalPaidUSD ?? 0) > 0;
    const unusedCredit = periodWasPaid ? this.round((sub.amountUSD ?? 0) * remainingRatio) : 0;
    const totalCreditAvailable = this.round(unusedCredit + (sub.creditBalanceUSD ?? 0));
    const netDue = this.round(newAmountUSD - totalCreditAvailable);

    return {
      newAmountUSD, remainingRatio, unusedCredit,
      existingCreditBalanceUSD: this.round(sub.creditBalanceUSD ?? 0),
      totalCreditAvailable, netDue, isFreeMoveIn: newAmountUSD === 0,
      willChargeUSD: netDue > 0 ? netDue : 0,
      willCreditUSD: netDue < 0 ? this.round(-netDue) : 0,
    };
  }

  /**
   * Shopify plans are pre-paid: a move to a cheaper plan (or yearly → monthly) takes effect at the end of the
   * current billing cycle — no refund, no credit, current features until then. Only a paid, active, non-cancelling
   * subscription with time left can defer; anything else (trial, locked, past due, free) switches immediately.
   * Shared by `changePlan` and `previewChangePlan` so the preview can never disagree with what happens.
   */
  private isDeferredDowngrade(sub: any, newPlan: any, newAmountUSD: number): boolean {
    if (sub.status !== 'active' || !sub.platformPlanId || sub.cancelAtPeriodEnd) return false;
    if ((sub.amountUSD ?? 0) <= 0 || newPlan.isFree || newAmountUSD <= 0) return false;
    if (!sub.currentPeriodEnd || new Date(sub.currentPeriodEnd).getTime() <= Date.now()) return false;
    return newAmountUSD < (sub.amountUSD ?? 0);
  }

  /** Points the live Stripe subscription at `plan`/`interval` with NO proration and no billing-anchor move — the new price first applies at the next renewal. */
  private async setProviderPriceForNextCycle(sub: any, plan: any, interval: 'monthly' | 'yearly', amountUSD: number): Promise<void> {
    if (!this.gateway.isProviderDrivenBilling || !sub.providerSubscriptionId) return;
    const key = interval === 'yearly' ? 'stripeYearlyPriceId' : 'stripeMonthlyPriceId';
    if (!plan[key]) {
      const { providerProductId, providerPriceId } = await this.gateway.getOrCreatePrice({
        planId: plan._id.toString(), planName: `Platform: ${plan.name}`, storeId: sub.storeId,
        amountUSD, interval, existingProductId: plan.stripeProductId,
      });
      plan.stripeProductId = providerProductId;
      plan[key] = providerPriceId;
      if (typeof plan.save === 'function') await plan.save();
    }
    await this.gateway.updateProviderSubscriptionPrice(sub.providerSubscriptionId, plan[key], 'none');
  }

  /**
   * Applies a scheduled downgrade to the in-memory subscription when its cycle rolls over (the caller saves).
   * Returns true when a change was applied. A target plan that was archived in the meantime drops the change.
   */
  private async applyScheduledPlanChange(sub: any): Promise<boolean> {
    const pending = sub.scheduledPlanChange;
    if (!pending) return false;
    sub.scheduledPlanChange = null;
    const [oldPlan, newPlan] = await Promise.all([
      sub.platformPlanId ? this.planModel.findById(sub.platformPlanId).select('name').lean() : null,
      this.planModel.findOne({ _id: pending.planId, isDelete: false, status: 'active' }),
    ]);
    if (!newPlan) {
      this.logger.warn(`Scheduled plan change for store ${sub.storeId} dropped — target plan ${pending.planId} is gone`);
      return false;
    }
    const amount = pending.interval === 'yearly'
      ? ((newPlan as any).yearlyPriceUSD ?? this.round(((newPlan as any).monthlyPriceUSD ?? 0) * 12))
      : ((newPlan as any).monthlyPriceUSD ?? 0);
    sub.planHistory = [...(sub.planHistory ?? []), {
      fromPlanId: sub.platformPlanId, fromPlanName: (oldPlan as any)?.name ?? 'Unknown',
      toPlanId: pending.planId, toPlanName: (newPlan as any).name, proratedAmountUSD: 0, changedAt: new Date(),
      amountUSD: this.round(amount), interval: pending.interval,
    }];
    sub.platformPlanId = pending.planId;
    sub.billingInterval = pending.interval;
    sub.amountUSD = this.round(amount);
    await this.syncFeaturedBadge(sub.storeId, newPlan);
    this.activityLogService.log({
      storeId: sub.storeId, category: 'platform_plans', action: 'scheduled_plan_change_applied',
      description: `Scheduled plan change applied at renewal — now on "${(newPlan as any).name}" (${pending.interval})`,
      actorRole: 'system', targetId: String(sub._id), targetType: 'seller_platform_subscription',
    });
    return true;
  }

  /** Puts the Stripe subscription back on the CURRENT plan's price (used when a scheduled downgrade is cancelled or superseded by a cancellation). */
  private async restoreProviderPrice(sub: any): Promise<void> {
    if (!this.gateway.isProviderDrivenBilling || !sub.providerSubscriptionId || !sub.platformPlanId) return;
    try {
      const plan: any = await this.planModel.findById(sub.platformPlanId);
      if (!plan) return;
      await this.setProviderPriceForNextCycle(sub, plan, sub.billingInterval, sub.amountUSD);
    } catch (err: any) {
      this.logger.warn(`Failed to restore Stripe price for store ${sub.storeId}: ${err?.message}`);
    }
  }

  /** Seller changed their mind: drop the pending downgrade, the current plan simply keeps renewing. */
  async cancelScheduledPlanChange(sellerId: string, storeId: string) {
    await this.verifyStoreOwnership(storeId, sellerId);
    const sub = await this.subModel.findOne({ storeId, isDelete: false });
    if (!sub) throw new NotFoundException('This store has no platform-plan record yet');
    if (!sub.scheduledPlanChange) throw new BadRequestException('There is no scheduled plan change to cancel');
    sub.scheduledPlanChange = null;
    await sub.save();
    await this.restoreProviderPrice(sub);
    this.activityLogService.log({
      storeId, category: 'platform_plans', action: 'scheduled_plan_change_cancelled',
      description: 'Scheduled plan change cancelled — current plan continues', actorId: sellerId, actorRole: 'seller',
      targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
    });
    return { success: true, message: 'Your scheduled plan change was cancelled.', data: { subscription: sub } };
  }

  /**
   * Shopify-style automatic "private mode": a brand-new trialing store's
   * storefront is set to `coming_soon` the moment its trial starts (see
   * `ensureDefaultSubscription`) — real visitors can't browse it until the
   * seller actually commits to a plan. This is the other half: called from
   * every real "a plan just went active" moment (immediate full payment,
   * a Stripe-deferred trial-conversion payment succeeding, and the
   * `invoice.payment_succeeded` webhook) to lift it automatically.
   *
   * Deliberately a no-op unless `privacyMode` is EXACTLY `coming_soon` right
   * now — never overwrites a seller's own manual choice (e.g. they
   * themselves set `password` mode for their own reasons, or already
   * manually set `public`). Safe to call from every "plan is active" site
   * unconditionally, including ones that aren't really a trial exit (e.g. an
   * already-live store just switching between two paid plans) — those
   * stores are already `public`, so this simply does nothing there.
   */
  private async getGracePeriodDays(sub: any): Promise<number> {
    if (!sub.platformPlanId) return DEFAULT_GRACE_PERIOD_DAYS;
    const plan = await this.planModel.findById(sub.platformPlanId).select('gracePeriodDays').lean();
    return (plan as any)?.gracePeriodDays ?? DEFAULT_GRACE_PERIOD_DAYS;
  }

  private async unlockStorefrontIfComingSoon(storeId: string): Promise<void> {
    try {
      await this.storeModel.updateOne({ _id: storeId, privacyMode: 'coming_soon' }, { $set: { privacyMode: 'public' } });
      // Whatever grace-period countdown was running (lockStore/markTrialEnded)
      // is moot now that the store is sellable again — cleared unconditionally
      // (not just when privacyMode actually flipped above) so a later lock
      // always starts a fresh countdown, never inherits a stale date.
      await this.subModel.updateOne({ storeId }, { $set: { gracePeriodEndsAt: null, storefrontGatedAt: null } });
    } catch {
      // Best-effort — must never fail the billing flow that called this.
    }
  }

  /**
   * Moves a store to the platform's free plan — the terminal state for both
   * "dunning exhausted" (applyDunningFailure) and "cancellation reached period
   * end" (finalizeScheduledCancellations). No store is ever left with zero
   * plan record; it always lands on whichever plan has `isFree: true`.
   */
  private async downgradeToFree(sub: any): Promise<any | null> {
    const freePlan = await this.planModel.findOne({ isFree: true, status: 'active', isDelete: false });
    if (!freePlan) return null;
    sub.platformPlanId = (freePlan as any)._id.toString();
    sub.amountUSD = 0;
    sub.scheduledPlanChange = null;
    sub.status = 'active';
    sub.failedPaymentAttempts = 0; sub.pastDueSince = null;
    sub.cancelAtPeriodEnd = false;
    sub.canceledAt = null;
    sub.cancelReason = null;
    // A legacy store landing here could have been mid-grace-period (or
    // already gated) from a PRIOR lock — this is a real "sellable again"
    // transition too, same as unlockStorefrontIfComingSoon's own moments.
    // Set on the in-memory doc (persisted whenever the caller's own
    // sub.save() runs) rather than a raw subModel update, since callers
    // haven't saved `sub` yet at this point.
    sub.gracePeriodEndsAt = null;
    sub.storefrontGatedAt = null;
    // Store.privacyMode lives on a different document, so this is safe to
    // write immediately regardless of when the caller saves `sub`.
    try { await this.storeModel.updateOne({ _id: sub.storeId, privacyMode: 'coming_soon' }, { $set: { privacyMode: 'public' } }); } catch { /* best-effort */ }
    await this.syncFeaturedBadge(sub.storeId, freePlan);
    return freePlan;
  }

  /**
   * The trial-based-model equivalent of `downgradeToFree()` — used instead
   * of it for any `legacyFreeEligible: false` store (i.e. every store that
   * entered the platform after the trial-based billing model shipped; see
   * that field's schema comment). There is no permanent free fallback for
   * these stores: trial expiry with no conversion, dunning exhaustion, and
   * cancellation reaching period end all land here. Selling/checkout access
   * is restricted (BillingAccessGuard reads `status`), but NOTHING about the
   * seller/store/product/order/customer data is touched — this only ever
   * changes the subscription record's own billing-state fields.
   */
  private async lockStore(sub: any): Promise<void> {
    sub.status = 'locked';
    sub.lockedAt = new Date();
    sub.scheduledPlanChange = null;
    sub.failedPaymentAttempts = 0; sub.pastDueSince = null;
    sub.cancelAtPeriodEnd = false;
    sub.canceledAt = null;
    sub.cancelReason = null;
    // platformPlanId/amountUSD deliberately left as-is — "you were on
    // Professional" is what the billing/recovery UI shows while locked, and
    // it's also what a simple "reactivate" (successful payment) resumes.
    // Starts the storefront-visibility countdown — see expireGracePeriods().
    // Checkout is already blocked immediately regardless (BillingAccessGuard);
    // this only controls when BROWSING actually stops.
    const graceDays = await this.getGracePeriodDays(sub);
    sub.gracePeriodEndsAt = new Date(Date.now() + graceDays * 24 * 60 * 60 * 1000);
    sub.storefrontGatedAt = null;
  }

  /**
   * The genuinely-new-model equivalent of `lockStore()` for the ONE specific
   * case it doesn't fit: a trial elapsing with NO plan ever purchased (mid-
   * trial or otherwise) — `platformPlanId` is still `null` here (trial was
   * never attached to any plan), so "you were on Professional" framing would
   * be nonsensical, and "payment failed" would be a false claim since
   * nothing was ever charged. Restricts selling/checkout identically to
   * `lockStore()` (same `BillingAccessGuard` check), differs only in the
   * seller-facing status/copy: "choose a plan to continue," not "locked."
   */
  private async markTrialEnded(sub: any): Promise<void> {
    sub.status = 'trial_ended';
    sub.failedPaymentAttempts = 0; sub.pastDueSince = null;
    sub.cancelAtPeriodEnd = false;
    sub.canceledAt = null;
    sub.cancelReason = null;
    // No plan is attached here (see class comment above) — always the
    // fallback default, never a plan-specific gracePeriodDays.
    sub.gracePeriodEndsAt = new Date(Date.now() + DEFAULT_GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000);
    sub.storefrontGatedAt = null;
  }

  private async getSellerAndStoreNames(sellerId: string, storeId: string) {
    const [seller, store] = await Promise.all([
      this.db.repositories.sellerModel.findById(sellerId).select('name email').lean(),
      this.storeModel.findById(storeId).select('name').lean(),
    ]);
    const sellerEmail: string | null = (seller as any)?.email ?? null;
    return {
      sellerName: (seller as any)?.name ?? 'there',
      sellerEmail,
      // Shopify: billing emails go to the owner AND to staff who hold "View billing and receive billing emails".
      billingRecipients: await this.resolveBillingRecipients(storeId, sellerEmail),
      storeName: (store as any)?.name ?? 'your store',
    };
  }

  private async storeZone(storeId: unknown): Promise<string> {
    return resolveStoreTimeZone(await loadStoreClock(this.storeModel, storeId));
  }

  /** A date as this store's seller sees it (their time zone, not the server's). */
  private async day(storeId: unknown, value: Date): Promise<string> {
    return formatStoreDate(value, await loadStoreClock(this.storeModel, storeId));
  }

  /** Owner email first, then active staff of THIS store whose role holds `settings.billing.view` (or `.manage`), de-duplicated case-insensitively. Never throws — falls back to the owner only. */
  async resolveBillingRecipients(storeId: string, ownerEmail: string | null): Promise<string[]> {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (e?: string | null) => {
      const v = typeof e === 'string' ? e.trim() : '';
      if (v && !seen.has(v.toLowerCase())) { seen.add(v.toLowerCase()); out.push(v); }
    };
    add(ownerEmail);
    try {
      const repos: any = this.db.repositories;
      if (!repos.staffMemberModel || !repos.roleModel) return out;
      const roles = await repos.roleModel
        .find({ storeId, isDelete: false, permissions: { $in: ['settings.billing.view', 'settings.billing.manage'] } })
        .select('_id')
        .lean();
      const roleIds = (roles as any[]).map((r) => String(r._id));
      if (!roleIds.length) return out;
      const staff = await repos.staffMemberModel
        .find({ storeId, roleId: { $in: roleIds }, status: 'active', isDelete: false, inviteAcceptedAt: { $ne: null } })
        .select('email')
        .lean();
      for (const s of staff as any[]) add(s.email);
    } catch (err: any) {
      this.logger.warn(`Could not resolve billing staff recipients for store ${storeId}: ${err?.message}`);
    }
    return out;
  }

  /** Card brand/last4 behind a payment — best-effort metadata for the billing timeline, must never break billing. */
  private async safeCard(paymentIntentId: string | null | undefined): Promise<{ brand: string; last4: string } | null> {
    try { return (await (this.gateway as any).getCardForPaymentIntent?.(paymentIntentId)) ?? null; } catch { return null; }
  }

  /** Itemised lines of a Stripe invoice (plan price, discounts/credits, tax) — signed amounts in USD. */
  private lineItemsFromStripeInvoice(invoice: any): Array<{ kind: 'plan' | 'credit' | 'discount' | 'tax' | 'other'; label: string; amountUSD: number }> {
    const out: Array<{ kind: 'plan' | 'credit' | 'discount' | 'tax' | 'other'; label: string; amountUSD: number }> = [];
    for (const l of invoice?.lines?.data ?? []) {
      const amt = this.round((l.amount ?? 0) / 100);
      out.push({ kind: amt < 0 ? 'credit' : 'plan', label: String(l.description ?? 'Platform plan').slice(0, 200), amountUSD: amt });
    }
    for (const d of invoice?.total_discount_amounts ?? []) {
      if (d?.amount) out.push({ kind: 'discount', label: 'Intro / promotional discount', amountUSD: -this.round(d.amount / 100) });
    }
    const taxCents = (invoice?.total_taxes ?? []).reduce((s: number, t: any) => s + (t?.amount ?? 0), 0) || invoice?.tax || 0;
    if (taxCents) out.push({ kind: 'tax', label: 'Tax', amountUSD: this.round(taxCents / 100) });
    return out;
  }

  private async recordAttempt(params: {
    storeId: string; sellerId: string; attemptType: 'initial' | 'renewal' | 'proration';
    outcome: 'success' | 'failed'; amountUSD: number; failureReason?: string | null; failureCode?: string | null;
    invoiceId?: string | null; providerChargeId?: string | null;
    source?: string | null; cardBrand?: string | null; cardLast4?: string | null;
  }) {
    try {
      const attemptNumber = (await this.attemptModel.countDocuments({ storeId: params.storeId })) + 1;
      await this.attemptModel.create({ ...params, attemptNumber, failureReason: params.failureReason ?? null });
    } catch {
      // audit logging must never break billing
    }
  }

  /** `stripeRetryAt`: undefined = our own (manual) billing, which retries every RETRY_INTERVAL_DAYS; a Date/null = Stripe-billed, where Stripe's real next attempt (or none) is used instead of a guess. */
  private async applyDunningFailure(sub: any, chargeAmount?: number, stripeRetryAt?: Date | null) {
    sub.failedPaymentAttempts = (sub.failedPaymentAttempts ?? 0) + 1;
    const { sellerName, sellerEmail, billingRecipients, storeName } = await this.getSellerAndStoreNames(sub.sellerId, sub.storeId);

    if (sub.failedPaymentAttempts >= MAX_RENEWAL_ATTEMPTS) {
      // Legacy (pre-trial-model) grandfathered stores keep landing on the
      // free plan exactly as before — every other store has no permanent
      // free fallback and gets locked instead (see legacyFreeEligible's
      // schema comment).
      if (sub.legacyFreeEligible) {
        const freePlan = await this.downgradeToFree(sub);
        if (freePlan) {
          if (sellerEmail) {
            await this.notifications.sendDowngradedDueToFailedPayments(billingRecipients, {
              sellerName, storeName, planName: freePlan.name, maxAttempts: MAX_RENEWAL_ATTEMPTS,
            });
          }
          this.notificationsService.notify({
            recipientId: sub.sellerId,
            recipientRole: 'seller',
            storeId: sub.storeId,
            type: NOTIFICATION_TYPES.PLATFORM_PLAN_PAYMENT_FAILED,
            title: 'Plan downgraded',
            body: `${storeName} was moved to the ${freePlan.name} plan after ${MAX_RENEWAL_ATTEMPTS} failed payment attempts.`,
            data: { subscriptionId: String(sub._id) },
          }).catch(() => {});
          this.notificationsService.notifyAdmins({
            type: NOTIFICATION_TYPES.ADMIN_PLATFORM_BILLING_FAILED,
            title: 'Store downgraded — payments failed',
            body: `${storeName} was moved to the ${freePlan.name} plan after ${MAX_RENEWAL_ATTEMPTS} failed plan payments.`,
            data: { storeId: sub.storeId, link: '/admin/billing' },
          }).catch(() => {});
          this.activityLogService.log({
            storeId: sub.storeId, category: 'platform_plans', action: 'plan_downgraded_payment_failure',
            description: `Store auto-downgraded to free plan after ${MAX_RENEWAL_ATTEMPTS} failed payment attempts`,
            actorRole: 'system', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
          });
          return;
        }
      } else {
        await this.lockStore(sub);
        if (sellerEmail) {
          await this.notifications.sendStoreLocked(billingRecipients, { sellerName, storeName, reason: 'payment_failed' }).catch(() => {});
        }
        this.notificationsService.notify({
          recipientId: sub.sellerId,
          recipientRole: 'seller',
          storeId: sub.storeId,
          type: NOTIFICATION_TYPES.PLATFORM_PLAN_PAYMENT_FAILED,
          title: 'Store locked',
          body: `${storeName} was locked after ${MAX_RENEWAL_ATTEMPTS} failed payment attempts — update your payment method to unlock it. Your data is safe.`,
          data: { subscriptionId: String(sub._id) },
        }).catch(() => {});
        this.notificationsService.notifyAdmins({
          type: NOTIFICATION_TYPES.ADMIN_PLATFORM_BILLING_FAILED,
          title: 'Store locked — payments failed',
          body: `${storeName} was locked after ${MAX_RENEWAL_ATTEMPTS} failed plan payments.`,
          data: { storeId: sub.storeId, link: '/admin/billing' },
        }).catch(() => {});
        this.activityLogService.log({
          storeId: sub.storeId, category: 'platform_plans', action: 'plan_locked_payment_failure',
          description: `Store locked (selling restricted) after ${MAX_RENEWAL_ATTEMPTS} failed payment attempts`,
          actorRole: 'system', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
        });
        return;
      }
    }

    sub.status = 'past_due';
    if (!sub.pastDueSince) sub.pastDueSince = new Date();
    let retryAt: Date | null;
    if (stripeRetryAt === undefined) {
      retryAt = new Date();
      retryAt.setDate(retryAt.getDate() + RETRY_INTERVAL_DAYS);
      sub.nextBillingDate = retryAt;
    } else {
      retryAt = stripeRetryAt;
      if (retryAt) sub.nextBillingDate = retryAt;
    }
    const lockDate = new Date(new Date(sub.pastDueSince).getTime() + PAST_DUE_LOCK_DAYS * 24 * 60 * 60 * 1000);

    if (sellerEmail) {
      const plan = await this.planModel.findById(sub.platformPlanId).select('name').lean();
      await this.notifications.sendPaymentFailed(billingRecipients, {
        sellerName, storeName, planName: (plan as any)?.name ?? 'your plan',
        amountUSD: chargeAmount ?? sub.amountUSD, attemptNumber: sub.failedPaymentAttempts,
        maxAttempts: MAX_RENEWAL_ATTEMPTS, nextRetryDate: retryAt, lockDate, timeZone: await this.storeZone(sub.storeId),
      });
    }
    this.notificationsService.notify({
      recipientId: sub.sellerId,
      recipientRole: 'seller',
      storeId: sub.storeId,
      type: NOTIFICATION_TYPES.PLATFORM_PLAN_PAYMENT_FAILED,
      title: 'Plan payment failed',
      body: `We couldn't process your ${storeName} plan payment${retryAt ? ` — we'll retry on ${await this.day(sub.storeId, retryAt)}` : ''}. Pay by ${await this.day(sub.storeId, lockDate)} or the store will be locked.`,
      data: { subscriptionId: String(sub._id) },
    }).catch(() => {});
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Lifecycle
  // ═══════════════════════════════════════════════════════════════════════

  /** @deprecated hardcoded fallback only — `PlatformTrialSettings.durationDays` (admin-configurable) is the real source of truth now. Kept only for the rare case that singleton doc's own schema default is somehow bypassed. */
  static readonly TRIAL_DAYS = 3;

  /**
   * Called by StoreService right after a new store is created — every store
   * always has exactly one of these. Trial is a genuinely SEPARATE concept
   * from any `PlatformPlan` now (see `PlatformTrialSettings` — the one
   * platform-wide "Solvexo Free Trial" policy, admin-configurable): a
   * trialing store's `platformPlanId` is `null` — it is never "the Pro
   * plan's trial" or any other plan's trial. `EntitlementsService.
   * applyTrialOverride` already grants full platform access purely off
   * `status === 'trialing'`, independent of `platformPlanId`, so this has
   * always been safe to leave null.
   *
   * `desiredPlanId` — optional. Nothing in today's onboarding flow passes
   * it (the wizard collects no plan choice), but `StoreService.createStore`
   * already threads it through from `CreateStorePayload.platformPlanId` for
   * a future "choose a plan and pay right now during onboarding" step. When
   * present, this store skips the trial entirely and is created directly
   * `ACTIVE` on that plan — trial and a paid plan never coexist, the same
   * rule that governs a mid-trial purchase (see `changePlan`).
   *
   * A fresh trial EVERY STORE gets independently, not a one-time-per-seller
   * allowance — a seller running multiple stores gets a real trial on each
   * new one, regardless of how many other stores they already own or have
   * trialed before. `Seller.platformTrialUsedAt` is still stamped (first
   * store only) as a purely historical/analytics marker — it no longer
   * gates or shortens anything.
   */
  async ensureDefaultSubscription(storeId: string, sellerId: string, desiredPlanId?: string) {
    const existing = await this.subModel.findOne({ storeId });
    if (existing) return existing;

    // Real document (not .lean()) — writes the historical platformTrialUsedAt marker below.
    const seller = await this.db.repositories.sellerModel.findById(sellerId);
    // A seller who already put a card on file during onboarding (see
    // createOnboardingSetupIntent/confirmOnboardingPaymentMethod below) has a
    // Stripe customer waiting — seed it onto the record now so a later
    // upgrade never has to create a second customer for the same seller.
    // Purely informational at this point — no Stripe subscription is created
    // here, so nothing is charged just because a card happens to be on file.
    let stripeCustomerId = seller?.stripeCustomerId ?? null;
    // Don't copy a stale id (created under another Stripe mode/account) onto the new
    // store's subscription — it would break that store's first charge/portal later.
    if (stripeCustomerId) {
      try {
        if (!(await this.gateway.customerExists(stripeCustomerId))) stripeCustomerId = null;
      } catch (err: any) {
        // Stripe unreachable — keep the id as-is; store creation must never hinge on this check.
        this.logger.warn(`Could not verify Stripe customer for seller ${sellerId}: ${err?.message}`);
      }
    }
    const now = new Date();

    if (seller && !seller.platformTrialUsedAt) {
      seller.platformTrialUsedAt = now;
      await seller.save();
    }

    let trialPlan: any = null;

    // Explicit "buy this plan right now, skip the trial" path — see the
    // doc comment above. Real charge happens through the normal
    // Stripe-subscription-creation path the caller is expected to trigger
    // separately (this method only seeds the subscription record itself);
    // until then this starts the store on the plan unbilled, matching how
    // `changePlan`'s own `isFreeMoveIn`/plan-assignment steps work.
    if (desiredPlanId) {
      const plan = await this.planModel.findOne({ _id: desiredPlanId, status: 'active', isDelete: false });
      // A paid plan is never granted here — it would start the store on that plan with no payment. Paid plans
      // go through the normal upgrade/charge flow after the trial/free start below.
      if (plan && !plan.isFree && (plan.monthlyPriceUSD ?? 0) > 0) {
        // Plan-wise trial: the chosen paid plan's own trial (below). No payment is taken here.
        trialPlan = plan;
      } else if (plan) {
        return this.subModel.create({
          storeId, sellerId, platformPlanId: (plan as any)._id.toString(),
          billingInterval: 'monthly', amountUSD: plan.isFree ? 0 : (plan.monthlyPriceUSD ?? 0),
          status: 'active',
          startedAt: now, trialEndsAt: null, currentPeriodStart: now, currentPeriodEnd: this.addPeriod(now, 'monthly'),
          nextBillingDate: this.addPeriod(now, 'monthly'),
          stripeCustomerId, paymentProvider: stripeCustomerId ? 'stripe' : 'manual', legacyFreeEligible: false,
        });
      }
      if (!plan) this.logger.warn(`desiredPlanId ${desiredPlanId} not found/inactive for store ${storeId} — falling back to the normal trial-seeding path`);
    }

    const trialSettings = await this.trialSettingsModel.findOneAndUpdate({}, {}, { upsert: true, new: true, setDefaultsOnInsert: true });
    if (trialSettings.enabled) {
      // Plan-wise trial: the chosen plan's trial; no plan chosen (or that plan has no trial days) = Basic's trial.
      // Days come from the plan's own `trialDays`, else the platform-wide default. Once per store (this runs once per store).
      if (!trialPlan || !(trialPlan.trialDays > 0)) {
        trialPlan = await this.planModel.findOne({ key: 'basic', status: 'active', isDelete: false });
      }
      const days = trialPlan?.trialDays > 0 ? trialPlan.trialDays : trialSettings.durationDays;
      const trialEndsAt = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
      const created = await this.subModel.create({
        storeId, sellerId, platformPlanId: null, trialPlanId: trialPlan ? String(trialPlan._id) : null,
        billingInterval: 'monthly', amountUSD: 0, status: 'trialing',
        startedAt: now, trialEndsAt, currentPeriodStart: now, currentPeriodEnd: trialEndsAt,
        nextBillingDate: trialEndsAt,
        stripeCustomerId,
        paymentProvider: stripeCustomerId ? 'stripe' : 'manual',
        legacyFreeEligible: false,
      });
      // Shopify-style automatic "private mode" — a fresh store's real
      // storefront starts hidden from visitors the moment its trial begins;
      // `unlockStorefrontIfComingSoon` lifts this once a plan actually goes
      // active. Guarded to `privacyMode: 'public'` (the schema default) so
      // this can never fire on a store that already had a different
      // setting — not structurally possible this early anyway (the store
      // was just created), but kept symmetric with the unlock guard.
      await this.storeModel.updateOne({ _id: storeId, privacyMode: 'public' }, { $set: { privacyMode: 'coming_soon' } }).catch(() => {});
      return created;
    }

    // Trial disabled platform-wide (admin turned it off in Trial Settings) —
    // fall back to the free plan directly, if one exists. Distinct from
    // `downgradeToFree()` below, which mutates an EXISTING subscription
    // document — this seeds a brand-new one, so it's a `.create()`, not a
    // mutate-then-save.
    const freePlan = await this.planModel.findOne({ isFree: true, status: 'active', isDelete: false });
    if (!freePlan) {
      this.logger.warn(`Trial is disabled and no free PlatformPlan exists — store ${storeId} created without a platform-plan record (admin must create a free plan or re-enable the trial)`);
      return null;
    }
    return this.subModel.create({
      storeId, sellerId, platformPlanId: (freePlan as any)._id.toString(),
      billingInterval: 'monthly', amountUSD: 0, status: 'active',
      startedAt: now, trialEndsAt: null, currentPeriodStart: now, currentPeriodEnd: this.addPeriod(now, 'monthly'),
      nextBillingDate: this.addPeriod(now, 'monthly'),
      stripeCustomerId, paymentProvider: stripeCustomerId ? 'stripe' : 'manual', legacyFreeEligible: false,
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Onboarding wizard — Payment step (before any store exists yet)
  // ═══════════════════════════════════════════════════════════════════════

  /** Creates (or reuses) this seller's Stripe customer and a SetupIntent so
   *  the onboarding wizard's Payment step can collect a card via Stripe
   *  Elements — called before the store itself has been created. */
  async createOnboardingSetupIntent(sellerId: string) {
    const seller = await this.db.repositories.sellerModel.findById(sellerId);
    if (!seller) throw new NotFoundException('Seller account not found');

    // Recreates the customer if the stored id is stale (e.g. test → live key switch).
    const customerId = await ensureSellerCustomerId(this.gateway, seller);
    const setupIntent = await this.gateway.createSetupIntent(customerId);
    return { success: true, data: { clientSecret: setupIntent.clientSecret, customerId } };
  }

  /** Verifies (server-side, against Stripe — never trusting the client's word
   *  that a card was saved) that the SetupIntent Stripe.js just confirmed
   *  really succeeded for THIS seller's customer, sets it as the customer's
   *  default payment method (so a later off-session platform-plan charge can
   *  find it — see chargeSubscription), and flips
   *  `Seller.hasPlatformPaymentMethod`, which is what lets StoreService.createStore
   *  activate the new store immediately instead of queuing it for admin review. */
  async confirmOnboardingPaymentMethod(sellerId: string, setupIntentId: string) {
    const seller = await this.db.repositories.sellerModel.findById(sellerId);
    if (!seller?.stripeCustomerId) throw new BadRequestException('No Stripe customer on file for this seller — start the Payment step again');

    const stripe = this.gateway.stripeClient;
    if (stripe) {
      const setupIntent = await stripe.setupIntents.retrieve(setupIntentId);
      if (setupIntent.customer !== seller.stripeCustomerId || setupIntent.status !== 'succeeded' || !setupIntent.payment_method) {
        throw new BadRequestException('Card setup was not completed successfully');
      }
      await stripe.customers.update(seller.stripeCustomerId, {
        invoice_settings: { default_payment_method: setupIntent.payment_method as string },
      });
    }
    // Manual provider (local dev/CI, no real Stripe client) — same
    // always-succeeds stub philosophy as every other ManualPaymentProvider
    // method, nothing real to verify against.

    seller.hasPlatformPaymentMethod = true;
    await seller.save();

    return { success: true };
  }

  /** What the onboarding wizard needs on load to resume exactly where the
   *  seller left off — their saved draft (if any) and whether the Payment
   *  step can be shown as already-done instead of asking for a card again. */
  async getOnboardingProgress(sellerId: string) {
    const seller = await this.db.repositories.sellerModel
      .findById(sellerId)
      .select('onboardingDraft hasPlatformPaymentMethod')
      .lean();
    if (!seller) throw new NotFoundException('Seller account not found');

    return {
      success: true,
      data: {
        draft: (seller as any).onboardingDraft ?? null,
        hasPlatformPaymentMethod: !!(seller as any).hasPlatformPaymentMethod,
      },
    };
  }

  /** Saved on every wizard step transition (not on every keystroke) — enough
   *  to survive a reload/lost connection without saving on every keystroke. */
  async saveOnboardingDraft(sellerId: string, step: number, maxReached: number, form: Record<string, unknown>) {
    await this.db.repositories.sellerModel.updateOne(
      { _id: sellerId },
      { $set: { onboardingDraft: { step, maxReached, form } } },
    );
    return { success: true };
  }

  async getStorePlan(sellerId: string, storeId: string) {
    await this.verifyStoreOwnership(storeId, sellerId);
    let sub = await this.subModel.findOne({ storeId, isDelete: false }).lean();
    // Self-healing read, same lazy-backfill convention this codebase already
    // uses for StoreTheme/StorePage/CollectionTemplate — a store created
    // before this subscription system existed (or whose original
    // `ensureDefaultSubscription` call raced a not-yet-seeded free plan)
    // should never be permanently stuck with no plan record; found via a
    // live QA pass where a real pre-existing store's Billing Center/Finance
    // page surfaced this as a raw 404 with no recovery path in the UI.
    if (!sub) {
      const created = await this.ensureDefaultSubscription(storeId, sellerId);
      if (created) sub = (created as any).toObject ? (created as any).toObject() : created;
    }
    if (!sub) throw new NotFoundException('This store has no platform-plan record yet — no free plan is configured. Contact support.');
    const plan = await this.planModel.findById((sub as any).platformPlanId).lean();
    // While unpaid (past_due) tell the seller WHEN the store gets locked, so the UI never has to guess.
    const s: any = sub;
    const since = s.status === 'past_due' ? (s.pastDueSince ?? s.currentPeriodEnd ?? null) : null;
    const lockDate = since ? new Date(new Date(since).getTime() + PAST_DUE_LOCK_DAYS * 24 * 60 * 60 * 1000) : null;
    // The seller only learns THAT the plan is provided by support (never who gave it or why).
    const complimentary = s.complimentary ? { active: true, since: s.complimentary.grantedAt } : null;
    return { success: true, data: { ...sub, complimentary, plan, lockDate } };
  }

  /** Seller's own platform-plan billing history for one store — invoice list + download links. */
  async listInvoices(sellerId: string, storeId: string, query: ListInvoicesQueryDto) {
    await this.verifyStoreOwnership(storeId, sellerId);
    return this.queryInvoices(storeId, query);
  }

  /**
   * Admin equivalent of `listInvoices` — for the Clients workspace's Billing
   * tab (refunding a specific invoice needs to see the invoice list first).
   * Confirms the store exists (so a bogus id still 404s) but skips the
   * seller-ownership check an admin caller can never satisfy — same
   * resolve-the-real-id-server-side pattern as `getSellerOverview`, not a
   * bypass flag threaded through the shared, security-sensitive method.
   */
  async adminListInvoices(storeId: string, query: ListInvoicesQueryDto) {
    if (!isValidObjectId(storeId)) throw new BadRequestException('A valid storeId is required');
    const store = await this.storeModel.findById(storeId).select('_id').lean();
    if (!store) throw new NotFoundException('Store not found');
    return this.queryInvoices(storeId, query);
  }

  private async queryInvoices(storeId: string, query: ListInvoicesQueryDto) {
    const page = Math.max(1, parseInt(String(query.page)) || 1);
    const limit = Math.min(50, parseInt(String(query.limit)) || 20);
    const skip = (page - 1) * limit;

    const filter: any = { storeId, isDelete: false };
    if (query.status) filter.status = query.status;

    const [invoices, total] = await Promise.all([
      this.invoiceModel.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean(),
      this.invoiceModel.countDocuments(filter),
    ]);

    return { success: true, data: { invoices, total, page, limit, pages: Math.ceil(total / limit) } };
  }

  /**
   * Admin-only refund for a platform-plan invoice (seller-to-Solvexo billing
   * — there is no seller-balance credit to reverse here, unlike buyer-VIP-plan
   * invoices, since platform-plan revenue never touches SellerBalance).
   */
  async adminRefundInvoice(adminId: string, invoiceId: string, amountUSD?: number, reason?: string) {
    const invoice = await this.invoiceModel.findOne({ _id: invoiceId, isDelete: false });
    if (!invoice) throw new NotFoundException('Invoice not found');
    if (!['paid', 'partially_refunded'].includes(invoice.status)) {
      throw new BadRequestException(`Cannot refund an invoice with status "${invoice.status}"`);
    }
    if (!invoice.providerChargeId) {
      throw new BadRequestException('This invoice has no associated charge to refund');
    }

    const remaining = this.round(invoice.amountUSD - (invoice.refundedAmountUSD ?? 0));
    const refundAmount = amountUSD != null ? this.round(amountUSD) : remaining;
    if (refundAmount <= 0 || refundAmount > remaining) {
      throw new BadRequestException(`Refund amount must be between $0.01 and $ ${remaining.toFixed(2)}`);
    }

    const result = await this.gateway.refund(invoice.providerChargeId, refundAmount, reason);
    if (!result.success) {
      throw new BadRequestException(`Refund failed: ${result.failureReason ?? 'declined by payment provider'}`);
    }

    invoice.refundedAmountUSD = this.round((invoice.refundedAmountUSD ?? 0) + refundAmount);
    invoice.status = invoice.refundedAmountUSD >= invoice.amountUSD ? 'refunded' : 'partially_refunded';
    invoice.refundedAt = new Date();
    invoice.providerRefundId = result.providerRefundId ?? invoice.providerRefundId;
    invoice.refundReason = reason?.trim() || invoice.refundReason || null;
    await invoice.save();

    this.activityLogService.log({
      storeId: invoice.storeId, category: 'platform_plans', action: 'invoice_refunded',
      description: `Platform-plan invoice ${invoice.invoiceNumber} — $ ${refundAmount.toFixed(2)} refunded${reason ? ` (${reason})` : ''}`,
      actorId: adminId, actorRole: 'admin', targetId: (invoice as any)._id.toString(), targetType: 'platform_plan_invoice',
    });

    return { success: true, message: `$ ${refundAmount.toFixed(2)} refunded`, data: invoice };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Admin manual override — real support tools. Before these existed, the
  // only way to unlock a wrongly-locked store, comp a plan, extend a period,
  // or force-lock a store was a direct database edit — a real operational
  // gap (the first real support ticket would have hit it). Every action here
  // is logged via ActivityLogService with `actorRole: 'admin'`, matching the
  // one existing admin mutation (adminRefundInvoice) above.
  // ═══════════════════════════════════════════════════════════════════════

  /** Restores selling/checkout access for a `locked`/`trial_ended`/`past_due`
   *  store WITHOUT any charge or new invoice — a real comp, not billing. */
  async adminUnlockStore(adminId: string, storeId: string, reason?: string) {
    const sub = await this.subModel.findOne({ storeId, isDelete: false });
    if (!sub) throw new NotFoundException('This store has no platform-plan record yet');
    if (!['locked', 'trial_ended', 'past_due'].includes(sub.status)) {
      throw new BadRequestException(`This store isn't locked — its status is "${sub.status}"`);
    }

    sub.status = 'active';
    sub.failedPaymentAttempts = 0; sub.pastDueSince = null;
    sub.gracePeriodEndsAt = null;
    sub.storefrontGatedAt = null;
    await sub.save();
    await this.unlockStorefrontIfComingSoon(storeId);

    this.activityLogService.log({
      storeId, category: 'platform_plans', action: 'admin_unlocked_store',
      description: `Admin manually unlocked this store's subscription${reason ? ` (reason: ${reason})` : ''}`,
      actorId: adminId, actorRole: 'admin', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
    });
    const { storeName } = await this.getSellerAndStoreNames(sub.sellerId, storeId);
    this.notificationsService.notify({
      recipientId: sub.sellerId, recipientRole: 'seller', storeId,
      type: NOTIFICATION_TYPES.PLATFORM_PLAN_ADMIN_ACTION,
      title: 'Your store has been unlocked',
      body: `${storeName} has been unlocked by Solvexo support — selling is restored.`,
      data: { subscriptionId: String(sub._id) },
    }).catch(() => {});

    return { success: true, message: 'Store unlocked', data: { subscription: sub } };
  }

  /** Pushes the store's current billing (or trial) period end forward by N days — no charge, no plan change. */
  async adminExtendSubscription(adminId: string, storeId: string, days: number, reason?: string) {
    const sub = await this.subModel.findOne({ storeId, isDelete: false });
    if (!sub) throw new NotFoundException('This store has no platform-plan record yet');

    const extendMs = days * 24 * 60 * 60 * 1000;
    if (sub.status === 'trialing' && sub.trialEndsAt) {
      sub.trialEndsAt = new Date(sub.trialEndsAt.getTime() + extendMs);
    } else {
      sub.currentPeriodEnd = new Date(sub.currentPeriodEnd.getTime() + extendMs);
      sub.nextBillingDate = sub.currentPeriodEnd;
    }
    // A store still mid-grace-period gets the same extension so the two
    // clocks stay in step — otherwise an extended-but-still-locked store's
    // storefront could get gated before the extended period even ends.
    if (sub.gracePeriodEndsAt) {
      sub.gracePeriodEndsAt = new Date(sub.gracePeriodEndsAt.getTime() + extendMs);
    }
    await sub.save();

    this.activityLogService.log({
      storeId, category: 'platform_plans', action: 'admin_extended_subscription',
      description: `Admin extended this store's billing period by ${days} day(s)${reason ? ` (reason: ${reason})` : ''}`,
      actorId: adminId, actorRole: 'admin', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
    });
    const { storeName } = await this.getSellerAndStoreNames(sub.sellerId, storeId);
    this.notificationsService.notify({
      recipientId: sub.sellerId, recipientRole: 'seller', storeId,
      type: NOTIFICATION_TYPES.PLATFORM_PLAN_ADMIN_ACTION,
      title: 'Your billing period was extended',
      body: `${storeName}'s current period was extended by ${days} day(s) by Solvexo support.`,
      data: { subscriptionId: String(sub._id) },
    }).catch(() => {});

    return { success: true, message: `Extended by ${days} day(s)`, data: { subscription: sub } };
  }

  /**
   * Gives a store a plan WITHOUT charging (partner, test account, goodwill...). Recorded as a "complimentary" plan: the
   * admin must say why, may set a review date, renewals never charge it, it never goes past_due / locks, and the seller
   * sees "Provided by Solvexo support". Revenue (amountUSD) is 0 so it is never counted as MRR; the plan's list price is
   * kept in `complimentary.planPriceUSD`. Assigning a FREE plan is just a plain free plan (nothing complimentary).
   */
  async adminAssignPlan(adminId: string, storeId: string, planId: string, reason: string, reviewAt?: string | null) {
    const cleanReason = (reason ?? '').trim();
    if (cleanReason.length < 3) throw new BadRequestException('Say why this store gets a complimentary plan (at least a few words)');
    const review = reviewAt ? new Date(reviewAt) : null;
    if (review && (isNaN(review.getTime()) || review.getTime() <= Date.now())) throw new BadRequestException('The review date must be in the future');

    const sub = await this.subModel.findOne({ storeId, isDelete: false });
    assertNotDevelopment(sub);
    if (!sub) throw new NotFoundException('This store has no platform-plan record yet');
    const plan = await this.planModel.findOne({ _id: planId, isDelete: false, status: 'active' });
    if (!plan) throw new NotFoundException('Target platform plan not found or inactive');

    const oldPlanId = sub.platformPlanId;
    const oldPlan = oldPlanId ? await this.planModel.findById(oldPlanId).lean() : null;

    if (sub.providerSubscriptionId) {
      await this.gateway.cancelProviderSubscription(sub.providerSubscriptionId);
      sub.providerSubscriptionId = null;
    }

    const admin: any = await this.db.repositories.adminModel.findById(adminId).select('name email').lean().catch(() => null);
    const adminName: string | null = admin?.name ?? admin?.email ?? null;
    const now = new Date();
    const listPrice = plan.isFree ? 0 : (plan.monthlyPriceUSD ?? 0);
    sub.platformPlanId = (plan as any)._id.toString();
    sub.amountUSD = 0; // complimentary: never revenue, never renewed
    sub.billingInterval = 'monthly';
    sub.paymentProvider = 'manual';
    sub.pendingPlanChange = null;
    sub.lastBillingError = null;
    sub.scheduledPlanChange = null;
    sub.status = 'active';
    sub.failedPaymentAttempts = 0; sub.pastDueSince = null;
    sub.cancelAtPeriodEnd = false;
    sub.canceledAt = null;
    sub.cancelReason = null;
    sub.currentPeriodStart = now;
    sub.currentPeriodEnd = this.addPeriod(now, 'monthly');
    sub.nextBillingDate = review ?? sub.currentPeriodEnd;
    sub.gracePeriodEndsAt = null;
    sub.storefrontGatedAt = null;
    sub.complimentary = plan.isFree ? null : {
      grantedBy: adminId, grantedByName: adminName, grantedAt: now, reason: cleanReason, reviewAt: review, planPriceUSD: listPrice,
      reminderSoonFor: null, reminderDueFor: null,
    };
    sub.planHistory = [...(sub.planHistory ?? []), {
      fromPlanId: oldPlanId, fromPlanName: (oldPlan as any)?.name ?? (oldPlanId ? 'Unknown' : 'No plan'),
      toPlanId: (plan as any)._id.toString(), toPlanName: plan.name,
      proratedAmountUSD: 0, changedAt: now, amountUSD: 0, interval: 'monthly', source: 'admin', reason: cleanReason,
    }];
    await sub.save();
    await this.syncFeaturedBadge(storeId, plan);
    await this.unlockStorefrontIfComingSoon(storeId);

    this.activityLogService.log({
      storeId, category: 'platform_plans', action: 'admin_assigned_plan',
      description: `Admin gave a complimentary "${plan.name}" plan (no charge) — reason: ${cleanReason}${review ? ` — review on ${await this.day(storeId, review)}` : ''}`,
      actorId: adminId, actorRole: 'admin', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
    });
    const { storeName } = await this.getSellerAndStoreNames(sub.sellerId, storeId);
    this.notificationsService.notify({
      recipientId: sub.sellerId, recipientRole: 'seller', storeId,
      type: NOTIFICATION_TYPES.PLATFORM_PLAN_ADMIN_ACTION,
      title: 'Your plan was updated',
      body: `${storeName} was moved to the "${plan.name}" plan by Solvexo support — no charge was made.`,
      data: { subscriptionId: String(sub._id) },
    }).catch(() => {});

    return { success: true, message: `Assigned "${plan.name}" plan`, data: { subscription: sub } };
  }

  /** Ends a complimentary plan: the store goes back to the "Select a plan" gate (no plan, nothing charged). */
  async adminRemoveComplimentary(adminId: string, storeId: string, reason?: string) {
    const sub = await this.subModel.findOne({ storeId, isDelete: false });
    if (!sub) throw new NotFoundException('This store has no platform-plan record yet');
    if (!sub.complimentary) throw new BadRequestException('This store does not have a complimentary plan');

    const oldPlan: any = sub.platformPlanId ? await this.planModel.findById(sub.platformPlanId).lean() : null;
    const now = new Date();
    await this.markTrialEnded(sub);
    sub.platformPlanId = null;
    sub.amountUSD = 0;
    sub.complimentary = null;
    sub.pendingPlanChange = null;
    sub.scheduledPlanChange = null;
    sub.lastBillingError = 'Your complimentary plan from Solvexo support has ended — choose a plan to continue.';
    sub.planHistory = [...(sub.planHistory ?? []), {
      fromPlanId: oldPlan?._id ? String(oldPlan._id) : null, fromPlanName: oldPlan?.name ?? 'Complimentary plan',
      toPlanId: '', toPlanName: 'No plan (complimentary ended)', proratedAmountUSD: 0, changedAt: now, amountUSD: 0, interval: 'monthly',
      source: 'admin', reason: reason?.trim() || null,
    }];
    await sub.save();
    await this.syncFeaturedBadge(storeId, null);

    this.activityLogService.log({
      storeId, category: 'platform_plans', action: 'admin_removed_complimentary',
      description: `Admin ended the complimentary plan${reason ? ` (reason: ${reason})` : ''} — the store must choose a plan`,
      actorId: adminId, actorRole: 'admin', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
    });
    const { storeName } = await this.getSellerAndStoreNames(sub.sellerId, storeId);
    this.notificationsService.notify({
      recipientId: sub.sellerId, recipientRole: 'seller', storeId,
      type: NOTIFICATION_TYPES.PLATFORM_PLAN_ADMIN_ACTION,
      title: 'Your complimentary plan has ended',
      body: `${storeName}'s complimentary plan from Solvexo support has ended — choose a plan to keep selling. Your data is safe.`,
      data: { subscriptionId: String(sub._id) },
    }).catch(() => {});
    return { success: true, message: 'Complimentary plan removed — the store must now choose a plan', data: { subscription: sub } };
  }

  /** Moves (or clears, with null) the review date of a complimentary plan; reminders for the old date are forgotten. */
  async adminUpdateComplimentaryReview(adminId: string, storeId: string, reviewAt: string | null | undefined) {
    const sub = await this.subModel.findOne({ storeId, isDelete: false });
    if (!sub) throw new NotFoundException('This store has no platform-plan record yet');
    if (!sub.complimentary) throw new BadRequestException('This store does not have a complimentary plan');
    const review = reviewAt ? new Date(reviewAt) : null;
    if (review && (isNaN(review.getTime()) || review.getTime() <= Date.now())) throw new BadRequestException('The review date must be in the future');
    sub.complimentary = { ...sub.complimentary, reviewAt: review, reminderSoonFor: null, reminderDueFor: null };
    sub.markModified('complimentary');
    await sub.save();
    this.activityLogService.log({
      storeId, category: 'platform_plans', action: 'admin_complimentary_review_changed',
      description: review ? `Admin set the complimentary-plan review date to ${await this.day(storeId, review)}` : 'Admin cleared the complimentary-plan review date',
      actorId: adminId, actorRole: 'admin', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
    });
    return { success: true, data: { subscription: sub } };
  }

  /** Every store currently on an admin-given plan, with who/why/when and the review state — the admin's "Complimentary" list. */
  async adminListComplimentary() {
    const subs: any[] = await this.subModel.find({ complimentary: { $ne: null }, isDelete: false }).lean();
    const storeIds = subs.map(s => s.storeId);
    const planIds = [...new Set(subs.map(s => String(s.platformPlanId)).filter(Boolean))];
    const [stores, plans] = await Promise.all([
      storeIds.length ? (this.storeModel.find({ _id: { $in: storeIds } }).select('name').lean() as Promise<any[]>) : Promise.resolve([] as any[]),
      planIds.length ? (this.planModel.find({ _id: { $in: planIds } }).select('name').lean() as Promise<any[]>) : Promise.resolve([] as any[]),
    ]);
    const storeName = (id: string) => stores.find(s => String(s._id) === String(id))?.name ?? 'Store';
    const planName = (id: string) => plans.find(p => String(p._id) === String(id))?.name ?? 'Plan';
    const now = Date.now();
    const items = subs.map(s => {
      const c = s.complimentary;
      const reviewAt = c.reviewAt ? new Date(c.reviewAt) : null;
      const daysToReview = reviewAt ? Math.ceil((reviewAt.getTime() - now) / 86400000) : null;
      return {
        storeId: s.storeId, storeName: storeName(s.storeId), sellerId: s.sellerId, planName: planName(s.platformPlanId), planPriceUSD: c.planPriceUSD ?? 0,
        reason: c.reason, grantedBy: c.grantedByName ?? c.grantedBy, grantedAt: c.grantedAt, reviewAt, daysToReview,
        reviewState: reviewAt === null ? 'none' : daysToReview! <= 0 ? 'overdue' : daysToReview! <= 7 ? 'soon' : 'ok',
        status: s.status,
      };
    }).sort((a, b) => (a.reviewAt ? a.reviewAt.getTime() : Infinity) - (b.reviewAt ? b.reviewAt.getTime() : Infinity));
    return {
      success: true,
      data: {
        items, count: items.length,
        dueSoon: items.filter(i => i.reviewState === 'soon').length, overdue: items.filter(i => i.reviewState === 'overdue').length,
        monthlyValueUSD: this.round(items.reduce((s, i) => s + (i.planPriceUSD ?? 0), 0)),
      },
    };
  }

  /**
   * Daily: tells the admins when a complimentary plan's review date is within 7 days, and again once it has passed
   * (each only once per review date). It never removes anything by itself — keeping or ending the plan is an admin decision.
   */
  async sendComplimentaryReviewReminders(): Promise<{ soon: number; overdue: number }> {
    const now = new Date();
    const horizon = new Date(now.getTime() + 7 * 86400000);
    const subs = await this.subModel.find({ 'complimentary.reviewAt': { $ne: null, $lte: horizon }, isDelete: false });
    let soon = 0, overdue = 0;
    for (const sub of subs) {
      try {
        const c: any = sub.complimentary;
        if (!c?.reviewAt) continue;
        const reviewAt = new Date(c.reviewAt);
        const isOverdue = reviewAt.getTime() <= now.getTime();
        const alreadySent = (isOverdue ? c.reminderDueFor : c.reminderSoonFor);
        if (alreadySent && new Date(alreadySent).getTime() === reviewAt.getTime()) continue;
        const { storeName } = await this.getSellerAndStoreNames(sub.sellerId, sub.storeId);
        const planName = ((await this.planModel.findById(sub.platformPlanId).select('name').lean()) as any)?.name ?? 'plan';
        await this.notificationsService.notifyAdmins({
          type: NOTIFICATION_TYPES.ADMIN_COMPLIMENTARY_REVIEW,
          title: isOverdue ? 'Complimentary plan needs a decision' : 'Complimentary plan review coming up',
          body: isOverdue
            ? `${storeName}'s complimentary ${planName} plan passed its review date (${await this.day(sub.storeId, reviewAt)}) — keep it or end it. Reason: ${c.reason}`
            : `${storeName}'s complimentary ${planName} plan is up for review on ${await this.day(sub.storeId, reviewAt)} — keep it or end it. Reason: ${c.reason}`,
          data: { storeId: sub.storeId, link: '/admin/billing' },
        });
        sub.complimentary = { ...c, ...(isOverdue ? { reminderDueFor: reviewAt } : { reminderSoonFor: reviewAt }) };
        sub.markModified('complimentary');
        await sub.save();
        if (isOverdue) overdue++; else soon++;
      } catch (err: any) {
        this.logger.error(`sendComplimentaryReviewReminders: failed for store ${sub.storeId}: ${err?.message}`);
      }
    }
    return { soon, overdue };
  }

  /** Force-locks a store immediately (e.g. a ToS enforcement action) — distinct from the seller's own graceful "cancel at period end". Cancels any live Stripe subscription first. Reuses the exact same terminal-state helpers dunning exhaustion already uses. */
  async adminLockStore(adminId: string, storeId: string, reason?: string) {
    const sub = await this.subModel.findOne({ storeId, isDelete: false });
    if (!sub) throw new NotFoundException('This store has no platform-plan record yet');
    if (sub.status === 'locked') throw new BadRequestException('This store is already locked');

    if (sub.providerSubscriptionId) {
      await this.gateway.cancelProviderSubscription(sub.providerSubscriptionId);
      sub.providerSubscriptionId = null;
    }

    if (sub.legacyFreeEligible) {
      await this.downgradeToFree(sub);
    } else {
      await this.lockStore(sub);
    }
    await sub.save();

    this.activityLogService.log({
      storeId, category: 'platform_plans', action: 'admin_locked_store',
      description: `Admin manually locked this store's subscription${reason ? ` (reason: ${reason})` : ''}`,
      actorId: adminId, actorRole: 'admin', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
    });
    const { sellerName, sellerEmail, billingRecipients, storeName } = await this.getSellerAndStoreNames(sub.sellerId, storeId);
    if (sellerEmail) {
      await this.notifications.sendStoreLocked(billingRecipients, { sellerName, storeName, reason: 'subscription_ended' }).catch(() => {});
    }

    return { success: true, message: 'Store locked', data: { subscription: sub } };
  }

  /**
   * Upgrade/downgrade/first-paid-purchase for a store's platform plan.
   * Mirrors the buyer-facing `SubscriptionsService.changePlan()` proration
   * math exactly (unused-time credit + net-due charge or credit carryover) —
   * same engine, different collection.
   */
  async changePlan(sellerId: string, storeId: string, dto: ChangePlatformPlanDto | SubscribePlatformPlanDto, idempotencyKey?: string) {
    await this.verifyStoreOwnership(storeId, sellerId);

    let sub = await this.subModel.findOne({ storeId, isDelete: false });
    if (!sub) sub = await this.ensureDefaultSubscription(storeId, sellerId) as any;
    assertNotDevelopment(sub);
    if (!sub) throw new BadRequestException('No platform plans have been configured yet — contact support');

    const newPlanId = 'newPlatformPlanId' in dto ? dto.newPlatformPlanId : dto.platformPlanId;
    const newInterval = 'newBillingInterval' in dto ? dto.newBillingInterval : dto.billingInterval;

    const [oldPlan, newPlan] = await Promise.all([
      this.planModel.findById(sub.platformPlanId),
      this.planModel.findOne({ _id: newPlanId, isDelete: false, status: 'active' }),
    ]);
    if (!newPlan) throw new NotFoundException('Target platform plan not found or inactive');
    if (newPlan.isCustomPricing) throw new BadRequestException('This plan requires contacting sales — it has no self-serve checkout');
    if (String(sub.platformPlanId) === String(newPlanId) && sub.billingInterval === newInterval) {
      // Choosing the plan you're already on while a downgrade is pending simply cancels that downgrade.
      if (sub.scheduledPlanChange) return this.cancelScheduledPlanChange(sellerId, storeId);
      throw new BadRequestException('This is already your current plan');
    }

    const now = new Date();
    const proration = this.computeProration(sub, newPlan, newInterval);
    const { newAmountUSD, totalCreditAvailable, netDue, isFreeMoveIn } = proration;
    void totalCreditAvailable; // surfaced via previewChangePlan; changePlan itself only needs netDue

    // Shopify: moving to a cheaper plan takes effect at the end of the billing cycle — nothing is charged,
    // credited or refunded now, and the current plan's features stay until then.
    if (this.isDeferredDowngrade(sub, newPlan, newAmountUSD)) {
      const effectiveAt: Date = sub.currentPeriodEnd;
      await this.setProviderPriceForNextCycle(sub, newPlan, newInterval, newAmountUSD);
      sub.scheduledPlanChange = {
        planId: String(newPlanId), planName: newPlan.name, interval: newInterval,
        amountUSD: this.round(newAmountUSD), scheduledAt: now,
      };
      await sub.save();
      this.activityLogService.log({
        storeId, category: 'platform_plans', action: 'plan_change_scheduled',
        description: `Plan change to "${newPlan.name}" (${newInterval}) scheduled for ${await this.day(storeId, effectiveAt)} — current plan stays until then`,
        actorId: sellerId, actorRole: 'seller', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
        metadata: { fromPlanName: oldPlan?.name ?? 'Unknown', toPlanName: newPlan.name, interval: newInterval, effectiveAt },
      });
      return {
        success: true,
        message: `Your plan will change to "${newPlan.name}" on ${await this.day(storeId, effectiveAt)}. You keep your current plan until then.`,
        data: { subscription: sub, scheduled: true, effectiveAt },
      };
    }

    const historyEntry = {
      fromPlanId: sub.platformPlanId, fromPlanName: oldPlan?.name ?? 'Unknown',
      toPlanId: newPlanId, toPlanName: newPlan.name, proratedAmountUSD: netDue, changedAt: now,
      amountUSD: this.round(newAmountUSD), interval: newInterval,
    };

    let invoice: any = null;
    let message: string;
    let chargedProviderId: string | null = null; // set once a card was really charged — drives the "charged but not saved" alert
    let chargedTotalUSD = 0;

    if (isFreeMoveIn) {
      sub.creditBalanceUSD = 0; // moving to free forfeits any remaining paid-tier credit
      message = `Moved to the free "${newPlan.name}" plan`;
      if (sub.providerSubscriptionId) {
        await this.gateway.cancelProviderSubscription(sub.providerSubscriptionId);
        sub.providerSubscriptionId = null;
      }
    } else if (netDue > 0) {
      const isFirstPaidPurchase = !sub.stripeCustomerId && this.gateway.isProviderDrivenBilling;
      // Still trialing (real time left) and not explicitly skipping the rest
      // of it — no charge is allowed yet, whether this is the seller's first
      // plan commitment or a second plan change made before the trial ends.
      const isMidTrial = sub.status === 'trialing' && sub.trialEndsAt && new Date(sub.trialEndsAt).getTime() > now.getTime();
      const billImmediately = !!(dto as any).billImmediately;

      // A previous purchase attempt that was never paid (abandoned checkout / failed card): drop its dead Stripe
      // subscription so this retry can never be routed into the ad-hoc "existing subscription" charge path.
      // A still-valid trial commitment (Stripe trial_end pending) is kept — the branch below re-points it.
      if (sub.pendingPlanChange && !(sub.pendingPlanChange.kind === 'trial_conversion' && isMidTrial && !billImmediately)) {
        // The earlier attempt may in fact have been PAID (its webhook just hasn't landed): apply it instead of
        // cancelling a paid Stripe subscription and charging the seller a second time.
        const earlierPlanId = sub.pendingPlanChange.planId;
        if (await this.applyPaidPendingPurchase(sub)) {
          const earlierPlan: any = await this.planModel.findById(earlierPlanId).select('name').lean();
          const fresh: any = await this.subModel.findById(sub._id);
          if (String(earlierPlanId) === String(newPlanId)) {
            return { success: true, message: `Your payment for "${earlierPlan?.name ?? 'this plan'}" went through — the plan is active`, data: { subscription: fresh, pending: false, applied: true } };
          }
          throw new ConflictException(`Your earlier payment for "${earlierPlan?.name ?? 'a plan'}" went through and that plan is now active. Reload the page, then change plan from there if you still want to.`);
        }
        await this.abandonPendingPurchase(sub);
      }

      if (isMidTrial && !billImmediately && sub.providerSubscriptionId) {
        // Already trial-converted once (has a Stripe subscription with
        // trial_end pending) and now switching to a DIFFERENT plan before
        // that trial ends — just re-point the pending subscription at the
        // new price, no charge now (mirrors the "existing subscription,
        // price sync only" tail below, entered early to skip the
        // immediate-top-up-charge path that's only correct outside a trial).
        if (this.gateway.isProviderDrivenBilling) {
          const newProviderPriceId = newInterval === 'yearly' ? newPlan.stripeYearlyPriceId : newPlan.stripeMonthlyPriceId;
          let priceId = newProviderPriceId;
          if (!priceId) {
            // The target plan has no Stripe price yet — create it, never leave the pending subscription on the OLD price.
            const { providerProductId, providerPriceId } = await this.gateway.getOrCreatePrice({
              planId: newPlan._id.toString(), planName: `Platform: ${newPlan.name}`, storeId,
              amountUSD: newAmountUSD, interval: newInterval, existingProductId: newPlan.stripeProductId,
            });
            newPlan.stripeProductId = providerProductId;
            if (newInterval === 'yearly') newPlan.stripeYearlyPriceId = providerPriceId; else newPlan.stripeMonthlyPriceId = providerPriceId;
            await newPlan.save();
            priceId = providerPriceId;
          }
          await this.gateway.updateProviderSubscriptionPrice(sub.providerSubscriptionId, priceId, 'none');
        }
        // Nothing is paid yet — only the PENDING commitment moves; the plan itself is applied when the trial-end invoice is paid.
        sub.pendingPlanChange = {
          kind: 'trial_conversion', planId: String(newPlanId), interval: newInterval, amountUSD: this.round(newAmountUSD),
          stripeSubscriptionId: sub.providerSubscriptionId, createdAt: now,
        };
        sub.markModified?.('pendingPlanChange');
        await sub.save();
        this.activityLogService.log({
          storeId, category: 'platform_plans', action: 'plan_changed',
          description: `Store switched its trial commitment to "${newPlan.name}" — still no charge until the trial ends`,
          actorId: sellerId, actorRole: 'seller', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
        });
        return { success: true, message: `Switched to "${newPlan.name}" — billing still starts when your trial ends`, data: { subscription: sub } };
      }

      if (this.gateway.isProviderDrivenBilling && !sub.providerSubscriptionId) {
        // First time this store goes onto a paid Stripe-billed plan.
        const seller = await this.db.repositories.sellerModel.findById(sellerId);
        if (!seller) throw new NotFoundException('Seller account not found');
        // Validates the stored id too — a stale one (e.g. created under test keys) would
        // otherwise fail the subscription create below with "No such customer".
        await ensureSellerCustomerId(this.gateway, seller);
        if (!newPlan[newInterval === 'yearly' ? 'stripeYearlyPriceId' : 'stripeMonthlyPriceId']) {
          const { providerProductId, providerPriceId } = await this.gateway.getOrCreatePrice({
            planId: newPlan._id.toString(), planName: `Platform: ${newPlan.name}`, storeId,
            amountUSD: newAmountUSD, interval: newInterval,
            existingProductId: newPlan.stripeProductId,
          });
          newPlan.stripeProductId = providerProductId;
          if (newInterval === 'yearly') newPlan.stripeYearlyPriceId = providerPriceId; else newPlan.stripeMonthlyPriceId = providerPriceId;
          await newPlan.save();
        }
        const providerPriceId = newInterval === 'yearly' ? newPlan.stripeYearlyPriceId : newPlan.stripeMonthlyPriceId;

        // Trial-conversion: a still-trialing store that commits to a plan
        // without asking to skip the rest of its trial gets a REAL Stripe
        // subscription now, with Stripe's own `trial_end` set to the
        // existing trialEndsAt — Stripe charges nothing until then, and the
        // local status stays 'trialing' (not flipped to 'active') until the
        // invoice.payment_succeeded webhook actually confirms a charge.
        const trialEndUnixSeconds = isMidTrial && !billImmediately ? Math.floor(new Date(sub.trialEndsAt!).getTime() / 1000) : undefined;

        // Intro offer (see PlatformPlan.introOfferEnabled) — monthly billing
        // only, mirroring Shopify's own real constraint on their "$1/mo for 3
        // months" promotion. A yearly subscribe silently skips it (full price
        // applies) rather than erroring, since nothing about a yearly
        // purchase is actually invalid — the promotion just doesn't apply.
        let couponId: string | undefined;
        if (newPlan.introOfferEnabled && newInterval === 'monthly' && newPlan.introPriceUSD != null && newPlan.introDurationCycles != null) {
          const { providerCouponId } = await this.gateway.getOrCreateCoupon({
            planId: newPlan._id.toString(),
            fullPriceUSD: newPlan.monthlyPriceUSD ?? newAmountUSD,
            introPriceUSD: newPlan.introPriceUSD,
            durationCycles: newPlan.introDurationCycles,
            existingCouponId: newPlan.stripeIntroCouponId,
          });
          if (newPlan.stripeIntroCouponId !== providerCouponId) {
            newPlan.stripeIntroCouponId = providerCouponId;
            await newPlan.save();
          }
          couponId = providerCouponId;
        }

        // Solvexo's own tax on the plan fee (null = none applies to this seller's country).
        const taxRateId = (await this.platformTax?.taxRateIdForStore(storeId)) ?? undefined;
        const created = await this.gateway.createProviderSubscription(
          sub._id.toString(), `Platform: ${newPlan.name}`, newAmountUSD, newInterval,
          { providerCustomerId: seller.stripeCustomerId, providerPriceId, idempotencyKey, trialEndUnixSeconds, couponId, taxRateId, metadata: { kind: PLATFORM_PLAN_STRIPE_METADATA_KIND, storeId } },
        );
        sub.providerSubscriptionId = created.providerSubscriptionId;
        sub.stripeCustomerId = seller.stripeCustomerId;
        // Without this, a trial-converted store never becomes distinguishable
        // from a plain manual-billed one: expireTrials()'s `paymentProvider
        // === 'stripe'` check (which defers to Stripe's own trial_end
        // invoicing) would miss it and lock the store out from under a
        // seller who is actually paying, and processRenewals()'s `{
        // paymentProvider: 'manual' }` query would pick it up and attempt a
        // manual off-session charge with no providerCustomerId, which can
        // only fail.
        sub.paymentProvider = 'stripe';
        // NOTHING is granted here: platformPlanId/amountUSD/status/period stay exactly as they were (trialing,
        // trial_ended, locked...). The plan is applied by handleInvoicePaymentSucceeded once Stripe confirms payment.
        sub.pendingPlanChange = {
          kind: trialEndUnixSeconds ? 'trial_conversion' : 'first_purchase',
          planId: String(newPlanId), interval: newInterval, amountUSD: this.round(newAmountUSD),
          stripeSubscriptionId: created.providerSubscriptionId, createdAt: now,
        };
        sub.lastBillingError = null;
        sub.markModified?.('pendingPlanChange');
        await sub.save();

        this.activityLogService.log({
          storeId, category: 'platform_plans', action: 'plan_changed',
          description: trialEndUnixSeconds
            ? `Store committed to "${newPlan.name}" — billing starts when the trial ends`
            : `Plan purchase of "${newPlan.name}" started — plan applies once payment is confirmed`,
          actorId: sellerId, actorRole: 'seller', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
        });

        return {
          success: true,
          message: trialEndUnixSeconds
            ? `You're set for "${newPlan.name}" — billing starts automatically when your trial ends`
            : `Subscribing to "${newPlan.name}" — confirm payment to activate`,
          data: { subscription: sub, pending: true, requiresAction: !!created.clientSecret, clientSecret: created.clientSecret ?? null },
        };
      }

      // Manual provider (or Stripe subscription already exists — proration top-up charge)
      const chargeCustomerId = await resolveSubCustomerId(
        this.gateway, this.db.repositories.sellerModel, this.subModel, sub, sellerId,
      );
      // Solvexo's own tax is added on top of what is due (this ad-hoc charge never goes through a Stripe invoice).
      const dueQuote = await this.platformTax?.quoteForStore(storeId, netDue);
      const dueTaxUSD = dueQuote?.taxUSD ?? 0;
      const dueTotalUSD = this.round(netDue + dueTaxUSD);
      const charge = await this.gateway.chargeSubscription(sub._id.toString(), dueTotalUSD, { providerCustomerId: chargeCustomerId, idempotencyKey });

      // Itemised invoice: plan price, credit for the unused part of the old plan, account credit, tax.
      const lineItems = this.buildChangeLineItems(newPlan, oldPlan, newInterval, proration, dueTaxUSD, dueQuote?.label ?? 'Tax');

      // 3DS / SCA required: nothing is granted yet. Remember what is being bought and hand the client secret back so
      // the browser can confirm the card; confirmPendingPlanChange() applies the plan once the charge has succeeded.
      if (!charge.success && charge.requiresAction && charge.clientSecret) {
        sub.pendingPlanChange = {
          kind: 'upgrade', planId: String(newPlanId), interval: newInterval, amountUSD: this.round(newAmountUSD),
          paymentIntentId: charge.providerChargeId, chargedUSD: dueTotalUSD, subtotalUSD: netDue, taxUSD: dueTaxUSD, lineItems, createdAt: now,
        };
        sub.markModified?.('pendingPlanChange');
        await sub.save();
        return {
          success: true,
          message: 'Your bank needs you to confirm this payment',
          data: { subscription: sub, pending: true, requiresAction: true, clientSecret: charge.clientSecret },
        };
      }

      try {
        const card = await this.safeCard(charge.providerChargeId);
        invoice = await this.invoiceModel.create({
          storeId, sellerId, platformPlanId: newPlanId,
          invoiceNumber: await this.generateInvoiceNumber(), type: isFirstPaidPurchase ? 'initial' : 'proration',
          amountUSD: dueTotalUSD, subtotalUSD: netDue, taxAmountUSD: dueTaxUSD, taxRatePercent: dueTaxUSD > 0 ? dueQuote!.ratePercent : 0,
          taxLabel: dueTaxUSD > 0 ? dueQuote!.label : null, taxCountry: dueTaxUSD > 0 ? dueQuote!.country : null,
          status: charge.success ? 'paid' : 'failed',
          paidAt: charge.success ? now : null, providerChargeId: charge.providerChargeId,
          paymentMethodType: charge.paymentMethodType ?? 'manual',
          cardBrand: card?.brand ?? null, cardLast4: card?.last4 ?? null, lineItems,
        });
        await this.recordAttempt({
          storeId, sellerId, attemptType: 'proration', outcome: charge.success ? 'success' : 'failed',
          amountUSD: dueTotalUSD, failureReason: charge.success ? null : (charge.failureReason ?? 'Payment declined'),
          failureCode: charge.failureCode ?? null, invoiceId: invoice._id.toString(), providerChargeId: charge.providerChargeId,
          source: 'plan_change', cardBrand: card?.brand ?? null, cardLast4: card?.last4 ?? null,
        });
      } catch (err: any) {
        if (charge.success) await this.reportChargedButNotSaved(sub, charge.providerChargeId, dueTotalUSD, err);
        throw err;
      }
      if (!charge.success) {
        // The plan was NOT changed — remember why so the billing page can show it.
        sub.lastBillingError = charge.failureReason ?? 'Payment declined';
        await sub.save().catch(() => undefined);
        throw new BadRequestException(`Payment of $ ${dueTotalUSD.toFixed(2)} failed — plan was not changed`);
      }

      sub.totalPaidUSD = this.round((sub.totalPaidUSD ?? 0) + dueTotalUSD);
      sub.creditBalanceUSD = 0;
      message = `Changed to "${newPlan.name}" — $ ${dueTotalUSD.toFixed(2)} charged${dueTaxUSD > 0 ? ` (includes $ ${dueTaxUSD.toFixed(2)} ${dueQuote!.label ?? 'tax'})` : ''}`;
      chargedProviderId = charge.providerChargeId;
      chargedTotalUSD = dueTotalUSD;
    } else {
      sub.creditBalanceUSD = this.round(-netDue);
      message = `Changed to "${newPlan.name}" — $ ${sub.creditBalanceUSD.toFixed(2)} credited to your account`;
    }

    try {
      await this.finalizeImmediateChange(sub, { sellerId, storeId, newPlan, newInterval, newAmountUSD, netDue, isFreeMoveIn, message, historyEntry });
    } catch (err: any) {
      // The seller was already charged: this must never be a silent half-state.
      if (chargedProviderId) await this.reportChargedButNotSaved(sub, chargedProviderId, chargedTotalUSD, err);
      throw err;
    }

    return { success: true, message, data: { subscription: sub, invoice } };
  }

  /** Line-by-line breakdown of an immediate plan change: new plan, credit for the unused old plan, account credit, tax (signed, sums to the amount charged). */
  private buildChangeLineItems(newPlan: any, oldPlan: any, interval: 'monthly' | 'yearly', p: { newAmountUSD: number; unusedCredit: number; existingCreditBalanceUSD: number }, taxUSD: number, taxLabel: string) {
    const items: Array<{ kind: 'plan' | 'credit' | 'discount' | 'tax' | 'other'; label: string; amountUSD: number }> = [
      { kind: 'plan', label: `${newPlan.name} plan (${interval})`, amountUSD: this.round(p.newAmountUSD) },
    ];
    if (p.unusedCredit > 0) items.push({ kind: 'credit', label: `Unused time on ${oldPlan?.name ?? 'previous plan'}`, amountUSD: -this.round(p.unusedCredit) });
    if (p.existingCreditBalanceUSD > 0) items.push({ kind: 'credit', label: 'Account credit applied', amountUSD: -this.round(p.existingCreditBalanceUSD) });
    if (taxUSD > 0) items.push({ kind: 'tax', label: taxLabel, amountUSD: this.round(taxUSD) });
    return items;
  }

  /** A card was charged but the local record could not be written — log at error level + alert so it can be reconciled by hand. */
  private async reportChargedButNotSaved(sub: any, providerChargeId: string | null | undefined, amountUSD: number, err: any): Promise<void> {
    this.logger.error(`CHARGED BUT NOT SAVED: store ${sub.storeId} charge ${providerChargeId ?? '?'} $${amountUSD} — ${err?.message}`);
    await this.criticalAlerts.send({
      title: 'Platform plan: seller charged but plan change not saved',
      message: 'A platform-plan charge succeeded but the subscription/invoice could not be saved — reconcile manually.',
      context: { storeId: sub.storeId, sellerId: sub.sellerId, providerChargeId: providerChargeId ?? null, amountUSD, error: err?.message },
    }).catch(() => undefined);
  }

  /** Cancels the dead Stripe subscription of an unpaid purchase attempt and forgets it, so a retry starts clean. Never sets 'canceled'. */
  /**
   * A Stripe-billed purchase (first purchase / trial conversion) whose first invoice Stripe has ALREADY PAID but whose
   * webhook has not applied it yet (late, lost, or failed): applies it now from Stripe's own invoice, through the same
   * code the webhook runs. True when the plan was applied. Never charges anything.
   */
  private async applyPaidPendingPurchase(sub: any): Promise<boolean> {
    const pending = sub?.pendingPlanChange;
    if (!pending || pending.kind === 'upgrade' || !pending.stripeSubscriptionId) return false;
    const invoice = await this.gateway.getLatestSubscriptionInvoice(pending.stripeSubscriptionId, String(sub._id));
    if (!invoice || invoice.status !== 'paid') return false;
    if (pending.kind === 'trial_conversion' && (invoice.amount_paid ?? 0) <= 0) return false; // trial not over: nothing paid yet
    await this.handleInvoicePaymentSucceeded(invoice);
    const fresh: any = await this.subModel.findById(sub._id).lean();
    const applied = !!fresh && !fresh.pendingPlanChange && String(fresh.platformPlanId) === String(pending.planId);
    if (applied) this.logger.warn(`Plan purchase for store ${sub.storeId} was paid but not applied by the webhook — applied from Stripe invoice ${invoice.id}`);
    return applied;
  }

  /**
   * Safety net (scheduler, every 10 minutes): purchases still pending two minutes after they started are checked with
   * Stripe, and the paid ones are applied. Covers a webhook that is late, misconfigured or failed, so a seller who paid
   * is never left locked out.
   */
  async reconcilePendingPurchases(now = new Date()): Promise<{ checked: number; applied: number }> {
    const rows: any[] = await this.subModel
      .find({
        isDelete: false,
        'pendingPlanChange.kind': { $in: ['first_purchase', 'trial_conversion'] },
        'pendingPlanChange.stripeSubscriptionId': { $ne: null },
        'pendingPlanChange.createdAt': { $lt: new Date(now.getTime() - 2 * 60_000) },
      })
      .limit(200);
    let applied = 0;
    for (const sub of rows) {
      try {
        if (await this.applyPaidPendingPurchase(sub)) applied++;
      } catch (err: any) {
        this.logger.error(`Could not reconcile pending plan purchase for store ${sub.storeId}: ${err?.message}`);
      }
    }
    return { checked: rows.length, applied };
  }

  private async abandonPendingPurchase(sub: any): Promise<void> {
    const pending = sub.pendingPlanChange;
    if (pending?.stripeSubscriptionId && sub.providerSubscriptionId === pending.stripeSubscriptionId) {
      try { await this.gateway.cancelProviderSubscription(pending.stripeSubscriptionId); }
      catch (err: any) { this.logger.warn(`Could not cancel abandoned Stripe subscription ${pending.stripeSubscriptionId}: ${err?.message}`); }
      sub.providerSubscriptionId = null;
      sub.paymentProvider = 'manual';
    }
    sub.pendingPlanChange = null;
  }

  /**
   * Applies a plan change that is already PAID (or free / credit-only) to the subscription: the one place an immediate
   * change becomes visible (limits, Store.plan cache via the save hook, badge, storefront unlock, Stripe price sync).
   */
  private async finalizeImmediateChange(sub: any, p: {
    sellerId: string; storeId: string; newPlan: any; newInterval: 'monthly' | 'yearly'; newAmountUSD: number;
    netDue: number; isFreeMoveIn: boolean; message: string; historyEntry: any;
  }): Promise<void> {
    const { sellerId, storeId, newPlan, newInterval, newAmountUSD, netDue, isFreeMoveIn, message, historyEntry } = p;
    const now = new Date();
    sub.platformPlanId = String(newPlan._id);
    sub.billingInterval = newInterval;
    sub.amountUSD = this.round(newAmountUSD);
    sub.currentPeriodStart = now;
    sub.currentPeriodEnd = this.addPeriod(now, newInterval);
    sub.nextBillingDate = sub.currentPeriodEnd;
    sub.failedPaymentAttempts = 0; sub.pastDueSince = null;
    sub.canceledAt = null;
    sub.pendingPlanChange = null;
    sub.lastBillingError = null;
    sub.complimentary = null; // a real purchase replaces any admin-given plan
    // Any change of plan — including re-subscribing before a scheduled
    // cancellation reached period end — implicitly clears that schedule.
    const hadPendingCancellation = sub.cancelAtPeriodEnd;
    sub.cancelAtPeriodEnd = false;
    sub.cancelReason = null;
    sub.scheduledPlanChange = null; // an immediate change supersedes any pending downgrade
    sub.status = 'active';
    sub.planHistory = [...(sub.planHistory ?? []), historyEntry];
    await sub.save();
    await this.syncFeaturedBadge(storeId, newPlan);
    await this.unlockStorefrontIfComingSoon(storeId);
    if (hadPendingCancellation && this.gateway.isProviderDrivenBilling && sub.providerSubscriptionId) {
      await this.gateway.unscheduleProviderCancellation(sub.providerSubscriptionId);
    }

    if (this.gateway.isProviderDrivenBilling && sub.providerSubscriptionId) {
      const newProviderPriceId = newInterval === 'yearly' ? newPlan.stripeYearlyPriceId : newPlan.stripeMonthlyPriceId;
      if (newProviderPriceId) {
        try {
          // The local period was just reset to a fresh full period starting `now` and netDue was charged in full,
          // so Stripe's own billing anchor must move to `now` too — else Stripe would invoice again on its old schedule.
          await this.gateway.updateProviderSubscriptionPrice(sub.providerSubscriptionId, newProviderPriceId, 'none', true);
          if (sub.billingSyncError) { sub.billingSyncError = null; await sub.save(); }
        } catch (err: any) {
          // Not silent: the seller paid and has the plan, but Stripe still bills the OLD price. Flag it for reconciling.
          this.logger.error(`Stripe platform-plan price sync FAILED for store ${storeId} (plan changed locally, Stripe still on old price): ${err?.message}`);
          sub.billingSyncError = `Stripe price sync failed on ${now.toISOString()}: ${err?.message ?? 'unknown error'}`;
          await sub.save().catch(() => undefined);
          this.criticalAlerts.send({
            title: 'Platform plan: Stripe price sync failed after a plan change',
            message: 'The seller changed plan but Stripe is still on the old price — fix the subscription price in Stripe.',
            context: { storeId, sellerId, providerSubscriptionId: sub.providerSubscriptionId, error: err?.message },
          }).catch(() => undefined);
        }
      }
    }

    this.activityLogService.log({
      storeId, category: 'platform_plans', action: 'plan_changed',
      description: message, actorId: sellerId, actorRole: 'seller',
      targetId: sub._id.toString(), targetType: 'seller_platform_subscription', metadata: historyEntry,
    });

    const { sellerName, sellerEmail, billingRecipients, storeName } = await this.getSellerAndStoreNames(sellerId, storeId);
    if (sellerEmail) {
      // Fire-and-forget: the plan change (and any charge) is already done, so a slow or
      // failing mail server must never hold the seller's request open.
      const confirmation = isFreeMoveIn
        ? this.notifications.sendMovedToFreePlan(billingRecipients, { sellerName, storeName, planName: newPlan.name })
        : netDue > 0
          ? this.notifications.sendPlanUpgraded(billingRecipients, {
              sellerName, storeName, fromPlanName: historyEntry.fromPlanName, toPlanName: newPlan.name, amountUSD: netDue,
            })
          : this.notifications.sendPlanChangeCredited(billingRecipients, {
              sellerName, storeName, fromPlanName: historyEntry.fromPlanName, toPlanName: newPlan.name, creditUSD: sub.creditBalanceUSD,
            });
      void Promise.resolve(confirmation).catch((err: any) => {
        this.logger.warn(`Plan-change email to ${sellerEmail} failed for store ${storeId}: ${err?.message}`);
      });
    }
  }

  /**
   * Called by the browser after `stripe.confirmCardPayment` on a 3DS upgrade charge. Verifies the PaymentIntent with
   * Stripe (never trusts the client) and only then applies the pending upgrade. Idempotent. Stripe-subscription based
   * purchases (first purchase / trial conversion) are applied by the invoice webhook instead — this just reports state.
   */
  async confirmPendingPlanChange(sellerId: string, storeId: string) {
    await this.verifyStoreOwnership(storeId, sellerId);
    const sub = await this.subModel.findOne({ storeId, isDelete: false });
    assertNotDevelopment(sub);
    if (!sub) throw new NotFoundException('This store has no platform-plan record yet');
    const pending = sub.pendingPlanChange;
    if (!pending) return { success: true, data: { subscription: sub, pending: false, applied: true } };
    if (pending.kind !== 'upgrade' || !pending.paymentIntentId) {
      // First purchase / trial conversion: normally applied by the invoice webhook, but checked with Stripe here too,
      // so a paid purchase becomes active at once even when the webhook is late or never arrives.
      if (await this.applyPaidPendingPurchase(sub)) {
        return { success: true, data: { subscription: await this.subModel.findById(sub._id), pending: false, applied: true } };
      }
      return { success: true, data: { subscription: sub, pending: true, applied: false } };
    }

    const status = await this.gateway.getPaymentIntentStatus(pending.paymentIntentId, sub._id.toString());
    if (status !== 'succeeded') {
      if (status === 'requires_payment_method' || status === 'canceled' || status === null) {
        sub.pendingPlanChange = null;
        sub.lastBillingError = 'Your card could not be authenticated — the plan was not changed.';
        await sub.save();
        throw new BadRequestException('Payment was not completed — the plan was not changed');
      }
      return { success: true, data: { subscription: sub, pending: true, applied: false } };
    }

    const [oldPlan, newPlan] = await Promise.all([
      this.planModel.findById(sub.platformPlanId),
      this.planModel.findOne({ _id: pending.planId, isDelete: false }),
    ]);
    if (!newPlan) throw new NotFoundException('Target platform plan not found');
    const now = new Date();
    const chargedUSD = pending.chargedUSD ?? pending.subtotalUSD ?? 0;
    try {
      if (!(await this.invoiceModel.exists({ providerChargeId: pending.paymentIntentId, status: 'paid' }))) {
        const card = await this.safeCard(pending.paymentIntentId);
        const createdInvoice: any = await this.invoiceModel.create({
          storeId, sellerId, platformPlanId: pending.planId,
          invoiceNumber: await this.generateInvoiceNumber(), type: 'proration',
          amountUSD: chargedUSD, subtotalUSD: pending.subtotalUSD ?? chargedUSD, taxAmountUSD: pending.taxUSD ?? 0, taxRatePercent: 0,
          status: 'paid', paidAt: now, providerChargeId: pending.paymentIntentId, paymentMethodType: 'card',
          cardBrand: card?.brand ?? null, cardLast4: card?.last4 ?? null, lineItems: pending.lineItems ?? [],
        });
        await this.recordAttempt({
          storeId, sellerId, attemptType: 'proration', outcome: 'success', amountUSD: chargedUSD,
          invoiceId: String(createdInvoice._id), providerChargeId: pending.paymentIntentId,
          source: 'plan_change', cardBrand: card?.brand ?? null, cardLast4: card?.last4 ?? null,
        });
        sub.totalPaidUSD = this.round((sub.totalPaidUSD ?? 0) + chargedUSD);
      }
      sub.creditBalanceUSD = 0;
      const historyEntry = {
        fromPlanId: sub.platformPlanId, fromPlanName: (oldPlan as any)?.name ?? 'Unknown',
        toPlanId: pending.planId, toPlanName: newPlan.name, proratedAmountUSD: pending.subtotalUSD ?? chargedUSD, changedAt: now,
        amountUSD: pending.amountUSD, interval: pending.interval,
      };
      await this.finalizeImmediateChange(sub, {
        sellerId, storeId, newPlan, newInterval: pending.interval, newAmountUSD: pending.amountUSD,
        netDue: pending.subtotalUSD ?? chargedUSD, isFreeMoveIn: false,
        message: `Changed to "${newPlan.name}" — $ ${chargedUSD.toFixed(2)} charged`, historyEntry,
      });
    } catch (err: any) {
      await this.reportChargedButNotSaved(sub, pending.paymentIntentId, chargedUSD, err);
      throw err;
    }
    return { success: true, data: { subscription: sub, pending: false, applied: true } };
  }

  /**
   * Dry-run of `changePlan`'s exact proration math — no DB write, no charge,
   * no Stripe call. This is what the seller-facing "confirm your plan change"
   * modal calls before showing an amount, so the number it shows can never
   * drift from what `changePlan` actually charges a moment later.
   */
  async previewChangePlan(sellerId: string, storeId: string, dto: ChangePlatformPlanDto | SubscribePlatformPlanDto) {
    await this.verifyStoreOwnership(storeId, sellerId);

    const sub = await this.subModel.findOne({ storeId, isDelete: false }).lean();
    assertNotDevelopment(sub);
    if (!sub) throw new NotFoundException('This store has no platform-plan record yet');

    const newPlanId = 'newPlatformPlanId' in dto ? dto.newPlatformPlanId : dto.platformPlanId;
    const newInterval = ('newBillingInterval' in dto ? dto.newBillingInterval : dto.billingInterval);

    const [currentPlan, newPlan] = await Promise.all([
      this.planModel.findById((sub as any).platformPlanId).lean(),
      this.planModel.findOne({ _id: newPlanId, isDelete: false, status: 'active' }).lean(),
    ]);
    if (!newPlan) throw new NotFoundException('Target platform plan not found or inactive');
    if ((newPlan as any).isCustomPricing) throw new BadRequestException('This plan requires contacting sales — it has no self-serve checkout');
    if (String((sub as any).platformPlanId) === String(newPlanId) && (sub as any).billingInterval === newInterval) {
      throw new BadRequestException('This is already your current plan');
    }

    const proration = this.computeProration(sub, newPlan, newInterval);
    const direction = String((sub as any).platformPlanId) === String(newPlanId)
      ? (newInterval === 'yearly' ? 'billing_interval_change' : 'billing_interval_change')
      : (proration.newAmountUSD > ((sub as any).amountUSD ?? 0) ? 'upgrade' : 'downgrade');

    // Downgrade-over-limit warning — a real, previously-missing check. Never
    // blocks the change and never deletes/hides anything (same "don't
    // silently destroy data" principle as everywhere else in this module) —
    // just tells the seller up front what they'll be over-limit on, instead
    // of them discovering it later as a blocked "create product" error.
    let usageWarnings: Array<{ label: string; used: number; newLimit: number }> = [];
    let lostFeatures: string[] = [];
    if (direction === 'downgrade') {
      // Staff = active dashboard staff only (POS-only staff don't count — Shopify rule, same as EntitlementsService.countStaffSeats).
      const catalogModel: any = (this.connection as any).models?.['B2BCatalog'];
      const [productCount, staffCount, locationCount, storeDoc, emailsThisMonth, catalogCount] = await Promise.all([
        this.db.repositories.productModel.countDocuments({ storeId, isDelete: false }),
        this.db.repositories.staffMemberModel.countDocuments({ storeId, isDelete: false, status: 'active' }),
        this.db.repositories.storeLocationModel.countDocuments({ storeId, status: 'active', isDelete: false }),
        this.db.repositories.storeModel.findById(storeId).select('enabledCurrencies').lean(),
        this.entitlements ? this.entitlements.getMonthlyEmailUsage(storeId).catch(() => 0) : Promise.resolve(0),
        catalogModel ? catalogModel.countDocuments({ storeId, isDelete: false }).catch(() => 0) : Promise.resolve(0),
      ]);
      const chosenCurrencies = (storeDoc as any)?.enabledCurrencies;
      const result = buildDowngradeWarnings(
        {
          products: productCount, staff: staffCount, locations: locationCount,
          currencies: Array.isArray(chosenCurrencies) && chosenCurrencies.length > 0 ? chosenCurrencies.length : null,
          emailsThisMonth, wholesaleCatalogs: catalogCount,
        },
        (currentPlan as any)?.limits ?? {},
        (newPlan as any).limits ?? {},
      );
      usageWarnings = result.usageWarnings;
      lostFeatures = result.lostFeatures;
    }

    // Shopify: a cheaper plan starts at the end of the current cycle, with nothing charged or credited now.
    const deferred = this.isDeferredDowngrade(sub, newPlan, proration.newAmountUSD);

    return {
      success: true,
      data: {
        direction,
        currentPlanName: (currentPlan as any)?.name ?? 'Unknown',
        currentAmountUSD: (sub as any).amountUSD ?? 0,
        newPlanName: newPlan.name,
        newAmountUSD: proration.newAmountUSD,
        newBillingInterval: newInterval,
        remainingDaysInCurrentPeriod: Math.max(0, Math.ceil((new Date((sub as any).currentPeriodEnd).getTime() - Date.now()) / (24 * 60 * 60 * 1000))),
        unusedCreditFromCurrentPlanUSD: deferred ? 0 : proration.unusedCredit,
        existingCreditBalanceUSD: deferred ? 0 : proration.existingCreditBalanceUSD,
        totalCreditAppliedUSD: deferred ? 0 : proration.totalCreditAvailable,
        amountDueTodayUSD: deferred ? 0 : proration.willChargeUSD,
        creditAppliedToBalanceUSD: deferred ? 0 : proration.willCreditUSD,
        effectiveImmediately: !deferred,
        effectiveAt: deferred ? (sub as any).currentPeriodEnd : null,
        usageWarnings,
        lostFeatures,
      },
    };
  }

  /**
   * Explicit "Cancel Subscription" — schedules a downgrade to the free plan
   * at the end of the period the seller already paid for (Stripe/Shopify/
   * Paddle convention). Access and entitlements are unaffected until then;
   * `finalizeScheduledCancellations()` executes the actual downgrade.
   */
  /**
   * The seller asked to delete their account: stop the plan from renewing straight away (never charge a closing
   * account). Reversible until the account is purged, see resumeBillingAfterDeletionCancelled.
   */
  async stopBillingForAccountDeletion(sellerId: string): Promise<void> {
    const subs = await this.subModel.find({ sellerId, isDelete: false, amountUSD: { $gt: 0 }, complimentary: null, cancelAtPeriodEnd: { $ne: true } });
    for (const sub of subs) {
      sub.cancelAtPeriodEnd = true;
      sub.canceledAt = new Date();
      sub.cancelReason = ACCOUNT_DELETION_REASON;
      sub.scheduledPlanChange = null;
      await sub.save();
      if (this.gateway.isProviderDrivenBilling && sub.providerSubscriptionId) {
        await this.gateway.scheduleProviderCancellation(sub.providerSubscriptionId)
          .catch((err: any) => this.logger.error(`account deletion: could not stop renewal of ${sub.providerSubscriptionId}: ${err?.message}`));
      }
    }
  }

  /** The seller kept their account: undo only what stopBillingForAccountDeletion did. */
  async resumeBillingAfterDeletionCancelled(sellerId: string): Promise<void> {
    const subs = await this.subModel.find({ sellerId, isDelete: false, cancelAtPeriodEnd: true, cancelReason: ACCOUNT_DELETION_REASON });
    for (const sub of subs) {
      sub.cancelAtPeriodEnd = false;
      sub.canceledAt = null;
      sub.cancelReason = null;
      await sub.save();
      if (this.gateway.isProviderDrivenBilling && sub.providerSubscriptionId) {
        await this.gateway.unscheduleProviderCancellation(sub.providerSubscriptionId)
          .catch((err: any) => this.logger.error(`account deletion cancelled: could not resume ${sub.providerSubscriptionId}: ${err?.message}`));
      }
    }
  }

  /** The account is being purged: end every provider subscription now so nothing can ever bill it again. */
  async endBillingForPurgedSeller(sellerId: string): Promise<void> {
    const subs = await this.subModel.find({ sellerId, providerSubscriptionId: { $nin: [null, ''] } });
    for (const sub of subs) {
      await this.gateway.cancelProviderSubscription(sub.providerSubscriptionId as string);
      sub.providerSubscriptionId = null;
      sub.cancelAtPeriodEnd = true;
      await sub.save();
    }
  }

  async cancelSubscription(sellerId: string, storeId: string, reason?: string) {
    await this.verifyStoreOwnership(storeId, sellerId);

    const sub = await this.subModel.findOne({ storeId, isDelete: false });
    assertNotDevelopment(sub);
    if (!sub) throw new NotFoundException('This store has no platform-plan record yet');
    if (sub.complimentary) throw new BadRequestException('Your plan is provided by Solvexo support and has no billing — contact support to change or end it');
    if ((sub.amountUSD ?? 0) === 0) throw new BadRequestException('You are already on the free plan — there is nothing to cancel');
    if (sub.cancelAtPeriodEnd) throw new BadRequestException(`Cancellation is already scheduled for ${await this.day(storeId, sub.currentPeriodEnd)}`);

    // A pending downgrade is moot once the plan is cancelled; put Stripe back on the current price so a later "reactivate" is consistent.
    const hadScheduledChange = !!sub.scheduledPlanChange;
    sub.scheduledPlanChange = null;
    sub.cancelAtPeriodEnd = true;
    sub.canceledAt = new Date();
    sub.cancelReason = reason?.trim() || null;
    await sub.save();
    if (hadScheduledChange) await this.restoreProviderPrice(sub);

    if (this.gateway.isProviderDrivenBilling && sub.providerSubscriptionId) {
      await this.gateway.scheduleProviderCancellation(sub.providerSubscriptionId);
    }

    // What actually happens at period end (finalizeScheduledCancellations)
    // depends on `legacyFreeEligible` — a pre-trial-model store really does
    // fall back to the free plan, but every store onboarded under the
    // trial-based model has no free-plan fallback at all and gets `lockStore`d
    // instead (selling restricted until a new plan is chosen). Telling every
    // seller "you'll move to the free tier" regardless was simply false for
    // the (now-majority) non-legacy case.
    const periodEndLabel = await this.day(storeId, sub.currentPeriodEnd);
    const outcomeLabel = sub.legacyFreeEligible
      ? `move to the free tier on ${periodEndLabel}`
      : `end on ${periodEndLabel}, and selling will be paused until you choose a new plan`;

    this.activityLogService.log({
      storeId, category: 'platform_plans', action: 'plan_cancel_scheduled',
      description: `Cancellation scheduled — plan will ${outcomeLabel}${reason ? ` (reason: ${reason})` : ''}`,
      actorId: sellerId, actorRole: 'seller', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
    });
    this.notificationsService.notify({
      recipientId: sellerId, recipientRole: 'seller', storeId,
      type: NOTIFICATION_TYPES.PLATFORM_PLAN_RENEWAL_REMINDER,
      title: 'Cancellation scheduled',
      body: `Your plan will ${outcomeLabel}. You keep full access until then.`,
      data: { subscriptionId: String(sub._id) },
    }).catch(() => {});

    return {
      success: true,
      message: `Your plan will ${outcomeLabel} — you keep full access until then.`,
      data: { subscription: sub },
    };
  }

  /** Undoes a still-pending `cancelSubscription` — the subscription keeps renewing normally. */
  async reactivateSubscription(sellerId: string, storeId: string) {
    await this.verifyStoreOwnership(storeId, sellerId);

    const sub = await this.subModel.findOne({ storeId, isDelete: false });
    assertNotDevelopment(sub);
    if (!sub) throw new NotFoundException('This store has no platform-plan record yet');
    if (!sub.cancelAtPeriodEnd) {
      throw new BadRequestException('There is no pending cancellation to undo — choose a plan to subscribe instead.');
    }

    sub.cancelAtPeriodEnd = false;
    sub.canceledAt = null;
    sub.cancelReason = null;
    await sub.save();

    if (this.gateway.isProviderDrivenBilling && sub.providerSubscriptionId) {
      await this.gateway.unscheduleProviderCancellation(sub.providerSubscriptionId);
    }

    this.activityLogService.log({
      storeId, category: 'platform_plans', action: 'plan_cancel_reversed',
      description: 'Scheduled cancellation reversed — plan continues renewing normally',
      actorId: sellerId, actorRole: 'seller', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
    });

    return { success: true, message: 'Your subscription will continue renewing as normal.', data: { subscription: sub } };
  }

  /** Stripe-hosted self-service portal for platform-plan billing — card updates, past invoices — same gateway method the buyer-billing system already uses. */
  async createBillingPortalSession(sellerId: string, storeId: string, returnUrl: string) {
    await this.verifyStoreOwnership(storeId, sellerId);
    const sub = await this.subModel.findOne({ storeId, isDelete: false }).lean();
    assertNotDevelopment(sub);
    if (!sub || !(sub as any).stripeCustomerId) {
      throw new BadRequestException('No Stripe billing profile exists yet for this store — subscribe to a paid plan first.');
    }
    const portalCustomerId = (await resolveSubCustomerId(
      this.gateway, this.db.repositories.sellerModel, this.subModel, sub, sellerId,
    )) as string;
    const result = await this.gateway.createBillingPortalSession(portalCustomerId, returnUrl);
    return { success: true, data: result };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Billing automation — mirrors SubscriptionsService.processRenewals()
  // ═══════════════════════════════════════════════════════════════════════

  async processRenewals(): Promise<{ processed: number; succeeded: number; failed: number }> {
    const now = new Date();
    const due = await this.subModel.find({
      status: { $in: ['active', 'past_due'] },
      paymentProvider: 'manual',
      amountUSD: { $gt: 0 }, // free-plan stores never "renew" a charge
      cancelAtPeriodEnd: { $ne: true }, // a scheduled cancellation reverts to free at period end instead of renewing
      complimentary: null, // a plan an admin gave for free is never charged (see adminAssignPlan)
      nextBillingDate: { $lte: now },
      isDelete: false,
    });

    let succeeded = 0, failed = 0;
    for (const sub of due) {
      try {
        // A downgrade the seller scheduled for this cycle's end takes effect now, so this renewal bills the new price.
        await this.applyScheduledPlanChange(sub);
        const creditToApply = this.round(Math.min(sub.creditBalanceUSD ?? 0, sub.amountUSD));
        const netAmount = this.round(sub.amountUSD - creditToApply);
        // Solvexo's own tax on top of the net amount (nothing when the credit covers it all or no rate applies).
        const renewalQuote = netAmount > 0 ? await this.platformTax?.quoteForStore(sub.storeId, netAmount) : null;
        const renewalTaxUSD = renewalQuote?.taxUSD ?? 0;
        const chargeAmount = this.round(netAmount + renewalTaxUSD);
        const charge = chargeAmount > 0
          ? await this.gateway.chargeSubscription(sub._id.toString(), chargeAmount)
          : { success: true, providerChargeId: null as string | null, paymentMethodType: 'manual' };

        // Reserved before the transaction opens — its own atomic $inc counter,
        // unrelated to the invoice/sub consistency the transaction protects.
        const invoiceNumber = await this.generateInvoiceNumber();

        // Real multi-document risk this closes (same shape as
        // handleInvoicePaymentSucceeded above): without a transaction, a
        // crash between the invoice write and the sub write would leave a
        // "paid"/"failed" invoice on record while the subscription's own
        // status/period/dunning-attempt-count never actually updated to
        // match. `applyDunningFailure`'s email sends run inside this
        // transaction's scope on the failure path — an accepted trade-off
        // (this loop processes at most a handful of subs per daily tick, well
        // within MongoDB's default 60s transaction timeout) in exchange for
        // never having a dunning attempt silently "double-count" or "not
        // count" against `sub.failedPaymentAttempts` on a partial failure.
        let invoice: any;
        await this.withTransaction(async (session) => {
          const [createdInvoice] = await this.invoiceModel.create([{
            // Non-null: this loop only ever processes `paymentProvider: 'manual',
            // amountUSD > 0` subs (see the query above) — a trialing store
            // (null platformPlanId, $0 amount) can never reach here.
            storeId: sub.storeId, sellerId: sub.sellerId, platformPlanId: sub.platformPlanId!,
            invoiceNumber, type: 'recurring',
            amountUSD: chargeAmount, subtotalUSD: netAmount, taxAmountUSD: renewalTaxUSD, taxRatePercent: renewalTaxUSD > 0 ? renewalQuote!.ratePercent : 0,
            taxLabel: renewalTaxUSD > 0 ? renewalQuote!.label : null, taxCountry: renewalTaxUSD > 0 ? renewalQuote!.country : null,
            status: charge.success ? 'paid' : 'failed',
            paidAt: charge.success ? now : null, providerChargeId: charge.providerChargeId,
            paymentMethodType: (charge as any).paymentMethodType ?? 'manual',
          }], { session });
          invoice = createdInvoice;

          if (charge.success) {
            const periodEnd = this.addPeriod(now, sub.billingInterval as 'monthly' | 'yearly');
            sub.status = 'active';
            sub.currentPeriodStart = now;
            sub.currentPeriodEnd = periodEnd;
            sub.nextBillingDate = periodEnd;
            sub.totalPaidUSD = this.round(sub.totalPaidUSD + chargeAmount);
            sub.creditBalanceUSD = this.round((sub.creditBalanceUSD ?? 0) - creditToApply);
            sub.failedPaymentAttempts = 0; sub.pastDueSince = null;
          } else {
            await this.applyDunningFailure(sub, chargeAmount);
          }
          await sub.save({ session });
        });

        // Best-effort audit trail (its own doc comment: "must never break
        // billing") — deliberately outside the transaction, same as the
        // webhook handler's equivalent side effects.
        await this.recordAttempt({
          storeId: sub.storeId, sellerId: sub.sellerId, attemptType: 'renewal',
          outcome: charge.success ? 'success' : 'failed', amountUSD: chargeAmount,
          failureReason: charge.success ? null : ((charge as any).failureReason ?? 'Payment declined'),
          invoiceId: invoice._id.toString(), providerChargeId: charge.providerChargeId,
        });

        if (charge.success) succeeded++; else failed++;
      } catch (err: any) {
        this.logger.error(`Platform-plan renewal failed for store ${sub.storeId}: ${err?.message}`);
        // A genuine unexpected exception (Stripe API error, DB error) —
        // never fires for an ordinary declined card, which resolves inside
        // the try block above via applyDunningFailure and never throws.
        this.criticalAlerts.send({
          title: 'Platform-plan renewal cron: unexpected failure',
          message: `Renewal processing threw for store ${sub.storeId} — this store's billing period was NOT advanced and no dunning attempt was recorded.`,
          context: { storeId: sub.storeId, sellerId: sub.sellerId, error: err?.message },
        }).catch(() => {});
        failed++;
      }
    }

    return { processed: due.length, succeeded, failed };
  }

  /**
   * Trials that have run out. A trial that was already converted to a real
   * Stripe subscription (see `changePlan`'s `trial_end` path) needs no
   * action here — Stripe itself invoices at `trial_end` and the result
   * arrives via the `invoice.payment_succeeded`/`invoice.payment_failed`
   * webhooks, which drive `status` from there. A trial that was NEVER
   * converted (no `providerSubscriptionId`) has nothing for Stripe to bill —
   * this is the only case this job actually acts on: `legacyFreeEligible`
   * stores (shouldn't structurally occur here, but handled for safety) fall
   * back to the free plan exactly as before; every other store — the normal
   * case, since no store attaches a plan at all until it's actually
   * purchased — lands on `'trial_ended'` (see `markTrialEnded`). No
   * permanent free fallback, no data touched beyond the subscription's own
   * billing fields.
   */
  async expireTrials(): Promise<{ expired: number }> {
    const now = new Date();
    const due = await this.subModel.find({ status: 'trialing', trialEndsAt: { $lte: now }, isDelete: false });

    let expired = 0;
    for (const sub of due) {
      if (sub.pendingPlanChange) {
        // A plan was chosen but its (trial-end) payment has not been confirmed. Never flip to 'active' on the clock
        // alone — the invoice webhook grants the plan. Give Stripe a day to bill; after that the attempt is dead.
        const overdueMs = now.getTime() - new Date(sub.trialEndsAt as Date).getTime();
        if (sub.pendingPlanChange.kind === 'trial_conversion' && overdueMs < 24 * 60 * 60 * 1000) continue;
        await this.abandonPendingPurchase(sub);
      }
      if (sub.paymentProvider === 'stripe' && sub.providerSubscriptionId) {
        // A real Stripe subscription exists — Stripe itself will invoice at
        // trial end and we react via webhook; just clear our local flag.
        sub.status = 'active';
        sub.trialEndsAt = null;
        await sub.save();
        await this.unlockStorefrontIfComingSoon(sub.storeId);
        expired++;
        continue;
      }

      if (sub.legacyFreeEligible) {
        const freePlan = await this.downgradeToFree(sub);
        if (!freePlan) continue;
        sub.trialEndsAt = null;
      } else {
        await this.markTrialEnded(sub);
        const { sellerName, sellerEmail, billingRecipients, storeName } = await this.getSellerAndStoreNames(sub.sellerId, sub.storeId);
        if (sellerEmail) {
          await this.notifications.sendStoreLocked(billingRecipients, { sellerName, storeName, reason: 'trial_ended' }).catch(() => {});
        }
        this.notificationsService.notify({
          recipientId: sub.sellerId, recipientRole: 'seller', storeId: sub.storeId,
          type: NOTIFICATION_TYPES.PLATFORM_PLAN_TRIAL_ENDED,
          title: 'Your free trial has ended',
          body: `${storeName}'s free trial has ended — choose a plan to continue selling. Your data is safe.`,
          data: { subscriptionId: String(sub._id) },
        }).catch(() => {});
        this.activityLogService.log({
          storeId: sub.storeId, category: 'platform_plans', action: 'trial_ended',
          description: 'Trial ended (selling restricted) — no plan was ever purchased',
          actorRole: 'system', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
        });
        // Deliberately NOT nulled here (unlike the two branches above) — this
        // is the one remaining record of when the trial actually ended. The
        // seller-facing "Trial Ended" sidebar reads `startedAt`/`trialEndsAt`
        // together to show the real trial length and end date; nulling this
        // discarded that with no functional benefit (nothing gates on it
        // being null — `isTrialing`/this query both key off `status`).
      }
      await sub.save();
      expired++;
    }
    return { expired };
  }

  /**
   * The real enforcement half of the grace-period concept `lockStore()`/
   * `markTrialEnded()` start a countdown for: a store that's still
   * `locked`/`trial_ended` once its own `gracePeriodEndsAt` has passed gets
   * its storefront gated (`Store.privacyMode -> 'coming_soon'`), so buyers
   * stop being able to browse/add-to-cart it, not just fail at the final
   * checkout step (which BillingAccessGuard already blocks from the moment
   * of lock, independent of this). `storefrontGatedAt` makes this idempotent
   * — a row already gated is skipped on every later tick, and is the one
   * signal cleared (by `unlockStorefrontIfComingSoon`/`downgradeToFree`)
   * that lets a later lock re-run this from a clean slate.
   */
  async expireGracePeriods(): Promise<{ gated: number }> {
    const now = new Date();
    const due = await this.subModel.find({
      status: { $in: ['locked', 'trial_ended'] },
      gracePeriodEndsAt: { $lte: now },
      storefrontGatedAt: null,
      isDelete: false,
    });

    let gated = 0;
    for (const sub of due) {
      try {
        // Never overwrites a seller's own different manual choice (e.g.
        // 'password' mode) — same convention `unlockStorefrontIfComingSoon`
        // already follows in the other direction.
        const result = await this.storeModel.updateOne({ _id: sub.storeId, privacyMode: 'public' }, { $set: { privacyMode: 'coming_soon' } });
        sub.storefrontGatedAt = now;
        await sub.save();
        if (result.modifiedCount > 0) gated++;

        const { sellerName, sellerEmail, billingRecipients, storeName } = await this.getSellerAndStoreNames(sub.sellerId, sub.storeId);
        if (sellerEmail) {
          await this.notifications.sendStorefrontHidden(billingRecipients, { sellerName, storeName }).catch(() => {});
        }
        this.notificationsService.notify({
          recipientId: sub.sellerId, recipientRole: 'seller', storeId: sub.storeId,
          type: NOTIFICATION_TYPES.PLATFORM_PLAN_STOREFRONT_HIDDEN,
          title: 'Your storefront is now hidden',
          body: `${storeName}'s grace period ended — your storefront is no longer visible to buyers. Choose a plan to make it visible again.`,
          data: { subscriptionId: String(sub._id) },
        }).catch(() => {});
        this.activityLogService.log({
          storeId: sub.storeId, category: 'platform_plans', action: 'storefront_gated_grace_period_expired',
          description: 'Grace period expired — storefront hidden from buyers (checkout was already blocked since lock)',
          actorRole: 'system', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
        });
      } catch (err: any) {
        this.logger.error(`expireGracePeriods: failed for store ${sub.storeId}: ${err?.message}`);
        this.criticalAlerts.send({
          title: 'Grace-period expiry cron: unexpected failure',
          message: `Gating store ${sub.storeId}'s storefront after grace-period expiry threw — its storefront may still be publicly visible despite the store being locked.`,
          context: { storeId: sub.storeId, sellerId: sub.sellerId, error: err?.message },
        }).catch(() => {});
      }
    }
    return { gated };
  }

  /**
   * Executes `cancelSubscription()`'s promise once the paid period the seller
   * already covered actually ends — for manual-provider subs only (a
   * Stripe-driven cancellation resolves itself via the `customer.subscription.deleted`
   * webhook once Stripe's own `cancel_at_period_end` fires). Runs daily via SchedulerService.
   */
  async finalizeScheduledCancellations(): Promise<{ downgraded: number }> {
    const now = new Date();
    const due = await this.subModel.find({
      cancelAtPeriodEnd: true,
      currentPeriodEnd: { $lte: now },
      isDelete: false,
      $or: [{ paymentProvider: 'manual' }, { providerSubscriptionId: null }],
    });

    let downgraded = 0;
    for (const sub of due) {
      if (sub.legacyFreeEligible) {
        const freePlan = await this.downgradeToFree(sub);
        if (!freePlan) continue;
        await sub.save();
        downgraded++;
        this.activityLogService.log({
          storeId: sub.storeId, category: 'platform_plans', action: 'plan_downgraded_cancellation',
          description: `Scheduled cancellation reached period end — store moved to the ${freePlan.name} plan`,
          actorRole: 'system', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
        });
      } else {
        await this.lockStore(sub);
        await sub.save();
        downgraded++;
        const { sellerName, sellerEmail, billingRecipients, storeName } = await this.getSellerAndStoreNames(sub.sellerId, sub.storeId);
        if (sellerEmail) {
          await this.notifications.sendStoreLocked(billingRecipients, { sellerName, storeName, reason: 'subscription_ended' }).catch(() => {});
        }
        this.activityLogService.log({
          storeId: sub.storeId, category: 'platform_plans', action: 'plan_locked_cancellation',
          description: 'Scheduled cancellation reached period end — store locked (selling restricted)',
          actorRole: 'system', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
        });
      }
    }
    return { downgraded };
  }

  /** Sends a one-time "trial ends in ≤3 days" email per store — runs daily via SchedulerService. */
  async sendTrialEndingReminders(): Promise<{ sent: number }> {
    const REMINDER_WINDOW_DAYS = 3;
    const now = new Date();
    const windowEnd = new Date(now.getTime() + REMINDER_WINDOW_DAYS * 24 * 60 * 60 * 1000);

    const due = await this.subModel.find({
      status: 'trialing', trialReminderSent: false,
      trialEndsAt: { $gte: now, $lte: windowEnd }, isDelete: false,
    });

    let sent = 0;
    for (const sub of due) {
      // A plan is only ever attached here via the dormant `changePlan`
      // `billImmediately: false` mid-trial-commit path (see
      // sendTrialEndingSoon's doc comment) — normally `platformPlanId` is
      // still null this whole time, since trial has no plan attached by design.
      const [{ sellerName, sellerEmail, billingRecipients, storeName }, plan] = await Promise.all([
        this.getSellerAndStoreNames(sub.sellerId, sub.storeId),
        sub.platformPlanId ? this.planModel.findById(sub.platformPlanId).select('name').lean() : null,
      ]);
      const trialEndsAt: Date = sub.trialEndsAt ?? now;
      const daysLeft = Math.max(0, Math.round((trialEndsAt.getTime() - now.getTime()) / (24 * 60 * 60 * 1000)));
      if (sellerEmail) {
        await this.notifications.sendTrialEndingSoon(billingRecipients, {
          sellerName, storeName, daysLeft, trialEndsAt,
          committedPlan: plan ? { name: (plan as any).name, amountUSD: sub.amountUSD } : undefined,
        });
      }
      this.notificationsService.notify({
        recipientId: sub.sellerId,
        recipientRole: 'seller',
        storeId: sub.storeId,
        type: NOTIFICATION_TYPES.PLATFORM_PLAN_RENEWAL_REMINDER,
        title: 'Trial ending soon',
        body: `${storeName}'s free trial ends in ${daysLeft} day(s) — choose a plan to keep selling.`,
        data: { subscriptionId: String(sub._id) },
      }).catch(() => {});
      sub.trialReminderSent = true;
      await sub.save();
      sent++;
    }
    return { sent };
  }

  /**
   * Real gap fixed: a PAID (non-trial) subscription never got a "you'll be
   * charged $X in N days" reminder before this — only a trial's own end date
   * did (sendTrialEndingReminders above). Scoped to `paymentProvider:
   * 'manual'` only — a real Stripe subscription is billed automatically by
   * Stripe itself and Stripe already sends its own upcoming-invoice email
   * when that's configured on the Stripe account; duplicating it here would
   * be a second, possibly-conflicting reminder for the same charge.
   */
  async sendUpcomingRenewalReminders(): Promise<{ sent: number }> {
    const REMINDER_WINDOW_DAYS = 3;
    const now = new Date();
    const windowEnd = new Date(now.getTime() + REMINDER_WINDOW_DAYS * 24 * 60 * 60 * 1000);

    const due = await this.subModel.find({
      status: 'active', paymentProvider: 'manual', amountUSD: { $gt: 0 }, complimentary: null,
      cancelAtPeriodEnd: { $ne: true }, // a scheduled cancellation won't actually renew — no false "you'll be charged" reminder
      nextBillingDate: { $gte: now, $lte: windowEnd },
      isDelete: false,
    });

    let sent = 0;
    for (const sub of due) {
      // Already reminded for THIS exact billing date — `nextBillingDate`
      // only changes on the next real renewal/plan-change, so this is a
      // real once-per-cycle dedup, not a one-time-ever flag.
      if (sub.renewalReminderSentForDate && sub.renewalReminderSentForDate.getTime() === sub.nextBillingDate.getTime()) continue;

      const [{ sellerName, sellerEmail, billingRecipients, storeName }, plan] = await Promise.all([
        this.getSellerAndStoreNames(sub.sellerId, sub.storeId),
        sub.platformPlanId ? this.planModel.findById(sub.platformPlanId).select('name').lean() : null,
      ]);
      if (sellerEmail) {
        await this.notifications.sendUpcomingRenewalReminder(billingRecipients, {
          sellerName, storeName, planName: (plan as any)?.name ?? 'your plan',
          amountUSD: sub.amountUSD, renewalDate: sub.nextBillingDate, timeZone: await this.storeZone(sub.storeId),
        }).catch(() => {});
      }
      this.notificationsService.notify({
        recipientId: sub.sellerId, recipientRole: 'seller', storeId: sub.storeId,
        type: NOTIFICATION_TYPES.PLATFORM_PLAN_RENEWAL_REMINDER,
        title: 'Upcoming renewal',
        body: `${storeName} will be charged $ ${sub.amountUSD.toFixed(2)} on ${await this.day(sub.storeId, sub.nextBillingDate)}.`,
        data: { subscriptionId: String(sub._id) },
      }).catch(() => {});
      sub.renewalReminderSentForDate = sub.nextBillingDate;
      await sub.save();
      sent++;
    }
    return { sent };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Stripe webhook handlers — same shape as SubscriptionsService's
  // ═══════════════════════════════════════════════════════════════════════

  /** Per-invoice queue: the webhook and a direct Stripe check (confirmPendingPlanChange / reconcile) never record the same payment twice. */
  private static readonly invoiceLocks = new Map<string, Promise<void>>();

  @OnEvent('stripe.invoice.payment_succeeded')
  async handleInvoicePaymentSucceeded(invoice: any): Promise<void> {
    const key = String(invoice?.id ?? '');
    if (!key) return this.applyPaidInvoice(invoice);
    const locks = SellerPlatformSubscriptionsService.invoiceLocks;
    const previous = locks.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => this.applyPaidInvoice(invoice));
    const tail = run.catch(() => undefined);
    locks.set(key, tail);
    try {
      await run;
    } finally {
      if (locks.get(key) === tail) locks.delete(key);
    }
  }

  private async applyPaidInvoice(invoice: any): Promise<void> {
    const providerSubscriptionId: string | undefined = getInvoiceSubscriptionId(invoice);
    if (!providerSubscriptionId) return;
    const sub = await this.subModel.findOne({ providerSubscriptionId, isDelete: false });
    if (!sub) return; // not one of ours — belongs to the buyer-VIP-plan system instead
    // Duplicate webhook delivery. A 'failed' placeholder (written by handleInvoicePaymentFailed) is NOT a duplicate:
    // Stripe's retry paying the same invoice must still be recorded as paid.
    if (await this.invoiceModel.exists({ stripeInvoiceId: invoice.id, status: { $ne: 'failed' } })) return;

    // A purchase that was started but not yet paid: THIS payment is what finally grants the plan.
    const pending = sub.pendingPlanChange && sub.pendingPlanChange.kind !== 'upgrade'
      && sub.pendingPlanChange.stripeSubscriptionId === providerSubscriptionId ? sub.pendingPlanChange : null;
    // A $0 invoice at the start of a Stripe trial is not a payment — nothing is granted until the trial-end charge succeeds.
    if (pending?.kind === 'trial_conversion' && (invoice.amount_paid ?? 0) <= 0) return;
    const pendingPlan: any = pending ? await this.planModel.findById(pending.planId).lean() : null;
    if (pending && !pendingPlan) {
      this.logger.error(`Paid invoice ${invoice.id} for store ${sub.storeId} but pending plan ${pending.planId} no longer exists — plan NOT applied, reconcile manually`);
      return;
    }

    // Stripe already moved the subscription to the scheduled price for this cycle — mirror it locally (see changePlan).
    if (!pending && invoice.billing_reason === 'subscription_cycle') await this.applyScheduledPlanChange(sub);

    const amountUSD = this.round((invoice.amount_paid ?? 0) / 100);
    // Solvexo's own tax inside what the seller paid (0 when the invoice carries none): a snapshot taken from Stripe's
    // own invoice, so a later rate change never alters this record. Revenue reports subtract it.
    const { subtotalUSD: netUSD, taxAmountUSD, taxRatePercent } = invoiceTaxSnapshot(invoice, amountUSD);
    const taxInfo = taxAmountUSD > 0 ? await this.platformTax?.resolveForStore(sub.storeId).catch(() => null) : null;
    const line = invoice.lines?.data?.[0];
    const periodEnd = line?.period?.end ? new Date(line.period.end * 1000) : this.addPeriod(new Date(), sub.billingInterval as any);
    const providerChargeId = getInvoicePaymentIntentId(invoice);
    const card = await this.safeCard(providerChargeId);

    // The invoice now paid had a 'failed' placeholder in Billing History: replace it with the paid record.
    if (invoice.id) await this.invoiceModel.deleteOne({ stripeInvoiceId: invoice.id, status: 'failed' });

    // A generated invoiceNumber must be reserved BEFORE the transaction opens
    // (this counter update is its own atomic $inc, unrelated to the
    // sub/invoice consistency this transaction protects).
    const invoiceNumber = await this.generateInvoiceNumber();

    // Real multi-document risk this closes: without a transaction, a crash
    // between the invoice write and the sub write would leave a "paid"
    // invoice on record while the subscription still shows its OLD
    // status/period — exactly the drift this webhook exists to prevent.
    // Wrapping both together also makes a Stripe webhook retry safe: if the
    // transaction rolls back, the dedup check above (`invoiceModel.exists`)
    // correctly sees no invoice yet and the whole handler re-runs cleanly.
    const previousPlanId = sub.platformPlanId;
    if (pending && pendingPlan) {
      const previousPlanName = previousPlanId ? ((await this.planModel.findById(previousPlanId).select('name').lean()) as any)?.name ?? 'Unknown' : 'Trial';
      // Applied in memory first so the paid invoice below references the plan that was actually bought.
      sub.platformPlanId = String(pending.planId);
      sub.billingInterval = pending.interval;
      sub.amountUSD = this.round(pending.amountUSD);
      sub.planHistory = [...(sub.planHistory ?? []), {
        fromPlanId: previousPlanId, fromPlanName: previousPlanName,
        toPlanId: String(pending.planId), toPlanName: pendingPlan.name, proratedAmountUSD: amountUSD, changedAt: new Date(),
        amountUSD: this.round(pending.amountUSD), interval: pending.interval,
      }];
      sub.pendingPlanChange = null;
      sub.complimentary = null; // a real purchase replaces any admin-given plan
      sub.paymentProvider = 'stripe';
      sub.scheduledPlanChange = null;
    }
    sub.lastBillingError = null;

    await this.withTransaction(async (session) => {
      await this.invoiceModel.create([{
        // Non-null: only reachable for a sub with a real `providerSubscriptionId`
        // (matched above) — that only ever exists once a real plan is attached.
        storeId: sub.storeId, sellerId: sub.sellerId, platformPlanId: sub.platformPlanId!,
        invoiceNumber,
        type: invoice.billing_reason === 'subscription_create' ? 'initial' : 'recurring',
        amountUSD, subtotalUSD: netUSD, taxAmountUSD, taxRatePercent,
        taxLabel: taxAmountUSD > 0 ? (taxInfo?.rate?.label ?? 'Tax') : null,
        taxCountry: taxAmountUSD > 0 ? (taxInfo?.country ?? null) : null,
        status: 'paid', paidAt: new Date(), providerChargeId, stripeInvoiceId: invoice.id,
        hostedInvoiceUrl: invoice.hosted_invoice_url ?? null, invoicePdfUrl: invoice.invoice_pdf ?? null,
        paymentMethodType: 'card', cardBrand: card?.brand ?? null, cardLast4: card?.last4 ?? null,
        lineItems: this.lineItemsFromStripeInvoice(invoice),
      }], { session });

      sub.status = 'active';
      sub.currentPeriodStart = new Date();
      sub.currentPeriodEnd = periodEnd;
      sub.nextBillingDate = periodEnd;
      sub.totalPaidUSD = this.round(sub.totalPaidUSD + amountUSD);
      sub.failedPaymentAttempts = 0; sub.pastDueSince = null;
      await sub.save({ session });
    });
    await this.unlockStorefrontIfComingSoon(sub.storeId);
    await this.recordAttempt({
      storeId: sub.storeId, sellerId: sub.sellerId, attemptType: invoice.billing_reason === 'subscription_create' ? 'initial' : 'renewal',
      outcome: 'success', amountUSD, providerChargeId, source: 'stripe_invoice', cardBrand: card?.brand ?? null, cardLast4: card?.last4 ?? null,
    });

    const plan = await this.planModel.findById(sub.platformPlanId).lean();
    await this.syncFeaturedBadge(sub.storeId, plan);

    this.activityLogService.log({
      storeId: sub.storeId, category: 'platform_plans', action: pending ? 'plan_changed' : 'plan_renewed',
      description: pending
        ? `Plan "${pendingPlan.name}" activated — Stripe invoice ${invoice.id} paid, $ ${amountUSD.toFixed(2)}`
        : `Platform-plan Stripe invoice ${invoice.id} paid — $ ${amountUSD.toFixed(2)}`,
      actorRole: 'system', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
    });

    // Fire-and-forget payment-received email + in-app notification. Runs once per Stripe invoice: the dedup at the
    // top of this handler already returned for any repeat delivery, and the ad-hoc changePlan path never reaches here.
    void this.sendPaymentReceivedNotifications(sub, invoice, amountUSD, (plan as any)?.name ?? 'your plan');
  }

  private async sendPaymentReceivedNotifications(sub: any, invoice: any, amountUSD: number, planName: string): Promise<void> {
    try {
      const { sellerName, sellerEmail, billingRecipients, storeName } = await this.getSellerAndStoreNames(sub.sellerId, sub.storeId);
      if (sellerEmail) {
        await this.notifications.sendPaymentReceived(billingRecipients, {
          sellerName, storeName, planName, amountUSD, invoiceUrl: invoice.hosted_invoice_url ?? null,
        }).catch((err: any) => this.logger.warn(`Payment-received email failed for store ${sub.storeId}: ${err?.message}`));
      }
      this.notificationsService.notify({
        recipientId: sub.sellerId, recipientRole: 'seller', storeId: sub.storeId,
        type: NOTIFICATION_TYPES.PLATFORM_PLAN_PAYMENT_RECEIVED,
        title: 'Payment received',
        body: `We received your $ ${amountUSD.toFixed(2)} payment for ${storeName} (${planName}). Thank you!`,
        data: { subscriptionId: String(sub._id) },
      }).catch(() => {});
    } catch (err: any) {
      this.logger.warn(`Payment-received notifications failed for store ${sub.storeId}: ${err?.message}`);
    }
  }

  /**
   * Locks stores whose renewal has been unpaid ('past_due') for PAST_DUE_LOCK_DAYS.
   * Before this, past_due only locked after 8 DISTINCT failed invoices (~8 months
   * on monthly billing), so an unpaid store kept selling. The Stripe subscription
   * is left untouched, so a later successful retry / card update still unlocks it
   * (handleInvoicePaymentSucceeded -> active). Legacy free-eligible stores keep the
   * old downgrade-to-free path. The clock starts at `pastDueSince`, or the unpaid
   * period end for rows that became past_due before that field existed.
   */
  async lockOverduePastDue(now: Date = new Date()): Promise<{ locked: number }> {
    const rows = await this.subModel.find({ status: 'past_due', isDelete: false });
    const limitMs = PAST_DUE_LOCK_DAYS * 24 * 60 * 60 * 1000;
    let locked = 0;
    for (const sub of rows) {
      try {
        const since: Date | null = (sub as any).pastDueSince ?? (sub as any).currentPeriodEnd ?? null;
        if (!since || now.getTime() - new Date(since).getTime() < limitMs) continue;
        // Stripe is still going to retry this invoice (its real next attempt is kept in nextBillingDate by
        // applyDunningFailure): give it that chance, up to the hard limit.
        const overdueMs = now.getTime() - new Date(since).getTime();
        const stripeStillRetrying = (sub as any).paymentProvider === 'stripe' && !!(sub as any).nextBillingDate
          && new Date((sub as any).nextBillingDate).getTime() > now.getTime();
        if (stripeStillRetrying && overdueMs < PAST_DUE_HARD_LOCK_DAYS * 24 * 60 * 60 * 1000) continue;

        // Legacy (grandfathered) stores have a free plan to fall back to; everyone else is locked.
        // No active free plan configured (e.g. production has none): a legacy store cannot be downgraded, so it is locked
        // like any other overdue store instead of staying on a paid plan it never paid for.
        const freePlan = (sub as any).legacyFreeEligible ? await this.downgradeToFree(sub) : null;
        if ((sub as any).legacyFreeEligible && !freePlan) this.logger.warn(`lockOverduePastDue: no free plan exists — locking legacy store ${sub.storeId} instead of downgrading`);
        if (freePlan) {
          await sub.save();
          locked++;
          const { sellerName, sellerEmail, billingRecipients, storeName } = await this.getSellerAndStoreNames(sub.sellerId, sub.storeId);
          if (sellerEmail) {
            await this.notifications.sendDowngradedDueToFailedPayments(billingRecipients, {
              sellerName, storeName, planName: (freePlan as any).name, maxAttempts: MAX_RENEWAL_ATTEMPTS,
            }).catch(() => {});
          }
          this.activityLogService.log({
            storeId: sub.storeId, category: 'platform_plans', action: 'plan_downgraded_past_due',
            description: `Legacy store moved to the free plan: renewal unpaid for ${OVERDUE_LABEL}`,
            actorRole: 'system', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
          });
          continue;
        }

        await this.lockStore(sub);
        await sub.save();
        locked++;

        const { sellerName, sellerEmail, billingRecipients, storeName } = await this.getSellerAndStoreNames(sub.sellerId, sub.storeId);
        if (sellerEmail) {
          await this.notifications.sendStoreLocked(billingRecipients, { sellerName, storeName, reason: 'payment_failed' }).catch(() => {});
        }
        this.notificationsService.notify({
          recipientId: sub.sellerId, recipientRole: 'seller', storeId: sub.storeId,
          type: NOTIFICATION_TYPES.PLATFORM_PLAN_PAYMENT_FAILED,
          title: 'Store locked',
          body: `${storeName} was locked because the plan payment is ${OVERDUE_LABEL} overdue — update your payment method to unlock it. Your data is safe.`,
          data: { subscriptionId: String(sub._id) },
        }).catch(() => {});
        this.notificationsService.notifyAdmins({
          type: NOTIFICATION_TYPES.ADMIN_PLATFORM_BILLING_FAILED,
          title: 'Store locked — payment overdue',
          body: `${storeName} was locked: plan payment overdue for ${OVERDUE_LABEL}.`,
          data: { storeId: sub.storeId, link: '/admin/billing' },
        }).catch(() => {});
        this.activityLogService.log({
          storeId: sub.storeId, category: 'platform_plans', action: 'plan_locked_past_due',
          description: `Store locked (selling restricted): renewal unpaid for ${OVERDUE_LABEL}`,
          actorRole: 'system', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
        });
      } catch (err: any) {
        this.logger.error(`lockOverduePastDue: failed for store ${sub.storeId}: ${err?.message}`);
      }
    }
    return { locked };
  }

  /** Puts an unpaid renewal into Billing History as 'failed' (with Stripe's pay link) so the seller can see and pay it. Never throws; replaced by the paid record if Stripe's retry succeeds. */
  private async recordFailedInvoice(sub: any, invoice: any, amountUSD: number): Promise<void> {
    try {
      if (!invoice?.id || !sub.platformPlanId) return;
      if (await this.invoiceModel.exists({ stripeInvoiceId: invoice.id })) return;
      const { subtotalUSD, taxAmountUSD, taxRatePercent } = invoiceTaxSnapshot(invoice, amountUSD);
      await this.invoiceModel.create({
        storeId: sub.storeId, sellerId: sub.sellerId, platformPlanId: sub.platformPlanId,
        invoiceNumber: await this.generateInvoiceNumber(),
        type: invoice.billing_reason === 'subscription_create' ? 'initial' : 'recurring',
        amountUSD, subtotalUSD, taxAmountUSD, taxRatePercent,
        status: 'failed', paidAt: null, stripeInvoiceId: invoice.id,
        hostedInvoiceUrl: invoice.hosted_invoice_url ?? null, invoicePdfUrl: invoice.invoice_pdf ?? null,
        paymentMethodType: 'card',
      });
    } catch (err: any) {
      this.logger.warn(`recordFailedInvoice: could not record failed invoice ${invoice?.id}: ${err?.message}`);
    }
  }

  @OnEvent('stripe.invoice.payment_failed')
  async handleInvoicePaymentFailed(invoice: any): Promise<void> {
    const providerSubscriptionId: string | undefined = getInvoiceSubscriptionId(invoice);
    if (!providerSubscriptionId) return;
    const sub = await this.subModel.findOne({ providerSubscriptionId, isDelete: false });
    if (!sub) return; // not one of ours
    // Dedup — see `lastFailedStripeInvoiceId`'s schema comment. Stripe's own
    // Smart Retries re-fire this exact event for the same still-unpaid
    // invoice; only the FIRST failure notification for a given invoice
    // should count as one dunning attempt.
    if (invoice.id && sub.lastFailedStripeInvoiceId === invoice.id) return;
    if (invoice.id) sub.lastFailedStripeInvoiceId = invoice.id;
    const amountUSD = this.round((invoice.amount_due ?? 0) / 100);
    // Every failed charge is kept as its own record (when, how much, why) for the billing timeline.
    const failCard = await this.safeCard(getInvoicePaymentIntentId(invoice));
    await this.recordAttempt({
      storeId: sub.storeId, sellerId: sub.sellerId, attemptType: invoice.billing_reason === 'subscription_create' ? 'initial' : 'renewal',
      outcome: 'failed', amountUSD, failureReason: invoice.last_finalization_error?.message ?? 'The card was declined or could not be authenticated',
      failureCode: invoice.last_finalization_error?.code ?? null, providerChargeId: getInvoicePaymentIntentId(invoice),
      source: 'stripe_invoice', cardBrand: failCard?.brand ?? null, cardLast4: failCard?.last4 ?? null,
    });

    // A purchase that was never paid: the seller stays EXACTLY where they were (trialing / trial_ended / active on the
    // old plan / locked) — no plan was granted, so there is nothing to put into dunning or past_due.
    const pending = sub.pendingPlanChange && sub.pendingPlanChange.kind !== 'upgrade'
      && sub.pendingPlanChange.stripeSubscriptionId === providerSubscriptionId ? sub.pendingPlanChange : null;
    if (pending) {
      sub.lastBillingError = invoice.last_finalization_error?.message
        ?? 'Your card was declined or could not be authenticated — no plan was activated.';
      if (pending.kind === 'trial_conversion') {
        // The trial-end charge failed: the trial is over and no plan was bought → blocking "Select a plan" gate again.
        // Like Shopify, the Stripe subscription and the pending purchase are KEPT so Stripe's own retries can still
        // collect the payment (handleInvoicePaymentSucceeded then applies the plan and lifts the gate). A seller who picks
        // another plan meanwhile has this attempt cancelled by changePlan; when Stripe gives up, subscription.deleted clears it.
        if (sub.legacyFreeEligible) { await this.abandonPendingPurchase(sub); await this.downgradeToFree(sub); } else await this.markTrialEnded(sub);
      }
      // first_purchase: keep the pending purchase so the browser can retry the same PaymentIntent with another card;
      // it is cleaned up by incomplete_expired / the next attempt.
      await sub.save();
      this.logger.warn(`Pending plan purchase payment failed for store ${sub.storeId} (${pending.kind}) — prior state kept`);
      return;
    }
    // Stripe's REAL next retry (null once Stripe stops retrying) — the seller is told this date, not our own guess.
    const stripeRetryAt: Date | null = typeof invoice.next_payment_attempt === 'number' ? new Date(invoice.next_payment_attempt * 1000) : null;
    await this.applyDunningFailure(sub, amountUSD, stripeRetryAt);
    await sub.save();
    await this.recordFailedInvoice(sub, invoice, amountUSD);
  }

  /**
   * Real gap fixed: this event was already routed by the shared webhook
   * processor (`ROUTED_EVENT_TYPES`) but had NO listener in this module —
   * only the separate buyer-VIP-plan module listened for it, on its own
   * collection. That meant a Stripe-side subscription mutation not driven by
   * an invoice event (an admin manually pausing it in the Stripe Dashboard,
   * or Stripe itself flipping status to `unpaid`/`incomplete_expired`
   * outside the payment_failed path) never updated
   * `SellerPlatformSubscription.status` — local state could silently drift
   * from Stripe's real state. `trialing`/`unpaid`/`incomplete_expired` are
   * mapped differently than the buyer-VIP handler's own copy of this same
   * pattern: `trial_ended`/`locked` are LOCAL-only business states Stripe
   * has no concept of (reached via `expireTrials()`/dunning exhaustion, not
   * this event), so this never produces them.
   */
  @OnEvent('stripe.customer.subscription.updated')
  async handleSubscriptionUpdated(subscription: any): Promise<void> {
    const sub = await this.subModel.findOne({ providerSubscriptionId: subscription.id, isDelete: false });
    if (!sub) return; // not one of ours — belongs to the buyer-VIP-plan system instead

    const statusMap: Record<string, string> = {
      active: 'active', trialing: 'trialing', past_due: 'past_due',
      unpaid: 'past_due', canceled: 'canceled', incomplete_expired: 'canceled',
    };
    // A purchase started but never paid: Stripe's own status must not grant, downgrade or cancel anything here.
    const pendingHere = sub.pendingPlanChange && sub.pendingPlanChange.kind !== 'upgrade'
      && sub.pendingPlanChange.stripeSubscriptionId === subscription.id;
    if (pendingHere) {
      if (subscription.status === 'incomplete_expired') {
        // Abandoned checkout: forget the dead Stripe subscription (never 'canceled'), so a retry starts clean.
        sub.pendingPlanChange = null;
        sub.providerSubscriptionId = null;
        sub.paymentProvider = 'manual';
        sub.lastBillingError = sub.lastBillingError ?? 'The payment was not completed in time — no plan was activated.';
        await sub.save();
      }
      return;
    }
    const mapped = statusMap[subscription.status];
    if (mapped && mapped !== sub.status) {
      // Never un-lock through this event: 'locked' is a local state that only a successful payment clears.
      if (sub.status === 'locked' && mapped === 'past_due') return;
      sub.status = mapped;
      if (mapped === 'past_due' && !sub.pastDueSince) sub.pastDueSince = new Date(); // starts the lock countdown (lockOverduePastDue)
      if (mapped === 'active') sub.pastDueSince = null;
      await sub.save();
      // Stripe gave up retrying (unpaid): the payment_failed event may never have told the seller.
      if (subscription.status === 'unpaid') {
        const { storeName } = await this.getSellerAndStoreNames(sub.sellerId, sub.storeId);
        this.notificationsService.notify({
          recipientId: sub.sellerId, recipientRole: 'seller', storeId: sub.storeId,
          type: NOTIFICATION_TYPES.PLATFORM_PLAN_PAYMENT_FAILED,
          title: 'Plan payment still unpaid',
          body: `${storeName}'s plan payment is unpaid and automatic retries have stopped — update your payment method now to keep selling.`,
          data: { subscriptionId: String(sub._id) },
        }).catch(() => {});
      }
    }
  }

  @OnEvent('stripe.customer.subscription.deleted')
  async handleSubscriptionDeleted(subscription: any): Promise<void> {
    // Scoped to the exact deleted Stripe subscription id — if the seller
    // already resubscribed (a replacement subscription B), the local
    // record's providerSubscriptionId already points at B, so a
    // late-arriving `deleted` event for the OLD subscription A finds no
    // match here and safely no-ops. This is what prevents a superseded
    // webhook from overriding a valid newer subscription.
    const sub = await this.subModel.findOne({ providerSubscriptionId: subscription.id, isDelete: false });
    if (!sub) return;
    // An unpaid purchase attempt that Stripe deleted: just forget it — the seller's prior state is untouched.
    if (sub.pendingPlanChange && sub.pendingPlanChange.kind !== 'upgrade' && sub.pendingPlanChange.stripeSubscriptionId === subscription.id) {
      sub.pendingPlanChange = null;
      sub.providerSubscriptionId = null;
      sub.paymentProvider = 'manual';
      await sub.save();
      return;
    }
    // Covers both a scheduled cancelSubscription() reaching its period end
    // on Stripe's side and any other way a Stripe subscription permanently
    // ends. Legacy grandfathered stores land on the free plan exactly as
    // before; every other store has no permanent free fallback and gets
    // locked instead (see legacyFreeEligible's schema comment).
    if (sub.legacyFreeEligible) {
      await this.downgradeToFree(sub);
    } else {
      await this.lockStore(sub);
      const { sellerName, sellerEmail, billingRecipients, storeName } = await this.getSellerAndStoreNames(sub.sellerId, sub.storeId);
      if (sellerEmail) {
        await this.notifications.sendStoreLocked(billingRecipients, { sellerName, storeName, reason: 'subscription_ended' }).catch(() => {});
      }
      this.activityLogService.log({
        storeId: sub.storeId, category: 'platform_plans', action: 'plan_locked_subscription_deleted',
        description: 'Stripe subscription ended with no replacement — store locked (selling restricted)',
        actorRole: 'system', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
      });
    }
    sub.providerSubscriptionId = null;
    await sub.save();
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Seller Overview — cross-store view
  // ═══════════════════════════════════════════════════════════════════════

  async getSellerOverview(sellerId: string) {
    if (!isValidObjectId(sellerId)) throw new BadRequestException('A valid sellerId is required');
    const stores = await this.storeModel.find({ sellerId, isDelete: false }).select('name slug logo status').lean();
    const storeIds = stores.map((s: any) => s._id.toString());

    const [subs, plans] = await Promise.all([
      this.subModel.find({ storeId: { $in: storeIds }, isDelete: false }).lean(),
      this.planModel.find({ isDelete: false }).lean(),
    ]);
    const subByStore = Object.fromEntries(subs.map((s: any) => [s.storeId, s]));
    const planMap = Object.fromEntries(plans.map((p: any) => [p._id.toString(), p]));

    const rows = stores.map((store: any) => {
      const sub = subByStore[store._id.toString()];
      const plan = sub ? planMap[sub.platformPlanId] : null;
      return {
        storeId: store._id, storeName: store.name, storeSlug: store.slug, storeStatus: store.status,
        platformPlan: plan ? { id: plan._id, name: plan.name, isFree: plan.isFree } : null,
        subscriptionStatus: sub?.status ?? 'none', nextBillingDate: sub?.nextBillingDate ?? null,
        totalPaidUSD: sub?.totalPaidUSD ?? 0,
        billingSyncError: sub?.billingSyncError ?? null,
        isComplimentary: !!sub?.complimentary,
      };
    });

    return {
      success: true,
      data: {
        storeCount: stores.length,
        totalPlatformSpendUSD: this.round(rows.reduce((s, r) => s + r.totalPaidUSD, 0)),
        stores: rows,
      },
    };
  }

  // ── Bank transfer (Pakistan): see src/plan-bank-transfer ──────────────────
  // These three are the only ways that flow changes a subscription, so it shares the card path's invoice numbering,
  // storefront unlock, badge sync and receipt email instead of copying them.

  /** What a provisional grant changes, kept on the payment so a rejected receipt can put it back exactly. */
  async bankTransferSnapshot(storeId: string) {
    const sub: any = await this.subModel.findOne({ storeId, isDelete: false }).lean();
    if (!sub) return null;
    const keys = ['status', 'platformPlanId', 'billingInterval', 'amountUSD', 'paymentProvider', 'currentPeriodStart', 'currentPeriodEnd', 'nextBillingDate', 'pastDueSince', 'gracePeriodEndsAt', 'lockedAt', 'trialEndsAt'];
    return Object.fromEntries(keys.map((k) => [k, sub[k] ?? null]));
  }

  /**
   * Opens the plan at once on a receipt that passed the checks, until `until` (or later when the store is already paid
   * up further), while finance confirms. Refused for a store on an active card subscription.
   */
  async grantBankTransferProvisional(storeId: string, planId: string, amountUSD: number, until: Date) {
    const sub = await this.subModel.findOne({ storeId, isDelete: false });
    if (!sub) throw new NotFoundException('Subscription not found');
    const plan: any = await this.planModel.findById(planId).lean();
    if (!plan) throw new NotFoundException('Plan not found');
    const paidUpTo = sub.status === 'active' && sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd) : null;
    const end = paidUpTo && paidUpTo > until ? paidUpTo : until;
    if (String(sub.platformPlanId ?? '') !== String(planId)) {
      const fromName = sub.platformPlanId ? ((await this.planModel.findById(sub.platformPlanId).select('name').lean()) as any)?.name ?? 'Unknown' : 'Trial';
      sub.planHistory = [...(sub.planHistory ?? []), { fromPlanId: sub.platformPlanId ?? null, fromPlanName: fromName, toPlanId: String(planId), toPlanName: plan.name, proratedAmountUSD: 0, changedAt: new Date(), amountUSD: this.round(amountUSD), interval: 'monthly' } as any];
    }
    sub.platformPlanId = String(planId);
    sub.billingInterval = 'monthly' as any;
    sub.amountUSD = this.round(amountUSD);
    sub.paymentProvider = 'bank_transfer';
    sub.status = 'active';
    if (!paidUpTo) sub.currentPeriodStart = new Date();
    sub.currentPeriodEnd = end;
    sub.nextBillingDate = end;
    sub.pastDueSince = null; (sub as any).gracePeriodEndsAt = null; (sub as any).lockedAt = null;
    sub.pendingPlanChange = null; sub.scheduledPlanChange = null; sub.complimentary = null; sub.lastBillingError = null;
    await sub.save();
    await this.unlockStorefrontIfComingSoon(storeId);
    await this.syncFeaturedBadge(storeId, plan);
    this.activityLogService.log({
      storeId, category: 'platform_plans', action: 'plan_bank_transfer_provisional',
      description: `Plan "${plan.name}" opened on a bank-transfer receipt until ${await this.day(storeId, end)}, pending finance confirmation`,
      actorRole: 'system', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
    });
  }

  /** A rejected receipt: the subscription goes back to exactly what it was before the provisional grant. */
  async revertBankTransferProvisional(storeId: string, snapshot: Record<string, unknown> | null, reason: string) {
    const sub = await this.subModel.findOne({ storeId, isDelete: false });
    if (!sub || !snapshot) return;
    for (const [k, v] of Object.entries(snapshot)) (sub as any)[k] = v;
    sub.lastBillingError = `Bank transfer rejected: ${reason}`.slice(0, 300);
    await sub.save();
    const plan = sub.platformPlanId ? await this.planModel.findById(sub.platformPlanId).lean() : null;
    await this.syncFeaturedBadge(storeId, plan);
    this.activityLogService.log({
      storeId, category: 'platform_plans', action: 'plan_bank_transfer_rejected',
      description: `Bank-transfer payment rejected (${reason}); plan returned to its earlier state`,
      actorRole: 'system', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
    });
  }

  /**
   * Finance confirmed the transfer: a paid invoice (booked to the bank account by the company books, as
   * paymentMethodType 'bank_transfer') and a month of plan from `periodStart`.
   */
  async applyBankTransferPayment(storeId: string, p: { planId: string; amountUSD: number; amountPKR: number; reference: string; transactionId: string; periodStart: Date; paidAt: Date; intro?: { month: number; of: number; fullUSD: number } | null }) {
    const sub = await this.subModel.findOne({ storeId, isDelete: false });
    if (!sub) throw new NotFoundException('Subscription not found');
    const plan: any = await this.planModel.findById(p.planId).lean();
    if (!plan) throw new NotFoundException('Plan not found');
    const periodEnd = this.addPeriod(p.periodStart, 'monthly');
    const amountUSD = this.round(p.amountUSD);
    const invoiceNumber = await this.generateInvoiceNumber();
    let invoice: any = null;
    await this.withTransaction(async (session) => {
      [invoice] = await this.invoiceModel.create([{
        storeId: sub.storeId, sellerId: sub.sellerId, platformPlanId: String(p.planId), invoiceNumber,
        type: sub.totalPaidUSD > 0 ? 'recurring' : 'initial',
        amountUSD, subtotalUSD: amountUSD, taxAmountUSD: 0, taxRatePercent: 0,
        status: 'paid', paidAt: p.paidAt, providerChargeId: `bank:${p.transactionId}`,
        paymentMethodType: 'bank_transfer',
        lineItems: this.bankTransferLines(plan.name, p, amountUSD),
      }], { session });
      sub.platformPlanId = String(p.planId);
      sub.billingInterval = 'monthly' as any;
      sub.amountUSD = amountUSD;
      sub.paymentProvider = 'bank_transfer';
      sub.status = 'active';
      sub.currentPeriodStart = p.periodStart;
      sub.currentPeriodEnd = periodEnd;
      sub.nextBillingDate = periodEnd;
      sub.totalPaidUSD = this.round((sub.totalPaidUSD ?? 0) + amountUSD);
      sub.failedPaymentAttempts = 0; sub.pastDueSince = null; (sub as any).gracePeriodEndsAt = null; (sub as any).lockedAt = null;
      sub.lastBillingError = null;
      await sub.save({ session });
    });
    await this.unlockStorefrontIfComingSoon(storeId);
    await this.syncFeaturedBadge(storeId, plan);
    this.activityLogService.log({
      storeId, category: 'platform_plans', action: 'plan_bank_transfer_paid',
      description: `Bank transfer ${p.reference} confirmed: PKR ${p.amountPKR} for "${plan.name}", paid up to ${await this.day(sub.storeId, periodEnd)}`,
      actorRole: 'system', targetId: sub._id.toString(), targetType: 'seller_platform_subscription',
    });
    void this.sendPaymentReceivedNotifications(sub, invoice ?? {}, amountUSD, plan.name);
    return { invoice, periodEnd };
  }

  /** The invoice lines: the plan, and at the intro price the full price less the intro discount (as on a card invoice). */
  private bankTransferLines(planName: string, p: { amountPKR: number; reference: string; intro?: { month: number; of: number; fullUSD: number } | null }, amountUSD: number) {
    const label = `${planName} (monthly) \u00b7 bank transfer PKR ${p.amountPKR.toLocaleString('en-PK')} \u00b7 ${p.reference}`;
    const fullUSD = this.round(Number(p.intro?.fullUSD ?? 0));
    if (!p.intro || !(fullUSD > amountUSD)) return [{ kind: 'plan' as const, label, amountUSD }];
    return [
      { kind: 'plan' as const, label, amountUSD: fullUSD },
      { kind: 'discount' as const, label: `Intro offer (month ${p.intro.month} of ${p.intro.of})`, amountUSD: -this.round(fullUSD - amountUSD) },
    ];
  }
}
