/**
 * Where an order came from, worked out from what is already stored (no new field, so old orders are covered too):
 * POS orders carry `channel: 'pos'`; drafts, exchanges and imports have a prefixed `checkoutId`.
 */
export const ORDER_CHANNELS = ['online', 'pos', 'draft', 'exchange', 'import'] as const;
export type OrderChannel = (typeof ORDER_CHANNELS)[number];

const PREFIX = { draft: /^draft-/, exchange: /^exchange-/, import: /^(shopify|woocommerce)-/ };

export function orderChannelOf(order: { channel?: string | null; checkoutId?: unknown }): OrderChannel {
  if (order.channel === 'pos') return 'pos';
  const ref = String(order.checkoutId ?? '');
  for (const key of ['draft', 'exchange', 'import'] as const) if (PREFIX[key].test(ref)) return key;
  return 'online';
}

const LABELS: Record<OrderChannel, string> = { online: 'Online store', pos: 'Point of sale', draft: 'Draft order', exchange: 'Exchange', import: 'Imported' };
export const orderChannelLabel = (order: { channel?: string | null; checkoutId?: unknown }) => LABELS[orderChannelOf(order)];

/** Narrows a seller order query to one channel. Unknown values are ignored (never passed into the query). */
export function applyOrderChannel(value: unknown, match: Record<string, any>): void {
  if (value === 'pos') match.channel = 'pos';
  else if (value === 'draft' || value === 'exchange' || value === 'import') match.checkoutId = PREFIX[value];
  else if (value === 'online') {
    match.channel = { $ne: 'pos' };
    match.checkoutId = { $not: /^(draft|exchange|shopify|woocommerce)-/ };
  }
}
