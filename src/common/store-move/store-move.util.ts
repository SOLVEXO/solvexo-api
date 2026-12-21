/* eslint-disable prettier/prettier */
/**
 * Bookkeeping shared by the store moves (Move from Shopify, Move from WooCommerce): per-step progress, the capped
 * problems list, the step counter the importers tick, and the Sales Ops list row. Pure helpers over the move's own
 * Mongo document; each move keeps its own collection.
 */
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { Model, Types } from 'mongoose';

/** Most problems kept on a move (the latest ones). */
export const MAX_PROBLEMS = 500;
/** A move that is queued/running but has written nothing for this long is flagged as stuck in the Sales Ops list. */
export const STUCK_AFTER_MS = 20 * 60_000;

/** A queued move the worker has not taken after this long is stuck (the worker takes a job within seconds). */
export const QUEUED_STUCK_AFTER_MS = 5 * 60_000;

/** How often a working run marks its move as alive. */
export const HEARTBEAT_MS = 60_000;

/** Thrown inside a run once a newer start replaced it: the run stops without touching the move or the store. */
export class MoveReplacedError extends Error {
  constructor() { super('A newer start replaced this run.'); }
}

/** Thrown inside a run when this server is shutting down (a deploy): the run stops at its next record, leaves the move
 *  'running' with its step marked, and the job goes back to the queue for the next server to pick up where it stopped. */
export class MoveInterruptedError extends Error {
  constructor() { super('The server is shutting down; the move continues on the next one.'); }
}

let shuttingDown = false;
/** Tells every running move on this server to stop at its next record (called from the shutdown hook). */
export function setMoveShutdown(on: boolean) { shuttingDown = on; }
export function moveShutdownBegun() { return shuttingDown; }

/**
 * While a run works, it marks its move as alive every minute, so a slow step (hundreds of images to copy) is never
 * shown as stalled, and a stall shown means the worker really stopped. `filter` matches the move only while this run
 * is its current one: once nothing matches, a newer start replaced it and `lost` turns true.
 */
export function startMoveHeartbeat(migrations: Model<any>, filter: Record<string, unknown>, everyMs = HEARTBEAT_MS) {
  let lost = false;
  const beat = async () => {
    try {
      const r: any = await migrations.updateOne(filter, { $set: { heartbeatAt: new Date() } });
      if (r && r.matchedCount === 0) lost = true;
    } catch { /* a missed beat is harmless: the next one tries again */ }
  };
  const timer = setInterval(() => void beat(), everyMs);
  (timer as any).unref?.();
  return { get lost() { return lost; }, stop: () => clearInterval(timer) };
}

/** The records of a step, ending the run at the next record once a newer start replaced it (MoveReplacedError) or this
 *  server began shutting down (MoveInterruptedError). */
export function stopWhenReplaced<A extends unknown[], T>(fetch: (...a: A) => AsyncIterable<T>, beat: { readonly lost: boolean }) {
  return async function* (...a: A): AsyncGenerator<T> {
    for await (const x of fetch(...a)) {
      if (beat.lost) throw new MoveReplacedError();
      if (shuttingDown) throw new MoveInterruptedError();
      yield x;
    }
  };
}

/** Queued but never taken, or running with nothing written for a while: the worker stopped, or never got the job.
 *  The seller sees it and can start the move again (re-running is safe: every record is linked to its source id). */
export function moveIsStuck(x: { status?: string; updatedAt?: Date | string | null } | null | undefined): boolean {
  if (!x || !['queued', 'running'].includes(String(x.status))) return false;
  const at = x.updatedAt ? new Date(x.updatedAt).getTime() : 0;
  return Date.now() - at > (x.status === 'queued' ? QUEUED_STUCK_AFTER_MS : STUCK_AFTER_MS);
}

/** Queued or running, and not stuck: changing the connection or starting again waits for it. */
export function moveIsActive(x: { status?: string; updatedAt?: Date | string | null } | null | undefined): boolean {
  return !!x && ['queued', 'running'].includes(String(x.status)) && !moveIsStuck(x);
}

export interface StepPatch { status?: string; seen?: number; created?: number; updated?: number; failed?: number; note?: string | null }

