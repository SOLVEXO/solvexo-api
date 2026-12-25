/* eslint-disable prettier/prettier */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CheckoutPaymentMethodsService } from './checkout-payment-methods.service';
import { DatabaseService } from '../database/databaseservice';
import { PaymentService } from '../payment/payment.service';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { PaymentProviderRegistry } from './payment-provider.registry';

const USER_ID = 'user-1';

function checkout(items: Array<{ storeId: string; totalPrice: number }>, totalAmount = items.reduce((s, i) => s + i.totalPrice, 0)) {
  return { _id: 'checkout-1', userId: USER_ID, items, totalAmount, currency: 'PKR', status: 'pending' };
}

describe('CheckoutPaymentMethodsService.gatewayCurrency', () => {
  it('any-currency gateways (stripe_own, stripe_standard) charge the checkout currency; fixed-currency ones keep theirs', () => {
    const g = CheckoutPaymentMethodsService.gatewayCurrency;
    expect(g('stripe_standard', 'GBP', 'usd')).toBe('USD');
    expect(g('stripe_own', 'PKR', 'EUR')).toBe('EUR');
    expect(g('stripe_own', 'GBP')).toBe('GBP');
    expect(g('safepay', 'PKR', 'USD')).toBe('PKR');
    expect(g('stripe', 'PKR', 'USD')).toBe('PKR');
  });
});

