/* eslint-disable prettier/prettier */
import { AsyncLocalStorage } from 'async_hooks';

/**
 * Which rollout version THIS request's browser sees. The storefront sends its essential-cookie id in `x-sx-rollout`; discount,
 * coupon and wholesale catalog reads ask here what an A/B experiment changes for that browser. Nothing is written anywhere.
 */
export interface VisitorOverrides { discountsOn: string[]; discountsOff: string[]; catalogsOn: string[]; catalogsOff: string[] }
export const NO_OVERRIDES: VisitorOverrides = { discountsOn: [], discountsOff: [], catalogsOn: [], catalogsOff: [] };

export interface RolloutResolver {
  overrides(storeId: string, bucket: string): Promise<VisitorOverrides>;
  themeFor(storeId: string, rolloutId: string): Promise<string | null>;
}

const storage = new AsyncLocalStorage<{ bucket: string }>();
let resolver: RolloutResolver | null = null;
export const setRolloutResolver = (r: RolloutResolver | null) => { resolver = r; };

export function rolloutContextMiddleware(req: any, _res: any, next: () => void): void {
  const raw = req.headers?.['x-sx-rollout'];
  if (typeof raw === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(raw)) storage.run({ bucket: raw }, next);
  else next();
}
export const runAsVisitor = <T>(bucket: string, fn: () => T): T => storage.run({ bucket }, fn);

export async function visitorOverrides(storeId: string): Promise<VisitorOverrides> {
  const bucket = storage.getStore()?.bucket;
  if (!bucket || !resolver) return NO_OVERRIDES;
  try { return await resolver.overrides(storeId, bucket); } catch { return NO_OVERRIDES; }
}

/** The theme an A/B experiment shows as version B, when `rolloutId` names a running theme test of this store. */
export async function rolloutThemeFor(storeId: string, rolloutId: unknown): Promise<string | null> {
  if (!resolver || typeof rolloutId !== 'string' || !/^[a-f0-9]{24}$/i.test(rolloutId)) return null;
  try { return await resolver.themeFor(storeId, rolloutId); } catch { return null; }
}

/** The "is switched on" part of a discount / coupon query, as this visitor sees it. */
export function activeClause(o: VisitorOverrides): Record<string, unknown> {
  if (!o.discountsOn.length && !o.discountsOff.length) return { isActive: true };
  return { $and: [{ $or: [{ isActive: true }, { _id: { $in: o.discountsOn } }] }, { _id: { $nin: o.discountsOff } }] };
}
export function liveForVisitor(row: { _id: unknown; isActive?: boolean }, o: VisitorOverrides): boolean {
  const id = String(row._id);
  return o.discountsOff.includes(id) ? false : o.discountsOn.includes(id) || row.isActive !== false;
}