/** Every step reset to pending (the start of a run). */
export function freshSteps(steps: readonly string[]): Record<string, { status: 'pending'; seen: 0; created: 0; updated: 0; failed: 0; note: null }> {
  const out: Record<string, any> = {};
  for (const s of steps) out[s] = { status: 'pending', seen: 0, created: 0, updated: 0, failed: 0, note: null };
  return out;
}

/** Saves a step's progress fields (only those given). */
export function stepProgressWriter(migrations: Model<any>, key: string | Record<string, unknown>) {
  const filter = typeof key === 'string' ? { storeId: key } : key;
  return async (step: string, patch: StepPatch | Record<string, unknown>) => {
    const set: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) set[`steps.${step}.${k}`] = v;
    await migrations.updateOne(filter, { $set: set });
  };
}

/** Adds one problem to the move (the list keeps the latest MAX_PROBLEMS). */
export function problemWriter(migrations: Model<any>, key: string | Record<string, unknown>) {
  const filter = typeof key === 'string' ? { storeId: key } : key;
  return async (step: string, ref: string, message: string) => {
    await migrations.updateOne(filter, { $push: { problems: { $each: [{ step, ref: String(ref).slice(0, 200), message: String(message).slice(0, 300) }], $slice: -MAX_PROBLEMS } } });
  };
}

/** Counts for one step, saved every 25 records. */
export function stepCounter<S extends string>(progress: (step: S, patch: StepPatch) => Promise<void>, step: S) {
  const c = { seen: 0, created: 0, updated: 0, failed: 0 };
  let sinceSave = 0;
  return {
    c,
    async tick(outcome: 'created' | 'updated' | 'failed' | 'skipped') {
      c.seen++;
      if (outcome !== 'skipped') c[outcome]++;
      if (++sinceSave >= 25) { sinceSave = 0; await progress(step, { ...c }); }
    },
    flush: () => progress(step, { ...c }),
  };
}

/** The importer-facing text of an error (a Nest exception's own message when there is one). */
export const errText = (e: any) => String(e?.response?.message ?? e?.message ?? e ?? 'failed').slice(0, 300);

/** The parts of a Sales Ops list row every move has: status, stuck flag, who started it, totals. */
export function moveListCommon(x: any) {
  const steps: Record<string, any> = x.steps ?? {};
  const sum = (k: string): number => Object.values(steps).reduce((t: number, st: any) => t + (Number(st?.[k]) || 0), 0);
  return {
    status: x.status,
    // Running but nothing written for a while, or queued and never taken: worth a look (the worker stopped).
    stuck: moveIsStuck(x),
    startedAt: x.startedAt, finishedAt: x.finishedAt, updatedAt: x.updatedAt,
    startedBy: x.startedBy ? { kind: x.startedBy.kind, name: x.startedBy.name ?? null } : null,
    brought: sum('created') + sum('updated'),
    notBrought: sum('failed'),
    problems: (x.problems ?? []).length,
    invites: x.invites ? { status: x.invites.status, sent: x.invites.sent, total: x.invites.total } : null,
    caughtUpAt: x.syncedFrom ?? null,
    error: x.error ?? null,
  };
}

/** Who runs a move: the store's own seller, or an admin (Sales Ops / onboarding) acting for it. */
export type MoveActor = { kind: 'seller'; sellerId: string; name?: string } | { kind: 'admin'; adminId: string; name?: string };

export const startedByOf = (actor: MoveActor) => (actor.kind === 'seller' ? { kind: 'seller' as const, id: actor.sellerId, name: actor.name } : { kind: 'admin' as const, id: actor.adminId, name: actor.name });

/** Creates or updates a store's move document WITHOUT a Mongo upsert (an upsert there kept failing with E11000 on the
 *  unique storeId index): update first; when nothing matched, create it; when that hits a duplicate, update again by
 *  either id form (ObjectId or string). */