describe('CheckoutPaymentMethodsService', () => {
  let service: CheckoutPaymentMethodsService;
  let checkoutModel: any;
  let storeIntegrationModel: any;
  let orderModel: any;
  let paymentTransactionModel: any;
  let storeModel: any;
  let transactionFeeBillModel: any;
  let registry: PaymentProviderRegistry;
  let paymentService: PaymentService;
  let activityLogService: ActivityLogService;

  beforeEach(() => {
    checkoutModel = { findOne: jest.fn() };
    storeIntegrationModel = { find: jest.fn(), findOne: jest.fn() };
    orderModel = { find: jest.fn().mockResolvedValue([]) };
    paymentTransactionModel = { create: jest.fn().mockResolvedValue({}) };
    storeModel = { findById: jest.fn().mockReturnValue({ select: jest.fn().mockResolvedValue({ baseCurrency: 'PKR' }) }) };
    transactionFeeBillModel = { exists: jest.fn().mockResolvedValue(null) };
    const db = {
      repositories: {
        checkoutModel, storeIntegrationModel, orderModel, paymentTransactionModel, storeModel, transactionFeeBillModel,
        userModel: { findById: () => ({ select: () => ({ lean: () => Promise.resolve({ email: 'b@x.com', phone: '03001234567' }) }) }) },
        manualPaymentMethodModel: { find: () => ({ sort: () => ({ lean: () => Promise.resolve([]) }) }) },
        addressModel: { findById: () => ({ select: () => ({ lean: () => Promise.resolve(null) }) }) },
      },
    } as unknown as DatabaseService;

    registry = {
      isSupported: jest.fn().mockReturnValue(true),
      resolve: jest.fn().mockReturnValue({ getPublicConfig: () => ({ displayName: 'Safepay', currency: 'PKR' }) }),
    } as any;
    paymentService = {
      finalizeGatewayPayment: jest.fn().mockResolvedValue({ orderIds: ['order-1'] }),
      failGatewayPayment: jest.fn().mockResolvedValue(undefined),
      // The real helper converts checkout.totalAmount with frozen snapshots; here: identity on totalAmount.
      computeGatewayCharge: jest.fn().mockImplementation(async (c: any) => ({ amount: c.totalAmount ?? 0, fxSnapshots: [{ currency: 'PKR', ratePerUSD: 280 }] })),
      assertGatewayPaymentMatches: jest.fn().mockResolvedValue(undefined),
      assertDiscountsStillValid: jest.fn().mockResolvedValue(undefined),
    } as any;
    activityLogService = { log: jest.fn() } as any;

    service = new CheckoutPaymentMethodsService(db, registry, paymentService, activityLogService, { reconcileSession: jest.fn().mockResolvedValue('pending') } as any);
  });

  describe('listPaymentMethods', () => {
    it('throws NotFoundException for a checkout that does not belong to this buyer (ownership check)', async () => {
      checkoutModel.findOne.mockResolvedValue(null);
      await expect(service.listPaymentMethods('checkout-1', USER_ID)).rejects.toThrow(NotFoundException);
      expect(checkoutModel.findOne).toHaveBeenCalledWith({ _id: 'checkout-1', userId: USER_ID, isDelete: false });
    });

    it('returns an empty list for a multi-store checkout instead of guessing which store to route to', async () => {
      checkoutModel.findOne.mockResolvedValue(
        checkout([
          { storeId: 'store-A', totalPrice: 100 },
          { storeId: 'store-B', totalPrice: 200 },
        ]),
      );
      const result = await service.listPaymentMethods('checkout-1', USER_ID);
      expect(result).toEqual({ success: true, data: { currency: null, methods: [] } });
      expect(storeIntegrationModel.find).not.toHaveBeenCalled();
    });

    it('returns only connected + checkout-enabled integrations for a single-store checkout, scoped to that store', async () => {
      checkoutModel.findOne.mockResolvedValue(checkout([{ storeId: 'store-A', totalPrice: 100 }]));
      storeIntegrationModel.find.mockResolvedValue([{ provider: 'safepay', config: { displayName: 'Safepay' } }]);

      const result = await service.listPaymentMethods('checkout-1', USER_ID);

      expect(storeIntegrationModel.find).toHaveBeenCalledWith({
        storeId: 'store-A',
        type: 'payment',
        status: 'connected',
        isEnabledForCheckout: true,
      });
      expect(result.data).toEqual({
        currency: 'PKR',
        methods: [{ provider: 'safepay', displayName: 'Safepay', currency: 'PKR', payCurrency: 'PKR', available: true }],
      });
    });

    it('marks a PKR-only gateway unavailable for a checkout in another currency (Shopify: no local currency on third-party gateways)', async () => {
      checkoutModel.findOne.mockResolvedValue({ ...checkout([{ storeId: 'store-A', totalPrice: 100 }]), currency: 'USD' });
      storeIntegrationModel.find.mockResolvedValue([{ provider: 'safepay', config: {} }]);
      const result = await service.listPaymentMethods('checkout-1', USER_ID);
      expect(result.data.methods[0]).toEqual(expect.objectContaining({ provider: 'safepay', payCurrency: 'PKR', available: false }));
    });

    it('filters out a provider the registry does not actually implement', async () => {
      checkoutModel.findOne.mockResolvedValue(checkout([{ storeId: 'store-A', totalPrice: 100 }]));
      storeIntegrationModel.find.mockResolvedValue([{ provider: 'jazzcash', config: {} }]);
      (registry.isSupported as jest.Mock).mockReturnValue(false);

      const result = await service.listPaymentMethods('checkout-1', USER_ID);
      expect(result.data.methods).toEqual([]);
    });

    it('hides the seller\'s own gateways (Safepay, PayPal...) when a transaction-fee bill is 30+ days unpaid, but keeps the fee-free ones', async () => {
      checkoutModel.findOne.mockResolvedValue(checkout([{ storeId: 'store-A', totalPrice: 100 }]));
      storeIntegrationModel.find.mockResolvedValue([
        { provider: 'safepay', config: {} },
        { provider: 'stripe_own', config: {} },
        { provider: 'stripe_standard', config: {} },
        { provider: 'bank_transfer', config: {} },
      ]);
      transactionFeeBillModel.exists.mockResolvedValue({ _id: 'bill-1' });
      const result = await service.listPaymentMethods('checkout-1', USER_ID);
      expect(result.data.methods.map((m: any) => m.provider)).toEqual(['stripe_standard', 'bank_transfer']);
      expect(transactionFeeBillModel.exists).toHaveBeenCalledWith(expect.objectContaining({ storeId: 'store-A', isDelete: false }));
    });

    it('keeps every gateway when no bill is overdue', async () => {
      checkoutModel.findOne.mockResolvedValue(checkout([{ storeId: 'store-A', totalPrice: 100 }]));
      storeIntegrationModel.find.mockResolvedValue([{ provider: 'safepay', config: {} }, { provider: 'stripe_own', config: {} }]);
      const result = await service.listPaymentMethods('checkout-1', USER_ID);
      expect(result.data.methods.map((m: any) => m.provider)).toEqual(['safepay', 'stripe_own']);
    });

    it("resolves the store's own currency even when nothing is connected yet — the client needs this to gate its OTHER payment options by region too", async () => {
      checkoutModel.findOne.mockResolvedValue(checkout([{ storeId: 'store-A', totalPrice: 100 }]));
      storeIntegrationModel.find.mockResolvedValue([]);
      storeModel.findById.mockReturnValue({ select: jest.fn().mockResolvedValue({ baseCurrency: 'USD' }) });

      const result = await service.listPaymentMethods('checkout-1', USER_ID);
      expect(result.data).toEqual({ currency: 'USD', methods: [] });
    });
  });

  describe('initiatePayment', () => {
    it('requires returnUrl and cancelUrl', async () => {
      await expect(service.initiatePayment('checkout-1', USER_ID, 'safepay', '', 'https://x.com/cancel')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('refuses to charge a gateway in a different currency than the checkout records', async () => {
      checkoutModel.findOne.mockResolvedValue({ ...checkout([{ storeId: 'store-A', totalPrice: 100 }], 100), currency: 'USD' });
      storeIntegrationModel.findOne.mockResolvedValue({ provider: 'safepay', credentialsEncrypted: null, config: {}, mode: 'sandbox', webhookToken: null });
      await expect(
        service.initiatePayment('checkout-1', USER_ID, 'safepay', 'https://x.com/r', 'https://x.com/c'),
      ).rejects.toThrow('only accepts PKR');
      expect(paymentService.computeGatewayCharge).not.toHaveBeenCalled();
    });

    it('refuses a seller gateway on the server too when a fee bill is 30+ days unpaid (calling initiate directly does not get around the hidden button)', async () => {
      checkoutModel.findOne.mockResolvedValue(checkout([{ storeId: 'store-A', totalPrice: 100 }], 100));
      storeIntegrationModel.findOne.mockResolvedValue({ provider: 'safepay', credentialsEncrypted: null, config: {}, mode: 'sandbox', webhookToken: null });
      transactionFeeBillModel.exists.mockResolvedValue({ _id: 'bill-1' });
      const initiatePayment = jest.fn();
      (registry.resolve as jest.Mock).mockReturnValue({ initiatePayment });
      await expect(
        service.initiatePayment('checkout-1', USER_ID, 'safepay', 'https://x.com/r', 'https://x.com/c'),
      ).rejects.toThrow('currently unavailable');
      expect(initiatePayment).not.toHaveBeenCalled();
      expect(paymentTransactionModel.create).not.toHaveBeenCalled();
    });

    it('does not apply that rule to a fee-free rail (Stripe Standard)', async () => {
      checkoutModel.findOne.mockResolvedValue({ ...checkout([{ storeId: 'store-A', totalPrice: 100 }], 100), currency: 'USD' });
      storeIntegrationModel.findOne.mockResolvedValue({ provider: 'stripe_standard', credentialsEncrypted: null, config: {}, mode: 'sandbox', webhookToken: null });
      transactionFeeBillModel.exists.mockResolvedValue({ _id: 'bill-1' });
      const initiatePayment = jest.fn().mockResolvedValue({ redirectUrl: 'https://checkout', sessionId: 'cs_1' });
      (registry.resolve as jest.Mock).mockReturnValue({ initiatePayment });
      await service.initiatePayment('checkout-1', USER_ID, 'stripe_standard', 'https://x.com/r', 'https://x.com/c');
      expect(initiatePayment).toHaveBeenCalled();
    });

    it('refuses a multi-store checkout rather than routing through one store\'s gateway for another store\'s items', async () => {
      checkoutModel.findOne.mockResolvedValue(
        checkout([
          { storeId: 'store-A', totalPrice: 100 },
          { storeId: 'store-B', totalPrice: 50 },
        ]),
      );
      await expect(
        service.initiatePayment('checkout-1', USER_ID, 'safepay', 'https://x.com/r', 'https://x.com/c'),
      ).rejects.toThrow('spans multiple stores');
    });

    it('REGRESSION: charges the checkout FINAL payable total (items + shipping + tax), not just the sum of item prices', async () => {
      // items 150 + shipping 30 + tax 20 = 200 payable
      checkoutModel.findOne.mockResolvedValue(
        checkout([{ storeId: 'store-A', totalPrice: 100 }, { storeId: 'store-A', totalPrice: 50 }], 200),
      );
      storeIntegrationModel.findOne.mockResolvedValue({
        provider: 'safepay',
        credentialsEncrypted: null,
        config: {},
        mode: 'sandbox',
        webhookToken: null,
      });
      const initiatePayment = jest.fn().mockResolvedValue({ redirectUrl: 'https://checkout', sessionId: 'track_1' });
      (registry.resolve as jest.Mock).mockReturnValue({ initiatePayment });

      await service.initiatePayment('checkout-1', USER_ID, 'safepay', 'https://x.com/r', 'https://x.com/c');

      expect(initiatePayment).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 200, currency: 'PKR', storeId: 'store-A' }),
        expect.anything(),
      );
      expect(paymentService.computeGatewayCharge).toHaveBeenCalledWith(expect.objectContaining({ totalAmount: 200 }), 'PKR');
      // The linkage row PaymentWebhooksController -> PaymentService.finalizeGatewayPayment
      // looks up by providerSessionId once the gateway reports an outcome —
      // without this, a successful payment has nothing to attach an Order to.
      expect(paymentTransactionModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: USER_ID,
          checkoutId: 'checkout-1',
          paymentType: 'safepay',
          amount: 200,
          currency: 'PKR',
          fxSnapshots: [{ currency: 'PKR', ratePerUSD: 280 }],
          status: 'pending',
          providerSessionId: 'track_1',
        }),
      );
    });

    it('push-approval gateway (Easypaisa): sends the approval request in the background, then confirms through the inquiry-based reconcile', async () => {
      checkoutModel.findOne.mockResolvedValue(checkout([{ storeId: 'store-A', totalPrice: 1500 }]));
      storeIntegrationModel.findOne.mockResolvedValue({ provider: 'easypaisa', credentialsEncrypted: null, config: {}, mode: 'sandbox', webhookToken: null });
      const initiatePayment = jest.fn().mockResolvedValue({ redirectUrl: 'https://x.com/r?wallet=easypaisa', sessionId: 'SX1' });
      const startPushPayment = jest.fn().mockResolvedValue(undefined);
      (registry.resolve as jest.Mock).mockReturnValue({ initiatePayment, startPushPayment });
      const reconcile = (service as any).stuckPayments.reconcileSession as jest.Mock;

      const res = await service.initiatePayment('checkout-1', USER_ID, 'easypaisa', 'https://x.com/r', 'https://x.com/c', '03451112223');
      await new Promise((r) => setImmediate(r));

      expect(res.data).toEqual({ redirectUrl: 'https://x.com/r?wallet=easypaisa', sessionId: 'SX1' });
      expect(initiatePayment).toHaveBeenCalledWith(expect.objectContaining({ walletAccount: '03451112223', amount: 1500 }), expect.anything());
      expect(paymentTransactionModel.create).toHaveBeenCalledWith(expect.objectContaining({ paymentType: 'easypaisa', providerSessionId: 'SX1', status: 'pending' }));
      expect(startPushPayment).toHaveBeenCalledWith(expect.objectContaining({ walletAccount: '03451112223' }), 'SX1', expect.anything());
      expect(reconcile).toHaveBeenCalledWith('store-A', 'easypaisa', 'SX1', 'app approval');
    });

    it.each(['completed', 'cancelled', 'expired'])('REGRESSION: refuses to open a gateway session on a %s checkout', async (status) => {
      checkoutModel.findOne.mockResolvedValue({ ...checkout([{ storeId: 'store-A', totalPrice: 100 }]), status });
      await expect(
        service.initiatePayment('checkout-1', USER_ID, 'safepay', 'https://x.com/r', 'https://x.com/c'),
      ).rejects.toThrow(/can no longer be paid/);
      expect(paymentTransactionModel.create).not.toHaveBeenCalled();
    });

    it('refuses an initiate for a suspended store', async () => {
      checkoutModel.findOne.mockResolvedValue(checkout([{ storeId: 'store-A', totalPrice: 100 }]));
      storeIntegrationModel.findOne.mockResolvedValue({ provider: 'safepay', credentialsEncrypted: null, config: {}, mode: 'sandbox', webhookToken: null });
      storeModel.findById.mockReturnValue({ select: jest.fn().mockResolvedValue({ baseCurrency: 'PKR', status: 'suspended' }) });
      await expect(
        service.initiatePayment('checkout-1', USER_ID, 'safepay', 'https://x.com/r', 'https://x.com/c'),
      ).rejects.toThrow('not currently accepting payments');
    });

    it('rejects a provider with no connected, checkout-enabled integration for this store', async () => {
      checkoutModel.findOne.mockResolvedValue(checkout([{ storeId: 'store-A', totalPrice: 100 }]));
      storeIntegrationModel.findOne.mockResolvedValue(null);

      await expect(
        service.initiatePayment('checkout-1', USER_ID, 'safepay', 'https://x.com/r', 'https://x.com/c'),
      ).rejects.toThrow('not an available payment method for this store');
    });
  });

  describe('confirmPayment', () => {
    function integrationDoc() {
      return { provider: 'safepay', credentialsEncrypted: null, config: {}, mode: 'sandbox', webhookToken: null };
    }

    it('requires a sessionId', async () => {
      await expect(service.confirmPayment('checkout-1', USER_ID, 'safepay', '')).rejects.toThrow(BadRequestException);
    });

    it('short-circuits to completed without re-verifying if the checkout was already finalized (idempotent for repeated WebView callbacks)', async () => {
      checkoutModel.findOne.mockResolvedValue({ ...checkout([{ storeId: 'store-A', totalPrice: 100 }]), status: 'completed' });
      storeIntegrationModel.findOne.mockResolvedValue(integrationDoc());
      orderModel.find.mockResolvedValue([{ _id: 'order-1' }]);

      const result = await service.confirmPayment('checkout-1', USER_ID, 'safepay', 'track_1');

      expect(result).toEqual({ success: true, data: { status: 'completed', orderIds: ['order-1'] } });
      expect(paymentService.finalizeGatewayPayment).not.toHaveBeenCalled();
    });

    it('reports pending status without creating an order when the gateway has not confirmed payment yet', async () => {
      checkoutModel.findOne.mockResolvedValue(checkout([{ storeId: 'store-A', totalPrice: 100 }]));
      storeIntegrationModel.findOne.mockResolvedValue(integrationDoc());
      const verifyPayment = jest.fn().mockResolvedValue({ status: 'pending', providerReference: 'track_1' });
      (registry.resolve as jest.Mock).mockReturnValue({ verifyPayment });

      const result = await service.confirmPayment('checkout-1', USER_ID, 'safepay', 'track_1');

      expect(result).toEqual({ success: true, data: { status: 'pending', orderIds: [] } });
      expect(paymentService.finalizeGatewayPayment).not.toHaveBeenCalled();
      expect(paymentService.failGatewayPayment).not.toHaveBeenCalled();
    });

    it('marks the PaymentTransaction failed (not left stuck pending) when the gateway reports a failed/refunded status via the buyer-app confirm path', async () => {
      checkoutModel.findOne.mockResolvedValue(checkout([{ storeId: 'store-A', totalPrice: 100 }]));
      storeIntegrationModel.findOne.mockResolvedValue(integrationDoc());
      const verifyPayment = jest.fn().mockResolvedValue({ status: 'failed', providerReference: 'track_1' });
      (registry.resolve as jest.Mock).mockReturnValue({ verifyPayment });

      const result = await service.confirmPayment('checkout-1', USER_ID, 'safepay', 'track_1');

      expect(result).toEqual({ success: true, data: { status: 'failed', orderIds: [] } });
      expect(paymentService.failGatewayPayment).toHaveBeenCalledWith('track_1', 'safepay', expect.any(String));
      expect(paymentService.finalizeGatewayPayment).not.toHaveBeenCalled();
    });

    it('refuses to create an order when the gateway-confirmed amount does not match the checkout\'s own expected total (the amount/currency safety net)', async () => {
      checkoutModel.findOne.mockResolvedValue(checkout([{ storeId: 'store-A', totalPrice: 100 }]));
      storeIntegrationModel.findOne.mockResolvedValue(integrationDoc());
      const verifyPayment = jest.fn().mockResolvedValue({ status: 'paid', providerReference: 'track_1', amount: 999, currency: 'PKR' });
      (registry.resolve as jest.Mock).mockReturnValue({ verifyPayment });
      (paymentService.assertGatewayPaymentMatches as jest.Mock).mockRejectedValue(new BadRequestException('Payment amount mismatch (paid 999, expected 100)'));

      await expect(service.confirmPayment('checkout-1', USER_ID, 'safepay', 'track_1')).rejects.toThrow('amount mismatch');
      expect(paymentService.finalizeGatewayPayment).not.toHaveBeenCalled();
      expect(activityLogService.log).toHaveBeenCalledWith(expect.objectContaining({ isSecurityAlert: true, storeId: 'store-A' }));
    });

    it('finalizes via the SAME session-keyed method the webhook uses once the gateway confirms a paid status matching the expected amount', async () => {
      checkoutModel.findOne.mockResolvedValue(checkout([{ storeId: 'store-A', totalPrice: 100 }]));
      storeIntegrationModel.findOne.mockResolvedValue(integrationDoc());
      const verifyPayment = jest.fn().mockResolvedValue({ status: 'paid', providerReference: 'track_1', amount: 100, currency: 'PKR' });
      (registry.resolve as jest.Mock).mockReturnValue({ verifyPayment });

      const result = await service.confirmPayment('checkout-1', USER_ID, 'safepay', 'track_1');

      // Verified against the stored transaction (amount/currency charged at initiate) + this store.
      expect(paymentService.assertGatewayPaymentMatches).toHaveBeenCalledWith({
        providerSessionId: 'track_1', paymentType: 'safepay', storeId: 'store-A', paidAmount: 100, paidCurrency: 'PKR',
      });

      // Must be the sessionId-keyed method (same one PaymentWebhooksController
      // calls) — not a separate checkoutId-keyed path, or the PaymentTransaction
      // row created in initiatePayment never gets marked completed whenever
      // this (buyer-app) path wins the race against the webhook, which it
      // usually does.
      // The gateway's own payment id (used later for refunds) travels with the finalize call; Safepay reports none.
      expect(paymentService.finalizeGatewayPayment).toHaveBeenCalledWith('track_1', 'safepay', undefined);
      expect(result).toEqual({ success: true, data: { status: 'completed', orderIds: ['order-1'] } });
    });
  });
});
