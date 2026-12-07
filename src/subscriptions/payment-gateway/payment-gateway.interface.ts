/* eslint-disable prettier/prettier */

export interface ChargeResult {
  success: boolean;
  providerChargeId: string;
  failureReason?: string;
  /** Provider decline code (e.g. Stripe's `card_declined`, `insufficient_funds`) — null/absent for the manual provider. */
  failureCode?: string;
  /** e.g. 'card', 'manual' — used for revenue-by-payment-method reporting. */
  paymentMethodType?: string;
  /** True when the charge needs additional customer action (3DS/SCA) before it can resolve — caller must NOT treat this as a final failure. */
  requiresAction?: boolean;
  /** PaymentIntent client_secret for the frontend to complete a `requiresAction` charge. */
  clientSecret?: string;
  currency?: string;
}

export interface CreateProviderSubResult {
  providerSubscriptionId: string;
  /** Present when the first invoice's payment needs frontend confirmation (Stripe `default_incomplete` flow). */
  clientSecret?: string;
  /** Provider-side subscription status snapshot at creation time (e.g. 'active', 'incomplete'). */
  status?: string;
}

export interface CreateCustomerResult {
  providerCustomerId: string;
}

export interface SetupIntentResult {
  clientSecret: string;
  setupIntentId: string;
}

export interface BillingPortalResult {
  url: string;
}

export interface CheckoutSessionResult {
  url: string;
  sessionId: string;
}

export interface RefundResult {
  success: boolean;
  providerRefundId?: string;
  failureReason?: string;
}

export interface ChargeContext {
  /** Provider customer id (e.g. Stripe `cus_...`) — required for any real off-session charge. */
  providerCustomerId?: string | null;
  /** Provider price id (e.g. Stripe `price_...`) — required to create a provider-native subscription. */
  providerPriceId?: string | null;
  /** Client-supplied idempotency key, forwarded to the provider so a network-retried request can never double-charge/double-create. */
  idempotencyKey?: string;
  /** Free-form metadata attached to the provider-side object for support/reconciliation. */
  metadata?: Record<string, string>;
  /** Seller's own connected account: the charge is a destination charge paid straight to it (the platform never holds the funds). */
  connectAccountId?: string | null;
  /** Fixed platform fee in cents for a ONE-TIME destination charge (used with `connectAccountId` by chargeOneTime). */
  applicationFeeAmountCents?: number;
  /** Only meaningful for `createProviderSubscription` — a Stripe-native `trial_end` (Unix seconds). When set, the provider must NOT charge anything until this timestamp; the manual provider ignores it (it has no real trial concept). */
  trialEndUnixSeconds?: number;
  /** Only meaningful for `createProviderSubscription` — a provider-native discount (e.g. Stripe Coupon id) applied on top of the price, for a plan's intro offer (see `getOrCreateCoupon`). */
  couponId?: string;
  /** Only meaningful for `createProviderSubscription` — a provider-native exclusive tax rate id (Stripe TaxRate) added on top of the price. */
  taxRateId?: string;
}

/**
 * IPaymentGateway — implement this interface for any payment provider.
 *
 * Current providers:
 *  - ManualPaymentProvider — simulation, always succeeds, moves no real money.
 *  - StripePaymentProvider — production Stripe integration (Customers, Prices,
 *    Subscriptions, PaymentIntents, SetupIntents, Checkout, Billing Portal).
 *
 * Selected via PAYMENT_PROVIDER env var — no call-site changes required to swap.
 */
export interface IPaymentGateway {
  chargeSubscription(
    subscriptionId: string,
    amountUSD: number,
    context?: ChargeContext,
  ): Promise<ChargeResult>;

  /**
   * A single, non-recurring off-session charge — no subscription/price object
   * involved. Used by the Bookings module (appointment payments, package
   * purchases) and any future one-off-charge flow.
   */
  chargeOneTime(
    referenceId: string,
    amountUSD: number,
    context?: ChargeContext,
  ): Promise<ChargeResult>;

  createProviderSubscription(
    subscriptionId: string,
    planName: string,
    amountUSD: number,
    interval: string,
    context?: ChargeContext,
  ): Promise<CreateProviderSubResult>;

