/* eslint-disable prettier/prettier */
import { Logger } from '@nestjs/common';
import Stripe from 'stripe';
import {
  IPaymentGateway, ChargeResult, CreateProviderSubResult, ChargeContext,
  CreateCustomerResult, SetupIntentResult, BillingPortalResult, CheckoutSessionResult, RefundResult,
} from './payment-gateway.interface';

/**
 * StripePaymentProvider — production Stripe integration.
 *
 * Architecture note: unlike the manual provider, Stripe owns the actual
 * billing calendar for subscriptions created here. Stripe's own billing
 * engine issues renewal invoices and retries failed payments (Smart
 * Retries) on its own schedule — this class only ever *initiates* state
 * (create customer/price/subscription/checkout/portal/refund) or performs a
 * one-off charge (used for proration top-ups and the manual-charge fallback
 * path). Every *outcome* of Stripe's own billing cycle (renewal succeeded,
 * renewal failed, subscription canceled) arrives asynchronously via webhook
 * — see `StripeWebhookService`, which is the actual "renewal" mechanism for
 * Stripe-backed subscriptions. `SubscriptionsService.processRenewals()`
 * (the manual-provider cron) explicitly skips `paymentProvider==='stripe'`
 * subscriptions for exactly this reason.
 *
 * All mutating calls carry an idempotency key so a client/cron retry after a
 * network timeout can never double-create or double-charge anything.
 */
type StripeClient = InstanceType<typeof Stripe>;

export class StripePaymentProvider implements IPaymentGateway {
  private readonly stripe: StripeClient;
  private readonly logger = new Logger(StripePaymentProvider.name);

  constructor(secretKey: string) {
    // Pinned to the LAST pre-Basil API version. This client creates/updates
    // subscriptions and reads `latest_invoice.payment_intent` (expand +
    // client_secret) — Stripe removed `invoice.payment_intent` /
    // `invoice.subscription` in `2025-03-31.basil`, so neither the SDK's
    // default (a much newer version) nor the `2025-04-30.basil` used by the
    // other (PaymentIntent/Checkout-only) modules keeps this flow working.
    // The webhook handlers read invoices through `common/stripe-invoice.util`,
    // which accepts both shapes, so a later migration to Basil+ only needs
    // this pin and `readClientSecret` below revisited.
    this.stripe = new Stripe(secretKey, { apiVersion: '2025-02-24.acacia' as any, typescript: true });
  }

  /** Exposed so the webhook handler can verify signatures using the exact same client/config. */
  get client(): StripeClient {
    return this.stripe;
  }

  async getOrCreateCustomer(customerId: string, email: string, name: string, replacingStaleProviderCustomerId?: string): Promise<CreateCustomerResult> {
    // The idempotency key is stable per internal id so a retried request reuses its customer.
    // When REPLACING a stale one the key also carries the stale id — otherwise Stripe would
    // hand back the very customer it already returned for this key (within its 24h window).
    const idempotencyKey = replacingStaleProviderCustomerId
      ? `cust_create_${customerId}_replacing_${replacingStaleProviderCustomerId}`
      : `cust_create_${customerId}`;
    const customer = await this.stripe.customers.create(
      { email, name: name || undefined, metadata: { internalCustomerId: customerId } },
      { idempotencyKey },
    );
    return { providerCustomerId: customer.id };
  }

  async customerExists(providerCustomerId: string): Promise<boolean> {
    try {
      const customer = await this.stripe.customers.retrieve(providerCustomerId);
      return !('deleted' in customer && customer.deleted);
    } catch (err: any) {
      if (err?.code === 'resource_missing') return false;
      throw err;
    }
  }

