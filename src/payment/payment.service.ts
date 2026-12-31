import { appliedCodes } from '../checkout/coupon-targets.util';
import { liveForVisitor, visitorOverrides } from '../common/rollout-context';
import { formatStoreDate } from '../common/store-timezone.util';
import { preorderCanFill } from '../common/preorder.util';
import { copiesLeft } from '../common/digital-copies.util';
import { solvexoEmail } from '../notifications/templates/notification-email.template';
import { stockLinesForItem } from '../common/bundle.util';
import { sellerAppUrl } from '@/common/app-urls.util';
import { emitOrdersDisputed } from '../common/order-events';
import {
  Injectable,
  Optional,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { availableStock, AVAILABLE_STOCK_EXPR } from '@/common/stock-availability.util';
import { resolveCustomerId } from '@/common/customer-identity-resolve.util';
import { escapeHtml } from '@/newsletter/marketing-email.util';
import { buyerEmail } from '@/common/buyer-email.util';
import { buildStoreEmailTotals } from '@/common/order-email-total.util';
import { DatabaseService } from '@/database/databaseservice';
import { CheckoutRulesService } from '../checkout-rules/checkout-rules.service';
import { cleanValues, snapshotValues } from '../checkout/checkout-custom-fields.util';
import { NotificationsService } from '@/notifications/notifications.service';
import { NOTIFICATION_TYPES } from '@/notifications/notification.types';
import { PromotionsService } from '@/promotions/promotions.service';
import { FinanceService } from '@/finance/finance.service';
import { AdminConfigService } from '@/admin-config/admin-config.service';
import { ExchangeRateService } from '@/exchange-rate/exchange-rate.service';
import { fromStripeAmount, toStripeAmount } from '@/common/stripe-amount.util';
import { ActivityLogService } from '@/activity-log/activity-log.service';
import { GiftCardsService } from '@/gift-cards/gift-cards.service';
import { StoreCreditService } from '@/store-credit/store-credit.service';
import { StripeConnectService } from '@/stripe-connect/stripe-connect.service';
import { CommissionRulesService } from '@/commission-rules/commission-rules.service';
import { AbandonedCartService } from '@/abandoned-cart/abandoned-cart.service';
import { AffiliateService } from '@/affiliate/affiliate.service';
import { DraftOrdersService } from '@/draft-orders/draft-orders.service';
import { EmailService } from '@/otp/services/email.service';
import { verifyStoreOwnershipStrict } from '@/common/store-ownership.util';
import { deriveRollupStatus } from '@/orders/order-status.util';
import Stripe from 'stripe';
import { sellerCashBasis, sellerGiftCreditShare, sellerPayoutBasis, sellerPayoutCurrency } from '../common/seller-payout-basis.util';
import { sellerTaxShare } from '../common/seller-tax-share.util';
import { classifyPaymentRail } from '../commission-rules/payment-rail';
import { markStorefrontSession } from '../common/storefront-session.util';
import { GATEWAY_PAYMENT_TYPES, catalogEntry } from '../integrations/payment-provider-catalog';
import { toDecryptedPaymentConfig } from '../integrations/integration-credentials.helper';
import { PaymentProviderRegistry } from '../integrations/payment-provider.registry';
import { creditLimitCheck, isPaymentMethodAllowed } from '../b2b/b2b-pricing.util';
import { buildOrderB2B, companyOutstanding, notifyB2BOrderChanged } from '../b2b/b2b-order.util';
import { CodProtectionService } from '../cod-protection/cod-protection.service';
import type { StoreIntegrationProvider } from '../integrations/schemas/store-integration.schema';

/** Thrown by createOrder when the atomic stock reservation loses (the last unit was sold between the buyer paying
 *  and the order being created). Distinct type so the payment-finalize paths can auto-refund instead of retrying forever. */
export class StockUnavailableException extends BadRequestException {}

/**
 * Whether an order's money went straight to the seller's connected account. Only an order actually
 * PAID THROUGH STRIPE in this checkout is Connect-settled — in a 'split' checkout the digital part is
 * paid online (to the seller) while the physical part is COD, and that one must not be flagged
 * (it would wrongly route a refund to Stripe and skip its own ledger handling).
 */
export function isSellerOrderConnectSettled(
  paidViaStripe: boolean,
  connectInfo: { storeId: string; accountId: string; applicationFee?: number; feeCurrency?: string } | null | undefined,
  sellerStoreId: string,
): boolean {
  return paidViaStripe && connectInfo?.storeId === sellerStoreId;
}

@Injectable()
export class PaymentService {
  private stripe: InstanceType<typeof Stripe> | undefined;
  // Derived once from the actual configured secret key, not a second env
  // var someone has to remember to keep in sync — see stripeWebhook() below
  // for why this matters.
  private isLiveMode = false;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly notificationsService: NotificationsService,
    private readonly configService: ConfigService,
    private readonly promotionsService: PromotionsService,
    private readonly financeService: FinanceService,
    private readonly adminConfigService: AdminConfigService,
    private readonly exchangeRateService: ExchangeRateService,
    private readonly activityLogService: ActivityLogService,
    private readonly giftCardsService: GiftCardsService,
    private readonly stripeConnectService: StripeConnectService,
    private readonly commissionRulesService: CommissionRulesService,
    private readonly abandonedCartService: AbandonedCartService,
    private readonly affiliateService: AffiliateService,
    private readonly draftOrdersService: DraftOrdersService,
    private readonly emailService: EmailService,
    private readonly storeCreditService: StoreCreditService,
    // Lazily resolves the gateway registry (IntegrationsModule imports this module, so it cannot be injected directly).
    @Optional() private readonly moduleRef?: ModuleRef,
    // Store COD rules (limit, block list, confirmation); stores without protection are unaffected.
    @Optional() private readonly codProtection?: CodProtectionService,
  ) {
    const secretKey = this.configService
      .get<string>('STRIPE_SECRET_KEY')
      ?.trim();
    if (secretKey) {
      this.isLiveMode = secretKey.startsWith('sk_live_');
      this.stripe = new Stripe(secretKey, {
        apiVersion: '2025-04-30.basil' as any,
      });
    } else {
      // Matches the pattern in subscriptions/payment-gateway — degrade
      // gracefully rather than crash the whole app when the key hasn't
      // been provisioned yet. Cash on Delivery keeps working regardless.
      console.warn(
        '[PaymentService] STRIPE_SECRET_KEY not set — online card payments are disabled. Cash on Delivery still works.',
      );
    }
  }

  private round(n: number) {
    return Math.round(n * 100) / 100;
  }

  /**
   * Issues a real Stripe refund for a specific amount against an already-
   * completed PaymentTransaction — used by the admin/seller-initiated
   * refund-request flow (RefundRequestService), which needs a targeted,
   * item-level refund rather than the whole charge. `amountInPaymentCurrency`
   * must already be in the same currency Stripe actually charged
   * (PaymentTransaction.currency — always USD, per the currency-rail
   * guard in `initiatePayment`) — Stripe enforces it can never exceed the
   * original charge or be issued in a different currency, which is exactly
   * the "refund never uses today's FX rate" guarantee for this rail.
   */
  /** Issues a targeted Stripe refund for a caller (e.g. RefundRequestService)
   *  that has ALREADY done its own correctly-attributed ledger reversal.
   *  Stripe will still emit a `charge.refunded` webhook for this refund —
   *  we immediately bump `PaymentTransaction.amountRefunded` here (rather
   *  than waiting for that webhook) so `handleChargeRefunded`'s
   *  `newRefundDelta` computes to ~0 and skips re-reversing the ledger a
   *  second time via its own proportional-across-all-sellers math. Without
   *  this, the caller's precise per-seller reversal gets silently redone
   *  (and double-counted) by the generic webhook handler once it lands. */
  async refundStripePaymentIntent(
    stripePaymentIntentId: string,
    amountInPaymentCurrency: number,
    idempotencyKey: string,
  ): Promise<{ id: string } | null> {
    if (!this.stripe) return null;

    // A Connect-settled charge already transferred the buyer's money to the
    // seller's own account — a plain refund would try to pull it back out of
    // the PLATFORM's balance instead (which never received it), so it must
    // explicitly reverse the original transfer. `refund_application_fee`
    // likewise gives back Solvexo's own commission cut on the refunded
    // portion, matching real-world refund expectations.
    const transaction = await this.databaseService.repositories.paymentTransactionModel
      .findOne({ stripePaymentIntentId, isDelete: false })
      .select('settledViaConnect currency');
    const connectFlags = transaction?.settledViaConnect
      ? { reverse_transfer: true, refund_application_fee: true }
      : {};

    // Stripe minor units for the currency the payment was made in (JPY ×1, USD/PKR ×100, KWD ×1000).
    const refundAmount = toStripeAmount(amountInPaymentCurrency, transaction?.currency || 'USD');

    const refund = await this.stripe.refunds.create(
      {
        payment_intent: stripePaymentIntentId,
        amount: refundAmount,
        ...connectFlags,
      },
      { idempotencyKey },
    );
    await this.databaseService.repositories.paymentTransactionModel.findOneAndUpdate(
      { stripePaymentIntentId, isDelete: false },
      { $inc: { amountRefunded: this.round(amountInPaymentCurrency) } },
    );
    return { id: refund.id };
  }

  /**
   * Gives a gateway-paid (non-Stripe) payment back through the gateway's OWN refund API, for every place that used to
   * say "refund it yourself" (returns, exchanges, order edits, cancellations, refund requests, out-of-stock).
   *  - 'refunded' : the gateway accepted the refund (it may still settle later, e.g. a queued Mollie refund);
   *  - 'manual'   : the gateway has no automatic refund (PayFast, JazzCash, Easypaisa, bank transfer...) or the payment was
   *                 not taken through a connected gateway: the seller must refund it in the gateway's own portal;
   *  - 'failed'   : the gateway rejected it (the seller is told to refund manually).
   * Idempotent per key (one gatewayRefunds entry per key) and capped at the amount actually paid.
   * amountInPaymentCurrency is in the currency the buyer was charged in (the checkout currency).
   */
  async refundGatewayTransaction(
    transaction: any,
    storeId: string,
    amountInPaymentCurrency: number,
    key: string,
  ): Promise<{ status: 'refunded' | 'manual' | 'failed'; note: string; refundId?: string }> {
    const { paymentTransactionModel, storeIntegrationModel } = this.databaseService.repositories;
    const type = String(transaction?.paymentType ?? '');
    const entry = catalogEntry(type);
    const label = entry?.label ?? type;
    const amount = this.round(amountInPaymentCurrency);
    const currency = transaction?.currency ?? '';
    const money = `${amount.toFixed(2)} ${currency}`.trim();
    if (!transaction || !entry || entry.key === 'stripe') {
      return { status: 'manual', note: `${money} was paid outside the platform - refund it to the customer yourself` };
    }
    if (entry.refunds !== 'api') {
      return { status: 'manual', note: `${money} was paid with ${label}, which cannot refund automatically - refund it in your ${label} account` };
    }
    const registry = this.moduleRef?.get(PaymentProviderRegistry, { strict: false });
    const integration: any = await storeIntegrationModel.findOne({ storeId, type: 'payment', provider: type as StoreIntegrationProvider });
    if (!registry || !integration || !registry.isSupported(type as any) || !integration.credentialsEncrypted) {
      return { status: 'manual', note: `${money} was paid with ${label}, which is not connected any more - refund it in your ${label} account` };
    }

    // One refund per key, never more than was paid: claim the key (and the capacity) atomically BEFORE calling the gateway.
    const paid = Number(transaction.amount) || 0;
    const claimed = await paymentTransactionModel.findOneAndUpdate(
      {
        _id: transaction._id,
        'gatewayRefunds.key': { $ne: key },
        amountRefunded: { $lte: this.round(paid - amount) + 0.005 },
      },
      { $push: { gatewayRefunds: { key, amount, refundId: '', status: 'pending', at: new Date() } } },
      { new: true },
    );
    if (!claimed) {
      const fresh: any = await paymentTransactionModel.findById(transaction._id).select('gatewayRefunds').lean();
      const prior = (fresh?.gatewayRefunds ?? []).find((r: any) => r.key === key);
      if (prior) {
        return { status: 'refunded', note: `${money} was already refunded through ${label}`, refundId: prior.refundId || undefined };
      }
      return { status: 'failed', note: `${label} REFUND NOT SENT: ${money} is more than is left to refund on this payment - refund it manually if needed` };
    }

    try {
      const result = await registry.resolve(type as any).refund(
        String(transaction.providerPaymentId || transaction.providerSessionId),
        amount,
        toDecryptedPaymentConfig(integration),
      );
      if (!result.success) throw new Error(`${label} did not accept the refund`);
      await paymentTransactionModel.updateOne(
        { _id: transaction._id, 'gatewayRefunds.key': key },
        { $set: { 'gatewayRefunds.$.status': result.status, 'gatewayRefunds.$.refundId': result.refundId ?? '' }, $inc: { amountRefunded: amount } },
      );
      const pending = result.status === 'pending';
      return {
        status: 'refunded',
        refundId: result.refundId || undefined,
        note: pending
          ? `${money} refund started through ${label} - ${label} is still processing it`
          : `${money} refunded to the original payment method through ${label}`,
      };
    } catch (err: any) {
      // Free the key so the seller can retry (or refund manually).
      await paymentTransactionModel.updateOne({ _id: transaction._id }, { $pull: { gatewayRefunds: { key } } }).catch(() => undefined);
      await this.activityLogService.log({
        storeId, category: 'finance', action: 'gateway_refund_failed',
        description: `${label} refund of ${money} failed for payment ${String(transaction._id)}: ${err?.message ?? err}`,
        actorId: 'system', actorRole: 'system', isSecurityAlert: true,
        targetId: String(transaction._id), targetType: 'payment_transaction',
      }).catch(() => undefined);
      return { status: 'failed', note: `${label.toUpperCase()} REFUND FAILED (${err?.message ?? 'unknown error'}) - refund ${money} manually in your ${label} account` };
    }
  }

  /** Same as refundGatewayTransaction, looking the payment up by the order it paid for. */
  async refundGatewayPayment(
    storeId: string,
    orderId: string,
    amountInPaymentCurrency: number,
    key: string,
  ): Promise<{ status: 'refunded' | 'manual' | 'failed'; note: string; refundId?: string }> {
    const transaction = await this.databaseService.repositories.paymentTransactionModel.findOne({
      orderIds: orderId, status: { $in: ['completed', 'refunded'] }, isDelete: false,
    });
    return this.refundGatewayTransaction(transaction, storeId, amountInPaymentCurrency, key);
  }

  private assertStripeConfigured(): InstanceType<typeof Stripe> {
    if (!this.stripe) {
      throw new BadRequestException(
        'Online payments are not configured yet. Please use Cash on Delivery.',
      );
    }
    return this.stripe;
  }

  /** Creates (or reuses) a Stripe PaymentIntent for a checkout and returns
   *  the client secret the app needs to present Stripe's PaymentSheet. */
  async initiatePayment(userId: string, body: any) {
    const stripe = this.assertStripeConfigured();

    // For a mixed (digital + physical) cart the buyer can choose either
    // 'full' (pay the whole checkout online, no COD) or 'split' (digital
    // online now, physical COD on delivery) — defaults to 'full' so a
    // non-mixed cart's single "Pay Online" button needs no changes.
    const { checkoutId, paymentMode } = body;
    if (!checkoutId) throw new BadRequestException('checkoutId is required');

    const { checkoutModel, paymentTransactionModel, productVariantModel } =
      this.databaseService.repositories;

    const checkout = await checkoutModel.findOne({
      _id: checkoutId,
      userId,
      isDelete: false,
    });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed')
      throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'cancelled')
      throw new BadRequestException('Checkout is cancelled');
    if (checkout.status === 'expired')
      throw new BadRequestException('Checkout has expired');
    if (checkout.expiredAt && checkout.expiredAt < new Date()) {
      await checkoutModel.findByIdAndUpdate(checkout._id, {
        status: 'expired',
      });
      throw new BadRequestException('Checkout has expired');
    }

    await this.assertDiscountsStillValid(checkout, 'stripe');
    // A mixed cart paid in two parts ('split') leaves the physical part as COD: the store's COD rules apply to it too.
    if (paymentMode === 'split') await this.codProtection?.assertCodAllowed(checkout, userId);

    const physicalItems = checkout.items.filter(
      (i: any) => i.type === 'physical',
    );
    for (const item of physicalItems) {
      const variant = await productVariantModel.findOne({
        _id: item.variantId,
        isDelete: false,
      });
      if (!variant)
        throw new BadRequestException(`Item not available: ${item.name}`);
      // Same real-availability pre-check as the other pre-flight checks in
      // this file — see ProductVariant.committedStock.
      const availablePreCheck = availableStock(variant as any);
      if (!variant.unlimitedStock && availablePreCheck < item.quantity) {
        throw new BadRequestException(`Insufficient stock for ${item.name}`);
      }
    }

    // A mixed cart (physical + digital together) charges only the
    // digital-items subtotal online when the buyer picked 'split' — the
    // physical portion is then settled via COD once this payment succeeds
    // (see `createOrder`/`finalizePaymentIntent`). Picking 'full' (or a
    // non-mixed cart, where this flag is meaningless) charges everything.
    const digitalItems = checkout.items.filter((i: any) => i.type === 'digital');
    const isMixed = physicalItems.length > 0 && digitalItems.length > 0;
    const useSplit = isMixed && paymentMode === 'split';

    // 'split' settles its physical portion via COD on delivery — same
    // per-seller opt-out check as plain COD (codPayment, above). Checkout
    // creation already hides 'split' as an option when this would fail, but
    // this endpoint doesn't trust that client-side state alone.
    if (useSplit) {
      const physicalStoreIds = [...new Set(physicalItems.map((i: any) => i.storeId))];
      const codDisabledStores = await this.databaseService.repositories.storeModel
        .find({ _id: { $in: physicalStoreIds }, codEnabled: false })
        .select('name')
        .lean();
      if (codDisabledStores.length > 0) {
        throw new BadRequestException(
          `Cash on Delivery isn't available for: ${codDisabledStores.map((s: any) => s.name).join(', ')} — please pay the full amount online instead.`,
        );
      }
    }
    // digitalItems[].totalPrice is each item's OWN native seller currency
    // (never converted at checkout-item level — only checkout.totalAmount
    // is) — must be converted per line into checkout.currency before
    // summing, same rule as CheckoutService.convertedSubtotal, using this
    // checkout's own frozen fxSnapshots rather than a fresh rate.
    const chargeAmount = useSplit
      ? this.round(
          digitalItems.reduce(
            (s: number, i: any) =>
              s +
              this.exchangeRateService.convertWithSnapshots(
                // + taxUSD (stamped in the item's own native currency): the
                // digital order created from this charge counts its items'
                // tax in its totalAmount, so the charge must include it too.
                i.totalPrice + (i.taxUSD ?? 0),
                i.currency ?? checkout.currency,
                checkout.currency,
                (checkout.fxSnapshots as any) ?? [],
              ),
            0,
          ),
        )
      : checkout.totalAmount;
    const paymentScope = useSplit ? 'digital_only' : 'full';

    // Stripe minor units for the checkout currency (JPY ×1, USD/PKR ×100, KWD ×1000; see stripe-amount.util).
    const amountCents = toStripeAmount(chargeAmount, checkout.currency);

    // Idempotency key includes the amount so a retry with the SAME total
    // safely dedupes (no duplicate PaymentIntents on a double-tap/network
    // retry), while a genuinely different total (e.g. shipping changed
    // after a first attempt was abandoned) gets a fresh key instead of
    // colliding with Stripe's idempotency cache of the old request.
    const idempotencyKey = `checkout_${checkout._id.toString()}_${amountCents}`;

    const existing = await paymentTransactionModel.findOne({
      checkoutId: checkout._id.toString(),
      status: 'pending',
      paymentType: 'stripe',
      isDelete: false,
    });

    if (existing?.stripePaymentIntentId) {
      try {
        const pi = await stripe.paymentIntents.retrieve(
          existing.stripePaymentIntentId,
        );
        const reusable = [
          'requires_payment_method',
          'requires_confirmation',
          'requires_action',
        ].includes(pi.status);
        const amountMatches = pi.amount === amountCents;
        if (reusable && amountMatches) {
          return {
            success: true,
            message: 'Payment already initiated',
            data: {
              clientSecret: pi.client_secret,
              paymentIntentId: pi.id,
              amount: chargeAmount,
              currency: checkout.currency,
            },
          };
        }
        if (reusable)
          await stripe.paymentIntents.cancel(pi.id).catch(() => null);
        await paymentTransactionModel.findByIdAndUpdate(existing._id, {
          status: 'failed',
        });
      } catch {
        await paymentTransactionModel.findByIdAndUpdate(existing._id, {
          status: 'failed',
        });
      }
    }

    // Seller's own payment gateway (Stripe Connect) — route the charge
    // directly to a connected seller's own account instead of the
    // platform's shared one, IF this checkout is single-store (a
    // PaymentIntent's `transfer_data.destination` only supports ONE
    // destination account, so a legacy/edge-case multi-store cart is never
    // routed this way — it falls back to today's shared-account + internal
    // ledger/payout flow, unchanged) AND the whole checkout is being paid
    // online in one go (not 'split' — a partial digital-only charge routed
    // to one seller while the rest settles via COD to nobody-in-particular
    // would be a confusing mix, so Connect only ever applies to a 'full'
    // charge). See StripeConnectService/OrdersService.recordSale's gate on
    // SellerOrder.settledViaConnect for the other half of this feature.
    const checkoutStoreIds = [...new Set(checkout.items.map((i: any) => i.storeId))];
    let connectAccountId: string | null = null;
    let applicationFeeAmountCents = 0;
    // Manual capture, like Connect direct-charge routing just above, only
    // ever applies to a genuinely single-store, pay-in-full checkout —
    // Stripe's `capture_method` is one setting per PaymentIntent, so a
    // multi-store cart spanning stores with different capture preferences
    // has no single correct answer and always falls back to 'automatic'.
    let manualCapture = false;
    // Shopify rule: a store with no payment provider cannot take cards at
    // checkout. Online card payments go ONLY to the seller's own connected
    // account (the "Solvexo Payments" rail) — the buyer's money never lands on
    // the platform's shared Stripe account any more (that fallback made the
    // platform hold buyer funds and run a ledger/payout for them).
    if (checkoutStoreIds.length !== 1) {
      throw new BadRequestException(
        'Online card payment is only available when checking out from a single store. Please check out one store at a time.',
      );
    }
    connectAccountId = await this.stripeConnectService.getEligibleConnectAccountForStore(checkoutStoreIds[0]);
    if (!connectAccountId) {
      throw new BadRequestException(
        "This store hasn't set up online card payments yet. Please choose Cash on Delivery or another available payment method.",
      );
    }
    // Card-network cost passed through (+ a custom per-seller commission, if one was agreed) — no plan commission on this rail.
    applicationFeeAmountCents = await this.commissionRulesService.cardApplicationFeeCents(checkoutStoreIds[0], amountCents, checkout.currency);
    if (!useSplit) {
      const store = await this.databaseService.repositories.storeModel
        .findById(checkoutStoreIds[0]).select('paymentCaptureMethod').lean();
      manualCapture = (store as any)?.paymentCaptureMethod === 'manual';
    }

    let paymentIntent: any;
    try {
      paymentIntent = await stripe.paymentIntents.create(
        {
          amount: amountCents,
          currency: checkout.currency?.toLowerCase() || 'usd',
          metadata: { checkoutId: checkout._id.toString(), userId },
          automatic_payment_methods: {
            enabled: true,
            allow_redirects: 'never',
          },
          ...(manualCapture ? { capture_method: 'manual' as const } : {}),
          ...(connectAccountId
            ? {
                transfer_data: { destination: connectAccountId },
                application_fee_amount: applicationFeeAmountCents,
              }
            : {}),
        },
        { idempotencyKey },
      );
    } catch (err: any) {
      // Stripe sets `param: 'currency'` specifically when it rejects the
      // request because it doesn't support this presentment currency at
      // all (as opposed to a card decline or any other failure) — learn
      // that fact once, here, from Stripe's own real response, so
      // CheckoutService stops ever offering "Pay Online" for this currency
      // again instead of every future buyer hitting the same Stripe error.
      // Never a hand-maintained currency list — Stripe's own support can
      // change, and a hardcoded guess could wrongly block a real one.
      if (err?.param === 'currency' && checkout.currency) {
        await this.adminConfigService
          .markStripeCardPaymentUnsupported(checkout.currency)
          .catch(() => {}); // best-effort — never let this block the error response below
        throw new BadRequestException(
          `Online card payment isn't available for ${checkout.currency} — please use Cash on Delivery or Bank Transfer instead.`,
        );
      }
      throw new BadRequestException(
        `Payment initiation failed: ${err?.message || 'Stripe error'}`,
      );
    }

    await paymentTransactionModel.create({
      userId,
      checkoutId: checkout._id.toString(),
      paymentType: 'stripe',
      amount: chargeAmount,
      currency: checkout.currency,
      fxSnapshots: checkout.fxSnapshots,
      paymentScope,
      status: 'pending',
      stripePaymentIntentId: paymentIntent.id,
      stripeClientSecret: paymentIntent.client_secret,
      settledViaConnect: !!connectAccountId,
      stripeConnectedAccountId: connectAccountId,
      applicationFeeAmount: connectAccountId ? fromStripeAmount(applicationFeeAmountCents, checkout.currency) : 0,
    });

    await checkoutModel.findByIdAndUpdate(checkoutId, {
      paymentType: 'stripe',
      status: 'payment_pending',
    });

    return {
      success: true,
      message: 'Payment initiated',
      data: {
        clientSecret: paymentIntent.client_secret,
        paymentIntentId: paymentIntent.id,
        amount: chargeAmount,
        currency: checkout.currency,
      },
    };
  }

  /** Verifies the Stripe signature and finalizes the order on
   *  `payment_intent.succeeded`. This is the source of truth for turning a
   *  paid PaymentIntent into real order(s) — `getPaymentStatus` below can
   *  also trigger the same finalize path as a client-polling fallback in
   *  case the webhook is delayed or (in local dev, without a public URL)
   *  never arrives at all. */
  async stripeWebhook(rawBody: Buffer, signature: string) {
    const stripe = this.assertStripeConfigured();
    // A live STRIPE_SECRET_KEY always verifies against STRIPE_WEBHOOK_SECRET
    // only — never STRIPE_WEBHOOK_SECRET_TEST, even if that var is still
    // sitting in the environment from an earlier test-mode setup. Stripe
    // signs a live endpoint's events with that endpoint's own secret, so a
    // stale test secret taking priority here would fail every real webhook's
    // signature check in production. Test mode keeps preferring the TEST
    // secret (falling back to the general one) exactly as before.
    const webhookSecret = this.isLiveMode
      ? this.configService.get<string>('STRIPE_WEBHOOK_SECRET') || ''
      : this.configService.get<string>('STRIPE_WEBHOOK_SECRET_TEST') ||
        this.configService.get<string>('STRIPE_WEBHOOK_SECRET') ||
        '';

    if (!webhookSecret) throw new BadRequestException('Stripe webhook secret is not configured');

    let event: any;
    try {
      event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
    } catch {
      throw new BadRequestException('Invalid Stripe webhook signature');
    }

    // Dedup on the Stripe event id — a redelivered event fails this unique
    // insert and is treated as an already-processed no-op, independent of
    // the incidental protection PaymentTransaction's own status-transition
    // guard happens to provide. See StripeWebhookEvent's schema comment.
    try {
      await this.databaseService.repositories.stripeWebhookEventModel.create({
        eventId: event.id,
        eventType: event.type,
      });
    } catch (err: any) {
      if (err?.code === 11000) {
        return { received: true }; // already processed this exact event
      }
      throw err;
    }

    // Everything below used to swallow its own errors (`.catch(console.error)`)
    // and unconditionally `return { received: true }` regardless of outcome —
    // meaning a transient failure here (a DB hiccup, an unhandled edge case)
    // silently dropped the event forever: Stripe saw HTTP 200 so it never
    // retried, and there was no queue behind this handler to retry it either.
    // Now a failure here is rethrown (→ a non-2xx response), which puts the
    // event back into Stripe's own retry schedule — and the dedup row we just
    // inserted is deleted first so the retry isn't immediately swallowed as
    // "already processed" by the dedup check above.
    try {
      if (event.type === 'payment_intent.succeeded') {
        const paymentIntent = event.data.object;
        // A gift-card purchase (GiftCardsService.createPurchaseIntent) is a
        // standalone PaymentIntent with no PaymentTransaction/Checkout
        // behind it — route it to its own finalizer instead of
        // finalizePaymentIntent, which only knows about checkout orders.
        if (paymentIntent.metadata?.purpose === 'gift_card_purchase') {
          await this.giftCardsService.finalizeGiftCardPurchase(paymentIntent);
        } else if (paymentIntent.metadata?.purpose === 'draft_order_invoice') {
          // Real "Send invoice" online payment — standalone PaymentIntent
          // with no PaymentTransaction/Checkout behind it either, same
          // shape as the gift-card branch above. See
          // DraftOrdersService.finalizeInvoicePayment.
          await this.draftOrdersService.finalizeInvoicePayment(paymentIntent);
        } else {
          await this.finalizePaymentIntent(paymentIntent);
        }
      } else if (event.type === 'payment_intent.payment_failed') {
        // A declined attempt, not the end of the payment: the buyer retries on the SAME PaymentIntent without asking us
        // again, so the transaction must stay open for the success that may follow.
      } else if (event.type === 'payment_intent.amount_capturable_updated') {
        // Manual-capture authorization succeeded (card valid, funds held,
        // nothing charged) — see authorizePaymentIntent's doc comment. Never
        // fires for the default automatic-capture path.
        const paymentIntent = event.data.object;
        await this.authorizePaymentIntent(paymentIntent);
      } else if (event.type === 'payment_intent.canceled') {
        // A manual-capture authorization that was never captured in time —
        // Stripe cancels it itself once the ~7-day authorization window
        // lapses (or a seller/admin explicitly voids it via Stripe). Same
        // real-world outcome as Shopify's own "authorization expired": the
        // hold is released, the seller gets nothing, and the order needs to
        // visibly reflect that instead of sitting silently as "Authorized"
        // forever.
        const paymentIntent = event.data.object;
        await this.handleAuthorizationCanceled(paymentIntent);
      } else if (event.type === 'charge.refunded') {
        const charge = event.data.object;
        await this.handleChargeRefunded(charge);
      } else if (event.type === 'charge.succeeded') {
        // Real Stripe Radar fraud-risk read (`outcome.risk_level`) — purely
        // informational metadata, never touches the ledger. See
        // captureChargeRiskLevel / getHighRiskOrderCount.
        const charge = event.data.object;
        await this.captureChargeRiskLevel(charge);
      } else if (event.type === 'charge.dispute.created') {
        const dispute = event.data.object;
        await this.handleChargeDispute(dispute);
      } else if (event.type === 'charge.dispute.updated' || event.type === 'charge.dispute.closed') {
        // Status-only transition (evidence submitted, or a final won/lost
        // outcome) — never re-reverses the ledger, that already happened on
        // `charge.dispute.created`. See handleChargeDisputeStatusChange.
        const dispute = event.data.object;
        await this.handleChargeDisputeStatusChange(dispute);
      } else if (event.account && String(event.type).startsWith('checkout.session.')) {
        // A Stripe-Standard store's buyer finished (or abandoned) a hosted Checkout on the seller's own account: ask Stripe
        // what happened and finalize through the same checks as every other gateway.
        await this.handleConnectedCheckoutEvent(String(event.account), event.data?.object);
      } else if (event.type === 'account.updated') {
        // Stripe Connect account status change (KYC completed, a capability
        // revoked, etc.) — arrives on the platform's own webhook endpoint
        // for every connected account, not a per-account one.
        await this.stripeConnectService.handleAccountUpdated(event.data.object);
      } else if (event.type === 'transfer.reversed') {
        // A previously-successful FinanceService payout Transfer (platform
        // balance → seller's connected account, for a store's internal
        // ledger balance — see FinanceService.runStripeConnectTransfer) was
        // clawed back — e.g. Stripe itself later restricted the connected
        // account. This is a genuinely separate money path from the direct-
        // charge routing above (`event.account`/`getEligibleConnectAccountForStore`);
        // a reversed direct charge is a `charge.refunded`/`charge.dispute.created`
        // event instead, already handled above.
        const transfer = event.data.object as any;
        await this.financeService.handleConnectTransferReversed(transfer.id);
      }
    } catch (err: any) {
      console.error(`Stripe webhook handling failed (${event.type}):`, err?.message, { eventId: event.id });
      await this.databaseService.repositories.stripeWebhookEventModel
        .deleteOne({ eventId: event.id })
        .catch(() => {});
      await this.activityLogService.log({
        storeId: 'platform',
        category: 'finance',
        action: 'stripe_webhook_processing_failed',
        description: `Stripe webhook ${event.type} (event ${event.id}) failed to process: ${err?.message}`,
        actorId: 'system',
        actorRole: 'system',
        isSecurityAlert: true,
        targetId: event.id,
        targetType: 'stripe_webhook_event',
      });
      throw err;
    }

    return { received: true };
  }

  /**
   * `charge.refunded` fires on every refund against a charge, with
   * `amount_refunded` always being the CUMULATIVE total refunded so far —
   * tracking `PaymentTransaction.amountRefunded` and only reversing the NEW
   * delta makes this safe against both partial refunds and a redelivered
   * webhook for the same event. Reverses each affected seller's ledger
   * proportional to their sellerOrder's share of the whole charge — the
   * platform's commission on that share is not clawed back (same policy as
   * `FinanceService.recordRefund` everywhere else).
   */
  private async handleChargeRefunded(charge: any) {
    const paymentIntentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
    if (!paymentIntentId) return;

    const { paymentTransactionModel } = this.databaseService.repositories;
    const transaction = await paymentTransactionModel.findOne({
      stripePaymentIntentId: paymentIntentId, status: 'completed', isDelete: false,
    });
    if (!transaction || transaction.orderIds.length === 0) return;

    const totalRefundedSoFar = this.round(fromStripeAmount(charge.amount_refunded ?? 0, charge.currency ?? transaction.currency));
    const previouslyRefunded = transaction.amountRefunded ?? 0;
    const newRefundDelta = this.round(totalRefundedSoFar - previouslyRefunded);
    if (newRefundDelta <= 0) return; // already processed — replayed webhook or no new refund since last event

    await paymentTransactionModel.findByIdAndUpdate(transaction._id, { amountRefunded: totalRefundedSoFar });
    await this.reverseSellerLedgerForOrders(transaction.orderIds, newRefundDelta, 'Stripe refund');
  }

  /**
   * `charge.dispute.created` — a buyer-initiated chargeback. `dispute.amount`
   * is the disputed amount (not cumulative); `disputedChargeIds` on the
   * transaction guards against the same dispute event being redelivered.
   * Same proportional-reversal logic as refunds — see `recordRefund`'s
   * negative-balance/debt handling for what happens if the seller already
   * withdrew the funds being clawed back.
   */
  private async handleChargeDispute(dispute: any) {
    const paymentIntentId = typeof dispute.payment_intent === 'string' ? dispute.payment_intent : dispute.payment_intent?.id;
    if (!paymentIntentId) return;

    const { paymentTransactionModel } = this.databaseService.repositories;
    const transaction = await paymentTransactionModel.findOne({
      stripePaymentIntentId: paymentIntentId, status: 'completed', isDelete: false,
    });
    if (!transaction || transaction.orderIds.length === 0) return;
    if ((transaction.disputedChargeIds ?? []).includes(dispute.id)) return;

    const disputeAmount = this.round(fromStripeAmount(dispute.amount ?? 0, dispute.currency ?? transaction.currency));
    if (disputeAmount <= 0) return;

    // Also appends a real `disputes[]` entry (separate from the replay-guard
    // `disputedChargeIds` above) — powers the seller dashboard's "N order(s)
    // need your dispute response" task (mirrors Shopify Home's "Submit
    // evidence for chargebacks" order task), which previously had no
    // surface at all beyond the silent ledger reversal.
    const storeIds = await this.resolveStoreIdsForOrders(transaction.orderIds);
    const dueBy = dispute.evidence_details?.due_by ? new Date(dispute.evidence_details.due_by * 1000) : null;

    await paymentTransactionModel.findByIdAndUpdate(transaction._id, {
      $addToSet: { disputedChargeIds: dispute.id },
      $push: {
        disputes: {
          disputeId: dispute.id,
          status: dispute.status || 'needs_response',
          reason: dispute.reason ?? null,
          amount: disputeAmount,
          currency: (dispute.currency || 'usd').toUpperCase(),
          storeIds,
          evidenceDueBy: dueBy,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    });
    await this.reverseSellerLedgerForOrders(transaction.orderIds, disputeAmount, 'Stripe dispute/chargeback');
    if (transaction.settledViaConnect) await this.reverseDisputedTransfer(transaction, dispute);
    emitOrdersDisputed(transaction.orderIds); // digital downloads / courses of these orders stop until the seller restores them

    // Real, actionable notification — previously a dispute only ever showed
    // up as a silent ledger reversal + the "Needs Attention" count; a seller
    // had no push/notification-feed signal that a new dispute exists at all.
    for (const storeId of storeIds) {
      const store = await this.databaseService.repositories.storeModel.findById(storeId).select('sellerId timezone country').lean();
      if (!store) continue;
      this.notificationsService
        .notify({
          recipientId: (store as any).sellerId,
          recipientRole: 'seller',
          storeId,
          type: NOTIFICATION_TYPES.DISPUTE_OPENED,
          title: 'New payment dispute',
          body: `A buyer disputed a ${disputeAmount} ${(dispute.currency || 'usd').toUpperCase()} charge${dueBy ? ` — evidence due by ${formatStoreDate(dueBy, store as any)}` : ''}.`,
          data: { disputeId: dispute.id, storeId },
        })
        .catch(() => {});
    }
  }

  /**
   * On a destination charge Stripe takes a disputed amount out of the PLATFORM balance while the seller keeps the
   * transfer — so the disputed share is pulled back from the seller's account (and given back if the dispute is won).
   */
  private async reverseDisputedTransfer(transaction: any, dispute: any): Promise<void> {
    if (!this.stripe) return;
    try {
      const charge: any = await this.stripe.charges.retrieve(typeof dispute.charge === 'string' ? dispute.charge : dispute.charge.id);
      const transferId = typeof charge.transfer === 'string' ? charge.transfer : charge.transfer?.id;
      if (!transferId || !(charge.amount > 0)) return;
      const transfer: any = await this.stripe.transfers.retrieve(transferId);
      const amount = Math.min(transfer.amount - (transfer.amount_reversed ?? 0), Math.round((transfer.amount * dispute.amount) / charge.amount));
      if (!(amount > 0)) return;
      const reversal: any = await this.stripe.transfers.createReversal(transferId, { amount }, { idempotencyKey: `dispute-reversal-${dispute.id}` });
      await this.databaseService.repositories.paymentTransactionModel.updateOne(
        { _id: transaction._id, 'disputes.disputeId': dispute.id },
        { $set: {
          'disputes.$.transferReversalId': reversal.id,
          'disputes.$.reversedMinorAmount': amount,
          'disputes.$.transferCurrency': transfer.currency,
          'disputes.$.transferDestination': typeof transfer.destination === 'string' ? transfer.destination : transfer.destination?.id,
        } },
      );
    } catch (err: any) {
      await this.activityLogService.log({
        storeId: 'platform', category: 'finance', action: 'dispute_transfer_reversal_failed',
        description: `Could not take disputed money back from the seller for dispute ${dispute.id}: ${err?.message}`,
        actorId: 'system', actorRole: 'system', isSecurityAlert: true, targetId: String(transaction._id), targetType: 'payment',
      });
    }
  }

  private async restoreDisputedTransfer(entry: any): Promise<void> {
    if (!this.stripe || !(entry.reversedMinorAmount > 0) || !entry.transferDestination) return;
    try {
      // The idempotency key makes a redelivered "won" event harmless.
      await this.stripe.transfers.create(
        { amount: entry.reversedMinorAmount, currency: entry.transferCurrency, destination: entry.transferDestination },
        { idempotencyKey: `dispute-restore-${entry.disputeId}` },
      );
    } catch (err: any) {
      await this.activityLogService.log({
        storeId: 'platform', category: 'finance', action: 'dispute_transfer_restore_failed',
        description: `Dispute ${entry.disputeId} was won but returning the money to the seller failed: ${err?.message}`,
        actorId: 'system', actorRole: 'system', isSecurityAlert: true, targetId: entry.disputeId, targetType: 'payment',
      });
    }
  }

  /**
   * `charge.dispute.updated`/`charge.dispute.closed` — Stripe's own dispute
   * status transitions (evidence submitted → 'under_review', final outcome
   * → 'won'/'lost'/'warning_closed'). Updates the matching `disputes[]`
   * entry's `status` in place so the dashboard's open-dispute count
   * automatically drops off once a dispute is no longer actionable.
   */
  private async handleChargeDisputeStatusChange(dispute: any) {
    const { paymentTransactionModel } = this.databaseService.repositories;
    const transaction = await paymentTransactionModel.findOneAndUpdate(
      { 'disputes.disputeId': dispute.id },
      { $set: { 'disputes.$.status': dispute.status, 'disputes.$.updatedAt': new Date() } },
    );
    if (!transaction) return;

    const entry = (transaction.disputes ?? []).find((d: any) => d.disputeId === dispute.id);
    if (!entry) return;
    if (dispute.status === 'won') await this.restoreDisputedTransfer(entry);
    for (const storeId of entry.storeIds ?? []) {
      const store = await this.databaseService.repositories.storeModel.findById(storeId).select('sellerId timezone country').lean();
      if (!store) continue;
      this.notificationsService
        .notify({
          recipientId: (store as any).sellerId,
          recipientRole: 'seller',
          storeId,
          type: NOTIFICATION_TYPES.DISPUTE_UPDATED,
          title: 'Dispute status updated',
          body: `A dispute is now "${String(dispute.status).replace(/_/g, ' ')}".`,
          data: { disputeId: dispute.id, storeId },
        })
        .catch(() => {});
    }
  }

  /** Resolves the distinct set of storeIds a batch of orderIds belongs to (via each order's own `sellerOrders[].storeId`). */
  private async resolveStoreIdsForOrders(orderIds: string[]): Promise<string[]> {
    const { orderModel } = this.databaseService.repositories;
    const orders = await orderModel.find({ _id: { $in: orderIds }, isDelete: false }).select('sellerOrders.storeId').lean();
    const storeIds = new Set<string>();
    for (const order of orders as any[]) {
      for (const so of order.sellerOrders ?? []) storeIds.add(so.storeId);
    }
    return [...storeIds];
  }

  /**
   * Real, actionable signal for the store dashboard's "Needs Attention"
   * card — how many currently-open disputes (Stripe status
   * 'needs_response'/'warning_needs_response' — genuinely awaiting the
   * seller's evidence submission, not merely "under review") this store has
   * right now.
   */
  async getOpenDisputeCount(storeId: string, sellerId: string): Promise<number> {
    await verifyStoreOwnershipStrict(this.databaseService.repositories.storeModel, storeId, sellerId);
    const { paymentTransactionModel } = this.databaseService.repositories;
    return paymentTransactionModel.countDocuments({
      disputes: { $elemMatch: { storeIds: storeId, status: { $in: ['needs_response', 'warning_needs_response'] } } },
    });
  }

  /** Real "Disputes" list for the seller dashboard — closes the previously-
   *  disclosed gap where only an open-dispute COUNT existed, no detail view.
   *  Flattens every store-scoped `disputes[]` entry across every
   *  `PaymentTransaction`, newest first. */
  async listDisputes(storeId: string, sellerId: string, status?: string) {
    await verifyStoreOwnershipStrict(this.databaseService.repositories.storeModel, storeId, sellerId);
    const { paymentTransactionModel } = this.databaseService.repositories;
    const match: Record<string, unknown> = { storeIds: storeId };
    if (status) match.status = status;

    const transactions = await paymentTransactionModel
      .find({ disputes: { $elemMatch: match } })
      .select('disputes orderIds stripePaymentIntentId')
      .lean();

    const rows: any[] = [];
    for (const t of transactions as any[]) {
      for (const d of t.disputes ?? []) {
        if (!d.storeIds?.includes(storeId)) continue;
        if (status && d.status !== status) continue;
        rows.push({ ...d, orderIds: t.orderIds, stripePaymentIntentId: t.stripePaymentIntentId });
      }
    }
    rows.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return rows;
  }

  /** Real Stripe evidence submission — `stripe.disputes.update` with
   *  `submit: true` files the dispute for Stripe's review (never a local-
   *  only "acknowledged" flag). Stripe's own `charge.dispute.updated`
   *  webhook (handleChargeDisputeStatusChange, above) is what actually
   *  advances the locally-tracked `status` afterward — this call doesn't
   *  optimistically set it here, to avoid drifting from Stripe's own truth. */
  async submitDisputeEvidence(
    storeId: string,
    sellerId: string,
    disputeId: string,
    evidence: { productDescription?: string; customerCommunication?: string; shippingDocumentation?: string; uncategorizedText?: string },
  ) {
    await verifyStoreOwnershipStrict(this.databaseService.repositories.storeModel, storeId, sellerId);
    const stripe = this.assertStripeConfigured();

    const { paymentTransactionModel } = this.databaseService.repositories;
    const transaction = await paymentTransactionModel.findOne({
      disputes: { $elemMatch: { disputeId, storeIds: storeId } },
    }).select('disputes');
    if (!transaction) throw new BadRequestException('Dispute not found for this store');

    const hasContent = Object.values(evidence).some((v) => v && v.trim());
    if (!hasContent) throw new BadRequestException('At least one piece of evidence is required');

    await stripe.disputes.update(disputeId, {
      evidence: {
        product_description: evidence.productDescription || undefined,
        customer_communication: evidence.customerCommunication || undefined,
        shipping_documentation: evidence.shippingDocumentation || undefined,
        uncategorized_text: evidence.uncategorizedText || undefined,
      },
      submit: true,
    });

    return { success: true, message: 'Evidence submitted to Stripe for review' };
  }

  /**
   * `charge.succeeded` — captures Stripe Radar's own real risk assessment
   * for this charge (never touches the ledger, purely informational). Not
   * gated on the transaction's own status (this event can arrive slightly
   * before or after `payment_intent.succeeded`), so this is a plain
   * best-effort metadata write keyed only by the payment intent id.
   */
  private async captureChargeRiskLevel(charge: any) {
    const paymentIntentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
    const riskLevel = charge.outcome?.risk_level;
    if (!paymentIntentId || !riskLevel) return;

    await this.databaseService.repositories.paymentTransactionModel.updateOne(
      { stripePaymentIntentId: paymentIntentId },
      { $set: { riskLevel } },
    );
  }

  /**
   * Real, actionable signal for the store dashboard's "Needs Attention"
   * card — mirrors Shopify Home's "Review high-risk orders" order task.
   * "Needs review" = Stripe Radar flagged the charge 'elevated'/'highest'
   * AND the underlying seller order hasn't shipped yet (`pending`/
   * `processing`) — once fulfilled/cancelled/refunded there is nothing left
   * to review before it goes out the door, so the count naturally clears
   * itself without a separate "reviewed" flag to maintain.
   */
  async getHighRiskOrderCount(storeId: string, sellerId: string): Promise<number> {
    await verifyStoreOwnershipStrict(this.databaseService.repositories.storeModel, storeId, sellerId);
    const { paymentTransactionModel, orderModel } = this.databaseService.repositories;

    const riskyTx = await paymentTransactionModel
      .find({ riskLevel: { $in: ['elevated', 'highest'] }, orderIds: { $exists: true, $ne: [] } })
      .select('orderIds')
      .sort({ createdAt: -1 })
      .limit(500)
      .lean();
    const orderIds = [...new Set((riskyTx as any[]).flatMap((t) => t.orderIds))];
    if (orderIds.length === 0) return 0;

    return orderModel.countDocuments({
      _id: { $in: orderIds },
      isDelete: false,
      sellerOrders: { $elemMatch: { storeId, status: { $in: ['pending', 'processing'] } } },
    });
  }

  /**
   * Distributes a charge-level refund/dispute amount across every affected
   * sellerOrder, proportional to its share of the orders' combined total.
   * `refundAmountTotal` is always in the ORDER's own currency (Stripe only
   * ever processes USD checkouts in this codebase — see initiatePayment's
   * currency-rail guard — so this is always USD). Each seller's share is
   * then converted from that order currency into THEIR OWN settlement
   * currency (so.settlementCurrency) using the order's own frozen
   * fxSnapshots before being recorded against their wallet — a seller
   * priced in PKR must never have their ledger debited in USD.
   */
  private async reverseSellerLedgerForOrders(orderIds: string[], refundAmountTotal: number, reason: string) {
    const { orderModel } = this.databaseService.repositories;
    const orders = await orderModel.find({ _id: { $in: orderIds }, isDelete: false }).lean();
    if (orders.length === 0) return;

    const grandTotal = (orders as any[]).reduce((s: number, o: any) => s + o.totalAmount, 0);
    if (grandTotal <= 0) return;

    for (const order of orders as any[]) {
      for (const so of order.sellerOrders) {
        // A Connect-settled sellerOrder never touched the internal balance (the Stripe-side reversal already happened via
        // refundStripePaymentIntent's reverse_transfer). recordRefund still records it as an informational refund row —
        // no balance movement — so finance revenue/refunds/tax match what really happened.
        const shareInOrderCurrency = this.round((so.subtotal / grandTotal) * refundAmountTotal);
        if (shareInOrderCurrency <= 0) continue;
        const settlementCurrency = so.settlementCurrency ?? order.currency ?? 'USD';
        const share = this.exchangeRateService.convertWithSnapshots(
          shareInOrderCurrency,
          order.currency || 'USD',
          settlementCurrency,
          (order.fxSnapshots as any) ?? [],
        );
        try {
          await this.financeService.recordRefund(
            so.storeId, so.sellerId, order._id.toString(), share,
            'system', 'system',
            { description: `${reason} — Order #${order._id}`, targetType: 'order', currency: settlementCurrency },
          );
        } catch (err: any) {
          console.error(`${reason} ledger reversal failed:`, err?.message, { orderId: order._id, storeId: so.storeId });
        }
      }
    }
  }

  /** Turns a succeeded PaymentIntent into real order(s), idempotently.
   *  Shared by the webhook handler and `getPaymentStatus`'s polling
   *  fallback — the `findOneAndUpdate({status:'pending'})` guard means
   *  whichever caller gets there first wins; the other sees no matching
   *  document and just returns the already-finalized order ids. */
  /** Fetches order docs by id and shapes them the same way COD orders are
   *  shaped (`formatOrder`) — the frontend's order-success screen renders
   *  Stripe and COD orders identically, so both paths must hand it the same shape. */
  private async formatOrdersByIds(orderIds: string[]) {
    if (!orderIds.length) return [];
    const { orderModel } = this.databaseService.repositories;
    const orders = await orderModel
      .find({ _id: { $in: orderIds }, isDelete: false })
      .lean();
    return orders.map((o: any) => this.formatOrder(o));
  }

  /** `paymentIntent` is the full Stripe object (from the webhook event or a
   *  direct `retrieve()`), not just an id — its own `amount`/`currency` are
   *  cross-checked against the stored Checkout below before any order is
   *  created, so a bug elsewhere in the amount-computation path can never
   *  silently produce an order whose value disagrees with what Stripe
   *  actually confirmed it charged. */
  private async finalizePaymentIntent(
    paymentIntent: { id: string; amount?: number; currency?: string },
  ): Promise<{ orderIds: string[] } | null> {
    const paymentIntentId = paymentIntent.id;
    const {
      checkoutModel,
      paymentTransactionModel,
      orderModel,
      addressModel,
      cartModel,
    } = this.databaseService.repositories;

    // Matches BOTH a first-ever automatic-capture success ('pending' — the
    // overwhelming default case, unchanged) AND a manual-capture order's
    // real Stripe capture completing ('authorized' — see
    // `authorizePaymentIntent`, which is what put it in that state). Both
    // land here because Stripe fires the identical `payment_intent.succeeded`
    // event for either — an auto-captured charge succeeding immediately, or
    // a manual-capture PaymentIntent finishing a real `capture()` call.
    const transaction = await paymentTransactionModel.findOneAndUpdate(
      {
        stripePaymentIntentId: paymentIntentId,
        // 'failed' too: a payment reported as failed can still succeed on a retry, and that money must not be lost.
        status: { $in: ['pending', 'authorized', 'failed'] },
        isDelete: false,
      },
      { status: 'completed', paidAt: new Date() },
      { new: true },
    );

    if (!transaction) {
      const existing = await paymentTransactionModel.findOne({
        stripePaymentIntentId: paymentIntentId,
        isDelete: false,
      });
      return existing?.status === 'completed'
        ? { orderIds: existing.orderIds }
        : null;
    }

    // The order(s) already exist — this transaction was 'authorized', which
    // only ever happens after `authorizePaymentIntent` already ran
    // `createOrder` once. This `payment_intent.succeeded` delivery is the
    // CAPTURE completing, not the first creation — finish it by flipping the
    // existing orders to paid, never by creating a second set of orders.
    if (transaction.orderIds.length > 0) {
      await this.markOrdersCaptured(transaction.orderIds);
      return { orderIds: transaction.orderIds };
    }

    const checkout = await checkoutModel.findOne({
      _id: transaction.checkoutId,
      isDelete: false,
    });
    if (!checkout) return { orderIds: transaction.orderIds };
    const unusable = await this.whyPaymentCannotBeUsed(transaction, checkout);
    if (unusable) return this.autoRefundUnfulfillable(transaction, checkout, paymentIntentId, unusable.reason, false, unusable.paidElsewhere, false);
    if (checkout.status === 'completed') return { orderIds: transaction.orderIds };

    // Amount/currency safety net: what Stripe confirms it actually charged
    // must match what this checkout's own record says it should have
    // charged. A mismatch here means something upstream (a bug, a race, a
    // corrupted request) diverged from what was authorized — refuse to
    // create an order from it and surface it as a security alert rather
    // than silently trusting either side.
    if (typeof paymentIntent.amount === 'number' && typeof paymentIntent.currency === 'string') {
      const expectedAmountCents = toStripeAmount(transaction.amount, checkout.currency);
      const expectedCurrency = (checkout.currency || 'USD').toUpperCase();
      const actualCurrency = paymentIntent.currency.toUpperCase();
      if (paymentIntent.amount !== expectedAmountCents || actualCurrency !== expectedCurrency) {
        await paymentTransactionModel.findByIdAndUpdate(transaction._id, { status: 'pending', paidAt: null });
        await this.activityLogService.log({
          storeId: 'platform',
          category: 'finance',
          action: 'payment_amount_currency_mismatch',
          description: `Stripe confirmed ${paymentIntent.amount} ${actualCurrency} but checkout ${checkout._id} expected ${expectedAmountCents} ${expectedCurrency} — order NOT created, needs manual review`,
          actorId: 'system',
          actorRole: 'system',
          isSecurityAlert: true,
          targetId: checkout._id.toString(),
          targetType: 'checkout',
        });
        throw new BadRequestException('Payment amount/currency mismatch — this charge requires manual review');
      }
    }

    // A 'digital_only' transaction means this Stripe charge only covered the
    // digital items of a mixed cart — the physical items are unpaid/COD,
    // collected by the courier on delivery. Everything else (full-checkout
    // Stripe payments, digital-only carts) pays 'stripe'/paid on both sides.
    const digitalPayment = { paymentType: 'stripe', isPaid: true };
    const physicalPayment = transaction.paymentScope === 'digital_only'
      ? { paymentType: 'cash_on_delivery', isPaid: false }
      : { paymentType: 'stripe', isPaid: true };

    // Only ever set when initiatePayment gated this charge to a single-store
    // checkout and routed it via Stripe Connect — that gate guarantees every
    // item in `checkout.items` shares the same storeId, so the first item's
    // is safe to use here.
    const connectInfo = transaction.settledViaConnect && transaction.stripeConnectedAccountId
      ? {
          storeId: checkout.items[0]?.storeId,
          accountId: transaction.stripeConnectedAccountId,
          applicationFee: transaction.applicationFeeAmount ?? 0,
          feeCurrency: transaction.currency ?? checkout.currency,
        }
      : null;

    let orders: any[];
    try {
      orders = await this.createOrder(transaction.userId, checkout, orderModel, addressModel, physicalPayment, digitalPayment, undefined, connectInfo);
    } catch (err: any) {
      // The money is taken but the last unit is gone: retrying can never succeed, so refund the buyer in full
      // (idempotent) instead of leaving a paid-but-no-order checkout and a webhook that Stripe retries forever.
      if (err instanceof StockUnavailableException) {
        return this.autoRefundUnfulfillable(transaction, checkout, paymentIntentId, err.message, false);
      }
      await paymentTransactionModel.findByIdAndUpdate(transaction._id, {
        status: 'pending',
        paidAt: null,
      });
      console.error(
        'createOrder failed while finalizing payment:',
        err?.message,
        {
          checkoutId: checkout._id,
          paymentIntentId,
        },
      );
      throw new BadRequestException('Order creation failed, will retry');
    }

    await paymentTransactionModel.findByIdAndUpdate(transaction._id, {
      orderIds: orders.map((o: any) => o._id.toString()),
    });
    await checkoutModel.findByIdAndUpdate(checkout._id, {
      status: 'completed',
    });
    await this.removeCheckedOutItemsFromCart(
      transaction.userId,
      checkout,
      cartModel,
    );

    // Seller notifications are already sent inside `createOrder()` above —
    // no need to duplicate that here.
    return { orderIds: orders.map((o: any) => o._id.toString()) };
  }

  /**
   * A buyer's Stripe payment succeeded but the order can't be created because the stock ran out in the meantime
   * (Shopify never leaves the buyer paid with no order). Gives the money back right away: a normal charge is
   * refunded in full (stable idempotency key → a webhook redelivery can never refund twice); a manual-capture
   * authorization is simply cancelled (nothing was captured). Marks the transaction 'refunded', cancels the
   * checkout, tells the buyer and raises an alert for the platform. If the refund itself fails the transaction
   * goes back to 'pending' and the error is rethrown, so Stripe's webhook retry tries the refund again.
   */
  private async autoRefundUnfulfillable(
    transaction: any,
    checkout: any,
    paymentIntentId: string,
    reason: string,
    isAuthorizationOnly: boolean,
    // Another payment already placed this checkout's order: leave the checkout as it is.
    keepCheckout = false,
    soldOut = true,
  ): Promise<{ orderIds: string[] }> {
    const { paymentTransactionModel, checkoutModel } = this.databaseService.repositories;
    try {
      if (isAuthorizationOnly) {
        if (!this.stripe) throw new Error('Stripe is not configured');
        await this.stripe.paymentIntents.cancel(paymentIntentId, { cancellation_reason: 'abandoned' }, { idempotencyKey: `auto-cancel-${transaction._id}` } as any);
      } else {
        const refund = await this.refundStripePaymentIntent(paymentIntentId, transaction.amount, `auto-refund-no-stock-${transaction._id}`);
        if (!refund) throw new Error('Stripe is not configured');
      }
    } catch (err: any) {
      await paymentTransactionModel.findByIdAndUpdate(transaction._id, { status: 'pending', paidAt: null });
      await this.activityLogService.log({
        storeId: 'platform',
        category: 'finance',
        action: 'payment_auto_refund_failed',
        description: `Buyer paid but no order can be placed (${reason}) AND the automatic refund failed for checkout ${checkout._id} / ${paymentIntentId}: ${err?.message} — will retry; refund manually if it keeps failing`,
        actorId: 'system', actorRole: 'system', isSecurityAlert: true,
        targetId: String(checkout._id), targetType: 'checkout',
      });
      throw new BadRequestException('Automatic refund failed, will retry');
    }

    await paymentTransactionModel.findByIdAndUpdate(transaction._id, { status: 'refunded' });
    if (!keepCheckout) await checkoutModel.findByIdAndUpdate(checkout._id, { status: 'cancelled' });

    await this.activityLogService.log({
      storeId: String(checkout.items?.[0]?.storeId ?? 'platform'),
      category: 'finance',
      action: 'payment_auto_refunded',
      description: `A buyer's payment could not be used (${reason}); the payment of ${transaction.amount} ${checkout.currency} was automatically ${isAuthorizationOnly ? 'released' : 'refunded'} and no order was created from it`,
      actorId: 'system', actorRole: 'system', isSecurityAlert: true,
      targetId: String(checkout._id), targetType: 'checkout',
    });
    this.notificationsService.notify({
      recipientId: String(transaction.userId),
      recipientRole: 'user',
      type: NOTIFICATION_TYPES.REFUND_ISSUED,
      title: keepCheckout || !soldOut ? 'Payment returned' : 'Item sold out — payment returned',
      body: `Your payment of ${transaction.amount} ${checkout.currency} has been ${isAuthorizationOnly ? 'released' : 'refunded in full'}: ${reason}.`,
      data: { checkoutId: String(checkout._id) },
    }).catch(() => undefined);

    return { orderIds: [] };
  }

  /**
   * `payment_intent.amount_capturable_updated` — fires once a manual-capture
   * PaymentIntent's authorization succeeds (card valid, funds held, nothing
   * charged yet). Only ever reached for a store with
   * `Store.paymentCaptureMethod === 'manual'` (see `initiatePayment`'s
   * `capture_method` gate) — every automatic-capture checkout (the default)
   * never emits this event at all, so this method is a strict addition with
   * zero effect on the existing path.
   *
   * Creates the real order NOW, same as an automatic-capture success would —
   * a manual-capture seller needs to actually see the order (to decide
   * whether to fulfill/capture it) well before the money is taken, exactly
   * like Shopify's own "Authorized" order state. `isPaid` stays false and
   * `paymentStatus` is 'authorized' until a real Stripe capture happens (see
   * `captureOrderPayment` and `finalizePaymentIntent`'s
   * `transaction.orderIds.length > 0` branch, which finishes this once
   * captured).
   */
  private async authorizePaymentIntent(
    paymentIntent: { id: string; amount?: number; currency?: string },
  ): Promise<void> {
    const paymentIntentId = paymentIntent.id;
    const { checkoutModel, paymentTransactionModel, orderModel, addressModel, cartModel } =
      this.databaseService.repositories;

    const transaction = await paymentTransactionModel.findOneAndUpdate(
      { stripePaymentIntentId: paymentIntentId, status: { $in: ['pending', 'failed'] }, isDelete: false },
      { status: 'authorized' },
      { new: true },
    );
    // No match = either already authorized (redelivered webhook — the first
    // findOneAndUpdate already flipped it out of 'pending') or genuinely not
    // ours; either way there's nothing new to do.
    if (!transaction) return;

    const checkout = await checkoutModel.findOne({ _id: transaction.checkoutId, isDelete: false });
    if (!checkout) return;
    const unusable = await this.whyPaymentCannotBeUsed(transaction, checkout);
    if (unusable) {
      await this.autoRefundUnfulfillable(transaction, checkout, paymentIntentId, unusable.reason, true, unusable.paidElsewhere, false);
      return;
    }
    if (checkout.status === 'completed') return;

    // Same amount/currency safety net as `finalizePaymentIntent` — a
    // mismatch here must never silently create an order either.
    if (typeof paymentIntent.amount === 'number' && typeof paymentIntent.currency === 'string') {
      const expectedAmountCents = toStripeAmount(transaction.amount, checkout.currency);
      const expectedCurrency = (checkout.currency || 'USD').toUpperCase();
      const actualCurrency = paymentIntent.currency.toUpperCase();
      if (paymentIntent.amount !== expectedAmountCents || actualCurrency !== expectedCurrency) {
        await paymentTransactionModel.findByIdAndUpdate(transaction._id, { status: 'pending' });
        await this.activityLogService.log({
          storeId: 'platform',
          category: 'finance',
          action: 'payment_amount_currency_mismatch',
          description: `Stripe authorized ${paymentIntent.amount} ${actualCurrency} but checkout ${checkout._id} expected ${expectedAmountCents} ${expectedCurrency} — order NOT created, needs manual review`,
          actorId: 'system',
          actorRole: 'system',
          isSecurityAlert: true,
          targetId: checkout._id.toString(),
          targetType: 'checkout',
        });
        throw new BadRequestException('Payment amount/currency mismatch — this charge requires manual review');
      }
    }

    // Manual capture is only ever offered for a single-store, pay-in-full
    // checkout (see `initiatePayment`'s gate) — there is no digital_only/
    // split-payment branch to consider here, unlike `finalizePaymentIntent`.
    const paymentInfo = { paymentType: 'stripe', isPaid: false, paymentStatus: 'authorized' };

    let orders: any[];
    try {
      const connectInfo = transaction.settledViaConnect && transaction.stripeConnectedAccountId
        ? {
            storeId: checkout.items[0]?.storeId,
            accountId: transaction.stripeConnectedAccountId,
            applicationFee: transaction.applicationFeeAmount ?? 0,
            feeCurrency: transaction.currency ?? checkout.currency,
          }
        : null;
      orders = await this.createOrder(transaction.userId, checkout, orderModel, addressModel, paymentInfo, paymentInfo, undefined, connectInfo);
    } catch (err: any) {
      if (err instanceof StockUnavailableException) {
        await this.autoRefundUnfulfillable(transaction, checkout, paymentIntentId, err.message, true);
        return;
      }
      await paymentTransactionModel.findByIdAndUpdate(transaction._id, { status: 'pending' });
      console.error('createOrder failed while authorizing payment:', err?.message, {
        checkoutId: checkout._id, paymentIntentId,
      });
      throw new BadRequestException('Order creation failed, will retry');
    }

    await paymentTransactionModel.findByIdAndUpdate(transaction._id, {
      orderIds: orders.map((o: any) => o._id.toString()),
    });
    await checkoutModel.findByIdAndUpdate(checkout._id, { status: 'completed' });
    await this.removeCheckedOutItemsFromCart(transaction.userId, checkout, cartModel);
    // Seller notifications (real "new order" push) already fire inside
    // `createOrder()` — a manual-capture seller sees it exactly like any
    // other new order, just with an "Authorized" payment badge instead of "Paid".
  }

  /**
   * Flips already-created orders from 'authorized' to genuinely 'paid' —
   * the real Stripe capture already happened by the time this runs (either
   * `captureOrderPayment`'s inline call right after a successful
   * `stripe.paymentIntents.capture()`, or the `payment_intent.succeeded`
   * webhook that same capture call triggers — both call this, and it's a
   * safe no-op on the second call via the `order.isPaid` guard below, so a
   * redelivered webhook or a slow webhook arriving after the inline call
   * both land here harmlessly).
   *
   * `capturedTotal` (omitted = full amount, the common case) is the REAL
   * amount Stripe actually captured across every order this PaymentIntent
   * covers (a single-store checkout can produce up to 2 — physical +
   * digital). When it's less than what was originally authorized (a
   * genuine partial capture — Shopify supports this too, e.g. an item
   * turned out to be out of stock), every order/sellerOrder's
   * money fields are scaled down by the same ratio BEFORE being marked
   * paid — critical correctness: `OrdersService.recordSale` later reads
   * `sellerOrder.settlementAmount` to credit the seller's ledger, and it
   * must never credit them for money that was authorized but never
   * actually captured.
   */
  private async markOrdersCaptured(orderIds: string[], capturedTotal?: number): Promise<void> {
    const { orderModel } = this.databaseService.repositories;
    const orders = await orderModel.find({ _id: { $in: orderIds }, isDelete: false });
    const unpaid = (orders as any[]).filter((o) => !o.isPaid);
    if (unpaid.length === 0) return;

    const originalTotal = unpaid.reduce((s, o) => s + o.totalAmount, 0);
    const isPartial = capturedTotal != null && originalTotal > 0 && capturedTotal < originalTotal - 0.01;
    const ratio = isPartial ? capturedTotal! / originalTotal : 1;

    for (const order of unpaid) {
      if (isPartial) {
        order.totalAmount = this.round(order.totalAmount * ratio);
        for (const so of order.sellerOrders) {
          so.settlementAmount = this.round(so.settlementAmount * ratio);
          so.subtotal = this.round(so.subtotal * ratio);
        }
      }
      order.isPaid = true;
      order.paymentStatus = 'paid';
      order.paidAt = new Date();
      await order.save();

      if (isPartial) {
        this.activityLogService.log({
          storeId: order.sellerOrders[0]?.storeId ?? 'platform',
          category: 'finance',
          action: 'payment_partially_captured',
          description: `Order #${order.orderNumber} — only ${this.round(order.totalAmount)} of the originally-authorized amount was captured; the rest was released back to the buyer.`,
          actorId: 'system',
          actorRole: 'system',
          targetId: order._id.toString(),
          targetType: 'order',
        });
      }
    }
  }

  /**
   * A manual-capture authorization was never captured in time and Stripe
   * itself canceled it (the ~7-day authorization window lapsed) — or a
   * seller/admin explicitly voided it via the Stripe Dashboard. No money was
   * ever taken, so there is nothing to reverse in the finance ledger (that
   * only ever gets credited later, on real fulfillment — see
   * OrdersService.updateSellerOrderStatus — and this order can now never
   * reach that point). Releases the physical-item stock reservation
   * (mirrors `createOrder`'s own reservation-rollback) and marks the
   * order(s) cancelled so they stop appearing as "awaiting capture".
   */
  private async handleAuthorizationCanceled(paymentIntent: { id: string }): Promise<void> {
    const { paymentTransactionModel, orderModel, productVariantModel } = this.databaseService.repositories;

    const transaction = await paymentTransactionModel.findOneAndUpdate(
      { stripePaymentIntentId: paymentIntent.id, status: 'authorized', isDelete: false },
      { status: 'failed' },
      { new: true },
    );
    if (!transaction || transaction.orderIds.length === 0) return;

    const orders = await orderModel.find({ _id: { $in: transaction.orderIds }, isDelete: false });
    for (const order of orders as any[]) {
      if (order.paymentStatus !== 'authorized') continue; // already resolved some other way

      for (const so of order.sellerOrders) {
        for (const rawItem of so.items) {
          if (rawItem.type !== 'physical' || !rawItem.variantId) continue;
          for (const line of stockLinesForItem(rawItem)) {
            await productVariantModel.updateOne(
              { _id: line.variantId },
              { $inc: { committedStock: -line.quantity } },
            );
          }
        }
        so.status = 'cancelled';
        so.cancelledAt = new Date();
        so.cancelReason = 'Payment authorization expired before capture';
        for (const item of so.items) item.status = 'cancelled';
      }
      order.paymentStatus = 'failed';
      order.orderStatus = deriveRollupStatus(order.sellerOrders.map((so: any) => so.status));
      await order.save();

      for (const so of order.sellerOrders) {
        this.notificationsService.notify({
          recipientId: so.sellerId,
          recipientRole: 'seller',
          storeId: so.storeId,
          type: NOTIFICATION_TYPES.ORDER_CANCELLED,
          title: 'Order cancelled — payment authorization expired',
          body: `Order #${order.orderNumber} was cancelled because the payment authorization wasn't captured in time.`,
          data: { orderId: order._id.toString() },
        }).catch(() => {});
      }
    }
  }

  /**
   * Seller-facing manual capture — the real "Capture Payment" action (see
   * PaymentController). Only ever valid for an order still 'authorized'
   * (Store.paymentCaptureMethod === 'manual'); calls the real Stripe
   * `paymentIntents.capture()` API — no ledger/notification logic lives
   * here directly, it's delegated to `markOrdersCaptured` (the same method
   * the webhook path uses) so both routes to "actually captured" can never
   * drift apart.
   *
   * `amountToCapture` (omitted = capture the full authorized amount) is a
   * real Stripe partial capture — Shopify supports this too (e.g. one item
   * in the order turned out to be unavailable, so the seller only wants to
   * charge for the rest). Stripe releases the un-captured remainder back to
   * the buyer and settles the PaymentIntent at the lower amount; a single
   * Stripe PaymentIntent can cover up to 2 of this codebase's orders
   * (physical + digital, from one single-store checkout — see
   * `initiatePayment`'s manual-capture gate), so the amount is validated
   * and scaled against their COMBINED authorized total, not just this one
   * order's.
   */
  async captureOrderPayment(sellerId: string, orderId: string, amountToCapture?: number): Promise<any> {
    const { orderModel, paymentTransactionModel } = this.databaseService.repositories;

    const order = await orderModel.findOne({ _id: orderId, isDelete: false });
    if (!order) throw new NotFoundException('Order not found');
    if (!order.sellerOrders.some((so: any) => so.sellerId === sellerId)) {
      throw new ForbiddenException('Unauthorized');
    }
    if (order.paymentStatus !== 'authorized') {
      throw new BadRequestException(`Cannot capture — this order's payment status is "${order.paymentStatus}", not "authorized"`);
    }

    const transaction = await paymentTransactionModel.findOne({
      orderIds: orderId, status: 'authorized', isDelete: false,
    });
    if (!transaction?.stripePaymentIntentId) {
      throw new BadRequestException('No authorized Stripe payment found for this order');
    }

    const coveredOrders = await orderModel.find({ _id: { $in: transaction.orderIds }, isDelete: false }).lean();
    const authorizedTotal = this.round((coveredOrders as any[]).reduce((s, o) => s + o.totalAmount, 0));
    // Cancelled lines (and the shipping of a fully cancelled sub-order) are never captured.
    const capturable = this.round(Math.max(0, authorizedTotal - this.cancelledValue(coveredOrders as any[])));
    if (!(capturable > 0)) throw new BadRequestException('Everything on this order was cancelled — there is nothing to capture.');

    if (amountToCapture != null && (!(amountToCapture > 0) || amountToCapture > capturable + 0.01)) {
      throw new BadRequestException(`Amount to capture must be between 0 and ${capturable.toFixed(2)}`);
    }
    const captureAmount = amountToCapture ?? capturable;
    const stripeParams: { amount_to_capture?: number } =
      captureAmount < authorizedTotal - 0.01 ? { amount_to_capture: toStripeAmount(captureAmount, transaction.currency) } : {};

    const stripe = this.assertStripeConfigured();
    try {
      await stripe.paymentIntents.capture(transaction.stripePaymentIntentId, stripeParams);
    } catch (err: any) {
      throw new BadRequestException(`Stripe capture failed: ${err?.message || 'unknown error'}`);
    }

    // Capture succeeded synchronously — finish immediately rather than
    // waiting for Stripe's own `payment_intent.succeeded` webhook round-trip
    // (that webhook still arrives and safely no-ops via markOrdersCaptured's
    // `order.isPaid` guard, in case this response is ever lost mid-flight).
    await paymentTransactionModel.updateOne(
      { _id: transaction._id },
      { status: 'completed', paidAt: new Date() },
    );
    // Only an amount the seller chose to reduce scales the order down; cancelled lines are already off it.
    const scaled = captureAmount < capturable - 0.01 ? this.round(authorizedTotal * (captureAmount / capturable)) : undefined;
    await this.markOrdersCaptured(transaction.orderIds, scaled);

    return { captured: true, orderIds: transaction.orderIds, capturedAmount: captureAmount };
  }

  private cancelledValue(orders: any[]): number {
    let value = 0;
    for (const order of orders) {
      for (const so of order.sellerOrders ?? []) {
        const items = so.items ?? [];
        for (const it of items) if (it.status === 'cancelled') value += (it.totalPrice ?? 0) + (it.taxUSD ?? 0);
        if (items.length && items.every((it: any) => it.status === 'cancelled')) value += (so.shippingFee ?? 0) + (so.tipAmount ?? 0);
      }
    }
    return this.round(value);
  }

  /** After a cancel: if no line is left on any order behind an authorized card payment, give the hold back. */
  async releaseAuthorizationIfNothingLeft(orderId: string): Promise<boolean> {
    const { orderModel, paymentTransactionModel } = this.databaseService.repositories;
    const transaction: any = await paymentTransactionModel.findOne({ orderIds: orderId, status: 'authorized', isDelete: false });
    if (!transaction?.stripePaymentIntentId) return false;
    const orders: any[] = await orderModel.find({ _id: { $in: transaction.orderIds }, isDelete: false }).lean();
    const somethingLeft = orders.some((o) => (o.sellerOrders ?? []).some((so: any) => (so.items ?? []).some((it: any) => it.status !== 'cancelled')));
    if (somethingLeft) return false;
    await this.assertStripeConfigured().paymentIntents.cancel(transaction.stripePaymentIntentId);
    await paymentTransactionModel.updateOne({ _id: transaction._id }, { status: 'failed' });
    await orderModel.updateMany({ _id: { $in: transaction.orderIds }, isDelete: false }, { $set: { paymentStatus: 'failed' } });
    return true;
  }

  /** Real count for the store dashboard's "Needs Attention" card — orders sitting in 'authorized' (manual-capture, not yet captured). */
  async getAwaitingCaptureCount(storeId: string, sellerId: string): Promise<number> {
    await verifyStoreOwnershipStrict(this.databaseService.repositories.storeModel, storeId, sellerId);
    const { orderModel } = this.databaseService.repositories;
    return orderModel.countDocuments({
      isDelete: false,
      paymentStatus: 'authorized',
      'sellerOrders.storeId': storeId,
    });
  }

  /** Generic-gateway equivalent of `finalizePaymentIntent` — for the new
   *  per-store payment module (`src/integrations`), whose webhook only ever
   *  reports a `providerSessionId` + success/failure, never a Stripe-shaped
   *  PaymentIntent object. Idempotent the same way: the `findOneAndUpdate({
   *  status:'pending'})` guard means a redelivered webhook event (already
   *  deduped upstream by `IntegrationWebhookEventService`, but defense in
   *  depth costs nothing) just returns the already-finalized order ids
   *  instead of creating a second order.
   *
   *  Known, disclosed trade-off vs. the Stripe path: there is no
   *  amount/currency cross-check here, because `SafepayPaymentProvider.
   *  handleWebhook` doesn't surface a confirmed charged amount in its event
   *  payload today (only `currency`, not `amount`) — nothing to compare
   *  against. Revisit if a future provider's webhook does carry one. */
  /**
   * The amount a per-store gateway (Safepay/Stripe-integration/…) must
   * charge for a checkout, in `targetCurrency`: the checkout's FINAL payable
   * total (items − discounts + shipping + tax — `checkout.totalAmount`, the
   * same figure the order will record), converted from the checkout currency
   * with the checkout's own frozen FX snapshots. Previously the gateway
   * charged only the sum of item prices (no shipping, no tax) while the order
   * and the seller's ledger counted the full total. Returns the (possibly
   * extended) snapshot set so the caller can persist it with the transaction.
   */
  async computeGatewayCharge(
    checkout: { totalAmount: number; currency: string; fxSnapshots?: any[] },
    targetCurrency: string,
  ): Promise<{ amount: number; fxSnapshots: any[] }> {
    const fxSnapshots = await this.exchangeRateService.ensureCurrencyInSnapshots(
      (checkout.fxSnapshots as any) ?? [],
      targetCurrency,
    );
    const amount = this.exchangeRateService.convertWithSnapshots(
      checkout.totalAmount,
      checkout.currency,
      targetCurrency,
      fxSnapshots,
    );
    // Snapped to the currency's real minor unit (JPY/KRW are whole units, KWD three decimals): the gateway charges and
    // reports exactly that figure, so `assertGatewayPaymentMatches` compares like with like.
    return { amount: fromStripeAmount(toStripeAmount(amount, targetCurrency), targetCurrency), fxSnapshots };
  }

  /**
   * Cross-checks a gateway-reported successful payment against what we
   * expected to receive: the pending PaymentTransaction (created at initiate
   * with the exact charged amount/currency) must exist, belong to a checkout
   * that is single-store AND that store, and — when the gateway reports an
   * amount/currency — match. Throws BadRequestException on any mismatch so
   * the caller never finalizes an order for a forged, cross-store or
   * under-paid event.
   */
  async assertGatewayPaymentMatches(params: {
    providerSessionId: string;
    paymentType: string;
    storeId: string;
    paidAmount?: number;
    paidCurrency?: string;
  }): Promise<void> {
    const { paymentTransactionModel, checkoutModel } = this.databaseService.repositories;
    const txn = await paymentTransactionModel.findOne({
      providerSessionId: params.providerSessionId,
      paymentType: params.paymentType,
      isDelete: false,
    });
    if (!txn) throw new BadRequestException('Unknown payment session');

    const checkout = await checkoutModel.findOne({ _id: txn.checkoutId, isDelete: false }).select('items').lean();
    const storeIds = [...new Set(((checkout as any)?.items ?? []).map((i: any) => i.storeId))];
    if (storeIds.length !== 1 || storeIds[0] !== params.storeId) {
      throw new BadRequestException('Payment session does not belong to this store');
    }

    if (typeof params.paidAmount === 'number' && Math.abs(params.paidAmount - txn.amount) > 0.01) {
      throw new BadRequestException(`Payment amount mismatch (paid ${params.paidAmount}, expected ${txn.amount})`);
    }
    if (params.paidCurrency && txn.currency && params.paidCurrency.toUpperCase() !== String(txn.currency).toUpperCase()) {
      throw new BadRequestException(`Payment currency mismatch (paid ${params.paidCurrency}, expected ${txn.currency})`);
    }
  }

  async finalizeGatewayPayment(providerSessionId: string, paymentType: string, providerPaymentId?: string | null): Promise<{ orderIds: string[] } | null> {
    const { checkoutModel, paymentTransactionModel, orderModel, addressModel, cartModel } =
      this.databaseService.repositories;

    const transaction = await paymentTransactionModel.findOneAndUpdate(
      // 'failed' too: callers only get here after the gateway itself confirmed the money was paid.
      { providerSessionId, paymentType, status: { $in: ['pending', 'failed'] }, isDelete: false },
      { status: 'completed', paidAt: new Date(), ...(providerPaymentId ? { providerPaymentId: String(providerPaymentId) } : {}) },
      { new: true },
    );

    if (!transaction) {
      const existing = await paymentTransactionModel.findOne({ providerSessionId, paymentType, isDelete: false });
      return existing?.status === 'completed' ? { orderIds: existing.orderIds } : null;
    }

    const checkout = await checkoutModel.findOne({ _id: transaction.checkoutId, isDelete: false });
    if (!checkout) return { orderIds: transaction.orderIds };
    const unusable = await this.whyPaymentCannotBeUsed(transaction, checkout);
    if (unusable) {
      // No refund API: the transaction stays 'completed' with no order, and the alert says to refund by hand.
      await this.autoRefundGatewayUnfulfillable(transaction, checkout, unusable.reason, unusable.paidElsewhere, false);
      return { orderIds: [] };
    }
    if (checkout.status === 'completed') return { orderIds: transaction.orderIds };

    const paymentInfo = { paymentType, isPaid: true };

    let orders: any[];
    try {
      orders = await this.createOrder(transaction.userId, checkout, orderModel, addressModel, paymentInfo, paymentInfo);
    } catch (err: any) {
      if (err instanceof StockUnavailableException) {
        const refunded = await this.autoRefundGatewayUnfulfillable(transaction, checkout, err.message);
        if (refunded) return { orderIds: [] };
      }
      await paymentTransactionModel.findByIdAndUpdate(transaction._id, { status: 'pending', paidAt: null });
      console.error('createOrder failed while finalizing gateway payment:', err?.message, {
        checkoutId: checkout._id, providerSessionId, paymentType,
      });
      throw new BadRequestException('Order creation failed, will retry');
    }

    await paymentTransactionModel.findByIdAndUpdate(transaction._id, {
      orderIds: orders.map((o: any) => o._id.toString()),
    });
    await checkoutModel.findByIdAndUpdate(checkout._id, { status: 'completed' });
    await this.removeCheckedOutItemsFromCart(transaction.userId, checkout, cartModel);

    // A gateway that cannot tell us the paid amount (PayFast): the order is placed, but the seller is told on the order
    // to check the amount in the gateway account before shipping. Best effort: never undoes a placed order.
    const gatewayEntry = catalogEntry(paymentType);
    if (gatewayEntry?.amountVerified === false) {
      try {
        await orderModel.updateMany(
          { _id: { $in: orders.map((o: any) => o._id) } },
          { $push: { timeline: {
            type: 'payment',
            message: `Paid with ${gatewayEntry.label}. ${gatewayEntry.label} does not confirm the amount to us: please check that the amount in your ${gatewayEntry.label} account matches this order before you ship.`,
            actorId: null, actorRole: 'system', createdAt: new Date(),
          } } },
        );
      } catch (err: any) {
        console.error('Could not add the unverified-amount note to the order:', err?.message);
      }
    }

    // Seller notifications are already sent inside `createOrder()` above —
    // no need to duplicate that here (same as `finalizePaymentIntent`).
    return { orderIds: orders.map((o: any) => o._id.toString()) };
  }

  /**
   * A buyer paid through a seller's gateway but the last unit sold out before the order could be created (Shopify never
   * leaves the buyer paid with no order). When the gateway has a refund API the money goes back right away (stable key:
   * a redelivered webhook can never refund twice), the transaction becomes 'refunded', the checkout is cancelled and
   * the buyer is told. Returns false when the gateway cannot refund automatically (the caller keeps the old
   * "retry later" behaviour) after raising an alert so the seller can refund by hand.
   */
  private async autoRefundGatewayUnfulfillable(transaction: any, checkout: any, reason: string, keepCheckout = false, soldOut = true): Promise<boolean> {
    const { paymentTransactionModel, checkoutModel } = this.databaseService.repositories;
    const storeId = String(checkout.items?.[0]?.storeId ?? '');
    const result = await this.refundGatewayTransaction(transaction, storeId, transaction.amount, `auto-refund-no-stock-${transaction._id}`);
    if (result.status !== 'refunded') {
      await this.activityLogService.log({
        storeId: storeId || 'platform', category: 'finance', action: 'payment_auto_refund_failed',
        description: `Buyer paid through ${transaction.paymentType} but no order can be placed (${reason}) and the payment could not be refunded automatically for checkout ${checkout._id}: ${result.note}`,
        actorId: 'system', actorRole: 'system', isSecurityAlert: true,
        targetId: String(checkout._id), targetType: 'checkout',
      }).catch(() => undefined);
      return false;
    }
    await paymentTransactionModel.findByIdAndUpdate(transaction._id, { status: 'refunded' });
    if (!keepCheckout) await checkoutModel.findByIdAndUpdate(checkout._id, { status: 'cancelled' });
    await this.activityLogService.log({
      storeId: storeId || 'platform', category: 'finance', action: 'payment_auto_refunded',
      description: `A buyer's ${transaction.paymentType} payment could not be used (${reason}); ${result.note}; no order was created from it`,
      actorId: 'system', actorRole: 'system', isSecurityAlert: true,
      targetId: String(checkout._id), targetType: 'checkout',
    }).catch(() => undefined);
    this.notificationsService.notify({
      recipientId: String(transaction.userId),
      recipientRole: 'user',
      type: NOTIFICATION_TYPES.REFUND_ISSUED,
      title: keepCheckout || !soldOut ? 'Payment returned' : 'Item sold out — payment returned',
      body: `Your payment of ${transaction.amount} ${checkout.currency} has been refunded: ${reason}.`,
      data: { checkoutId: String(checkout._id) },
    }).catch(() => undefined);
    return true;
  }

  private readonly gatewayPollAt = new Map<string, number>();

  /** `checkout.session.*` event of a connected account -> reconcile the matching Stripe-Standard payment. */
  private async handleConnectedCheckoutEvent(accountId: string, session: any): Promise<void> {
    if (!session?.id) return;
    const integration: any = await this.databaseService.repositories.storeIntegrationModel
      .findOne({ provider: 'stripe_standard', 'config.accountId': accountId })
      .select('storeId')
      .lean();
    if (!integration?.storeId) return;
    await this.reconcileGatewaySession(String(integration.storeId), 'stripe_standard', String(session.id), 'stripe webhook');
  }

  /**
   * Asks a seller's gateway itself what happened to one payment session and acts on it exactly like its webhook would:
   * paid + amount/currency/store match -> order created (finalizeGatewayPayment, idempotent per session); failed ->
   * transaction failed so the buyer can retry. Throws on an amount/store mismatch (no order). Used by the stuck-payment
   * safety net, right after an Easypaisa app approval and by the buyer's return-page polling (gateways that need a
   * capture step on return, like PayPal, are only completed by this call).
   */
  async reconcileGatewaySession(storeId: string, providerKey: string, sessionId: string, source: string): Promise<'paid' | 'failed' | 'pending'> {
    const registry = this.moduleRef?.get(PaymentProviderRegistry, { strict: false });
    const integration: any = await this.databaseService.repositories.storeIntegrationModel.findOne({ storeId, type: 'payment', provider: providerKey as StoreIntegrationProvider });
    if (!registry || !integration || !registry.isSupported(integration.provider)) return 'pending';
    const status = await registry.resolve(integration.provider).verifyPayment(sessionId, toDecryptedPaymentConfig(integration)).catch(() => null);
    if (status?.status === 'paid') {
      await this.assertGatewayPaymentMatches({
        providerSessionId: sessionId,
        paymentType: integration.provider,
        storeId,
        paidAmount: status.amount,
        paidCurrency: status.currency,
      });
      await this.finalizeGatewayPayment(sessionId, integration.provider, status.paymentId);
      return 'paid';
    }
    if (status?.status === 'failed') {
      await this.failGatewayPayment(sessionId, integration.provider, `Gateway reported failed (${source})`);
      return 'failed';
    }
    return 'pending';
  }

  /** Marks a pending gateway transaction as failed — no order is ever
   *  created, and the checkout is left exactly as it was so the buyer can
   *  retry (same checkout, same or a different payment method). */
  async failGatewayPayment(providerSessionId: string, paymentType: string, reason?: string): Promise<void> {
    const { paymentTransactionModel } = this.databaseService.repositories;
    await paymentTransactionModel.findOneAndUpdate(
      { providerSessionId, paymentType, status: 'pending', isDelete: false },
      { status: 'failed' },
    );
    if (reason) {
      console.error(`Gateway payment failed: ${paymentType} / ${providerSessionId} — ${reason}`);
    }
  }

  /** Lets the app poll after `stripe.confirmPayment()` resolves client-side,
   *  since webhook delivery timing can't be relied on (and won't reach
   *  `localhost` in local dev without a tunnel/Stripe CLI at all). Actively
   *  re-checks Stripe if the webhook hasn't landed yet. Returns the same
   *  `orders` shape as `codPayment` so the order-success screen doesn't need
   *  a separate code path per payment method. */
  async getPaymentStatus(userId: string, checkoutId: string, opts?: { skipGatewayCheck?: boolean }) {
    if (!checkoutId) throw new BadRequestException('checkoutId is required');

    const { checkoutModel, paymentTransactionModel } =
      this.databaseService.repositories;

    const checkout = await checkoutModel.findOne({
      _id: checkoutId,
      userId,
      isDelete: false,
    });
    if (!checkout) throw new NotFoundException('Checkout not found');

    if (checkout.status === 'completed') {
      const transaction = await paymentTransactionModel.findOne({
        checkoutId,
        status: 'completed',
        isDelete: false,
      });
      const orders = await this.formatOrdersByIds(transaction?.orderIds ?? []);
      return { success: true, data: { status: 'completed', orders } };
    }

    if (await paymentTransactionModel.exists({ checkoutId, status: 'refunded', isDelete: false })) {
      return { success: true, data: { status: 'failed', orders: [], message: 'Your payment was refunded and no order was placed from it (an item sold out or your order changed). Please try again.' } };
    }

    // Seller-gateway payment still pending: ask the gateway NOW instead of waiting for its webhook (a webhook can be
    // late or never arrive; PayPal-style gateways are only completed by this check). Throttled per transaction.
    if (!opts?.skipGatewayCheck) {
      const gw: any = await paymentTransactionModel
        .findOne({
          checkoutId, status: 'pending', isDelete: false, providerSessionId: { $ne: null },
          paymentType: { $in: GATEWAY_PAYMENT_TYPES.filter((t) => t !== 'stripe') },
        })
        .sort({ createdAt: -1 })
        .select('paymentType providerSessionId')
        .lean();
      if (gw && Date.now() - (this.gatewayPollAt.get(String(gw._id)) ?? 0) > 3000) {
        if (this.gatewayPollAt.size > 500) this.gatewayPollAt.delete(this.gatewayPollAt.keys().next().value as string);
        this.gatewayPollAt.set(String(gw._id), Date.now());
        const outcome = await this.reconcileGatewaySession(String(checkout.items?.[0]?.storeId ?? ''), gw.paymentType, gw.providerSessionId, 'return page')
          .catch(() => 'pending' as const);
        if (outcome === 'paid') return this.getPaymentStatus(userId, checkoutId, { skipGatewayCheck: true });
      }
    }

    const pending = await paymentTransactionModel.findOne({
      checkoutId,
      status: 'pending',
      paymentType: 'stripe',
      isDelete: false,
    });

    if (this.stripe && pending?.stripePaymentIntentId) {
      try {
        const pi = await this.stripe.paymentIntents.retrieve(
          pending.stripePaymentIntentId,
        );
        if (pi.status === 'succeeded') {
          const result = await this.finalizePaymentIntent(pi);
          if (!result?.orderIds?.length) {
            // Paid but the item sold out → already refunded automatically (see autoRefundUnfulfillable).
            return { success: true, data: { status: 'failed', orders: [], message: 'Your payment was refunded and no order was placed from it (an item sold out or your order changed). Please try again.' } };
          }
          const orders = await this.formatOrdersByIds(result?.orderIds ?? []);
          return { success: true, data: { status: 'completed', orders } };
        }
        if (pi.status === 'canceled') {
          return { success: true, data: { status: 'failed', orders: [] } };
        }
      } catch (err: any) {
        console.error('getPaymentStatus Stripe retrieve failed:', err?.message);
      }
    }

    // Seller-gateway sessions (Safepay/JazzCash/PayFast/Easypaisa): when the buyer's latest attempt was reported
    // failed by the gateway, say so instead of leaving the return page waiting until it times out.
    const latest: any = await paymentTransactionModel
      .findOne({ checkoutId, isDelete: false })
      .sort({ createdAt: -1 })
      .select('status paymentType')
      .lean();
    if (latest?.status === 'failed' && latest.paymentType !== 'stripe') {
      return { success: true, data: { status: 'failed', orders: [], message: 'The payment was not approved, so no order was placed. You can try again or choose another payment method.' } };
    }

    return { success: true, data: { status: 'pending', orders: [] } };
  }

  // Remove ONLY the lines that were part of this checkout — a checkout created
  // from selected cart items must leave the unselected lines in the cart.
  private async removeCheckedOutItemsFromCart(
    userId: string,
    checkout: any,
    cartModel: any,
  ) {
    const purchasedLines = (checkout.items as any[]).map((i: any) => ({
      productId: i.productId,
      productVariantId: i.variantId,
    }));
    if (purchasedLines.length === 0) return;

    // Cart is store-scoped — pull the storeId off the checkout's own items
    // (already carried per-item on CheckoutItem) rather than needing a new
    // field, since every item in a checkout now belongs to one store.
    const storeId = (checkout.items as any[])[0]?.storeId;

    await cartModel.findOneAndUpdate(
      { userId, storeId, status: 'active', isDelete: false },
      { $pull: { items: { $or: purchasedLines } } },
    );
  }

  /**
   * Re-checks, right before money is taken, that every discount applied earlier in the checkout is STILL usable: the
   * coupon may have expired, been deactivated or been used up since it was applied (a limited coupon is only counted
   * when an order is placed), and store credit may have been spent elsewhere. Throws a readable error so the buyer can
   * remove the discount and continue — they are never charged a discounted total that can no longer be honored.
   */
  /**
   * Money has arrived for this checkout: may it still become an order? It may not when another payment already placed
   * the order, when the total was changed after this payment was started (a coupon or delivery option switched to pay
   * less), or when the gift card / store credit that lowered the total has since been spent elsewhere.
   */
  private async whyPaymentCannotBeUsed(transaction: any, checkout: any): Promise<{ reason: string; paidElsewhere: boolean } | null> {
    const placed: any[] = (await this.databaseService.repositories.orderModel?.find?.({ checkoutId: String(checkout._id), isDelete: false })) ?? [];
    if (checkout.status === 'completed') {
      return placed.length ? { reason: 'this order had already been placed with another payment', paidElsewhere: true } : null;
    }
    if (placed.length) return null; // a retry of the placement that created them
    if (this.amountNoLongerMatches(transaction, checkout)) {
      return { reason: 'the order total changed after this payment was started', paidElsewhere: false };
    }
    try {
      await this.assertPrepaidStillCovers(checkout);
    } catch (err: any) {
      if (!(err instanceof BadRequestException)) throw err;
      return { reason: 'the gift card or store credit on this order had already been used', paidElsewhere: false };
    }
    return null;
  }

  private amountNoLongerMatches(transaction: any, checkout: any): boolean {
    if (typeof checkout.totalAmount !== 'number' || typeof transaction.amount !== 'number') return false;
    const from = String(checkout.currency || 'USD');
    const to = String(transaction.currency || from);
    const snapshots = (transaction.fxSnapshots?.length ? transaction.fxSnapshots : checkout.fxSnapshots) ?? [];
    const convert = (n: number, currency: string, target: string) =>
      currency === target ? n : this.exchangeRateService.convertWithSnapshots(n, currency, target, snapshots as any);
    // Same arithmetic as initiatePayment, including the digital-only part of a split payment.
    const inCheckoutCurrency = transaction.paymentScope === 'digital_only'
      ? this.round(checkout.items.filter((i: any) => i.type === 'digital')
          .reduce((sum: number, i: any) => sum + convert(i.totalPrice + (i.taxUSD ?? 0), i.currency ?? from, from), 0))
      : checkout.totalAmount;
    const expected = toStripeAmount(convert(inCheckoutCurrency, from, to), to);
    return Math.abs(expected - toStripeAmount(transaction.amount, to)) > 1;
  }

  /** Store credit and gift cards are only spent when the order is placed: they can have been spent since they were applied. */
  private async assertPrepaidStillCovers(checkout: any) {
    await this.assertStoreCreditStillCovers(checkout);
    for (const card of checkout.giftCards ?? []) {
      const usable: any = await this.giftCardsService.findRedeemable(checkout.giftCardStoreId, card.code);
      if (!usable || usable.balance + 0.001 < card.amount) {
        throw new BadRequestException(`Gift card ${card.code} no longer has enough balance. Remove it and apply it again.`);
      }
    }
  }

  /** Physical goods need somewhere to go: a chosen delivery option and address, or store pickup. Never only the UI's job. */
  private assertDeliveryChosen(checkout: any) {
    const physical = (checkout?.items ?? []).some((i: any) => i.type === 'physical');
    if (!physical || checkout.fulfillmentMethod === 'pickup') return;
    const rateChosen = !!(checkout.shippingZoneId || checkout.liveShippingRateId || checkout.shippingSelections?.length);
    if (!rateChosen || !checkout.addressId) {
      throw new BadRequestException('Add your delivery address and choose a delivery option before paying.');
    }
  }

  async assertDiscountsStillValid(checkout: any, method?: string) {
    this.assertDeliveryChosen(checkout);
    await this.assertCouponStillUsable(checkout);
    await this.assertPrepaidStillCovers(checkout);
    await this.assertCustomFieldsFilled(checkout);
    // Wholesale companies may be limited to certain payment methods (seller setting, snapshotted on the checkout). Store credit is never blocked.
    if (method && method !== 'store_credit' && method !== 'free' && !isPaymentMethodAllowed(checkout?.b2b?.allowedPaymentMethods, method)) {
      throw new BadRequestException('This payment method is not available for your company. Please choose another one.');
    }
    // The store's own checkout rules (validation blocks, hidden payment methods) are enforced here too, never only in the UI.
    const rules = this.moduleRef?.get(CheckoutRulesService, { strict: false });
    if (rules && checkout?.userId) await rules.enforceCheckout(checkout, String(checkout.userId), method && method !== 'store_credit' && method !== 'free' ? { paymentMethod: method } : {});
  }

  /** The seller's required extra checkout questions must be answered before any payment starts. */
  private async assertCustomFieldsFilled(checkout: any) {
    const storeId = checkout?.items?.[0]?.storeId;
    if (!storeId) return;
    const store: any = await this.databaseService.repositories.storeModel.findById(storeId).select('checkoutFields').lean();
    if (store?.checkoutFields?.length) cleanValues(store.checkoutFields, checkout.customFields, true);
  }

  private async assertCouponStillUsable(checkout: any) {
    if (checkout?.couponSourceType === 'reward_voucher') {
      const voucher: any = await this.databaseService.repositories.rewardVoucherModel
        .findOne({ storeId: checkout.couponStoreId, code: checkout.couponCode, isDelete: false }).select('status checkoutId').lean();
      if (!voucher || (voucher.status !== 'active' && voucher.checkoutId !== String(checkout._id))) {
        throw new BadRequestException('This reward code has already been used — remove it to continue.');
      }
      return;
    }
    for (const code of appliedCodes(checkout)) await this.assertOneCouponUsable(checkout, code);
  }

  private async assertOneCouponUsable(checkout: any, code: string) {
    const coupon: any = await this.databaseService.repositories.couponModel
      .findOne(
        checkout.couponStoreId
          ? { storeId: checkout.couponStoreId, code, scope: 'seller', isDelete: false }
          : { code, scope: 'platform', isDelete: false },
      )
      .lean();
    const now = new Date();
    if (!coupon || !liveForVisitor(coupon, await visitorOverrides(String(coupon.storeId ?? '')))) throw new BadRequestException('This coupon is no longer valid — remove it to continue.');
    if (coupon.expiresAt && new Date(coupon.expiresAt) < now) throw new BadRequestException('This coupon has expired — remove it to continue.');
    if (coupon.usageLimit != null && (coupon.usageCount ?? 0) >= coupon.usageLimit) {
      throw new BadRequestException('This coupon has reached its usage limit — remove it to continue.');
    }
    if (coupon.oncePerCustomer && checkout.userId) {
      const filter: any = { userId: { $in: await this.sameBuyerIds(String(checkout.userId)) }, $or: [{ couponCode: coupon.code }, { couponCodes: coupon.code }], isDelete: false };
      if (coupon.storeId) filter['sellerOrders.storeId'] = String(coupon.storeId);
      if (await (this.databaseService.repositories as any).orderModel.exists(filter)) {
        throw new BadRequestException('You have already used this coupon — remove it to continue.');
      }
    }
  }

  /**
   * Every account of this store's buyer: a new guest session (or a guest who later registers) gets a new user id, so
   * "once per customer" has to follow the email address.
   */
  private async sameBuyerIds(userId: string): Promise<string[]> {
    const users: any = this.databaseService.repositories.userModel;
    const me: any = await users?.findById?.(userId)?.select('email contactEmail storeId')?.lean?.();
    const email = String(me?.contactEmail || me?.email || '').trim().toLowerCase();
    if (!email) return [userId];
    const others: any[] = (await users.find({ storeId: me.storeId ?? null, $or: [{ email }, { contactEmail: email }] }).select('_id').lean()) ?? [];
    return [...new Set([userId, ...others.map((u) => String(u._id))])];
  }

  /**
   * Called right before ANY payment is taken for a checkout that has store credit applied: the
   * credit is only really spent when the order is placed, so make sure the buyer still has it —
   * otherwise they'd be charged for the discounted total while the credit silently failed to apply.
   */
  async assertStoreCreditStillCovers(checkout: { userId: any; storeCreditApplied?: boolean; storeCreditStoreId?: string | null; storeCreditDiscountTotalUSD?: number }) {
    if (!checkout?.storeCreditApplied || !checkout.storeCreditStoreId || !((checkout.storeCreditDiscountTotalUSD ?? 0) > 0)) return;
    await this.storeCreditService.assertCovers(checkout.storeCreditStoreId, String(checkout.userId), checkout.storeCreditDiscountTotalUSD!);
  }

  /**
   * Places an order that store credit pays for IN FULL (nothing left to charge) — Shopify just
   * completes the checkout when the credit covers the total. Anything still owed (shipping/tax
   * not covered by the credit) goes through the normal Stripe/COD/bank-transfer paths instead.
   */
  async storeCreditPayment(userId: string, body: any) {
    return this.placeZeroTotalOrder(userId, body, 'store_credit');
  }

  /**
   * A checkout whose total is genuinely zero (free digital download / lead magnet, 100% discount) needs no payment
   * at all — Shopify completes it straight away. The total is the server-computed `checkout.totalAmount`, never a
   * client value, so this cannot be used to skip paying for anything that costs money.
   */
  async freePayment(userId: string, body: any) {
    return this.placeZeroTotalOrder(userId, body, 'free');
  }

  private async placeZeroTotalOrder(userId: string, body: any, kind: 'store_credit' | 'free') {
    const { checkoutId } = body ?? {};
    if (!checkoutId) throw new BadRequestException('checkoutId is required');

    const { checkoutModel, paymentTransactionModel, orderModel, addressModel, productVariantModel, cartModel } =
      this.databaseService.repositories;

    const checkout = await checkoutModel.findOne({ _id: checkoutId, userId, isDelete: false });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed') throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'cancelled') throw new BadRequestException('Checkout is cancelled');
    if (checkout.status === 'expired') throw new BadRequestException('Checkout has expired');
    if (checkout.expiredAt && checkout.expiredAt < new Date()) {
      await checkoutModel.findByIdAndUpdate(checkout._id, { status: 'expired' });
      throw new BadRequestException('Checkout has expired');
    }

    if (kind === 'store_credit') {
      if (!checkout.storeCreditApplied || !((checkout.storeCreditDiscountTotalUSD ?? 0) > 0)) {
        throw new BadRequestException('Apply your store credit first.');
      }
      if (checkout.totalAmount > 0.005) {
        throw new BadRequestException('Your store credit does not cover the full amount — choose a payment method for the rest.');
      }
    } else if (checkout.totalAmount > 0.005) {
      throw new BadRequestException('This order is not free — choose a payment method.');
    }
    await this.assertDiscountsStillValid(checkout, kind);

    for (const item of checkout.items) {
      if (item.type !== 'physical') continue;
      const variant = await productVariantModel.findOne({ _id: item.variantId, isDelete: false });
      if (!variant) throw new BadRequestException(`Item not available: ${item.name}`);
      const availablePreCheck = availableStock(variant as any);
      if (!variant.unlimitedStock && !(variant as any).allowBackorder && !preorderCanFill((variant as any).preorder) && availablePreCheck < item.quantity) {
        throw new BadRequestException(`Insufficient stock for ${item.name}. Available: ${availablePreCheck}, required: ${item.quantity}`);
      }
    }

    await checkoutModel.findByIdAndUpdate(checkoutId, { paymentType: kind, status: 'payment_pending' });

    const info = { paymentType: kind, isPaid: true, paymentStatus: 'paid' };
    const orders = await this.createOrder(userId, checkout, orderModel, addressModel, info, info);

    await paymentTransactionModel.create({
      userId,
      checkoutId: checkout._id.toString(),
      orderIds: orders.map((o: any) => o._id.toString()),
      paymentType: kind,
      amount: 0,
      currency: checkout.currency,
      fxSnapshots: checkout.fxSnapshots,
      status: 'completed',
      stripePaymentIntentId: null,
      stripeClientSecret: null,
      paidAt: new Date(),
    });

    await checkoutModel.findByIdAndUpdate(checkoutId, { status: 'completed' });
    await this.removeCheckedOutItemsFromCart(userId, checkout, cartModel);

    return {
      success: true,
      message: kind === 'free' ? 'Order placed successfully' : 'Order placed successfully (paid with store credit)',
      data: { orders: orders.map((o: any) => this.formatOrder(o)) },
    };
  }

  async codPayment(userId: string, body: any) {
    const { checkoutId } = body;
    if (!checkoutId) throw new BadRequestException('checkoutId is required');

    const {
      checkoutModel,
      paymentTransactionModel,
      orderModel,
      addressModel,
      productVariantModel,
      cartModel,
    } = this.databaseService.repositories;

    const checkout = await checkoutModel.findOne({
      _id: checkoutId,
      userId,
      isDelete: false,
    });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed')
      throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'cancelled')
      throw new BadRequestException('Checkout is cancelled');
    if (checkout.status === 'expired')
      throw new BadRequestException('Checkout has expired');
    if (checkout.expiredAt && checkout.expiredAt < new Date()) {
      await checkoutModel.findByIdAndUpdate(checkout._id, {
        status: 'expired',
      });
      throw new BadRequestException('Checkout has expired');
    }

    await this.assertDiscountsStillValid(checkout, 'cash_on_delivery');
    // The store's COD rules (amount limit, block list, high risk) can refuse cash on delivery for this order.
    await this.codProtection?.assertCodAllowed(checkout, userId);

    // Gift cards are the exception: their code is only sent once the order is marked paid.
    const hasDigital = checkout.items.some((i: any) => i.type === 'digital' && i.giftCardValue == null);
    if (hasDigital)
      throw new BadRequestException(
        'Cash on Delivery is not available for digital products',
      );

    // Per-seller opt-out — a store can disable COD on its own listings.
    // No platform-wide order-value ceiling — COD is available for any amount.
    const storeIds = [...new Set(checkout.items.map((i: any) => i.storeId))];
    const codDisabledStores = await this.databaseService.repositories.storeModel
      .find({ _id: { $in: storeIds }, codEnabled: false })
      .select('name')
      .lean();
    if (codDisabledStores.length > 0) {
      throw new BadRequestException(
        `Cash on Delivery isn't available for: ${codDisabledStores.map((s: any) => s.name).join(', ')} — please pay online, or remove those items from your cart.`,
      );
    }

    for (const item of checkout.items) {
      const variant = await productVariantModel.findOne({
        _id: item.variantId,
        isDelete: false,
      });
      if (!variant)
        throw new BadRequestException(`Item not available: ${item.name}`);
      // Pre-flight check against real availability (some of `stock` may
      // already be reserved by another pending order — see
      // ProductVariant.committedStock). The actual atomic guard is
      // `createOrder`'s reserve step below; this is just a fast, friendly
      // fail before that.
      const availablePreCheck = availableStock(variant as any);
      // See ProductVariant.allowBackorder — never fails this friendly
      // pre-check; the real gate is createOrder's atomic reserve below.
      if (!variant.unlimitedStock && !(variant as any).allowBackorder && !preorderCanFill((variant as any).preorder) && availablePreCheck < item.quantity) {
        throw new BadRequestException(
          `Insufficient stock for ${item.name}. Available: ${availablePreCheck}, required: ${item.quantity}`,
        );
      }
    }

    await checkoutModel.findByIdAndUpdate(checkoutId, {
      paymentType: 'cash_on_delivery',
      status: 'payment_pending',
    });

    const codPaymentInfo = { paymentType: 'cash_on_delivery', isPaid: false };
    const orders = await this.createOrder(userId, checkout, orderModel, addressModel, codPaymentInfo, codPaymentInfo);

    await paymentTransactionModel.create({
      userId,
      checkoutId: checkout._id.toString(),
      orderIds: orders.map((o: any) => o._id.toString()),
      paymentType: 'cash_on_delivery',
      amount: checkout.totalAmount,
      currency: checkout.currency,
      fxSnapshots: checkout.fxSnapshots,
      status: 'completed',
      stripePaymentIntentId: null,
      stripeClientSecret: null,
      paidAt: null,
    });

    await checkoutModel.findByIdAndUpdate(checkoutId, { status: 'completed' });
    await this.removeCheckedOutItemsFromCart(userId, checkout, cartModel);

    return {
      success: true,
      message: 'Order placed successfully (Cash on Delivery)',
      data: { orders: orders.map((o: any) => this.formatOrder(o)) },
    };
  }

  /**
   * Shopify "custom payment method" (manual payment): the seller named it, the buyer picked it at checkout, the
   * platform never touches the money. Same "place the order now, settle later" shape as COD — the order is created
   * UNPAID (paymentType 'manual', rail `manual`: no fee, no ledger credit) and stays pending until the seller
   * marks it paid (`orders/mark-paid` / record-payment). Digital items are allowed; they are delivered like any other unpaid order.
   */
  async customManualPayment(userId: string, checkoutId: string, method: { name: string }) {
    if (!checkoutId) throw new BadRequestException('checkoutId is required');
    const { checkoutModel, paymentTransactionModel, orderModel, addressModel, cartModel } = this.databaseService.repositories;

    const checkout = await checkoutModel.findOne({ _id: checkoutId, userId, isDelete: false });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed') throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'cancelled') throw new BadRequestException('Checkout is cancelled');
    if (checkout.status === 'expired') throw new BadRequestException('Checkout has expired');
    if (checkout.expiredAt && checkout.expiredAt < new Date()) {
      await checkoutModel.findByIdAndUpdate(checkout._id, { status: 'expired' });
      throw new BadRequestException('Checkout has expired');
    }
    await this.assertDiscountsStillValid(checkout, 'manual');

    await checkoutModel.findByIdAndUpdate(checkoutId, { paymentType: 'manual', status: 'payment_pending' });
    const info = { paymentType: 'manual', isPaid: false, paymentStatus: 'unpaid', paymentMethodName: method.name };
    const orders = await this.createOrder(userId, checkout, orderModel, addressModel, info, info);

    await paymentTransactionModel.create({
      userId,
      checkoutId: checkout._id.toString(),
      orderIds: orders.map((o: any) => o._id.toString()),
      paymentType: 'manual',
      paymentMethodName: method.name,
      amount: checkout.totalAmount,
      currency: checkout.currency,
      fxSnapshots: checkout.fxSnapshots,
      status: 'completed',
      stripePaymentIntentId: null,
      stripeClientSecret: null,
      paidAt: null,
    });

    await checkoutModel.findByIdAndUpdate(checkoutId, { status: 'completed' });
    await this.removeCheckedOutItemsFromCart(userId, checkout, cartModel);

    return {
      success: true,
      message: `Order placed (${method.name})`,
      data: { orders: orders.map((o: any) => this.formatOrder(o)) },
    };
  }

  /**
   * The Pakistan "pay into the platform's own bank account" track — same
   * "place the order now, settle payment status later" shape as COD, except
   * the buyer has already sent money (just not yet admin-confirmed) rather
   * than paying on delivery. Called by ManualPaymentsService once it has a
   * proof image ready to attach; order creation itself lives here so all
   * three payment paths (Stripe, COD, manual-transfer) share one
   * `createOrder` implementation. Digital items ARE allowed (unlike COD) —
   * this is a Stripe-equivalent alternative, not a delivery-time settlement.
   */
  async manualBankTransferPayment(userId: string, checkoutId: string) {
    if (!checkoutId) throw new BadRequestException('checkoutId is required');

    const {
      checkoutModel,
      paymentTransactionModel,
      orderModel,
      addressModel,
      productVariantModel,
      cartModel,
      storeIntegrationModel,
    } = this.databaseService.repositories;

    const checkout = await checkoutModel.findOne({
      _id: checkoutId,
      userId,
      isDelete: false,
    });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed')
      throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'cancelled')
      throw new BadRequestException('Checkout is cancelled');
    if (checkout.status === 'expired')
      throw new BadRequestException('Checkout has expired');
    if (checkout.expiredAt && checkout.expiredAt < new Date()) {
      await checkoutModel.findByIdAndUpdate(checkout._id, { status: 'expired' });
      throw new BadRequestException('Checkout has expired');
    }

    // This path records the order and its transaction in PKR (the local bank-transfer rail): never for another currency.
    if (checkout.currency && checkout.currency !== 'PKR') {
      throw new BadRequestException('Bank transfer is only available for checkouts in PKR');
    }

    await this.assertDiscountsStillValid(checkout, 'manual_bank_transfer');

    // Bank transfer settles into ONE seller's own bank account (see
    // StoreIntegrationsService — 'bank_transfer' provider), so a cart that
    // spans multiple stores has no single destination account to show the
    // buyer. Same single-store constraint as the direct Stripe Connect
    // settlement path (getEligibleConnectAccountForStore).
    const storeIds = [...new Set((checkout.items as any[]).map((i) => String(i.storeId)))];
    if (storeIds.length !== 1) {
      throw new BadRequestException('Bank transfer isn\'t available for a cart with items from more than one store — please check out one store at a time.');
    }
    const [storeId] = storeIds;

    const bankIntegration = await storeIntegrationModel.findOne({
      storeId, type: 'payment', provider: 'bank_transfer', isEnabledForCheckout: true,
    });
    if (!bankIntegration) {
      throw new BadRequestException('Bank transfer payment is not available right now — please use another payment method.');
    }

    for (const item of checkout.items) {
      if (item.type !== 'physical') continue;
      const variant = await productVariantModel.findOne({ _id: item.variantId, isDelete: false });
      if (!variant) throw new BadRequestException(`Item not available: ${item.name}`);
      // Same real-availability pre-check as the COD path above — see
      // ProductVariant.allowBackorder for why it's skipped here too.
      const availablePreCheck = availableStock(variant as any);
      if (!variant.unlimitedStock && !(variant as any).allowBackorder && !preorderCanFill((variant as any).preorder) && availablePreCheck < item.quantity) {
        throw new BadRequestException(`Insufficient stock for ${item.name}. Available: ${availablePreCheck}, required: ${item.quantity}`);
      }
    }

    // If this checkout is already PKR-denominated (the normal case for a
    // Pakistani buyer post-multi-currency-checkout), no conversion is
    // needed at all — checkout.totalAmount already IS the PKR amount to
    // transfer. Only a USD-denominated checkout that still chose this rail
    // needs converting, and that conversion now uses THIS checkout's own
    // frozen fxSnapshots — never the separate, legacy
    // ManualPaymentConfig.usdToPkrRate, which this replaces as the
    // authoritative source (previously two disconnected PKR rates could
    // silently disagree; now there is exactly one).
    let currencyConversion: { code: string; rate: number } | undefined;
    let amountPKR: number;
    let effectiveSnapshots = (checkout.fxSnapshots as any) ?? [];
    if (checkout.currency === 'PKR') {
      amountPKR = checkout.totalAmount;
    } else {
      // PKR wasn't necessarily needed when this checkout's own fxSnapshots
      // were first built (e.g. an all-USD cart with no physical items) —
      // ensureCurrencyInSnapshots fetches+appends it now if missing, and the
      // extended array is persisted back onto the checkout below so this
      // addition becomes part of its permanent record too.
      effectiveSnapshots = await this.exchangeRateService.ensureCurrencyInSnapshots(effectiveSnapshots, 'PKR');
      const ratePerUSD = this.exchangeRateService.convertWithSnapshots(1, 'USD', 'PKR', effectiveSnapshots);
      currencyConversion = { code: 'PKR', rate: ratePerUSD };
      amountPKR = this.round(checkout.totalAmount * ratePerUSD);
    }

    await checkoutModel.findByIdAndUpdate(checkoutId, {
      paymentType: 'manual_bank_transfer',
      status: 'payment_pending',
      fxSnapshots: effectiveSnapshots,
    });
    checkout.fxSnapshots = effectiveSnapshots as any;

    const pendingVerificationInfo = { paymentType: 'manual_bank_transfer', isPaid: false, paymentStatus: 'pending_verification' };
    const orders = await this.createOrder(
      userId, checkout, orderModel, addressModel,
      pendingVerificationInfo, pendingVerificationInfo,
      currencyConversion,
    );

    await paymentTransactionModel.create({
      userId,
      checkoutId: checkout._id.toString(),
      orderIds: orders.map((o: any) => o._id.toString()),
      paymentType: 'manual_bank_transfer',
      amount: amountPKR,
      currency: 'PKR',
      fxSnapshots: checkout.fxSnapshots,
      status: 'pending', // flips to 'completed' only once an admin approves the proof
      stripePaymentIntentId: null,
      stripeClientSecret: null,
      paidAt: null,
    });

    await checkoutModel.findByIdAndUpdate(checkoutId, { status: 'completed' });
    await this.removeCheckedOutItemsFromCart(userId, checkout, cartModel);

    return {
      orders,
      amountPKR,
      fxRate: currencyConversion?.rate ?? 1,
      // Kept as `amountUSD` for backward compatibility with existing
      // consumers (ManualPaymentsService.submitPayment → ManualPaymentProof
      // schema's `amountUSD` field) — now means "the checkout's original
      // amount before PKR conversion," which is only ever literally USD
      // when checkout.currency === 'USD'; equal to amountPKR (no
      // conversion) when the checkout was already PKR. Renaming the
      // ManualPaymentProof field itself is a separate, wider-blast-radius
      // change intentionally left out of this phase.
      amountUSD: checkout.totalAmount,
      originalCurrency: checkout.currency,
    };
  }

  private formatOrder(order: any) {
    const allItems = order.sellerOrders.flatMap((so: any) =>
      so.items.map((item: any) => ({
        // The ids ad pixels need: the VARIANT id is the catalog item id in our Meta / TikTok / Google feeds.
        productId: item.productId ?? null,
        variantId: item.variantId ?? null,
        name: item.name,
        image: item.image ?? null,
        sku: item.sku ?? null,
        quantity: item.quantity,
        price: item.price,
        totalPrice: item.totalPrice,
        type: item.type,
        productType: item.productType ?? null,
      })),
    );

    return {
      orderId: order._id,
      orderNumber: order.orderNumber,
      orderDate: order.createdAt,
      paymentDate: order.paidAt ?? null,
      paymentMethod: order.paymentType,
      isPaid: order.isPaid,
      orderStatus: order.orderStatus,
      // The currency this order was ACTUALLY placed/charged in — permanent,
      // never re-derived from today's rate or the buyer's current display
      // preference (which may have changed since). This was previously
      // missing entirely, so the order-success screen had no choice but to
      // hardcode "$" regardless of what currency the order was really in.
      currency: order.currency,
      deliveryAddress: order.shippingAddress ?? null,
      items: allItems,
      summary: {
        subtotal: order.subtotal,
        shipping: order.shippingFee,
        tip: order.tipAmount ?? 0,
        total: order.totalAmount,
      },
    };
  }

  /**
   * Records each placed sub-order in the finance ledger when its money does NOT sit with the platform. Idempotent per
   * (store, order) inside FinanceService.recordSale, so the later "completed" call is a harmless no-op. Never throws —
   * a ledger hiccup must not fail the order. Sub-orders carrying a platform-sponsored discount are left to the completion
   * path (that credit is real platform money owed to the seller and must wait for fulfilment).
   */
  private async recordDirectSales(
    orders: any[],
    connectInfo?: { applicationFee?: number; feeCurrency?: string } | null,
  ): Promise<void> {
    // The Stripe application fee belongs to the ONE connect-settled charge: show it on the first such sub-order.
    let feePending = connectInfo?.applicationFee ?? 0;
    for (const order of orders) {
      for (const so of order.sellerOrders ?? []) {
        const direct = !!so.settledViaConnect || classifyPaymentRail(order.paymentType) !== 'solvexo_card';
        if (!direct || (so.platformSponsoredDiscountUSD ?? 0) > 0) continue;
        const basis = sellerPayoutBasis(so, order); // includes the part paid with a gift card / store credit (it is still a sale)
        const settleCurrency = sellerPayoutCurrency(so, order);
        let connectFee = 0;
        if (so.settledViaConnect && feePending > 0) {
          connectFee = this.round(this.exchangeRateService.convertWithSnapshots(
            feePending, connectInfo?.feeCurrency ?? order.currency ?? 'USD', settleCurrency, (order.fxSnapshots as any) ?? [],
          ));
          feePending = 0;
        }
        if (basis <= 0 && (so.giftCardSalesSubtotal ?? 0) > 0) continue; // only gift cards: revenue is booked when they are spent
        try {
          await this.financeService.recordSale(
            so.storeId, so.sellerId, String(order._id), basis,
            `Sale — Order #${order._id}`,
            0, null, settleCurrency,
            order.paymentType, !!so.settledViaConnect, sellerTaxShare(so, sellerCashBasis(so)), true, connectFee,
            sellerGiftCreditShare(so, order),
          );
        } catch (e: any) {
          console.error('Finance recordSale failed (order placed):', e?.message);
        }
      }
    }
  }

  /**
   * Places the orders of one checkout exactly once. `createOrderUnclaimed` only de-duplicates with a read, so two parallel
   * placements (double-click on "Place order", a webhook retry racing the poller) both passed it and created two orders and
   * reserved the stock twice. The claim is one atomic update on the checkout document; a loser waits for the winner's
   * orders and returns them. A claim from a crashed process expires after 2 minutes.
   */
  private async createOrder(userId: string, checkout: any, ...rest: any[]) {
    const checkoutModel = this.databaseService.repositories.checkoutModel;
    const orderModel = rest[0];
    // A guest checkout must leave a real email: their login address is synthetic, so without it no order mail can ever reach them.
    const placer: any = await this.databaseService.repositories.userModel?.findById?.(userId)?.select('isGuest contactEmail')?.lean?.();
    if (placer?.isGuest && !String(placer.contactEmail ?? '').trim()) throw new BadRequestException('Enter your email address to place this order.');
    if (!checkoutModel) return this.createOrderUnclaimed(userId, checkout, ...(rest as [any, any]));
    const staleBefore = new Date(Date.now() - 2 * 60_000);
    const claim = await checkoutModel.updateOne(
      { _id: checkout._id, $or: [{ orderPlacementClaimedAt: null }, { orderPlacementClaimedAt: { $exists: false } }, { orderPlacementClaimedAt: { $lt: staleBefore } }] },
      { $set: { orderPlacementClaimedAt: new Date() } },
    );
    if (claim.modifiedCount === 0) {
      for (let i = 0; i < 40; i++) {
        const existing = await orderModel.find({ checkoutId: String(checkout._id), isDelete: false });
        if (existing.length > 0) return existing;
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new BadRequestException('This checkout is already being placed. Please check your orders.');
    }
    let tookReward = false;
    try {
      tookReward = await this.takeRewardVoucher(checkout, !!(rest[2]?.isPaid || rest[3]?.isPaid));
      const created = await this.createOrderUnclaimed(userId, checkout, ...(rest as [any, any]));
      await this.stampB2B(checkout, created, orderModel, rest[2]?.paymentType);
      if (rest[2]?.paymentType === 'cash_on_delivery') await this.codProtection?.stampOrders(checkout, created, userId).catch((e: any) => console.error('COD protection stamp failed (order placed):', e?.message));
      return created;
    } catch (err) {
      await checkoutModel.updateOne({ _id: checkout._id }, { $set: { orderPlacementClaimedAt: null } }).catch(() => undefined);
      if (tookReward) await this.releaseRewardVoucher(checkout);
      throw err;
    }
  }

  /**
   * Marks the reward code used BEFORE the order exists, in one conditional write, so two open checkouts cannot both use it.
   * With nothing paid yet the second order is refused; when money was already taken the order stands and the seller is told.
   */
  private async takeRewardVoucher(checkout: any, alreadyPaid: boolean): Promise<boolean> {
    if (checkout?.couponSourceType !== 'reward_voucher' || !checkout.couponCode) return false;
    const taken: any = await this.databaseService.repositories.rewardVoucherModel.updateOne(
      { storeId: checkout.couponStoreId, code: checkout.couponCode, isDelete: false, $or: [{ status: 'active' }, { checkoutId: String(checkout._id) }] },
      { status: 'used', usedAt: new Date(), checkoutId: String(checkout._id) },
    );
    if ((taken.matchedCount ?? taken.modifiedCount ?? 0) > 0) return true;
    if (!alreadyPaid) throw new BadRequestException('This reward code has already been used — remove it to continue.');
    this.activityLogService.log({
      storeId: checkout.couponStoreId, category: 'loyalty', action: 'reward_code_used_twice',
      description: `Reward code ${checkout.couponCode} was already used when a second paid order was placed with it`,
      actorId: String(checkout.userId), actorRole: 'user', isSecurityAlert: true, targetId: String(checkout._id), targetType: 'checkout',
    });
    return false;
  }

  /** The order was not placed after all: the code is usable again. */
  private async releaseRewardVoucher(checkout: any): Promise<void> {
    await this.databaseService.repositories.rewardVoucherModel.updateOne(
      { storeId: checkout.couponStoreId, code: checkout.couponCode, checkoutId: String(checkout._id), orderId: null },
      { status: 'active', usedAt: null, checkoutId: null },
    ).catch(() => undefined);
  }

  /**
   * Wholesale orders remember their company, location and PO number; an order placed on payment terms also gets its receivable
   * (due date, deposit, installments). A failed stamp never fails an order that is already placed: the orders stay retail-shaped
   * and the failure is logged.
   */
  private async stampB2B(checkout: any, orders: any[], orderModel: any, paymentType?: string) {
    const snap = checkout?.b2b;
    if (!snap?.companyId || !Array.isArray(orders)) return;
    try {
      for (const o of orders) {
        if (o.b2b) continue;
        const b2b = buildOrderB2B(snap, { total: o.totalAmount, currency: o.currency }, { withTerms: paymentType === 'b2b_terms' });
        await orderModel.updateOne({ _id: o._id }, { $set: { b2b } });
        o.b2b = b2b;
        if (b2b.terms) await notifyB2BOrderChanged(String(o._id));
      }
    } catch (e: any) {
      console.error('B2B order stamp failed (order placed):', e?.message, { checkoutId: String(checkout?._id) });
    }
  }

  /**
   * Places a wholesale order on the company's payment terms (net 15/30/60 or due on fulfilment): the order is created UNPAID
   * (rail `manual`: no fee, no ledger credit) and the seller records what the company pays, in installments. Solvexo holds no
   * money. Requires a B2B checkout whose terms allow it, a single store, and respects the seller's credit limit for the company.
   */
  async b2bTermsPayment(userId: string, checkoutId: string) {
    if (!checkoutId) throw new BadRequestException('checkoutId is required');
    const { checkoutModel, paymentTransactionModel, orderModel, addressModel, cartModel, storeModel } = this.databaseService.repositories;

    const checkout = await checkoutModel.findOne({ _id: checkoutId, userId, isDelete: false });
    if (!checkout) throw new NotFoundException('Checkout not found');
    if (checkout.status === 'completed') throw new BadRequestException('Checkout already completed');
    if (checkout.status === 'cancelled') throw new BadRequestException('Checkout is cancelled');
    if (checkout.status === 'expired') throw new BadRequestException('Checkout has expired');
    if (checkout.expiredAt && checkout.expiredAt < new Date()) {
      await checkoutModel.findByIdAndUpdate(checkout._id, { status: 'expired' });
      throw new BadRequestException('Checkout has expired');
    }
    const snap: any = checkout.b2b;
    if (!snap?.companyId || !snap.paymentTerms) throw new BadRequestException('Payment terms are not available for your account.');
    await this.assertDiscountsStillValid(checkout, 'b2b_terms');
    const storeIds = [...new Set((checkout.items as any[]).map((i) => String(i.storeId)))];
    if (storeIds.length !== 1) throw new BadRequestException('Payment terms apply to one store at a time. Please check out each store separately.');

    // Seller-set credit limit: what the company already owes + this order (goods + tax, store currency) must fit.
    if (snap.creditLimit) {
      const store: any = await storeModel.findById(storeIds[0]).select('baseCurrency').lean();
      const storeCurrency = store?.baseCurrency ?? 'USD';
      const owed = await companyOutstanding(orderModel, (a, f, t, s) => this.exchangeRateService.convertWithSnapshots(a, f, t, s), storeIds[0], snap.companyId, storeCurrency);
      const newOrder = (checkout.items as any[]).reduce((s, i) => s + (i.totalPrice ?? 0) + (i.taxUSD ?? 0), 0);
      const check = creditLimitCheck(snap.creditLimit, owed, newOrder);
      if (!check.ok) {
        throw new BadRequestException({
          message: `This order would put your company over its credit limit. Available credit: ${check.available}. Pay an open invoice or choose another payment method.`,
          code: 'B2B_CREDIT_LIMIT', available: check.available,
        });
      }
    }

    await checkoutModel.findByIdAndUpdate(checkoutId, { paymentType: 'b2b_terms', status: 'payment_pending' });
    const info = { paymentType: 'b2b_terms', isPaid: false, paymentStatus: 'unpaid', paymentMethodName: 'Payment terms' };
    const orders = await this.createOrder(userId, checkout, orderModel, addressModel, info, info);

    await paymentTransactionModel.create({
      userId, checkoutId: checkout._id.toString(), orderIds: orders.map((o: any) => o._id.toString()), paymentType: 'b2b_terms', paymentMethodName: 'Payment terms',
      amount: checkout.totalAmount, currency: checkout.currency, fxSnapshots: checkout.fxSnapshots, status: 'completed', stripePaymentIntentId: null, stripeClientSecret: null, paidAt: null,
    });
    await checkoutModel.findByIdAndUpdate(checkoutId, { status: 'completed' });
    await this.removeCheckedOutItemsFromCart(userId, checkout, cartModel);
    return { success: true, message: 'Order placed on payment terms', data: { orders: orders.map((o: any) => this.formatOrder(o)) } };
  }

  private async createOrderUnclaimed(
    userId: string,
    checkout: any,
    orderModel: any,
    addressModel: any,
    physicalPayment: { paymentType: string; isPaid: boolean; paymentStatus?: string; paymentMethodName?: string } = { paymentType: 'stripe', isPaid: true },
    digitalPayment: { paymentType: string; isPaid: boolean; paymentStatus?: string; paymentMethodName?: string } = { paymentType: 'stripe', isPaid: true },
    // Set only for the Pakistan manual-bank-transfer track — every USD figure
    // computed below (subtotal, fees, item prices, discounts) is converted to
    // the buyer-facing currency at `rate` before being stored, so the placed
    // Order (and everything downstream: seller ledger via FinanceService,
    // buyer/seller-facing order screens) is genuinely denominated in that
    // currency rather than just USD with a side-note. Omitted (rate 1, same
    // `checkout.currency`) for Stripe/COD, which stay USD exactly as before.
    currencyConversion?: { code: string; rate: number },
    // Set only when this checkout's Stripe charge was routed directly to a
    // seller's own connected account (see initiatePayment's single-store
    // gate) — COD/manual-bank-transfer callers never pass this, since
    // Connect only ever applies to the online-Stripe-'full' rail.
    connectInfo?: { storeId: string; accountId: string; applicationFee?: number; feeCurrency?: string } | null,
  ) {
    const { productVariantModel, productModel, storeModel } =
      this.databaseService.repositories;

    // Guards a webhook/poll retry (e.g. after a crash between creating the
    // physical and digital order below) from creating duplicate orders —
    // `finalizePaymentIntent`'s own transaction-status flip already prevents
    // most double-invocations, but this is a cheap second line of defense
    // directly at the point where orders get created.
    const alreadyCreated = await orderModel.find({ checkoutId: checkout._id.toString(), isDelete: false });
    if (alreadyCreated.length > 0) return alreadyCreated;

    const physicalItems = checkout.items.filter((i: any) => i.type === 'physical');
    const digitalItems = checkout.items.filter((i: any) => i.type === 'digital');

    const orderCurrency = currencyConversion?.code ?? (checkout.currency || 'USD');
    const fxSnapshots = (checkout.fxSnapshots as any) ?? [];
    // Phase 0 — currency normalization: units of `orderCurrency` per 1 USD,
    // captured once here from this checkout's OWN immutable fxSnapshots (see
    // Order.ratePerUSD's schema comment for the full formula/rationale).
    // null only when orderCurrency is non-USD and this checkout genuinely
    // has no matching fxSnapshots entry — should not happen for a real
    // checkout (CheckoutService always builds one), but never fabricated
    // here if it somehow does.
    const ratePerUSD: number | null = orderCurrency === 'USD'
      ? 1
      : (fxSnapshots.find((s: any) => s.currency === orderCurrency)?.ratePerUSD ?? null);
    // Converts `amount` from its OWN source currency into `orderCurrency`,
    // using this checkout's frozen fxSnapshots — never a fresh live rate.
    // Replaces the old single-blanket-multiplier conversion (correct only
    // when every figure shared one currency); a mixed-seller-currency cart
    // needs each figure converted from ITS OWN native currency, not a
    // single global rate applied uniformly.
    const convFrom = (n: number | null | undefined, fromCurrency: string) =>
      n == null ? n : this.exchangeRateService.convertWithSnapshots(n, fromCurrency, orderCurrency, fxSnapshots);
    // Sums `items[].totalPrice`/`[field]` by converting each line from its
    // own native currency into orderCurrency first — never summing raw
    // native-currency numbers across items that can belong to different-
    // currency sellers (mirrors CheckoutService.convertedSubtotal).
    const convertedSum = (items: any[], field: string, filter?: (i: any) => boolean) =>
      this.round(
        (filter ? items.filter(filter) : items).reduce(
          (s: number, i: any) => s + (convFrom(i[field] ?? 0, i.currency ?? checkout.currency) ?? 0),
          0,
        ),
      );

    // --- STOCK RESERVE (atomic, physical only, unlimited variants skip) ---
    // Real stock is NOT decremented here any more — this only reserves
    // (`committedStock += qty`) against the still-genuine on-hand `stock`.
    // The actual decrement happens once the seller marks the order
    // "shipped" (OrdersService.updateSellerOrderStatus) — see
    // ProductVariant.committedStock's doc comment for the full model.
    // Guard is `stock - committedStock >= quantity` (i.e. real availability),
    // via `$expr` since Mongo can't compare two of a document's own fields
    // in a plain query filter.
    // "Limit the number of copies" (digital): the buyer may already have paid, so a product whose copies ran out in the
    // meantime is refused here and the caller refunds it (same path as a physical item that sold out).
    for (const item of digitalItems) {
      const product: any = await productModel.findOne({ _id: item.productId, isDelete: false }).select('type storeId name digital.copiesLimit').lean();
      if (!product?.digital?.copiesLimit) continue;
      const left = await copiesLeft(orderModel, product);
      if (left !== null && item.quantity > left) throw new StockUnavailableException(`No copies left for item: ${item.name}`);
    }

    const reserved: { variantId: string; quantity: number; preorder?: boolean }[] = [];
    // Pre-order (common/preorder.util.ts): variants reserved beyond stock under an active pre-order, with snapshots for the order line.
    const preorderVariantIds = new Set<string>();
    const preorderInfo = new Map<string, { expectedDate: Date | null; message: string | null }>();
    const preVariantOf = (i: any) => stockLinesForItem(i).find((l) => preorderVariantIds.has(l.variantId))?.variantId;
    // See ProductVariant.allowBackorder — a checkout-only, per-variant
    // "continue selling when out of stock" toggle. A variant reserved here
    // while genuinely short is recorded so the built order line can be
    // flagged `isBackordered: true` below (informational only).
    const backorderedVariantIds = new Set<string>();

    for (const item of physicalItems.flatMap((it: any) => stockLinesForItem(it))) {
      const variant = await productVariantModel
        .findOne({ _id: item.variantId, isDelete: false })
        .select('unlimitedStock allowBackorder preorder stock committedStock damagedStock inTransitStock expiredStock expiryBuckets')
        .lean();
      if (!variant || (variant as any).unlimitedStock) continue;

      if ((variant as any).allowBackorder) {
        // No availability guard at all — this variant is explicitly allowed
        // to go negative. Still a real atomic $inc (never a blind write),
        // just without the $expr floor the strict path below enforces.
        await productVariantModel.updateOne(
          { _id: item.variantId, isDelete: false },
          { $inc: { committedStock: item.quantity } },
        );
        const availableBefore = availableStock(variant as any);
        if (availableBefore < item.quantity) backorderedVariantIds.add(item.variantId);
        reserved.push({ variantId: item.variantId, quantity: item.quantity });
        continue;
      }

      // Pre-order: stock cannot fill the line but an enabled pre-order is active -> reserve beyond stock, counting the units
      // against the pre-order limit in the SAME atomic update (two buyers can never both take the last pre-order slot).
      const pre = (variant as any).preorder;
      if (pre?.enabled && availableStock(variant as any) < item.quantity && preorderCanFill(pre)) {
        const limit = typeof pre.limit === 'number' && pre.limit > 0 ? pre.limit : 1e12;
        const preRes = await productVariantModel.updateOne(
          {
            _id: item.variantId, isDelete: false, 'preorder.enabled': true,
            $expr: { $lte: [{ $add: [{ $ifNull: ['$preorder.sold', 0] }, item.quantity] }, limit] },
          },
          { $inc: { committedStock: item.quantity, 'preorder.sold': item.quantity } },
        );
        if (preRes.modifiedCount === 0) {
          for (const d of reserved) {
            await productVariantModel.updateOne({ _id: d.variantId }, { $inc: { committedStock: -d.quantity, ...(d.preorder ? { 'preorder.sold': -d.quantity } : {}) } });
          }
          throw new StockUnavailableException(`Pre-order limit reached for item: ${item.name}`);
        }
        preorderVariantIds.add(String(item.variantId));
        preorderInfo.set(String(item.variantId), { expectedDate: pre.expectedDate ? new Date(pre.expectedDate) : null, message: pre.message ?? null });
        reserved.push({ variantId: item.variantId, quantity: item.quantity, preorder: true });
        continue;
      }

      const res = await productVariantModel.updateOne(
        {
          _id: item.variantId,
          isDelete: false,
          $expr: { $gte: [AVAILABLE_STOCK_EXPR, item.quantity] },
        },
        { $inc: { committedStock: item.quantity } },
      );

      if (res.modifiedCount === 0) {
        for (const d of reserved) {
          await productVariantModel.updateOne(
            { _id: d.variantId },
            { $inc: { committedStock: -d.quantity, ...(d.preorder ? { 'preorder.sold': -d.quantity } : {}) } },
          );
        }
        throw new StockUnavailableException(
          `Stock not available for item: ${item.name}`,
        );
      }
      reserved.push({ variantId: item.variantId, quantity: item.quantity });
    }

    // --- shipping address (physical ke liye) ---
    let shippingAddress: any = null;
    if (checkout.addressId) {
      const address = await addressModel.findOne({
        _id: checkout.addressId,
        isDelete: false,
      });
      if (address) {
        shippingAddress = {
          recipientName: address.recipientName,
          phoneNumber: address.phoneNumber,
          addressLine1: address.addressLine1,
          addressLine2: address.addressLine2 ?? null,
          city: address.city,
          state: address.state,
          zipCode: address.zipCode,
          country: address.country ?? null,
        };
      }
    }

    // Every seller is always credited in THEIR OWN Store.baseCurrency,
    // regardless of what currency the buyer paid in (see
    // SellerOrder.settlementCurrency/settlementAmount's schema comment) —
    // batch-fetched once per distinct store, same one-query-instead-of-N
    // pattern used elsewhere in this codebase.
    const allStoreIds = [...new Set(checkout.items.map((i: any) => i.storeId))] as string[];
    const storesById = new Map(
      (
        await storeModel.find({ _id: { $in: allStoreIds } }).select('baseCurrency checkoutFields').lean()
      ).map((s: any) => [s._id.toString(), s]),
    );

    // --- helper: ek type ke items ko store-wise sellerOrders me ---
    const buildSellerOrders = (items: any[], paidViaStripe = true) => {
      const storeMap: Record<string, any[]> = {};
      for (const item of items) {
        const key = item.storeId || item.sellerId;
        if (!storeMap[key]) storeMap[key] = [];
        storeMap[key].push(item);
      }

      return Object.values(storeMap).map((storeItems) => {
        // Every item in one group belongs to the same store, hence the
        // same native currency — safe to sum raw here (unlike the
        // order-level rollups below, which span multiple stores/currencies).
        const storeCurrency = storeItems[0].currency ?? checkout.currency;
        const subtotalNative = storeItems.reduce((s, i) => s + i.totalPrice, 0);
        const sellerStoreId = storeItems[0].storeId;
        const settlementCurrency = storesById.get(sellerStoreId)?.baseCurrency ?? storeCurrency;
        // Only items whose campaign is platform-sponsored count toward this
        // restoring this seller's payout — see FinanceService.recordSale.
        const platformSponsoredDiscountUSDNative = storeItems.reduce(
          (s, i) =>
            s +
            (i.campaignSponsorType === 'platform'
              ? (i.campaignDiscountUSD ?? 0)
              : 0),
          0,
        );
        // Sum of this store's items' own taxUSD (see CheckoutItem.taxUSD) —
        // the buyer was actually charged this at checkout; folding it into
        // settlementAmount below is what makes the seller actually receive
        // it, instead of it being charged but never credited to anyone.
        const taxAmountNative = storeItems.reduce((s, i) => s + (i.taxUSD ?? 0), 0);
        // Settlement basis: `storeCurrency` IS this seller's own
        // Store.baseCurrency (settlementCurrency) by construction — an
        // item's `currency` was stamped from its owning store at
        // checkout-item-build time (see CheckoutService.createCheckout).
        // So the native (never-converted) figures ARE already exactly what
        // the seller is credited — no conversion, and no risk of
        // compounding rounding error from converting native→orderCurrency
        // and back again just to arrive at the same number.
        const settlementAmount = this.round(subtotalNative + platformSponsoredDiscountUSDNative + taxAmountNative);
        // Only an order actually paid through Stripe is Connect-settled: in a
        // 'split' checkout the digital part is paid online (to the seller's
        // account) while the physical part is COD — that one must not be
        // flagged as settled (it would wrongly route a refund to Stripe).
        const isConnectSettled = isSellerOrderConnectSettled(paidViaStripe, connectInfo, sellerStoreId);
        return {
          sellerId: storeItems[0].sellerId,
          storeId: storeItems[0].storeId,
          fulfillmentType: storeItems[0].type, // 'physical' ya 'digital'
          settlementCurrency,
          settlementAmount,
          settledViaConnect: isConnectSettled,
          stripeConnectedAccountId: isConnectSettled ? connectInfo!.accountId : null,
          items: storeItems.map((i) => ({
            productId: i.productId,
            variantId: i.variantId,
            type: i.type,
            productType: i.productType ?? null,
            name: i.name,
            image: i.image ?? null,
            sku: i.sku ?? null,
            options: i.options ?? [],
            licenseType: i.licenseType ?? null,
            giftCardValue: i.giftCardValue ?? null,
            giftRecipient: i.giftRecipient ?? null,
            quantity: i.quantity,
            price: convFrom(i.price, storeCurrency),
            totalPrice: convFrom(i.totalPrice, storeCurrency),
            originalPrice: convFrom(i.originalPrice ?? null, storeCurrency),
            quantityOfferLabel: i.quantityOfferLabel ?? null,
            quantityOfferDiscountUSD: convFrom(i.quantityOfferDiscountUSD ?? 0, storeCurrency),
            subscriberDiscountUSD: convFrom(i.subscriberDiscountUSD ?? 0, storeCurrency),
            couponDiscountUSD: convFrom(i.couponDiscountUSD ?? 0, storeCurrency),
            giftCardDiscountUSD: convFrom(i.giftCardDiscountUSD ?? 0, storeCurrency),
            storeCreditDiscountUSD: convFrom(i.storeCreditDiscountUSD ?? 0, storeCurrency),
            campaignId: i.campaignId ?? null,
            campaignDiscountUSD: convFrom(i.campaignDiscountUSD ?? 0, storeCurrency),
            campaignSponsorType: i.campaignSponsorType ?? null,
            autoDiscountId: i.autoDiscountId ?? null,
            autoDiscountUSD: convFrom(i.autoDiscountUSD ?? 0, storeCurrency),
            taxUSD: convFrom(i.taxUSD ?? 0, storeCurrency),
            includedTaxUSD: convFrom(i.includedTaxUSD ?? 0, storeCurrency),
            isBackordered: i.variantId ? backorderedVariantIds.has(i.variantId) : false,
            bundleComponents: (i.bundleComponents ?? []).map((c: any) => ({ productId: c.productId, variantId: c.variantId, quantity: c.quantity, name: c.name ?? null })),
            isPreorder: !!preVariantOf(i),
            preorderExpectedDate: preVariantOf(i) ? (preorderInfo.get(preVariantOf(i)!)?.expectedDate ?? null) : null,
            preorderMessage: preVariantOf(i) ? (preorderInfo.get(preVariantOf(i)!)?.message ?? null) : null,
            status: 'pending',
          })),
          subtotal: convFrom(subtotalNative, storeCurrency),
          giftCardSalesSubtotal: convFrom(storeItems.filter((i) => i.giftCardValue != null).reduce((s, i) => s + i.totalPrice, 0), storeCurrency) ?? 0,
          platformSponsoredDiscountUSD: convFrom(platformSponsoredDiscountUSDNative, storeCurrency),
          taxAmount: convFrom(taxAmountNative, storeCurrency),
          includedTaxAmount: convFrom(storeItems.reduce((s, i) => s + (i.includedTaxUSD ?? 0), 0), storeCurrency),
          status: 'pending',
          tracking: null,
          shippedAt: null,
          deliveredAt: null,
          cancelledAt: null,
          cancelReason: null,
        };
      });
    };

    // Stable customer identity (repeat guest purchases by one email = one customer) — see resolveCustomerId.
    const customerId = await resolveCustomerId(this.databaseService.repositories, userId);

    // unique orderNumber (counter se taaki same-ms collision na ho)
    let seq = 0;
    const genOrderNumber = () =>
      `ORD-${Date.now()}-${seq++}-${Math.floor(Math.random() * 9000 + 1000)}`;

    const createdOrders: any[] = [];

    // Coupon discount was already distributed per-item at checkout time
    // (CheckoutService.distributeCouponDiscount mutates item.totalPrice
    // directly) — so each group's `subtotal` below is already net of the
    // discount; we just sum item.couponDiscountUSD for receipt/analytics display.

    // === PHYSICAL ORDER ===
    if (physicalItems.length > 0) {
      try {
      const sellerOrders = buildSellerOrders(physicalItems, physicalPayment.paymentType === 'stripe' && physicalPayment.isPaid);
      // Spans potentially multiple sellers/currencies — each item is
      // converted from its OWN native currency into orderCurrency before
      // summing (convertedSum), never summed raw across mixed currencies.
      const subtotal = convertedSum(physicalItems, 'totalPrice');
      // checkout.shippingFee is always already in checkout.currency (see
      // CheckoutService.addShippingInCheckout) — convert it into
      // orderCurrency the same way (a no-op when they're the same, as in
      // every case except manual-bank-transfer).
      const shippingFee = convFrom(checkout.shippingFee || 0, checkout.currency) ?? 0;
      // One store's parcel carries the whole fee, so it can be refunded. A multi-store cart keeps it on the order only.
      // The tip rides on the physical order (a split payment collects it with the rest on delivery).
      const tipAmount = sellerOrders.length === 1 ? (convFrom(checkout.tipAmount || 0, checkout.currency) ?? 0) : 0;
      if (sellerOrders.length === 1) Object.assign(sellerOrders[0], { shippingFee, tipAmount });
      const subscriberDiscountTotal = convertedSum(physicalItems, 'subscriberDiscountUSD');
      const couponDiscountTotal = convertedSum(physicalItems, 'couponDiscountUSD');
      const giftCardDiscountTotal = convertedSum(physicalItems, 'giftCardDiscountUSD');
      const storeCreditDiscountTotal = convertedSum(physicalItems, 'storeCreditDiscountUSD');
      const autoDiscountTotal = convertedSum(physicalItems, 'autoDiscountUSD');
      const campaignDiscountTotal = convertedSum(physicalItems, 'campaignDiscountUSD');
      const platformSponsoredDiscountTotal = convertedSum(
        physicalItems, 'campaignDiscountUSD', (i) => i.campaignSponsorType === 'platform',
      );
      // See CheckoutItem.taxUSD's doc comment — this is the buyer's actual
      // tax charge for this order's items, real money already folded into
      // `checkout.totalAmount` at checkout time. Must be added into this
      // order's own `totalAmount` too, or the two would silently disagree.
      const taxTotal = convertedSum(physicalItems, 'taxUSD');
      const includedTaxTotal = convertedSum(physicalItems, 'includedTaxUSD');

      const physicalOrder = await orderModel.create({
        orderNumber: genOrderNumber(),
        customerId,
        timeline: [{ type: 'placed', message: 'Order placed', actorId: null, actorRole: 'system', createdAt: new Date() }],
        userId,
        checkoutId: checkout._id.toString(),
        currency: orderCurrency,
        fxSnapshots,
        ratePerUSD,
        sellerOrders,
        shippingAddress,
        billingAddress: checkout.billingAddress ?? null,
        fulfillmentMethod: checkout.fulfillmentMethod === 'pickup' ? 'pickup' : 'ship',
        pickupLocation: checkout.fulfillmentMethod === 'pickup' ? (checkout.pickupLocation ?? null) : null,
        localDelivery: checkout.fulfillmentMethod !== 'pickup' && checkout.localDelivery === true,
        localDeliveryEta: checkout.fulfillmentMethod !== 'pickup' && checkout.localDelivery === true ? (checkout.localDeliveryEta ?? null) : null,
        customerNote: typeof checkout.customerNote === 'string' ? checkout.customerNote.slice(0, 500) : '',
        whatsappUpdates: checkout.whatsappUpdates === true,
        customFields: snapshotValues(storesById.get(String(allStoreIds[0]))?.checkoutFields ?? [], checkout.customFields),
        subtotal,
        shippingFee,
        tipAmount,
        taxAmount: taxTotal,
        includedTaxAmount: includedTaxTotal,
        subscriberDiscountTotal,
        couponCode: couponDiscountTotal > 0 || checkout.couponFreeShipping ? checkout.couponCode : null,
        couponCodes: couponDiscountTotal > 0 || checkout.couponFreeShipping ? appliedCodes(checkout) : [],
        shippingCouponCode: checkout.couponShippingCode ?? null,
        couponDiscountTotal,
        giftCardCode: giftCardDiscountTotal > 0 ? checkout.giftCardCode : null,
        giftCardDiscountTotal,
        storeCreditDiscountTotal,
        campaignDiscountTotal,
        autoDiscountTotal,
        platformSponsoredDiscountTotal,
        totalAmount: this.round(subtotal + shippingFee + taxTotal + tipAmount),
        paymentType: physicalPayment.paymentType,
        paymentMethodName: physicalPayment.paymentMethodName ?? null,
        paymentStatus: physicalPayment.paymentStatus ?? (physicalPayment.isPaid ? 'paid' : 'unpaid'),
        isPaid: physicalPayment.isPaid,
        paidAt: physicalPayment.isPaid ? new Date() : null,
        orderStatus: 'pending',
        attributionSource: checkout.attributionSource ?? 'other',
        marketId: checkout.marketId ?? null,
        marketCountry: checkout.marketCountry ?? null,
        locale: checkout.locale ?? null,
        attributedBannerId: checkout.attributedBannerId ?? null,
        attributedStoreBannerId: checkout.attributedStoreBannerId ?? null,
        isDelete: false,
      });
      createdOrders.push(physicalOrder);
      } catch (err) {
        // The reservation above was real; a failed order insert must hand it back or the stock stays committed forever.
        for (const d of reserved) {
          await productVariantModel.updateOne(
            { _id: d.variantId },
            { $inc: { committedStock: -d.quantity, ...(d.preorder ? { 'preorder.sold': -d.quantity } : {}) } },
          ).catch(() => undefined);
        }
        throw err;
      }
    }

    // === DIGITAL ORDER ===
    if (digitalItems.length > 0) {
      const sellerOrders = buildSellerOrders(digitalItems, digitalPayment.paymentType === 'stripe' && digitalPayment.isPaid);
      const subtotal = convertedSum(digitalItems, 'totalPrice');
      // A cart with only downloads carries the tip here.
      const tipAmount = physicalItems.length === 0 && sellerOrders.length === 1 ? (convFrom(checkout.tipAmount || 0, checkout.currency) ?? 0) : 0;
      if (tipAmount > 0) Object.assign(sellerOrders[0], { tipAmount });
      const subscriberDiscountTotal = convertedSum(digitalItems, 'subscriberDiscountUSD');
      const couponDiscountTotal = convertedSum(digitalItems, 'couponDiscountUSD');
      const giftCardDiscountTotal = convertedSum(digitalItems, 'giftCardDiscountUSD');
      const storeCreditDiscountTotal = convertedSum(digitalItems, 'storeCreditDiscountUSD');
      const autoDiscountTotal = convertedSum(digitalItems, 'autoDiscountUSD');
      const campaignDiscountTotal = convertedSum(digitalItems, 'campaignDiscountUSD');
      const platformSponsoredDiscountTotal = convertedSum(
        digitalItems, 'campaignDiscountUSD', (i) => i.campaignSponsorType === 'platform',
      );
      const taxTotal = convertedSum(digitalItems, 'taxUSD');
      const includedTaxTotal = convertedSum(digitalItems, 'includedTaxUSD');

      const digitalOrder = await orderModel.create({
        orderNumber: genOrderNumber(),
        timeline: [{ type: 'placed', message: 'Order placed', actorId: null, actorRole: 'system', createdAt: new Date() }],
        customerId,
        userId,
        checkoutId: checkout._id.toString(),
        currency: orderCurrency,
        fxSnapshots,
        ratePerUSD,
        sellerOrders,
        shippingAddress: null,
        billingAddress: checkout.billingAddress ?? null,
        subtotal,
        shippingFee: 0,
        tipAmount,
        taxAmount: taxTotal,
        includedTaxAmount: includedTaxTotal,
        subscriberDiscountTotal,
        couponCode: couponDiscountTotal > 0 ? checkout.couponCode : null,
        couponCodes: couponDiscountTotal > 0 ? appliedCodes(checkout) : [],
        shippingCouponCode: checkout.couponShippingCode ?? null,
        couponDiscountTotal,
        giftCardCode: giftCardDiscountTotal > 0 ? checkout.giftCardCode : null,
        giftCardDiscountTotal,
        storeCreditDiscountTotal,
        campaignDiscountTotal,
        autoDiscountTotal,
        platformSponsoredDiscountTotal,
        totalAmount: this.round(subtotal + taxTotal + tipAmount),
        paymentType: digitalPayment.paymentType,
        paymentMethodName: digitalPayment.paymentMethodName ?? null,
        paymentStatus: digitalPayment.paymentStatus ?? (digitalPayment.isPaid ? 'paid' : 'unpaid'),
        isPaid: digitalPayment.isPaid,
        paidAt: digitalPayment.isPaid ? new Date() : null,
        orderStatus: 'pending',
        attributionSource: checkout.attributionSource ?? 'other',
        marketId: checkout.marketId ?? null,
        marketCountry: checkout.marketCountry ?? null,
        locale: checkout.locale ?? null,
        attributedBannerId: checkout.attributedBannerId ?? null,
        attributedStoreBannerId: checkout.attributedStoreBannerId ?? null,
        isDelete: false,
      });
      createdOrders.push(digitalOrder);
    }

    if (checkout.attributedBannerId || checkout.attributedStoreBannerId) {
      // A checkout could in principle carry both (unlikely, but not
      // contradictory) — record a conversion row for whichever ids are set,
      // each attributed to the Banner/StoreBanner the buyer actually clicked
      // (never a PromotionRequest id directly; see the schema comment).
      const conversions = createdOrders.flatMap((o: any) => {
        const rows: { entityType: 'banner' | 'store_banner'; entityId: string; orderId: string; revenue: number }[] = [];
        if (checkout.attributedBannerId) rows.push({ entityType: 'banner', entityId: checkout.attributedBannerId, orderId: o._id.toString(), revenue: o.totalAmount });
        if (checkout.attributedStoreBannerId) rows.push({ entityType: 'store_banner', entityId: checkout.attributedStoreBannerId, orderId: o._id.toString(), revenue: o.totalAmount });
        return rows;
      });
      this.promotionsService.recordConversions(conversions).catch(() => {});
    }

    // Affiliate commission — a no-op unless this checkout carried a real
    // referral code from a click-through (see AffiliateService.recordConversion
    // for how a multi-store cart only credits the referring store's portion).
    if (checkout.attributedAffiliateCode) {
      this.affiliateService.recordConversion(String(checkout._id), checkout.attributedAffiliateCode, createdOrders).catch(() => {});
    }

    // Finance ledger: a sale the seller is paid for DIRECTLY (Connect card, COD, bank transfer, their own gateway) is
    // recorded when the order is placed — like Shopify, a sale counts when it is made, not when the seller later marks
    // it completed. Platform-held sales keep being credited at completion (the platform holds that money until then).
    await this.recordDirectSales(createdOrders, connectInfo);

    // Online-store analytics: the visit this checkout started in converted (Shopify conversion funnel).
    if (checkout.analyticsSessionId) {
      void markStorefrontSession(
        this.databaseService.repositories.storefrontSessionModel,
        checkout.items?.[0]?.storeId,
        checkout.analyticsSessionId,
        { converted: true, orderIds: createdOrders.map((o: any) => String(o._id)), userId },
      );
      // Stamp the visit's traffic type on the orders so "sales by traffic source" reports the real source.
      void (async () => {
        const repos = this.databaseService.repositories;
        const session: any = await repos.storefrontSessionModel
          .findOne({ storeId: String(checkout.items?.[0]?.storeId), sessionId: checkout.analyticsSessionId })
          .select('trafficSource')
          .lean();
        if (session?.trafficSource) {
          await repos.orderModel.updateMany(
            { _id: { $in: createdOrders.map((o: any) => o._id) } },
            { $set: { trafficSource: session.trafficSource } },
          );
        }
      })().catch(() => undefined);
    }

    // purchaseCount increment — har item ke product pe
    // A popularity counter only: it does not touch money or stock, so the buyer does not wait for it.
    void Promise.all(
      checkout.items.map((item: any) => productModel.findByIdAndUpdate(item.productId, { $inc: { purchaseCount: item.quantity } })),
    ).catch(() => undefined);

    // Coupon/reward-voucher usage is only counted once the order is
    // actually placed (not at apply time) — an abandoned/expired checkout
    // must not consume a limited-use coupon or a redeemed reward voucher.
    // `couponStoreId` is legitimately null for a scope:'platform' coupon
    // (see Coupon schema) — the old `&& checkout.couponStoreId` guard
    // treated that as "no coupon applied" and silently skipped the
    // increment, so a platform-wide coupon's `usageLimit` was never
    // enforced. Match on scope explicitly instead.
    if (checkout.couponCode) {
      if (checkout.couponSourceType === 'reward_voucher') {
        await this.databaseService.repositories.rewardVoucherModel.updateOne(
          { storeId: checkout.couponStoreId, code: checkout.couponCode, checkoutId: String(checkout._id) },
          { orderId: String(createdOrders[0]?._id ?? '') },
        );
      } else {
        for (const usedCode of appliedCodes(checkout)) {
        const couponScope = checkout.couponStoreId
          ? { storeId: checkout.couponStoreId, code: usedCode, scope: 'seller' as const }
          : { code: usedCode, scope: 'platform' as const };
        // Atomic: count the use ONLY while the limit still has room, so two orders racing for the last use can
        // never both be counted past `usageLimit` (Shopify: a limited coupon stops working the moment it is used up).
        const counted: any = await this.databaseService.repositories.couponModel.updateOne(
          { ...couponScope, $or: [{ usageLimit: null }, { $expr: { $lt: ['$usageCount', '$usageLimit'] } }] },
          { $inc: { usageCount: 1 } },
        );
        if ((counted.modifiedCount ?? counted.nModified ?? 0) === 0) {
          // The buyer had already paid the discounted price (the limit was re-checked at payment start; this is only
          // the narrow race of two payments finishing together). The order stands — surface it for the merchant.
          await this.activityLogService.log({
            storeId: String(checkout.couponStoreId ?? checkout.items?.[0]?.storeId ?? 'platform'),
            category: 'marketing', action: 'coupon_usage_limit_exceeded',
            description: `Coupon ${usedCode} was used past its usage limit by concurrent orders (order #${createdOrders[0]?.orderNumber ?? ''})`,
            actorId: 'system', actorRole: 'system', isSecurityAlert: true,
            targetId: String(createdOrders[0]?._id ?? ''), targetType: 'order',
          }).catch(() => undefined);
        }
        }
      }
    }

    // Gift card balance is likewise only decremented once the order is
    // actually placed, not at apply-coupon-style time — an abandoned
    // checkout must not spend real gift-card value.
    if (checkout.giftCardCode && checkout.giftCardStoreId && checkout.giftCardDiscountTotalUSD > 0) {
      const cards: { code: string; amount: number }[] = checkout.giftCards?.length
        ? checkout.giftCards
        : [{ code: checkout.giftCardCode, amount: checkout.giftCardDiscountTotalUSD }];
      for (const card of cards) {
        await this.giftCardsService.redeemAtOrderPlacement(
          checkout.giftCardStoreId,
          card.code,
          card.amount,
          String(checkout._id),
          String(createdOrders[0]?._id ?? ''),
        );
      }
    }

    // Store credit is likewise spent only now that the order is really placed (an abandoned
    // checkout must not burn the buyer's credit). Idempotent per checkout; initiation already
    // asserted the balance covers it (see assertStoreCreditStillCovers).
    if (checkout.storeCreditApplied && checkout.storeCreditStoreId && checkout.storeCreditDiscountTotalUSD > 0) {
      await this.storeCreditService.redeemAtOrderPlacement(
        checkout.storeCreditStoreId,
        String(userId),
        checkout.storeCreditDiscountTotalUSD,
        String(checkout._id),
        String(createdOrders[0]?._id ?? ''),
      );
    }

    // Closes the Abandoned Cart Recovery loop — a no-op unless a recovery
    // email had genuinely already been sent for THIS checkout (see the
    // method's own doc comment), so a normal same-session purchase is never
    // miscounted as a "recovery".
    this.abandonedCartService.markRecovered(String(checkout._id)).catch(() => {});

    // Everything from here on only TELLS people about the order (seller alerts, the buyer's confirmation email, WhatsApp).
    // The order is already saved, so the buyer's answer does not wait for these lookups and sends.
    void (async () => {
    // The owner is told once per order; each STORE's extra recipients once per store (one seller can own two stores in a cart).
    const notifiedSellers = new Set<string>();
    const notifiedStores = new Set<string>();
    for (const createdOrder of createdOrders) {
      for (const so of createdOrder.sellerOrders) {
        const sellerKey = `${createdOrder._id}:${so.sellerId}`;
        const storeKey = `${createdOrder._id}:${so.storeId}`;
        const firstForSeller = !notifiedSellers.has(sellerKey);
        const firstForStore = !notifiedStores.has(storeKey);
        if (!firstForSeller && !firstForStore) continue;
        notifiedSellers.add(sellerKey);
        notifiedStores.add(storeKey);
        // Shopify's "New order" staff notification: the store owner gets an email too (their own
        // email on/off preference still applies inside notify()).
        const soStore: any = await storeModel.findById(so.storeId).select('name').lean().catch(() => null);
        const orderLink = `${sellerAppUrl()}/store/${so.storeId}/orders/detail/${createdOrder._id}`;
        const itemCount = so.items.length;
        const newOrderEmail = {
          subject: `[${soStore?.name ?? 'Your store'}] New order #${createdOrder.orderNumber}`,
          html: solvexoEmail(
            `New order #${createdOrder.orderNumber}`,
            `<p>${escapeHtml(soStore?.name ?? 'Your store')} just received an order for ${itemCount} item(s).</p>`,
            { cta: { label: 'View order', url: orderLink } },
          ),
        };
        // Extra recipients the seller added under Settings → Notifications (Shopify staff order notifications).
        if (firstForStore) this.notificationsService.sendStaffOrderEmails(String(so.storeId), newOrderEmail.subject, newOrderEmail.html).catch(() => {});
        if (firstForStore) this.notificationsService.notifyPosTillsNewOnlineOrder(String(so.storeId), createdOrder._id.toString(), createdOrder.orderNumber).catch(() => {});
        if (firstForSeller) this.notificationsService
          .notify({
            recipientId: so.sellerId,
            recipientRole: 'seller',
            storeId: String(so.storeId),
            type: NOTIFICATION_TYPES.ORDER_PLACED,
            title: 'New order received',
            body: `You have a new order #${createdOrder.orderNumber} for ${itemCount} item(s).`,
            data: { orderId: createdOrder._id.toString() },
            email: newOrderEmail,
          })
          .catch(() => {});
      }
    }

    // Order-confirmation email to the buyer — one per STORE in this
    // checkout (a checkout can still span >1 sellerOrder), same convention
    // as real Shopify: the store's own `contactEmail` becomes the email's
    // reply-to, so a buyer hitting "reply" reaches that seller directly,
    // never the platform's shared SMTP sender. Fire-and-forget, same as
    // every other side-effect above — a slow/broken SMTP must never block
    // order placement.
    this.sendOrderConfirmationEmails(userId, createdOrders, orderCurrency, storeModel).catch(() => {});

    // WhatsApp "order confirmed" to the customer, one per store in the order (the store's own switch decides;
    // switched off by default). Fire-and-forget like everything above.
    const confirmStoreIds = [...new Set<string>(createdOrders.flatMap((o: any) => (o.sellerOrders ?? []).map((so: any) => String(so.storeId))))];
    const confirmStoreNames = new Map<string, string>(
      ((await storeModel.find({ _id: { $in: confirmStoreIds } }).select('name').lean().catch(() => [])) as any[]).map((s) => [String(s._id), s.name]),
    );
    for (const createdOrder of createdOrders) {
      const sids = new Set<string>((createdOrder.sellerOrders ?? []).map((so: any) => String(so.storeId)));
      for (const sid of sids) {
        this.notificationsService
          .sendWhatsAppEvent({
            storeId: sid,
            to: createdOrder.shippingAddress?.phoneNumber,
            event: 'order_confirmed',
            vars: {
              order_id: String(createdOrder._id),
              order_number: createdOrder.orderNumber,
              total: Number(createdOrder.totalAmount ?? 0).toFixed(2),
              currency: orderCurrency,
              store_name: confirmStoreNames.get(sid),
            },
          })
          .catch(() => {});
      }
    }
    })().catch(() => undefined);

    return createdOrders;
  }

  private async sendOrderConfirmationEmails(
    userId: string,
    createdOrders: any[],
    orderCurrency: string,
    storeModel: any,
  ) {
    const buyer: any = await this.databaseService.repositories.userModel
      .findById(userId)
      .select('name email contactEmail isGuest')
      .lean();
    const buyerTo = buyerEmail(buyer); // a guest's real (contact) email — never the synthetic login address
    if (!buyerTo) return;

    // Totals = items (net of discounts) + shipping + tax, in the order's own currency (see order-email-total.util).
    const byStore = buildStoreEmailTotals(createdOrders);
    if (byStore.size === 0) return;

    for (const [storeId, entry] of byStore) {
      // Which email is sent (on/off, the store's own text, sender, reply-to, "View your order" link) and the
      // order-timeline record are the store's Customer-notification settings — see NotificationsService.
      await this.notificationsService.sendCustomerEmail({
        to: buyerTo,
        storeId,
        event: 'order_confirmation',
        orderId: entry.firstOrderId,
        vars: this.confirmationEmailVars(entry, orderCurrency, buyer?.name),
      });
    }
  }

  private confirmationEmailVars(entry: any, currency: string, buyerName?: string | null) {
    const money = (n: number) => `${Number(n ?? 0).toFixed(2)} ${currency}`;
    return {
      customerName: String(buyerName ?? '').trim().split(/\s+/)[0] ?? '',
      orderNumber: [...entry.orderNumbers].join(', '),
      itemList: entry.items.map((i: any) => `${String(i.name ?? '')} × ${i.quantity} — ${money(i.totalPrice ?? 0)}${i.quantityOfferLabel ? ` (${String(i.quantityOfferLabel)} offer)` : ''}${i.isPreorder ? ` (Pre-order${i.preorderExpectedDate ? ` — expected to ship around ${new Date(i.preorderExpectedDate).toISOString().slice(0, 10)}` : ''})` : ''}${(i.bundleComponents ?? []).length ? ` — includes: ${(i.bundleComponents as any[]).map((c) => `${c.name ?? 'item'} × ${c.quantity * i.quantity}`).join(', ')}` : ''}`).join('\n') + (entry.tip > 0 ? `\nTip — ${money(entry.tip)}` : ''),
      subtotal: money(entry.subtotal),
      shipping: entry.shipping > 0 ? money(entry.shipping) : null,
      tax: entry.tax > 0 ? money(entry.tax) : null,
      total: money(entry.total),
    };
  }

  /** "Resend" from the order page: rebuilds the confirmation for ONE store's part of an existing order. */
  async resendOrderConfirmationEmail(order: any, storeId: string): Promise<'sent' | 'disabled' | 'failed' | 'no_email'> {
    const buyer: any = await this.databaseService.repositories.userModel
      .findById(order.userId)
      .select('name email contactEmail isGuest')
      .lean();
    const to = buyerEmail(buyer);
    if (!to) return 'no_email';
    const entry = buildStoreEmailTotals([order]).get(String(storeId));
    if (!entry) return 'failed';
    return this.notificationsService.sendCustomerEmail({
      to,
      storeId: String(storeId),
      event: 'order_confirmation',
      orderId: String(order._id),
      vars: this.confirmationEmailVars(entry, order.currency ?? 'USD', buyer?.name),
      force: true,
    });
  }
}
