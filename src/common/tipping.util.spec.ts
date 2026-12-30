import { cleanTippingSettings, computeTip } from './tipping.util';
import { refundSummary, remainingRefundable } from './refund-cap.util';

describe('tipping', () => {
  it('accepts up to three percentages', () => {
    expect(cleanTippingSettings({ enabled: true })).toEqual({ enabled: true, presets: [10, 15, 20] });
    expect(cleanTippingSettings({ enabled: false, presets: [5, 5] }).presets).toEqual([5]);
    for (const bad of [null, {}, { enabled: true, presets: [1, 2, 3, 4] }, { enabled: true, presets: [0] }, { enabled: true, presets: ['10'] }]) {
      expect(() => cleanTippingSettings(bad)).toThrow();
    }
  });
  it('takes a percentage of the items, or an own amount up to the items total', () => {
    expect(computeTip(200, { percent: 15 })).toEqual({ tipAmount: 30, tipPercent: 15 });
    expect(computeTip(200, { amount: 7.5 })).toEqual({ tipAmount: 7.5, tipPercent: null });
    expect(computeTip(200, {})).toEqual({ tipAmount: 0, tipPercent: null });
    for (const bad of [{ amount: -1 }, { amount: 201 }, { percent: 101 }, { amount: '5' }]) expect(() => computeTip(200, bad)).toThrow();
  });
  it('a tip can be refunded like shipping', () => {
    const so = { subtotal: 100, taxAmount: 10, shippingFee: 5, tipAmount: 15, refundedTotal: 110 };
    expect(remainingRefundable(so)).toBe(20);
    const sum = refundSummary({ sellerOrders: [so] }, so);
    expect([sum.remaining, sum.status, sum.goodsRefunded]).toEqual([20, 'partially_refunded', true]);
  });
});