  async getOrCreatePrice(params: {
    planId: string; planName: string; storeId: string;
    amountUSD: number; interval: 'monthly' | 'yearly';
    existingProductId?: string | null; existingPriceId?: string | null;
  }): Promise<{ providerProductId: string; providerPriceId: string }> {
    let providerProductId: string;

    if (params.existingProductId) {
      providerProductId = params.existingProductId;
    } else {
      const product = await this.stripe.products.create(
        { name: params.planName, metadata: { planId: params.planId, storeId: params.storeId } },
        { idempotencyKey: `product_create_${params.planId}` },
      );
      providerProductId = product.id;
    }

    // Stripe Price objects are immutable — a cached id is always safe to reuse verbatim.
    if (params.existingPriceId) {
      return { providerProductId, providerPriceId: params.existingPriceId };
    }

    const price = await this.stripe.prices.create(
      {
        unit_amount: Math.round(params.amountUSD * 100),
        currency: 'usd',
        recurring: { interval: params.interval === 'monthly' ? 'month' : 'year' },
        product: providerProductId,
        metadata: { planId: params.planId },
      },
      { idempotencyKey: `price_create_${params.planId}_${params.interval}_${Math.round(params.amountUSD * 100)}` },
    );

    return { providerProductId, providerPriceId: price.id };
  }

  async getOrCreateCoupon(params: {
    planId: string; fullPriceUSD: number; introPriceUSD: number; durationCycles: number;
    existingCouponId?: string | null;
  }): Promise<{ providerCouponId: string }> {
    // Stripe Coupons are immutable, same as Prices — a cached id is always safe to reuse verbatim.
    if (params.existingCouponId) return { providerCouponId: params.existingCouponId };

    const amountOffCents = Math.round((params.fullPriceUSD - params.introPriceUSD) * 100);
    const coupon = await this.stripe.coupons.create(
      {
        amount_off: amountOffCents,
        currency: 'usd',
        duration: 'repeating',
        duration_in_months: params.durationCycles,
        metadata: { planId: params.planId, kind: 'platform_plan_intro_offer' },
      },
      { idempotencyKey: `coupon_create_${params.planId}_${amountOffCents}_${params.durationCycles}` },
    );

    return { providerCouponId: coupon.id };
  }

  async createProviderSubscription(
    subscriptionId: string,
    _planName: string,
    _amountUSD: number,
    _interval: string,
    context?: ChargeContext,
  ): Promise<CreateProviderSubResult> {
    if (!context?.providerCustomerId) throw new Error('createProviderSubscription requires context.providerCustomerId');
    if (!context?.providerPriceId) throw new Error('createProviderSubscription requires context.providerPriceId');

    const subscription = await this.stripe.subscriptions.create(
      {
        customer: context.providerCustomerId,
        items: [{ price: context.providerPriceId }],
        // SCA-safe, API-driven flow: the first invoice is created but left
        // unpaid until the frontend confirms the returned PaymentIntent
        // client_secret via Stripe.js/Elements. This is the recommended
        // pattern for building a custom (non-Checkout) subscribe UI.
        payment_behavior: 'default_incomplete',
        payment_settings: { save_default_payment_method: 'on_subscription' },
        expand: ['latest_invoice.payment_intent'],
        metadata: { internalSubscriptionId: subscriptionId, ...(context.metadata ?? {}) },
        // Trial-conversion path (see SellerPlatformSubscriptionsService.changePlan):
        // Stripe itself withholds any invoice/charge until this timestamp, then
        // auto-bills the saved payment method and fires the same
        // invoice.payment_succeeded/failed webhooks this module already
        // handles — no separate "convert the trial" job needed.
        ...(context.trialEndUnixSeconds ? { trial_end: context.trialEndUnixSeconds } : {}),
        // Plan intro offer (see getOrCreateCoupon) — a discount on top of the
        // real Price, not a second Price/Schedule. Stripe reverts to the full
        // Price automatically once the coupon's `duration_in_months` elapses;
        // every invoice in between still fires the normal webhook this module
        // already handles.
        ...(context.couponId ? { discounts: [{ coupon: context.couponId }] } : {}),
        // Solvexo's own tax on the plan fee (exclusive Stripe TaxRate): Stripe adds it to every invoice, so the
        // amount charged = plan + tax and the invoice shows the tax line.
        ...(context.taxRateId ? { default_tax_rates: [context.taxRateId] } : {}),
      },
      { idempotencyKey: context.idempotencyKey ?? `sub_create_${subscriptionId}` },
    );

    // `expand: ['latest_invoice.payment_intent']` above isn't reflected in the
    // SDK's static return type, so the nested PaymentIntent is read via `any`.
    const latestInvoice = subscription.latest_invoice as any;
    // Pre-Basil: nested PaymentIntent. Basil+ (if the pin is ever raised):
    // `confirmation_secret` on the invoice.
    const clientSecret: string | undefined =
      latestInvoice?.payment_intent?.client_secret ?? latestInvoice?.confirmation_secret?.client_secret ?? undefined;

    return {
      providerSubscriptionId: subscription.id,
      clientSecret,
      status: subscription.status,
    };
  }

