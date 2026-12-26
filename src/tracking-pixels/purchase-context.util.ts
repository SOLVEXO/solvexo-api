/* eslint-disable prettier/prettier */
import { DatabaseService } from '@/database/databaseservice';
import { computeOrderDocumentTotals } from '@/order-documents/order-totals.util';
import { storeSeoHosts } from '@/seo/services/seo-url-safety.util';
import { safeSourceUrl } from './meta-capi.util';

/** A purchase is reported only while it is fresh: the buyer's browser fires this right after paying. */
export const MAX_ORDER_AGE_MS = 60 * 60 * 1000;
const PLATFORM_APEX = 'solvexo.store';

export interface PurchaseContext {
  /** The caller's own orders that contain this store. */
  orders: any[];
  /** Order numbers (or ids) joined with commas: what the ad platforms call the order id. */
  orderLabel: string;
  value: number;
  currency: string;
  /** Catalog ids = the VARIANT id (the feed item id), falling back to the product id. */
  items: { id: string; quantity: number; price: number }[];
  buyer: any;
  addr: any;
  store: any;
  /** Empty when the caller asked for no source url check. */
  sourceUrl: string;
}
export type PurchaseContextResult = { ok: true; ctx: PurchaseContext } | { ok: false; reason: 'not_found' | 'too_old' | 'bad_request' };

/**
 * Everything the server-side ad reports (Meta Conversions API, TikTok Events API, Google enhanced conversions) need to know
 * about one purchase, read from the STORED orders and never from the browser:
 *  - only orders that belong to the caller and contain this store (anything else is `not_found`);
 *  - only fresh orders (`too_old` after an hour);
 *  - `sourceUrlRaw` (when not null) must be an https address of one of the store's own hosts.
 */
export async function loadPurchaseContext(
  db: DatabaseService, userId: string, storeId: string, orderIds: string[], sourceUrlRaw: string | null,
): Promise<PurchaseContextResult> {
  const r = db.repositories;
  const found: any[] = await r.orderModel.find({ _id: { $in: orderIds }, userId: String(userId), isDelete: { $ne: true } }).lean();
  const mine = found.filter(o => (o.sellerOrders ?? []).some((so: any) => String(so.storeId) === storeId));
  if (mine.length !== orderIds.length) return { ok: false, reason: 'not_found' };
  if (Date.now() - Math.min(...mine.map(o => new Date(o.createdAt).getTime())) > MAX_ORDER_AGE_MS) return { ok: false, reason: 'too_old' };

  // Check the page address before anything is claimed, so a wrong address can never use up the one allowed report for this order.
  const store: any = await r.storeModel.findOne({ _id: storeId, isDelete: false }).select('slug country').lean();
  let sourceUrl = '';
  if (sourceUrlRaw !== null) {
    const hosts = [...(await storeSeoHosts(db, storeId))];
    if (store?.slug) hosts.push(`${String(store.slug).toLowerCase()}.${PLATFORM_APEX}`);
    const safe = safeSourceUrl(sourceUrlRaw, hosts);
    if (!safe) return { ok: false, reason: 'bad_request' };
    sourceUrl = safe;
  }

  const buyer: any = await r.userModel.findById(userId).select('email contactEmail isGuest phone name').lean();
  const first = mine[0];
  let value = 0; let currency = String(first.currency ?? 'USD');
  const items: { id: string; quantity: number; price: number }[] = [];
  for (const o of mine) {
    const so = (o.sellerOrders ?? []).find((s: any) => String(s.storeId) === storeId);
    const t = computeOrderDocumentTotals(o, so);
    value += t.total; currency = t.currency || currency;
    for (const it of so?.items ?? []) if (it?.status !== 'cancelled' && it?.productId) items.push({ id: String(it.variantId || it.productId), quantity: Number(it.quantity) || 0, price: Number(it.price) || 0 });
  }
  return {
    ok: true,
    ctx: { orders: mine, orderLabel: mine.map(o => o.orderNumber || String(o._id)).join(','), value, currency, items, buyer, addr: first.shippingAddress ?? null, store, sourceUrl },
  };
}

/** The buyer's own email: a guest's real address lives in contactEmail, a guest's login email is made up. */
export const buyerEmail = (buyer: any): string | undefined => (buyer?.isGuest ? buyer?.contactEmail : buyer?.email) || undefined;