  cancelProviderSubscription(providerSubscriptionId: string): Promise<void>;

  /** Marks the provider subscription to stop at the end of the current paid period (Stripe: `cancel_at_period_end: true`) instead of ending access immediately. */
  scheduleProviderCancellation(providerSubscriptionId: string): Promise<void>;

  /** Undoes a still-pending `scheduleProviderCancellation` — the subscription keeps renewing normally. */
  unscheduleProviderCancellation(providerSubscriptionId: string): Promise<void>;

  /** Idempotent from the caller's perspective as long as the caller passes a stable idempotencyKey. */
  getOrCreateCustomer(customerId: string, email: string, name: string, replacingStaleProviderCustomerId?: string): Promise<CreateCustomerResult>;

  /** False when the provider has no (or a deleted) customer with this id — e.g. an id created under test keys that a live key has never seen. Other errors (network, auth) still throw. */
  customerExists(providerCustomerId: string): Promise<boolean>;

  /** For collecting/updating a card without an immediate charge (buyer's "add payment method" flow). */
  createSetupIntent(providerCustomerId: string): Promise<SetupIntentResult>;

  /** Stripe-hosted self-service portal — buyer manages payment methods / views invoices without any custom UI. */
  createBillingPortalSession(providerCustomerId: string, returnUrl: string): Promise<BillingPortalResult>;

  /** Hosted Checkout — simplest, most PCI-safe path for a new subscription; SCA/3DS handled entirely by Stripe. */
  createCheckoutSession(params: {
    providerCustomerId: string;
    providerPriceId: string;
    successUrl: string;
    cancelUrl: string;
    metadata?: Record<string, string>;
  }): Promise<CheckoutSessionResult>;

  /** `reverseTransfer`: the charge was a destination charge to a seller's connected account, so the refund must pull the money back from it. */
  refund(providerChargeId: string, amountUSD: number, reason?: string, opts?: { reverseTransfer?: boolean }): Promise<RefundResult>;

  /** Swaps the price on an already-running provider subscription (upgrade/downgrade), with provider-native proration.
   *  `resetBillingCycleAnchor` (default false, existing behavior unchanged): pass true only when the CALLER has already
   *  reset its own local `currentPeriodStart/End` to start fresh from now (see platform-plans' changePlan) — otherwise
   *  the provider keeps invoicing on its old anchor date while the local period says something else, which either
   *  double-bills (an upgrade already manually top-up-charged locally, then invoiced again by the provider at the old
   *  date for the full new price) or fires the provider's next invoice earlier/later than the local record expects. */
  updateProviderSubscriptionPrice(
    providerSubscriptionId: string,
    newProviderPriceId: string,
    prorationBehavior: 'create_prorations' | 'none' | 'always_invoice',
    resetBillingCycleAnchor?: boolean,
  ): Promise<{ latestInvoiceId?: string }>;

  /** Ensures a catalog Product+Price exists for this plan/interval, creating it if the cached id is missing/stale. */
  getOrCreatePrice(params: {
    planId: string; planName: string; storeId: string;
    amountUSD: number; interval: 'monthly' | 'yearly';
    existingProductId?: string | null; existingPriceId?: string | null;
  }): Promise<{ providerProductId: string; providerPriceId: string }>;

  /**
   * Ensures a repeating discount exists for a plan's intro offer (e.g.
   * "$1/mo for 3 months, then $39/mo"), creating it if the cached id is
   * missing/stale. Deliberately a discount ON TOP of the plan's real full
   * Price — never a second Price object or a Subscription Schedule — so a
   * subscription created with this coupon is a completely ordinary
   * Subscription as far as every existing webhook/invoice/proration code
   * path is concerned; Stripe itself reverts to the full price automatically
   * once `durationCycles` months have billed.
   */
  getOrCreateCoupon(params: {
    planId: string; fullPriceUSD: number; introPriceUSD: number; durationCycles: number;
    existingCouponId?: string | null;
  }): Promise<{ providerCouponId: string }>;
}