export async function upsertMoveDoc(model: Model<any>, storeId: string, set: Record<string, unknown>, onInsert: Record<string, unknown>): Promise<any> {
  const oid = new Types.ObjectId(storeId);
  const update = (filter: Record<string, unknown>) => model.findOneAndUpdate(filter, { $set: set }, { returnDocument: 'after' }).lean();
  const found = await update({ storeId: oid });
  if (found) return found;
  try {
    await model.create({ ...onInsert, storeId: oid });
  } catch (e: any) {
    if (e?.code !== 11000) throw e;
  }
  const after = (await update({ storeId: oid })) ?? (await update({ $or: [{ storeId: oid }, { storeId: storeId as any }] }));
  if (!after) throw new Error(`move record for ${storeId} could not be created or found`);
  return after;
}

/**
 * The store's move record. Looked up by ObjectId first, then by the text form of the id: a record whose storeId was
 * saved as text is found that way, and repaired on the spot (its storeId set to the ObjectId) so every later write
 * filtered by `{ storeId }` reaches it. Before, those writes (status, step progress, the heartbeat) were cast to an
 * ObjectId by Mongoose, matched nothing, and the heartbeat took the miss for "a newer start replaced this run".
 */
export async function findMoveDoc(model: Model<any>, storeId: string, log?: Logger, what = 'store move'): Promise<any> {
  const oid = new Types.ObjectId(storeId);
  const doc: any = await model.findOne({ storeId: oid }).lean();
  if (doc) return doc;
  const byText: any = await model.findOne({ $expr: { $eq: [{ $toString: '$storeId' }, storeId] } }).lean();
  if (!byText) { log?.warn(`${what} ${storeId}: no move record found`); return null; }
  if (byText.storeId instanceof Types.ObjectId) return byText;
  try {
    await model.updateOne({ _id: byText._id }, { $set: { storeId: oid } });
    log?.warn(`${what} ${storeId}: the move record kept its store id as text; set to an ObjectId so the run's writes reach it`);
  } catch (e: unknown) {
    log?.error(`${what} ${storeId}: could not repair the move record's store id: ${e instanceof Error ? e.message : String(e)}`);
  }
  return { ...byText, storeId: oid };
}

/** The filter the run writes the move through: its own `_id` when the record is in hand (never miscast), else the store id. */
export function moveKey(m: { _id?: unknown } | null | undefined, storeId: string): Record<string, unknown> {
  return m?._id ? { _id: m._id } : { storeId };
}

/** Saves a checked connection (its keys encrypted). A failure here used to surface as a bare 500 "Internal server error"
 *  after the keys had already been accepted: it is now logged in full and told to the seller in words. */
export async function saveMoveConnection<T>(log: Logger, what: string, save: () => Promise<T>): Promise<T> {
  try {
    try {
      return await save();
    } catch (e: any) {
      // Two upserts racing (double click / retry), or a record that already exists: the second try updates it.
      if (e?.code === 11000) return await save();
      throw e;
    }
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    log.error(`${what}: the keys were accepted but saving the connection failed: ${message}`, e instanceof Error ? e.stack : undefined);
    if (/ENCRYPTION_KEY is not set/.test(message)) {
      throw new ServiceUnavailableException('Your keys work, but Solvexo cannot store them right now: the server is missing its encryption key setting. Our team needs to fix this. Meanwhile you can upload export files instead.');
    }
    throw new ServiceUnavailableException('Your keys work, but the connection could not be saved. Try again in a minute.');
  }
}

/** A store category as the move sees it. */
export type MoveCategory = { _id: string; name: string; parentId: string | null };

/**
 * The store category (and subcategory) a product goes under, from the names its source gives it (a WooCommerce
 * product lists its categories; a Shopify product has a type), matched by name against the store's own categories,
 * ignoring case. A main category named by the product wins, with a subcategory of it the product also names; else a
 * subcategory with a name only one subcategory has (its main category comes with it). Null when nothing matches:
 * the caller then creates a main category named after the product's first category.
 */
export function matchStoreCategory(all: MoveCategory[], names: string[]): { categoryId: string; subCategoryId: string | null } | null {
  const norm = (x: string) => x.trim().toLowerCase();
  const wanted = names.map(norm).filter((n) => n && n !== 'uncategorized');
  const roots = wanted.map((n) => all.find((c) => !c.parentId && norm(c.name) === n)).filter((c): c is MoveCategory => !!c);
  for (const root of roots) {
    const sub = wanted.map((n) => all.find((c) => c.parentId === root._id && norm(c.name) === n)).find((c) => !!c);
    if (sub) return { categoryId: root._id, subCategoryId: sub._id };
  }
  if (roots[0]) return { categoryId: roots[0]._id, subCategoryId: null };
  for (const n of wanted) {
    const subs = all.filter((c) => c.parentId && norm(c.name) === n && all.some((r) => r._id === c.parentId));
    if (subs.length === 1) return { categoryId: subs[0].parentId!, subCategoryId: subs[0]._id };
  }
  return null;
}

