/* eslint-disable prettier/prettier */
import { deriveRollupStatus } from '../orders/order-status.util';

/**
 * Shopify "Mark as paid": only the PAYMENT changes — physical goods stay unfulfilled (stock stays reserved until they
 * ship). The one exception: a sub-order with nothing but digital lines is delivered by being paid, so it is completed.
 */
export function paidOnlyUpdate(order: any, now: Date = new Date()): { updateData: Record<string, any>; completed: number[] } {
  const updateData: Record<string, any> = { isPaid: true, paymentStatus: 'paid', paidAt: now };
  const completed: number[] = [];
  const statuses: string[] = (order.sellerOrders ?? []).map((so: any) => so.status);
  (order.sellerOrders ?? []).forEach((so: any, si: number) => {
    const live = (so.items ?? []).map((it: any, ii: number) => ({ it, ii })).filter(({ it }: any) => !['cancelled', 'refunded'].includes(it.status));
    if (!live.length || live.some(({ it }: any) => it.type !== 'digital')) return;
    completed.push(si);
    statuses[si] = 'completed';
    updateData[`sellerOrders.${si}.status`] = 'completed';
    updateData[`sellerOrders.${si}.deliveredAt`] = now;
    for (const { ii } of live) updateData[`sellerOrders.${si}.items.${ii}.status`] = 'completed';
  });
  if (completed.length) updateData.orderStatus = deriveRollupStatus(statuses as any);
  return { updateData, completed };
}
