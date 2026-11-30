/* eslint-disable prettier/prettier */
/**
 * "Who is a registered customer of THIS store" — the one definition (Shopify creates the customer profile the moment
 * someone signs up, with or without an order). Everything that lists or checks a store's customers (list, count,
 * segments, export, detail/bulk guards) goes through these helpers instead of repeating the rule.
 *
 * A registered customer is a per-store `User` (`User.storeId`) that:
 *  - is a real buyer (`role: 'user'`), never a guest-checkout session (`isGuest`),
 *  - finished sign-up (`isVerified`: an email sign-up that never entered its OTP is not a customer yet; Google/Facebook
 *    and seller-created accounts are verified/own a StoreCustomerMeta row),
 *  - was not deleted.
 * Legacy global buyers (`storeId: null`) belong to no single store, so they are never listed here.
 */
import { Types } from 'mongoose';

const HEX24 = /^[a-f0-9]{24}$/i;

export function registeredCustomerFilter(storeId: string): Record<string, unknown> {
  return { storeId, role: 'user', isGuest: { $ne: true }, isDelete: { $ne: true }, status: { $ne: 'deleted' }, isVerified: true };
}

/** Ids (strings) of this store's registered customers, optionally limited to `only` and minus `exclude` (ids already listed another way). */
export async function listRegisteredCustomerIds(
  userModel: any,
  storeId: string,
  opts: { only?: string[]; exclude?: Iterable<string> } = {},
): Promise<string[]> {
  const filter: Record<string, unknown> = { ...registeredCustomerFilter(storeId) };
  if (opts.only) {
    const oids = opts.only.filter((id) => HEX24.test(String(id))).map((id) => new Types.ObjectId(String(id)));
    if (!oids.length) return [];
    filter._id = { $in: oids };
  }
  const found: unknown[] = await userModel.distinct('_id', filter);
  const skip = new Set(opts.exclude ?? []);
  return found.map((id) => String(id)).filter((id) => !skip.has(id));
}

export async function isRegisteredStoreCustomer(userModel: any, storeId: string, userId: string): Promise<boolean> {
  if (!HEX24.test(String(userId))) return false;
  return !!(await userModel.exists({ ...registeredCustomerFilter(storeId), _id: userId }));
}

/** Mongo ObjectIds for a list of string ids (invalid ones dropped) — for a `$match: { _id: { $in } }` that can use the index. */
export function toObjectIds(ids: string[]): Types.ObjectId[] {
  return ids.filter((id) => HEX24.test(String(id))).map((id) => new Types.ObjectId(String(id)));
}
