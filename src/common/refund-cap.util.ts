/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException } from '@nestjs/common';

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Shipping the buyer paid for this seller-order. Orders older than the per-store field fall back to the order's own fee when it has only one store. */
export function sellerShippingFee(order: any, so: any): number {
  if (so?.shippingFee != null) return so.shippingFee;
  return order?.sellerOrders?.length === 1 ? (order.shippingFee ?? 0) : 0;
}

const legacyRefunded = (so: any) =>
  (so.items ?? []).reduce((s: number, i: any) => s + (i.refundedAmount || 0), 0) + (so.manualRefundedAmount || 0);

/**
 * What the seller screens show about refunds (Shopify's "Refunded" / "Partially refunded"). `goodsRefunded` = the whole
 * item + tax value went back, so there is nothing left to send even if the shipping fee was kept.
 */
export function refundSummary(order: any, so: any) {
  const refunded: number = so?.refundedTotal ?? legacyRefunded(so ?? {});
  const goods = r2((so?.subtotal ?? 0) + (so?.taxAmount ?? 0));
  const paid = r2(goods + sellerShippingFee(order, so) + (so?.tipAmount ?? 0));
  return {
    refunded: r2(refunded),
    remaining: Math.max(0, r2(paid - refunded)),
    status: (refunded <= 0.005 ? 'none' : refunded >= paid - 0.005 ? 'refunded' : 'partially_refunded') as 'none' | 'partially_refunded' | 'refunded',
    goodsRefunded: goods > 0 && refunded >= goods - 0.005,
  };
}

/** Blocks sending goods whose money has all gone back (a parcel already on its way can still be marked delivered). */
export function assertGoodsStillToSend(order: any, so: any): void {
  if (['shipped', 'delivered', 'completed', 'partially_shipped'].includes(so?.status)) return;
  if (refundSummary(order, so).goodsRefunded) {
    throw new BadRequestException("This order was fully refunded, so it can't be shipped. Cancel it to release the stock.");
  }
}

/**
 * ONE shared refund budget per seller-order for EVERY refund mechanism (cancel, standalone "Refund $X", return approval,
 * approved refund request, order edit). Before this, each path only checked its own bookkeeping, so e.g. cancelling an item
 * after a manual refund of the same money refunded it twice.
 *
 * The budget is what the buyer paid for this seller-order: `subtotal + taxAmount + shippingFee`. `refundedTotal` is the running total
 * already refunded; for orders that predate the field it is derived once from the old per-mechanism counters.
 * The reservation is an atomic compare-and-set, so two concurrent refunds can never both take the last of the budget.
 *
 * `clamp: true` grants min(amount, remaining) (used where the item was already cancelled/returned and the money movement
 * must follow, but never beyond what is left); otherwise throws when `amount` does not fit.
 * Returns the amount actually reserved.
 */
export async function reserveRefundCapacity(
  orderModel: any,
  orderId: string,
  soIndex: number,
  amount: number,
  opts: { clamp?: boolean } = {},
): Promise<number> {
  if (!(amount > 0)) return 0;
  const path = `sellerOrders.${soIndex}.refundedTotal`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const o: any = await orderModel.findById(orderId).select('sellerOrders shippingFee').lean();
    const so = o?.sellerOrders?.[soIndex];
    if (!so) throw new BadRequestException('Order not found');
    const current: number = so.refundedTotal == null ? legacyRefunded(so) : so.refundedTotal;
    const cap = r2((so.subtotal ?? 0) + (so.taxAmount ?? 0) + sellerShippingFee(o, so) + (so.tipAmount ?? 0));
    const remaining = Math.max(0, r2(cap - current));
    let grant = amount;
    if (amount > remaining + 0.005) {
      if (!opts.clamp) throw new BadRequestException(`Refund amount exceeds what's left to refund for this order (max ${remaining}).`);
      grant = remaining;
    }
    if (!(grant > 0)) return 0;
    const filter: any = { _id: orderId };
    filter[path] = so.refundedTotal == null ? { $exists: false } : so.refundedTotal;
    const res: any = await orderModel.updateOne(filter, { $set: { [path]: r2(current + grant) } }, { timestamps: false }); // bookkeeping only: must not bump updatedAt, or the cancel's optimistic claim (matching updatedAt) fails against its own reservation
    if ((res.modifiedCount ?? res.nModified ?? 0) === 1) return r2(grant);
  }
  throw new ConflictException('This order was refunded at the same moment — refresh and try again.');
}

/** Gives a reservation back when the money movement it was taken for did not happen. */
export async function releaseRefundCapacity(orderModel: any, orderId: string, soIndex: number, amount: number): Promise<void> {
  if (!(amount > 0)) return;
  await orderModel.updateOne({ _id: orderId }, { $inc: { [`sellerOrders.${soIndex}.refundedTotal`]: -r2(amount) } }, { timestamps: false });
}

/** What is still refundable on a seller-order right now (same budget as `reserveRefundCapacity`, read-only). */
export function remainingRefundable(so: any): number {
  const current: number = so.refundedTotal == null ? legacyRefunded(so) : so.refundedTotal;
  return Math.max(0, r2((so.subtotal ?? 0) + (so.taxAmount ?? 0) + (so.shippingFee ?? 0) + (so.tipAmount ?? 0) - current));
}
