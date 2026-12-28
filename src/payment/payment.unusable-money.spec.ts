import { PaymentService } from './payment.service';

/** Money that arrives for a checkout which may no longer become an order must be refunded, never turned into one. */
function service(opts: { placed?: any[]; giftBalance?: number } = {}) {
  const svc: any = Object.create(PaymentService.prototype);
  svc.databaseService = { repositories: { orderModel: { find: jest.fn().mockResolvedValue(opts.placed ?? []) } } };
  svc.exchangeRateService = { convertWithSnapshots: (n: number) => n };
  svc.giftCardsService = { findRedeemable: jest.fn().mockResolvedValue({ balance: opts.giftBalance ?? 100 }) };
  svc.storeCreditService = { assertCovers: jest.fn() };
  return svc;
}
const checkout = (extra: any = {}) => ({ _id: 'c1', status: 'payment_pending', currency: 'USD', totalAmount: 100, items: [], ...extra });
const txn = (extra: any = {}) => ({ amount: 100, currency: 'USD', paymentScope: 'full', ...extra });

describe('whyPaymentCannotBeUsed', () => {
  it('accepts a payment that matches the checkout', async () => {
    expect(await service().whyPaymentCannotBeUsed(txn(), checkout())).toBeNull();
  });
  it('refuses when the total grew after the payment was started', async () => {
    const res = await service().whyPaymentCannotBeUsed(txn({ amount: 80 }), checkout());
    expect(res.reason).toContain('total changed');
  });
  it('refuses when another payment already placed the order', async () => {
    const res = await service({ placed: [{ _id: 'o1' }] }).whyPaymentCannotBeUsed(txn(), checkout({ status: 'completed' }));
    expect(res).toMatchObject({ paidElsewhere: true });
  });
  it('lets a retry of the same placement through', async () => {
    expect(await service({ placed: [{ _id: 'o1' }] }).whyPaymentCannotBeUsed(txn(), checkout())).toBeNull();
  });
  it('refuses when the gift card was spent elsewhere', async () => {
    const res = await service({ giftBalance: 5 }).whyPaymentCannotBeUsed(txn(), checkout({ giftCards: [{ code: 'G', amount: 20 }] }));
    expect(res.reason).toContain('already been used');
  });
  it('compares only the digital part of a split payment', async () => {
    const items = [{ type: 'physical', totalPrice: 80, currency: 'USD' }, { type: 'digital', totalPrice: 100, taxUSD: 5, currency: 'USD' }];
    const c = checkout({ totalAmount: 185, items });
    expect(await service().whyPaymentCannotBeUsed(txn({ amount: 105, paymentScope: 'digital_only' }), c)).toBeNull();
  });
});

describe('assertDeliveryChosen', () => {
  const physical = [{ type: 'physical' }];
  it('requires an address and a delivery option for physical goods', () => {
    expect(() => service().assertDeliveryChosen({ items: physical })).toThrow('delivery');
    expect(() => service().assertDeliveryChosen({ items: physical, shippingZoneId: 'z', addressId: 'a' })).not.toThrow();
  });
  it('needs neither for pickup or digital goods', () => {
    expect(() => service().assertDeliveryChosen({ items: physical, fulfillmentMethod: 'pickup' })).not.toThrow();
    expect(() => service().assertDeliveryChosen({ items: [{ type: 'digital' }] })).not.toThrow();
  });
});
