/**
 * "Limit the number of copies" for a digital product (Payhip / Sellfy style).
 *
 * Copies sold are COUNTED from the orders (every non-cancelled, non-refunded line of the product), not kept in a separate
 * counter, so a cancel or a refund gives the copy back by itself and nothing can drift. A copy is held as soon as the
 * order exists (also an unpaid COD / bank-transfer order), like reserved stock.
 *
 * Known limit: two buyers placing the last copy in the same instant can both get it (the count is read, then the order is
 * written). For a digital file that is an extra copy, never a missing item, so it is accepted instead of locking the payment path.
 */
const DEAD_STATUSES = ['cancelled', 'refunded'];

/** Minimal shape of the order model this needs (the real Mongoose model satisfies it). */
export interface OrderAggregator { aggregate(pipeline: any[]): Promise<any[]> }

export async function countCopiesSold(orderModel: OrderAggregator, storeId: string, productId: string): Promise<number> {
  const rows = await orderModel.aggregate([
    { $match: { isDelete: { $ne: true }, 'sellerOrders.storeId': storeId, 'sellerOrders.items.productId': productId } },
    { $unwind: '$sellerOrders' },
    { $match: { 'sellerOrders.storeId': storeId } },
    { $unwind: '$sellerOrders.items' },
    { $match: { 'sellerOrders.items.productId': productId, 'sellerOrders.items.status': { $nin: DEAD_STATUSES } } },
    { $group: { _id: null, sold: { $sum: { $ifNull: ['$sellerOrders.items.quantity', 1] } } } },
  ]);
  return Number(rows?.[0]?.sold) || 0;
}

/** Copies still available for a product; null = no limit. */
export async function copiesLeft(orderModel: OrderAggregator, product: any): Promise<number | null> {
  const limit = Number(product?.digital?.copiesLimit);
  if (product?.type !== 'digital' || !Number.isInteger(limit) || limit < 1) return null;
  const sold = await countCopiesSold(orderModel, String(product.storeId), String(product._id));
  return Math.max(0, limit - sold);
}
