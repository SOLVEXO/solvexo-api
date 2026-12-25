/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { CheckoutRulesService } from '../checkout-rules/checkout-rules.service';
import { filterPaymentMethods as filterRulePaymentMethods } from '../checkout-rules/checkout-rules.util';
import { isPaymentMethodAllowed } from '../b2b/b2b-pricing.util';
import { isValidObjectId } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { PaymentService } from '../payment/payment.service';
import { PaymentProviderRegistry } from './payment-provider.registry';
import { toDecryptedPaymentConfig } from './integration-credentials.helper';
import { StoreIntegrationProvider } from './schemas/store-integration.schema';
import { StuckGatewayPaymentsService } from './stuck-gateway-payments.service';
import { catalogEntry, gatewayChargeCurrency } from './payment-provider-catalog';
import { classifyPaymentRail } from '../commission-rules/payment-rail';
import { hasOverdueFeeBill } from '../platform-plans/fee-bill-standing.util';

/**
 * Buyer-facing payment-method resolution for checkout — Phase 2 design doc
 * §C. `storeId` is never trusted from a client-passed param: this whole
 * service resolves it server-side from the buyer's OWN checkout document
 * (`{_id: checkoutId, userId}`, the same ownership lookup every other
 * checkout endpoint in `checkout.service.ts` already uses), never the other
 * way around.
 *
 * Only single-store checkouts get the new per-store gateways. A checkout
 * can legitimately span multiple stores (see `CheckoutItem.storeId` /
 * `payment.service.ts`'s own `checkoutStoreIds` handling) — for those, one
 * payment intent can't cleanly route through N independent per-store
 * gateways, so this deliberately returns no new-gateway methods and leaves
 * them on the existing COD/manual-transfer/platform-Stripe checkout path
 * untouched. That's a real scope boundary, not an oversight — see the
 * accompanying phase report.
 */