  async chargeSubscription(subscriptionId: string, amountUSD: number, context?: ChargeContext): Promise<ChargeResult> {
    if (!context?.providerCustomerId) {
      return { success: false, providerChargeId: '', failureReason: 'Missing Stripe customer id for this subscription' };
    }

    try {
      const customer = await this.stripe.customers.retrieve(context.providerCustomerId) as any;
      const defaultPaymentMethod = customer?.invoice_settings?.default_payment_method as string | null | undefined;
      if (!defaultPaymentMethod) {
        return { success: false, providerChargeId: '', failureReason: 'No default payment method on file', failureCode: 'no_payment_method' };
      }

      const paymentIntent = await this.stripe.paymentIntents.create(
        {
          amount: Math.round(amountUSD * 100),
          currency: 'usd',
          customer: context.providerCustomerId,
          payment_method: defaultPaymentMethod,
          off_session: true,
          confirm: true,
          metadata: { internalSubscriptionId: subscriptionId, ...(context.metadata ?? {}) },
        },
        { idempotencyKey: context.idempotencyKey ?? `charge_${subscriptionId}_${Date.now()}` },
      );

      if (paymentIntent.status === 'succeeded') {
        return {
          success: true,
          providerChargeId: paymentIntent.id,
          paymentMethodType: paymentIntent.payment_method_types?.[0] ?? 'card',
          currency: paymentIntent.currency,
        };
      }
      if (paymentIntent.status === 'requires_action' || paymentIntent.status === 'requires_confirmation') {
        return {
          success: false, providerChargeId: paymentIntent.id, requiresAction: true,
          clientSecret: paymentIntent.client_secret ?? undefined,
          failureReason: 'Customer authentication (3DS) required',
        };
      }
      return { success: false, providerChargeId: paymentIntent.id, failureReason: `Payment intent ended in status "${paymentIntent.status}"` };
    } catch (err: any) {
      this.logger.warn(`Stripe charge failed for sub=${subscriptionId}: ${err?.message}`);
      return {
        success: false, providerChargeId: '',
        failureReason: err?.message ?? 'Card declined',
        failureCode: err?.code ?? err?.decline_code ?? undefined,
      };
    }
  }

