const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * What the buyer still has to pay for an order in total: the order total without the lines that were cancelled.
 * `totalAmount` itself is kept as placed (history). A line removed by an order edit already has a price of 0 and the
 * total already lowered, so it is not taken off twice.
 */
export function orderAmountDue(order: any): number {
  const cancelled = (order?.sellerOrders ?? [])
    .flatMap((so: any) => so.items ?? [])
    .filter((i: any) => i.status === 'cancelled')
    .reduce((s: number, i: any) => s + num(i.totalPrice) + num(i.taxUSD), 0);
  return Math.max(0, Math.round((num(order?.totalAmount) - cancelled) * 100) / 100);
}