@Injectable()
export class CheckoutPaymentMethodsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly registry: PaymentProviderRegistry,
    private readonly paymentService: PaymentService,
    private readonly activityLogService: ActivityLogService,
    private readonly stuckPayments: StuckGatewayPaymentsService,
    @Optional() private readonly checkoutRules?: CheckoutRulesService,
  ) {}

  private get repos() {
    return this.databaseService.repositories;
  }

  private async resolveSingleStoreCheckout(checkoutId: string, userId: string) {
    const checkout = await this.repos.checkoutModel.findOne({ _id: checkoutId, userId, isDelete: false });
    if (!checkout) throw new NotFoundException('Checkout not found');
    const storeIds = [...new Set((checkout.items ?? []).map((item: any) => item.storeId))];
    return { checkout, storeId: storeIds.length === 1 ? (storeIds[0] as string) : null };
  }

  /**
   * The only currency a store's own gateway can charge in: local Pakistani gateways are PKR-only and a seller's own
   * Stripe account settles in the store currency. Shopify: third-party gateways can't take local (market) currencies.
   */
  static gatewayCurrency(provider: string, storeCurrency: string | null | undefined, checkoutCurrency?: string | null): string {
    if (provider === 'stripe') return storeCurrency || 'USD';
    // A gateway that takes any currency (Stripe Standard / the seller's own Stripe keys) charges the checkout's own
    // currency (Shopify: the presentment currency), so a buyer in another market is not locked out of it.
    if (checkoutCurrency && catalogEntry(provider)?.currencies === '*') return String(checkoutCurrency).toUpperCase();
    return gatewayChargeCurrency(provider, storeCurrency);
  }

  async listPaymentMethods(checkoutId: string, userId: string) {
    const { checkout, storeId } = await this.resolveSingleStoreCheckout(checkoutId, userId);
    if (!storeId) return { success: true, data: { currency: null, methods: [] } };

    // Resolved and returned even when zero gateways are connected yet — the
    // client needs this to gate its OWN existing payment options (e.g. an
    // older platform-wide Stripe button) by store region, not just to know
    // what's connected here. Never guess this from something client-supplied.
    const store = await this.repos.storeModel.findById(storeId).select('baseCurrency');
    // The store's real currency, never collapsed into a PKR/USD binary — a
    // GBP/EUR/etc. store used to be silently reported as PKR here (a real
    // bug for the Markets/multi-currency expansion).
    const currency = store?.baseCurrency ?? 'PKR';

    const integrations = await this.repos.storeIntegrationModel.find({
      storeId,
      type: 'payment',
      status: 'connected',
      isEnabledForCheckout: true,
    });

    // A transaction-fee bill still unpaid 30 days after it was made switches the seller's own (fee-bearing) gateways off at
    // checkout; Solvexo Payments, COD, bank transfer and manual methods stay. Back on as soon as the bill is paid.
    const feesOverdue = await hasOverdueFeeBill(this.repos.transactionFeeBillModel, storeId).catch(() => false);

    const methods = integrations
      .filter((integration) => this.registry.isSupported(integration.provider))
      .filter((integration) => !(feesOverdue && classifyPaymentRail(integration.provider) === 'third_party'))
      .map((integration) => {
        const provider = this.registry.resolve(integration.provider);
        const checkoutCurrency = (checkout as any).currency ?? currency;
        const payCurrency = CheckoutPaymentMethodsService.gatewayCurrency(integration.provider, currency, checkoutCurrency);
        return {
          provider: integration.provider,
          ...provider.getPublicConfig(integration.config ?? {}),
          payCurrency,
          // Not offered for a checkout in another currency; the buyer can switch the checkout to payCurrency.
          available: payCurrency === checkoutCurrency,
        };
      });

    // Seller-defined custom manual methods (Shopify "Custom payment method"): shown as extra choices; the order is
    // placed unpaid and stays pending until the seller marks it paid.
    const manual = await this.repos.manualPaymentMethodModel
      .find({ storeId, isActive: true, isDelete: false })
      .sort({ sortOrder: 1, createdAt: 1 })
      .lean();
    const manualViews = (manual as any[]).map((m) => ({
      provider: 'manual' as const,
      methodId: String(m._id),
      displayName: m.name,
      instructions: m.instructions ?? '',
      currency,
    }));

    // A wholesale company's allow-list also narrows the seller's own gateways ('provider key') and custom methods ('manual').
    const b2bAllow = (checkout as any).b2b?.allowedPaymentMethods as string[] | undefined;
    let visible = [...methods, ...manualViews].filter((m: any) => isPaymentMethodAllowed(b2bAllow, m.provider));
    // The store's own checkout rules may hide gateways too (same evaluation as at payment time).
    if (this.checkoutRules && storeId) {
      const r = await this.checkoutRules.evaluateCheckoutStore(checkout, userId, storeId).catch(() => null);
      if (r) visible = filterRulePaymentMethods(visible, r.ev, (m: any) => String(m.provider === 'manual' ? 'manual' : m.provider)).methods;
    }
    return { success: true, data: { currency, methods: visible } };
  }

  /** Places the order(s) for a seller-defined custom manual payment method — unpaid until the seller marks it paid. */
  async placeManualMethodOrder(checkoutId: string, userId: string, methodId: string) {
    const { storeId } = await this.resolveSingleStoreCheckout(checkoutId, userId);
    if (!storeId) {
      throw new BadRequestException('This checkout spans multiple stores — manual payment methods are not available for it.');
    }
    if (!isValidObjectId(methodId)) throw new NotFoundException('Payment method not found');
    const method: any = await this.repos.manualPaymentMethodModel.findOne({ _id: methodId, storeId, isActive: true, isDelete: false }).lean();
    if (!method) throw new NotFoundException('Payment method not found');
    return this.paymentService.customManualPayment(userId, checkoutId, { name: method.name });
  }

  async initiatePayment(checkoutId: string, userId: string, providerKey: string, returnUrl: string, cancelUrl: string, walletAccount?: string) {
    if (!returnUrl || !cancelUrl) {
      throw new BadRequestException('returnUrl and cancelUrl are required');
    }
    const { checkout, storeId } = await this.resolveSingleStoreCheckout(checkoutId, userId);
    if (!storeId) {
      throw new BadRequestException('This checkout spans multiple stores — use the existing checkout payment flow instead.');
    }
    await this.paymentService.assertDiscountsStillValid(checkout as any, providerKey);
    // Only an open checkout can be paid: a completed/cancelled/expired one
    // must never get a fresh gateway session (it would charge the buyer for
    // an order that can no longer be created).
    if (['completed', 'cancelled', 'expired'].includes((checkout as any).status)) {
      throw new BadRequestException(`This checkout is ${(checkout as any).status} and can no longer be paid`);
    }
    if ((checkout as any).expiredAt && new Date((checkout as any).expiredAt) < new Date()) {
      throw new BadRequestException('This checkout has expired');
    }

    const [integration, store] = await Promise.all([
      this.repos.storeIntegrationModel.findOne({
        storeId,
        type: 'payment',
        provider: providerKey as StoreIntegrationProvider,
        status: 'connected',
        isEnabledForCheckout: true,
      }),
      this.repos.storeModel.findById(storeId).select('baseCurrency status'),
    ]);
    if (!integration || !this.registry.isSupported(integration.provider)) {
      throw new BadRequestException(`"${providerKey}" is not an available payment method for this store`);
    }
    if ((store as any)?.status && (store as any).status !== 'active') {
      throw new BadRequestException('This store is not currently accepting payments');
    }
    // Same rule as listPaymentMethods, enforced on the server too (a buyer must not reach it by calling initiate directly).
    // The buyer is only told the method is unavailable; the seller's unpaid bill is not their business.
    if (classifyPaymentRail(integration.provider) === 'third_party' && await hasOverdueFeeBill(this.repos.transactionFeeBillModel, storeId).catch(() => false)) {
      throw new BadRequestException({ message: 'This payment method is currently unavailable. Please choose another one.', code: 'GATEWAY_UNAVAILABLE' });
    }

    const provider = this.registry.resolve(integration.provider);
    const config = toDecryptedPaymentConfig(integration);
    // Contact details some gateways require up front (PayFast wants the buyer's mobile number).
    const [buyer, address] = await Promise.all([
      this.repos.userModel.findById(userId).select('email contactEmail phone name').lean(),
      (checkout as any).addressId ? this.repos.addressModel.findById((checkout as any).addressId).select('phoneNumber').lean() : null,
    ]);
    // Local gateways (safepay/jazzcash/easypaisa/payfast) are genuinely
    // PKR-only by design — 'PKR' there is correct, not a collapse. Stripe
    // settles in the seller's own real store currency, never hardcoded USD
    // (same bug class as listPaymentMethods above).
    const currency = CheckoutPaymentMethodsService.gatewayCurrency(integration.provider, store?.baseCurrency, (checkout as any).currency);
    // Never charge a different currency than the order records (the order, refunds and the ledger all use
    // checkout.currency). The buyer switches the checkout to the gateway's currency first.
    if (String((checkout as any).currency ?? currency) !== currency) {
      throw new BadRequestException({
        message: `This payment method only accepts ${currency}. Switch your checkout to ${currency} to use it.`,
        code: 'GATEWAY_CURRENCY_MISMATCH',
        payCurrency: currency,
      });
    }

    // The checkout's FINAL payable total (items − discounts + shipping + tax)
    // converted into the gateway currency with the checkout's frozen FX
    // snapshots — NOT just the sum of item prices, which left shipping and
    // tax uncharged while the order and the seller's ledger counted them.
    const { amount, fxSnapshots } = await this.paymentService.computeGatewayCharge(checkout as any, currency);
    if (!(amount > 0)) {
      throw new BadRequestException('Nothing to pay for this checkout');
    }

    const orderContext = {
      orderId: checkoutId, amount, currency, storeId, returnUrl, cancelUrl,
      buyerEmail: (buyer as any)?.contactEmail ?? (buyer as any)?.email,
      buyerPhone: (address as any)?.phoneNumber ?? (buyer as any)?.phone,
      buyerName: String((buyer as any)?.name ?? '').trim() || undefined,
      walletAccount: typeof walletAccount === 'string' ? walletAccount.slice(0, 20) : undefined,
    };
    const session = await provider.initiatePayment(orderContext, config);

    // The linkage record `PaymentService.finalizeGatewayPayment`/
    // `failGatewayPayment` looks up by `providerSessionId` once this
    // gateway's webhook reports an outcome — without this row, a
    // successful Safepay payment would have nowhere to attach a real Order
    // to (see PaymentWebhooksController's own doc comment on why this was
    // previously a no-op). Mirrors `PaymentService.initiatePayment`'s own
    // Stripe transaction-row shape.
    await this.repos.paymentTransactionModel.create({
      userId,
      checkoutId: checkout._id.toString(),
      paymentType: integration.provider,
      amount,
      currency,
      fxSnapshots,
      paymentScope: 'full',
      status: 'pending',
      providerSessionId: session.sessionId,
      returnUrl,
    });

    // Push-approval gateways (Easypaisa app): the approval request runs in the background while the buyer's return
    // page polls the checkout; its result is then read from the gateway's inquiry API and finalized through the
    // same checks as a webhook. If this process dies mid-way, the hourly stuck-payment check repeats the inquiry.
    if (provider.startPushPayment) {
      const sessionId = session.sessionId;
      void provider
        .startPushPayment(orderContext, sessionId, config)
        .catch((err: any) => this.activityLogService.log({
          storeId, category: 'integrations', action: 'integration.push_payment_error',
          description: `${integration.provider} approval request for session ${sessionId} failed: ${err?.message ?? err}`,
          actorId: 'system', actorRole: 'system', targetId: checkoutId, targetType: 'checkout',
        }))
        .then(() => this.stuckPayments.reconcileSession(storeId, integration.provider, sessionId, 'app approval'))
        .catch(() => undefined);
    }

    return { success: true, data: session };
  }

  /**
   * Called after the buyer returns from a redirect-based gateway (or a
   * client-confirmed one like Stripe). `sessionId` comes from the client
   * (it's what `initiatePayment` handed back to it), but it is never trusted
   * on its own — this always re-asks the gateway itself what that session's
   * real status and amount are (`provider.verifyPayment`), and cross-checks
   * the confirmed amount against this checkout's own expected total before
   * ever creating an order, mirroring the exact safety net
   * `PaymentService.finalizePaymentIntent` already applies for Stripe. A
   * mismatched or unpaid session never creates an order.
   */
  async confirmPayment(checkoutId: string, userId: string, providerKey: string, sessionId: string) {
    if (!sessionId) throw new BadRequestException('sessionId is required');
    const { checkout, storeId } = await this.resolveSingleStoreCheckout(checkoutId, userId);
    if (!storeId) {
      throw new BadRequestException('This checkout spans multiple stores — use the existing checkout payment flow instead.');
    }

    const integration = await this.repos.storeIntegrationModel.findOne({
      storeId,
      type: 'payment',
      provider: providerKey as StoreIntegrationProvider,
      status: 'connected',
    });
    if (!integration || !this.registry.isSupported(integration.provider)) {
      throw new BadRequestException(`"${providerKey}" is not an available payment method for this store`);
    }

    if (checkout.status === 'completed') {
      const orders = await this.repos.orderModel.find({ checkoutId, isDelete: false });
      return { success: true, data: { status: 'completed', orderIds: orders.map((o: any) => String(o._id)) } };
    }

    const provider = this.registry.resolve(integration.provider);
    const config = toDecryptedPaymentConfig(integration);
    const paymentStatus = await provider.verifyPayment(sessionId, config);

    if (paymentStatus.status !== 'paid') {
      const terminalStatus = paymentStatus.status === 'refunded' ? 'failed' : paymentStatus.status;
      // Keep the PaymentTransaction row in sync however the buyer's app
      // learns of a failure — not just via the webhook — so it never sits
      // stuck at 'pending' forever (financial-reconciliation data must
      // reflect reality regardless of which path noticed first).
      if (terminalStatus === 'failed') {
        await this.paymentService.failGatewayPayment(sessionId, integration.provider, `Gateway reported status: ${paymentStatus.status}`);
      }
      return { success: true, data: { status: terminalStatus, orderIds: [] } };
    }

    // Cross-check against the exact amount/currency we charged at initiate
    // (stored on the PaymentTransaction row) and that this session belongs to
    // THIS store's single-store checkout — never an order for a forged,
    // cross-store or under-paid session.
    try {
      await this.paymentService.assertGatewayPaymentMatches({
        providerSessionId: sessionId,
        paymentType: integration.provider,
        storeId,
        paidAmount: paymentStatus.amount,
        paidCurrency: paymentStatus.currency,
      });
    } catch (err: any) {
      await this.activityLogService.log({
        storeId,
        category: 'integrations',
        action: 'integration.payment_amount_mismatch',
        description: `${integration.provider} session ${sessionId} for checkout ${checkoutId} failed verification (${err?.message}) — order NOT created, needs manual review`,
        actorId: 'system',
        actorRole: 'system',
        isSecurityAlert: true,
        targetId: checkoutId,
        targetType: 'checkout',
      });
      throw err;
    }

    // Unified onto the same session-keyed finalize path the webhook uses
    // (PaymentWebhooksController) rather than a second, divergent one — see
    // Phase-review fix notes: the buyer-app confirm call fires faster than
    // the webhook in practice, so this MUST be the same method that also
    // completes the PaymentTransaction row, or that row is left orphaned at
    // 'pending' forever whenever this path wins the race (the common case).
    const result = await this.paymentService.finalizeGatewayPayment(sessionId, integration.provider, paymentStatus.paymentId);
    return { success: true, data: { status: 'completed', orderIds: result?.orderIds ?? [] } };
  }
}