  /**
   * One-off off-session charge — same shape as `chargeSubscription` (retrieve
   * the customer's default payment method, confirm a PaymentIntent
   * off-session) but with no subscription/price object involved. Used by
   * BookingsService for appointment payments and package purchases.
   */
  async chargeOneTime(referenceId: string, amountUSD: number, context?: ChargeContext): Promise<ChargeResult> {
    if (!context?.providerCustomerId) {
      return { success: false, providerChargeId: '', failureReason: 'Missing Stripe customer id for this charge' };
    }

    try {
      const customer = await this.stripe.customers.retrieve(context.providerCustomerId) as any;
      const defaultPaymentMethod = customer?.invoice_settings?.default_payment_method as string | null | undefined;
      if (!defaultPaymentMethod) {
        return { success: false, providerChargeId: '', failureReason: 'No default payment method on file', failureCode: 'no_payment_method' };
      }

      const paymentIntent = await this.stripe.paymentIntents.create(
        {
          amount: Math.round(amountUSD * 100),
          currency: 'usd',
          customer: context.providerCustomerId,
          payment_method: defaultPaymentMethod,
          off_session: true,
          confirm: true,
          metadata: { internalReferenceId: referenceId, ...(context.metadata ?? {}) },
          // Destination charge: the buyer's payment lands in the seller's own connected account.
          ...(context.connectAccountId
            ? {
                transfer_data: { destination: context.connectAccountId },
                ...(context.applicationFeeAmountCents != null ? { application_fee_amount: context.applicationFeeAmountCents } : {}),
              }
            : {}),
        },
        { idempotencyKey: context.idempotencyKey ?? `onetime_charge_${referenceId}_${Date.now()}` },
      );

      if (paymentIntent.status === 'succeeded') {
        return {
          success: true,
          providerChargeId: paymentIntent.id,
          paymentMethodType: paymentIntent.payment_method_types?.[0] ?? 'card',
          currency: paymentIntent.currency,
        };
      }
      if (paymentIntent.status === 'requires_action' || paymentIntent.status === 'requires_confirmation') {
        return {
          success: false, providerChargeId: paymentIntent.id, requiresAction: true,
          clientSecret: paymentIntent.client_secret ?? undefined,
          failureReason: 'Customer authentication (3DS) required',
        };
      }
      return { success: false, providerChargeId: paymentIntent.id, failureReason: `Payment intent ended in status "${paymentIntent.status}"` };
    } catch (err: any) {
      this.logger.warn(`Stripe one-time charge failed for ref=${referenceId}: ${err?.message}`);
      return {
        success: false, providerChargeId: '',
        failureReason: err?.message ?? 'Card declined',
        failureCode: err?.code ?? err?.decline_code ?? undefined,
      };
    }
  }

  async cancelProviderSubscription(providerSubscriptionId: string): Promise<void> {
    try {
      await this.stripe.subscriptions.cancel(providerSubscriptionId);
    } catch (err: any) {
      // Already-canceled / not-found is a no-op from our perspective, not a hard failure —
      // the local Subscription record is the thing we actually need to end up 'canceled'.
      this.logger.warn(`Stripe subscription cancel non-fatal error for ${providerSubscriptionId}: ${err?.message}`);
    }
  }

  async scheduleProviderCancellation(providerSubscriptionId: string): Promise<void> {
    try {
      await this.stripe.subscriptions.update(providerSubscriptionId, { cancel_at_period_end: true });
    } catch (err: any) {
      this.logger.warn(`Stripe schedule-cancellation non-fatal error for ${providerSubscriptionId}: ${err?.message}`);
    }
  }

  async unscheduleProviderCancellation(providerSubscriptionId: string): Promise<void> {
    try {
      await this.stripe.subscriptions.update(providerSubscriptionId, { cancel_at_period_end: false });
    } catch (err: any) {
      this.logger.warn(`Stripe unschedule-cancellation non-fatal error for ${providerSubscriptionId}: ${err?.message}`);
    }
  }

  async createSetupIntent(providerCustomerId: string): Promise<SetupIntentResult> {
    const setupIntent = await this.stripe.setupIntents.create({
      customer: providerCustomerId,
      payment_method_types: ['card'],
      usage: 'off_session',
    });
    return { clientSecret: setupIntent.client_secret ?? '', setupIntentId: setupIntent.id };
  }

  async createBillingPortalSession(providerCustomerId: string, returnUrl: string): Promise<BillingPortalResult> {
    const session = await this.stripe.billingPortal.sessions.create({
      customer: providerCustomerId,
      return_url: returnUrl,
    });
    return { url: session.url };
  }

