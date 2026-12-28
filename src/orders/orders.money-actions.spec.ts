/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { OrdersService } from './orders.service';
import { paidOnlyUpdate } from '../common/mark-paid.util';
import { remainingRefundable } from '../common/refund-cap.util';

const make = (orderModel: any = {}) => new OrdersService(
  { repositories: { orderModel } } as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
  { log: jest.fn() } as any, {} as any, {} as any, {} as any, {} as any, {} as any,
);

const order = (over: any = {}) => ({
  _id: 'o1', isPaid: false, paymentStatus: 'unpaid', orderStatus: 'pending',
  sellerOrders: [{ storeId: 's1', sellerId: 'x', status: 'pending', items: [{ _id: 'i1', name: 'Mug', type: 'physical', quantity: 2, totalPrice: 20, status: 'pending' }] }],
  ...over,
});

describe('mark as paid changes the payment only', () => {
  it('leaves physical goods unfulfilled and completes digital-only sub-orders', () => {
    const physical = paidOnlyUpdate(order());
    expect(Object.keys(physical.updateData).sort()).toEqual(['isPaid', 'paidAt', 'paymentStatus']);

    const digital = paidOnlyUpdate(order({ sellerOrders: [{ status: 'pending', items: [{ type: 'digital', status: 'pending' }] }] }));
    expect(digital.updateData['sellerOrders.0.status']).toBe('completed');
    expect(digital.updateData.orderStatus).toBe('completed');
  });
});

describe('refund budget', () => {
  it('includes the shipping fee the buyer paid', () => {
    expect(remainingRefundable({ subtotal: 20, taxAmount: 2, shippingFee: 5, items: [] })).toBe(27);
  });
});

describe('cancelling', () => {
  it.each(['paid', 'authorized', 'pending_verification'])('a buyer cannot cancel a %s order (no self-service refund)', async (paymentStatus) => {
    const model = { findOne: jest.fn().mockResolvedValue(order({ paymentStatus, isPaid: paymentStatus === 'paid' })) };
    await expect(make(model).cancelOrder('u1', 'o1', { reason: 'x' }, 's1')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a line that has partly shipped', async () => {
    const o = order();
    (o.sellerOrders[0] as any).shipments = [{ items: [{ itemId: 'i1', quantity: 1 }] }];
    const service = make({});
    await expect((service as any).executeCancellation(o, ['i1'], 'x', { actorId: 'x', actorRole: 'seller' }))
      .rejects.toThrow('already shipped');
  });
});

describe('downloads', () => {
  it('are closed for a cancelled or refunded line', () => {
    const service = make();
    for (const dead of [{ status: 'cancelled' }, { status: 'refunded' }, { status: 'completed', returnStatus: 'refunded' }]) {
      const o = order({ sellerOrders: [{ storeId: 's1', items: [{ productId: 'p1', ...dead }] }] });
      expect(() => (service as any).assertDigitalItemInStoreOrder(o, 'p1', 's1')).toThrow(BadRequestException);
    }
  });
});
