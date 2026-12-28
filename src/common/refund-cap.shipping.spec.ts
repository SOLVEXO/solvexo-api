import {
  assertGoodsStillToSend,
  refundSummary,
  sellerShippingFee,
} from './refund-cap.util';

// Shipping can be refunded, and an order whose goods were fully refunded has nothing left to send.
describe('refund summary', () => {
  const so = { subtotal: 5000, taxAmount: 0, status: 'pending', items: [] };
  const order = { shippingFee: 200, sellerOrders: [so] };

  it('counts the shipping fee, also for an older single-store order', () => {
    expect(sellerShippingFee(order, so)).toBe(200);
    expect(
      sellerShippingFee({ shippingFee: 200, sellerOrders: [so, so] }, so),
    ).toBe(0);
    expect(refundSummary(order, so).remaining).toBe(5200);
  });

  it('is partially refunded until everything paid went back', () => {
    expect(refundSummary(order, { ...so, refundedTotal: 0 }).status).toBe(
      'none',
    );
    expect(refundSummary(order, { ...so, refundedTotal: 5000 }).status).toBe(
      'partially_refunded',
    );
    expect(refundSummary(order, { ...so, refundedTotal: 5200 }).status).toBe(
      'refunded',
    );
  });

  it('refuses to ship once the goods are fully refunded, but not a parcel already sent', () => {
    expect(() =>
      assertGoodsStillToSend(order, { ...so, refundedTotal: 4999 }),
    ).not.toThrow();
    expect(() =>
      assertGoodsStillToSend(order, { ...so, refundedTotal: 5000 }),
    ).toThrow('fully refunded');
    expect(() =>
      assertGoodsStillToSend(order, {
        ...so,
        refundedTotal: 5000,
        status: 'shipped',
      }),
    ).not.toThrow();
  });
});