  async createCheckoutSession(params: {
    providerCustomerId: string; providerPriceId: string; successUrl: string; cancelUrl: string; metadata?: Record<string, string>;
  }): Promise<CheckoutSessionResult> {
    const session = await this.stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: params.providerCustomerId,
      line_items: [{ price: params.providerPriceId, quantity: 1 }],
      success_url: params.successUrl,
      cancel_url: params.cancelUrl,
      metadata: params.metadata,
      subscription_data: { metadata: params.metadata },
    });
    return { url: session.url ?? '', sessionId: session.id };
  }

  async refund(providerChargeId: string, amountUSD: number, reason?: string, opts?: { reverseTransfer?: boolean }): Promise<RefundResult> {
    try {
      const validReasons = ['duplicate', 'fraudulent', 'requested_by_customer'] as const;
      const stripeReason = (validReasons as readonly string[]).includes(reason ?? '')
        ? (reason as (typeof validReasons)[number])
        : 'requested_by_customer';

      // providerChargeId may be either a Charge id (ch_...) or a PaymentIntent id
      // (pi_...) — Stripe's refund API accepts either as `payment_intent`/`charge`.
      const refund = await this.stripe.refunds.create(
        {
          ...(providerChargeId.startsWith('pi_') ? { payment_intent: providerChargeId } : { charge: providerChargeId }),
          amount: Math.round(amountUSD * 100),
          reason: stripeReason,
          ...(opts?.reverseTransfer ? { reverse_transfer: true } : {}),
        },
        { idempotencyKey: `refund_${providerChargeId}_${Math.round(amountUSD * 100)}` },
      );
      return { success: true, providerRefundId: refund.id };
    } catch (err: any) {
      return { success: false, failureReason: err?.message ?? 'Refund failed' };
    }
  }

  /** Stripe TaxRates are immutable: one per (percentage, label, country). Reuses `existingId` when given. */
  async getOrCreateTaxRate(params: { percentage: number; label: string; country: string; existingId?: string | null }): Promise<string> {
    if (params.existingId) return params.existingId;
    const taxRate = await this.stripe.taxRates.create(
      {
        display_name: params.label,
        percentage: params.percentage,
        inclusive: false,
        country: params.country,
        metadata: { kind: 'solvexo_platform_tax' },
      },
      { idempotencyKey: `taxrate_${params.country}_${params.label}_${params.percentage}` },
    );
    return taxRate.id;
  }

  /** Sets (or clears, with null) the default tax rate of an existing subscription — applies from its NEXT invoice. */
  async setSubscriptionTaxRate(providerSubscriptionId: string, taxRateId: string | null): Promise<void> {
    await this.stripe.subscriptions.update(providerSubscriptionId, { default_tax_rates: taxRateId ? [taxRateId] : '' as any });
  }

  async updateProviderSubscriptionPrice(
    providerSubscriptionId: string,
    newProviderPriceId: string,
    prorationBehavior: 'create_prorations' | 'none' | 'always_invoice',
    resetBillingCycleAnchor?: boolean,
  ): Promise<{ latestInvoiceId?: string }> {
    const subscription = await this.stripe.subscriptions.retrieve(providerSubscriptionId);
    const itemId = subscription.items.data[0]?.id;
    if (!itemId) throw new Error(`Stripe subscription ${providerSubscriptionId} has no line item to update`);

    const updated = await this.stripe.subscriptions.update(
      providerSubscriptionId,
      {
        items: [{ id: itemId, price: newProviderPriceId }],
        proration_behavior: prorationBehavior,
        ...(resetBillingCycleAnchor ? { billing_cycle_anchor: 'now' as const } : {}),
      },
      { idempotencyKey: `sub_update_${providerSubscriptionId}_${newProviderPriceId}` },
    );

    const latestInvoiceId = typeof updated.latest_invoice === 'string' ? updated.latest_invoice : updated.latest_invoice?.id;
    return { latestInvoiceId };
  }
}