/** The name of the main category made for a product none of the store's categories match: its first category, else "Products". */
export function newCategoryNameFor(names: string[]): string {
  const first = names.map((x) => x.trim()).find((n) => n && n.toLowerCase() !== 'uncategorized');
  return (first ?? 'Products').slice(0, 120);
}

/** A web address reduced to its host without "www.", so "https://www.Shop.pk/x" and "shop.pk" compare equal. */
export const hostKey = (u?: string | null) => String(u ?? '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/^www\./, '');

/**
 * True once the store's own verified custom domain is the very address the shop was moved FROM. From then on that
 * address serves Solvexo, so the old shop's API can no longer be reached and new orders arrive here directly:
 * the automatic sync has nothing left to do (and must stop trying).
 */
export function movedSiteIsLive(store: any, sourceUrl?: string | null): boolean {
  const k = hostKey(sourceUrl);
  if (!k) return false;
  if (store?.customDomainStatus === 'verified' && hostKey(store.customDomain) === k) return true;
  return (store?.customDomains ?? []).some((d: any) => d?.status === 'verified' && hostKey(d.domain) === k);
}

/**
 * After a shop's own address has moved to Solvexo, new orders are still looked for at the old shop for this long: a few
 * buyers keep landing there while the new DNS spreads, and the first days are when a missed order shows up.
 */
export const AFTER_SWITCH_SYNC_MS = 7 * 24 * 3_600_000;

/** An orders sync older than this is "not final" for the go-live list: run one right before pointing the domain. */
export const FINAL_SYNC_FRESH_MS = 60 * 60_000;

/**
 * When the shop's own address became a verified domain here (the switch-over); null while it has not. A legacy single
 * domain has no date and counts as long ago.
 */
export function movedSiteSwitchedAt(store: any, sourceUrl?: string | null): Date | null {
  const k = hostKey(sourceUrl);
  if (!k) return null;
  const times: number[] = [];
  if (store?.customDomainStatus === 'verified' && hostKey(store.customDomain) === k) times.push(0);
  for (const d of store?.customDomains ?? []) {
    if (d?.status === 'verified' && hostKey(d.domain) === k) times.push(d.verifiedAt ? new Date(d.verifiedAt).getTime() : 0);
  }
  return times.length ? new Date(Math.min(...times)) : null;
}

/**
 * Whether the automatic sync should still look for new orders at the old shop. Before the switch-over: always. After
 * it: only for a shop that can still be reached (WooCommerce: its saved server address; Shopify: its own
 * myshopify.com address), and only for the first days.
 */
export function autoSyncAllowed(store: any, sourceUrl: string | null | undefined, canReachAfterSwitch: boolean, now = Date.now()): boolean {
  const at = movedSiteSwitchedAt(store, sourceUrl);
  if (!at) return true;
  if (!canReachAfterSwitch) return false;
  return now - at.getTime() <= AFTER_SWITCH_SYNC_MS;
}

export type ChecklistFix = 'default_zone' | 'open_shipping' | 'open_payments' | 'open_settings' | 'final_sync' | 'source_address';
export interface ChecklistItem {
  id: string;
  ok: boolean;
  /** 'warning' keeps the list "not ready"; 'info' is a note that never does. */
  severity: 'warning' | 'info';
  label: string;
  detail: string;
  fix?: ChecklistFix;
}

export interface GoLiveInput {
  physicalProducts: number | null;
  shippingZones: number | null;
  /** The zone made for the store because nothing came over, and whether the seller has looked at it since. */
  defaultZone: { price: number; basis: string; confirmed: boolean } | null;
  payments: { cod: boolean; online: number | null; manual: number | null } | null;
  source: { pages: number | null; posts: number | null } | null;
  imported: { pages: number; posts: number } | null;
  contactPhone: string | null;
  sync: { switchedOver: boolean; canSyncAfterSwitch: boolean; syncedUpTo: Date | null; canCatchUp: boolean };
  now: number;
}

/**
 * The go-live list of a moved store: what a buyer needs before the first order can be placed (a way to ship, a way to
 * pay), what should have come across (pages, posts), and whether the old shop's last orders are in. Only warnings, never
 * a block: the seller decides. Each unknown (a count that failed) is left out instead of being reported as a problem.
 */
export function buildGoLiveChecklist(i: GoLiveInput): ChecklistItem[] {
  const items: ChecklistItem[] = [];

  if (i.physicalProducts != null && i.shippingZones != null) {
    const needsZone = i.physicalProducts > 0 && i.shippingZones === 0;
    items.push({
      id: 'shipping', ok: !needsZone, severity: 'warning', label: 'Shipping option',
      detail: needsZone
        ? 'Buyers cannot place an order: your products need shipping and there is no shipping zone yet.'
        : i.physicalProducts === 0 ? 'Nothing here needs shipping.' : 'Buyers have a shipping option at checkout.',
      ...(needsZone ? { fix: 'default_zone' as const } : {}),
    });
  }
  if (i.defaultZone && !i.defaultZone.confirmed) {
    items.push({
      id: 'shipping_rate', ok: false, severity: 'info', label: 'Check your shipping rate',
      detail: `A shipping zone was made for you at Rs ${i.defaultZone.price} (${i.defaultZone.basis}). Open it and set your real rate.`,
      fix: 'open_shipping',
    });
  }

  if (i.payments) {
    const any = i.payments.cod || (i.payments.online ?? 0) > 0 || (i.payments.manual ?? 0) > 0;
    items.push({
      id: 'payment', ok: any, severity: 'warning', label: 'Way to pay',
      detail: any ? 'Buyers can pay at checkout.' : 'No way to pay is switched on: turn on cash on delivery or add a payment method.',
      ...(any ? {} : { fix: 'open_payments' as const }),
    });
  }

  if (i.source && i.imported) {
    for (const [key, label] of [['pages', 'Pages'], ['posts', 'Blog posts']] as const) {
      const src = i.source[key];
      const got = key === 'pages' ? i.imported.pages : i.imported.posts;
      if (src == null || src <= 0) continue;
      const none = got === 0;
      items.push({
        id: key, ok: !none, severity: 'warning', label,
        detail: none ? `Your old shop has ${src}, none came over. Run the move again for this part.` : `${got} came over (your old shop has ${src}; the shop’s own cart, checkout and account pages are not copied).`,
      });
    }
  }

  if (i.contactPhone != null) {
    const has = !!String(i.contactPhone).trim();
    items.push({ id: 'phone', ok: has, severity: 'info', label: 'Contact phone', detail: has ? 'A contact phone is set.' : 'Add your phone number in Settings so buyers can reach you.', ...(has ? {} : { fix: 'open_settings' as const }) });
  }

  if (!i.sync.switchedOver) {
    const fresh = !!i.sync.syncedUpTo && i.now - new Date(i.sync.syncedUpTo).getTime() <= FINAL_SYNC_FRESH_MS;
    items.push({
      id: 'final_sync', ok: fresh, severity: 'info', label: 'Orders up to date',
      detail: fresh ? 'Your old shop’s latest orders are in.' : 'Right before you point your domain here, bring in the latest orders from your old shop.',
      ...(fresh || !i.sync.canCatchUp ? {} : { fix: 'final_sync' as const }),
    });
  } else {
    items.push({
      id: 'sync_after_switch', ok: i.sync.canSyncAfterSwitch, severity: i.sync.canSyncAfterSwitch ? 'info' : 'warning', label: 'Orders from the old shop',
      detail: i.sync.canSyncAfterSwitch
        ? 'Your domain is here. Orders that still reach the old shop keep coming in for the first week.'
        : 'Your domain is here and the old shop can no longer be reached by its name, so orders it still receives will not come in. Enter its server address.',
      ...(i.sync.canSyncAfterSwitch ? {} : { fix: 'source_address' as const }),
    });
  }
  return items;
}

export interface MoveHealthExtras {
  /** The old shop can still be reached after the switch-over (WooCommerce: a saved server address). */
  canSyncAfterSwitch?: boolean;
  source?: { pages: number | null; posts: number | null } | null;
  imported?: { pages: number; posts: number } | null;
  defaultZone?: { zoneId: string; price: number; basis: string } | null;
  canCatchUp?: boolean;
  now?: number;
}

/**
 * What the move screen shows next to the import: is the sync still running by itself, and can a buyer actually check
 * out. A moved store arrives with products but no shipping zones (they are not imported), and a store with physical
 * products and no active zone has no shipping option at checkout, so nobody can order: found in production
 * (Zam Zam Publishers: 0 orders after its domain moved, 26 carts, 0 checkouts). The go-live list adds the rest a buyer
 * needs (a way to pay) and what should have come across.
 */
export async function moveHealth(repos: any, storeId: string, store: any, m: any, sourceUrl: string | null, canAutoSync: boolean, extras: MoveHealthExtras = {}) {
  const now = extras.now ?? Date.now();
  const switchedOver = movedSiteIsLive(store, sourceUrl);
  const canSyncAfterSwitch = extras.canSyncAfterSwitch ?? canAutoSync;
  // Only information for the screen: a failed count must never stop the move screen from loading.
  let counts: { physicalProducts: number; shippingZones: number } | null = null;
  try {
    const [physicalProducts, shippingZones] = await Promise.all([
      repos.productModel.countDocuments({ storeId, isDelete: false, status: 'active', productType: 'physical' }),
      repos.shippingZoneModel.countDocuments({ storeId, isDelete: false, status: 'active' }),
    ]);
    counts = { physicalProducts, shippingZones };
  } catch { /* leave the checkout part out */ }

  let payments: GoLiveInput['payments'] = null;
  try {
    const [online, manual] = await Promise.all([
      repos.storeIntegrationModel.countDocuments({ storeId, type: 'payment', status: 'connected', isEnabledForCheckout: true }),
      repos.manualPaymentMethodModel.countDocuments({ storeId, isDelete: false, isActive: true }),
    ]);
    payments = { cod: store?.codEnabled !== false, online, manual };
  } catch { /* leave the payment part out */ }

  let defaultZone: GoLiveInput['defaultZone'] = null;
  if (extras.defaultZone) {
    let confirmed = false;
    try {
      const z: any = await repos.shippingZoneModel.findById(extras.defaultZone.zoneId).select('createdAt updatedAt isDelete shippingPrice').lean();
      // Confirmed once the seller has changed or removed it: a zone nobody touched still has its creation time.
      confirmed = !z || !!z.isDelete || (new Date(z.updatedAt).getTime() - new Date(z.createdAt).getTime() > 2000);
      defaultZone = { price: z?.shippingPrice ?? extras.defaultZone.price, basis: extras.defaultZone.basis, confirmed };
    } catch { defaultZone = null; }
  }

  const syncedUpTo = m?.syncedFrom ?? null;
  const checklist = buildGoLiveChecklist({
    physicalProducts: counts?.physicalProducts ?? null,
    shippingZones: counts?.shippingZones ?? null,
    defaultZone,
    payments,
    source: extras.source ?? null,
    imported: extras.imported ?? null,
    contactPhone: store && 'contactPhone' in store ? String(store.contactPhone ?? '') : null,
    sync: { switchedOver, canSyncAfterSwitch, syncedUpTo, canCatchUp: !!extras.canCatchUp },
    now,
  });
  return {
    sync: {
      syncedUpTo,
      auto: !!m && canAutoSync && autoSyncAllowed(store, sourceUrl, canSyncAfterSwitch, now),
      switchedOver,
      canSyncAfterSwitch,
      sourceHost: hostKey(sourceUrl) || null,
    },
    ...(counts ? { checkout: { ...counts, ready: counts.physicalProducts === 0 || counts.shippingZones > 0 } } : {}),
    checklist,
    /** True when no warning is open; the screen shows the list either way. */
    readyToSell: checklist.every((c) => c.ok || c.severity === 'info'),
  };
}
