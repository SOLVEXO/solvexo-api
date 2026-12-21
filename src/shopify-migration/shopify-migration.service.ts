/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ModuleRef } from '@nestjs/core';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Model, Types } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { decryptCredential, encryptCredential } from '../common/credential-encryption.util';
import { QUEUE_NAMES, SHOPIFY_INVITES_JOB, SHOPIFY_MIGRATION_JOB } from '../queues/queue.constants';
import { EmailService } from '../otp/services/email.service';
import { LinkedKind, redirectPairs } from './shopify-switchover';
import { MAX_PROBLEMS, autoSyncAllowed, moveHealth, movedSiteIsLive, findMoveDoc, freshSteps, moveIsActive, moveKey, moveIsStuck, MoveInterruptedError, MoveReplacedError, moveListCommon, problemWriter, startMoveHeartbeat, stopWhenReplaced, saveMoveConnection, stepProgressWriter, upsertMoveDoc } from '../common/store-move/store-move.util';
import { buildDefaultZoneDeps, buildStoreMoveWriters } from '../common/store-move/store-move-writers';
import { ensureDefaultShippingZone } from '../common/store-move/store-move-default-zone';
import { moveInvitePreview, moveInviteTargets, runMoveInvites, writeMoveRedirects } from '../common/store-move/store-move-switchover';
import { ShopifyAuth, ShopifyBusyError, ShopifyClient, ShopifyConnectError, ShopifyToken, normalizeShopDomain, runBulkQuery, scopeReport } from './shopify-client';
import { blogsBulkQuery, collectionsBulkQuery, customersBulkQuery, deliveryProfilesQuery, discountsBulkQuery, giftCardsBulkQuery, ordersBulkQuery, pagesBulkQuery, productsBulkQuery } from './shopify-queries';
import { ImporterDeps, LinkKind, importBlogs, importCollections, importCustomers, importDiscounts, importOrders, importPages, importProducts, importRedirects, importShopifyShipping, listGiftCards } from './shopify-importer';
import { MIGRATION_STEPS, MigrationStep, ShopifyIdLink, ShopifyIdLinkDocument, ShopifyMigration, ShopifyMigrationDocument } from './shopify-migration.schemas';

export type MigrationActor = { kind: 'seller'; sellerId: string; name?: string } | { kind: 'admin'; adminId: string; name?: string };

/** Which access each step needs (any one of the listed scopes; a write scope includes its read). */
const STEP_SCOPES: Record<MigrationStep, string[]> = {
  products: ['read_products'], collections: ['read_products'], customers: ['read_customers'], orders: ['read_orders'],
  pages: ['read_online_store_pages', 'read_content'], blogs: ['read_content'], redirects: ['read_products'], discounts: ['read_discounts'], giftCards: ['read_gift_cards'], shipping: ['read_shipping'],
};
/** Invites go out one at a time, this far apart (about 2,400 an hour), so a big list never floods the mail server. */
const INVITE_GAP_MS = 1500;

@Injectable()
export class ShopifyMigrationService {
  private readonly log = new Logger(ShopifyMigrationService.name);

  constructor(
    @InjectModel(ShopifyMigration.name) private readonly migrations: Model<ShopifyMigrationDocument>,
    @InjectModel(ShopifyIdLink.name) private readonly links: Model<ShopifyIdLinkDocument>,
    private readonly db: DatabaseService,
    private readonly moduleRef: ModuleRef,
    @Optional() @InjectQueue(QUEUE_NAMES.SHOPIFY_MIGRATION) private readonly queue?: Queue,
  ) {}

  private svc<T>(type: new (...args: any[]) => T): T { return this.moduleRef.get(type, { strict: false }); }

  /** The store, checked against who is asking: its own seller, or an admin acting for it (sales / onboarding). */
  private async storeFor(storeId: string, actor: MigrationActor) {
    if (!Types.ObjectId.isValid(storeId)) throw new NotFoundException('Store not found');
    const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId, isDelete: false }).select('sellerId status name baseCurrency customDomain customDomainStatus customDomains contactPhone codEnabled country').lean();
    if (!store) throw new NotFoundException('Store not found');
    if (actor.kind === 'seller' && String(store.sellerId) !== actor.sellerId) throw new ForbiddenException('Not your store');
    return store;
  }

  /** What the screen shows. Secrets never leave the server. */
  private view(m: any, store?: any) {
    if (!m) return { connected: false };
    const scopes = scopeReport(m.scopes ?? []);
    return {
      connected: true,
      shopDomain: m.shopDomain,
      authKind: m.authKind,
      shop: m.shopInfo,
      status: m.status,
      stuck: moveIsStuck(m),
      steps: m.steps ?? {},
      problems: (m.problems ?? []).slice(-MAX_PROBLEMS),
      giftCardsToReissue: m.giftCardsToReissue ?? [],
      missingRequired: scopes.missingRequired,
      missingOptional: scopes.missingOptional,
      startedAt: m.startedAt, finishedAt: m.finishedAt, syncedFrom: m.syncedFrom, error: m.error,
      startedBy: m.startedBy ? { kind: m.startedBy.kind, name: m.startedBy.name ?? null } : null,
      storeCurrency: store?.baseCurrency ?? null,
      shopifyTotals: m.shopifyTotals ?? null,
      invites: m.invites ?? null,
    };
  }

  async get(storeId: string, actor: MigrationActor) {
    const store = await this.storeFor(storeId, actor);
    const m = await this.moveDoc(storeId);
    // Shopify's own address (…myshopify.com) keeps answering after the domain moves, so the sync can go on after the switch-over.
    const health = m ? await moveHealth(this.db.repositories, storeId, store, m, m.shopInfo?.primaryDomain ?? null, !!m.syncedFrom, {
      canSyncAfterSwitch: true, canCatchUp: !!m.syncedFrom,
      defaultZone: m.defaultZone ? { zoneId: String(m.defaultZone.zoneId), price: m.defaultZone.price, basis: m.defaultZone.basis } : null,
    }) : {};
    return { ...this.view(m, store), ...health };
  }

  /** Checks the Shopify connection works, then saves it (secret encrypted). Replaces any earlier connection. */
  async connect(storeId: string, actor: MigrationActor, body: { shopDomain?: string; clientId?: string; secret?: string }) {
    const store = await this.storeFor(storeId, actor);
    const running = moveIsActive(await this.moveDoc(storeId));
    if (running) throw new BadRequestException('A move is running. Wait for it to finish before changing the connection.');
    const shop = normalizeShopDomain(body?.shopDomain ?? '');
    if (!shop) throw new BadRequestException('Enter the store’s Shopify address, ending in .myshopify.com.');
    const secret = String(body?.secret ?? '').trim();
    const clientId = String(body?.clientId ?? '').trim();
    if (!secret || secret.length > 300) throw new BadRequestException('Enter the Client secret (or an Admin API access token).');
    const auth: ShopifyAuth = clientId ? { kind: 'client', clientId, clientSecret: secret } : { kind: 'token', accessToken: secret };
    if (auth.kind === 'token' && !/^shp(at|ca|pa)_/.test(secret)) throw new BadRequestException('That is not an Admin API access token (it starts with shpat_). For an app from the Dev Dashboard, enter its Client ID too.');
    let token: ShopifyToken | null = null;
    const client = new ShopifyClient(shop, auth, { onToken: (t) => { token = t; } });
    let info: Awaited<ReturnType<ShopifyClient['describe']>>;
    try {
      info = await client.describe();
    } catch (e: any) {
      if (e instanceof ShopifyConnectError) throw new BadRequestException(e.message);
      throw new BadRequestException(`Shopify could not be read: ${String(e?.message ?? e).slice(0, 200)}`);
    }
    const report = scopeReport(info.scopes);
    if (!report.ok) throw new BadRequestException(`The Shopify app needs read access to ${report.missingRequired.join(', ')}. Add it in the app’s settings, reinstall the app on the store, then connect again.`);
    const t = token as ShopifyToken | null;
    const doc = await saveMoveConnection(this.log, `Shopify move ${storeId}`, () => upsertMoveDoc(this.migrations, storeId, {
          shopDomain: shop, authKind: auth.kind, clientId: auth.kind === 'client' ? clientId : null,
          secretEnc: encryptCredential(secret, 'INTEGRATIONS'),
          tokenEnc: t ? encryptCredential(t.accessToken, 'INTEGRATIONS') : null,
          tokenExpiresAt: t?.expiresAt ?? null,
          scopes: info.scopes,
          shopInfo: { name: info.shop?.name, currencyCode: info.shop?.currencyCode, primaryDomain: info.shop?.primaryDomain?.host, plan: info.shop?.plan?.displayName, counts: info.counts },
          status: 'connected', error: null,
    }, { steps: {}, problems: [], giftCardsToReissue: [] }));
    return this.view(doc, store);
  }

  async disconnect(storeId: string, actor: MigrationActor) {
    await this.storeFor(storeId, actor);
    const running = moveIsActive(await this.moveDoc(storeId));
    if (running) throw new BadRequestException('A move is running. Wait for it to finish first.');
    // The id links stay: connecting again and running updates the records already brought over.
    await this.migrations.deleteOne({ storeId });
    return { connected: false };
  }

  /** Starts the move (all of it, or with `catchUp` only what changed in Shopify since the last full run). */
  async start(storeId: string, actor: MigrationActor, opts: { catchUp?: boolean; ordersOnly?: boolean } = {}) {
    const store = await this.storeFor(storeId, actor);
    if (store.status !== 'active') throw new BadRequestException('The store must be active to bring products in.');
    const m: any = await this.moveDoc(storeId);
    if (!m) throw new BadRequestException('Connect the Shopify store first.');
    if (moveIsActive(m)) throw new BadRequestException('A move is already running.');
    if (opts.catchUp && !m.syncedFrom) throw new BadRequestException('Run the full move once before a catch-up.');
    if (!this.queue) throw new BadRequestException('Background jobs are not available right now. Try again shortly.');
    // A catch-up brings only new orders and customers (what its button says). It must never rewrite products: a
    // product Shopify touched (every sale changes its stock) would overwrite what the seller edited here.
    if (opts.catchUp) opts = { ...opts, ordersOnly: true };
    const startedBy = actor.kind === 'seller' ? { kind: 'seller' as const, id: actor.sellerId, name: actor.name } : { kind: 'admin' as const, id: actor.adminId, name: actor.name };
    const steps = freshSteps(MIGRATION_STEPS);
    // The move remembers which job is its current run: an older job still in the queue (or still running) stops
    // instead of working on the store alongside it.
    const jobId = `shopify-${storeId}-${Date.now()}`;
    await this.migrations.updateOne({ _id: m._id }, { $set: { status: 'queued', steps, ...(opts.ordersOnly ? {} : { problems: [], giftCardsToReissue: [] }), error: null, startedBy, startedAt: new Date(), finishedAt: null, catchUp: !!opts.catchUp, jobId } });
    const job = await this.queue.add(SHOPIFY_MIGRATION_JOB, { storeId, catchUp: !!opts.catchUp, ...(opts.ordersOnly ? { ordersOnly: true } : {}) }, { jobId });
    this.log.warn(`Shopify move job ${job?.id ?? "?"} queued for store ${storeId}`);
    return this.get(storeId, actor);
  }

  // ── The run (called by the worker) ──────────────────────────────────────────

  /**
   * Automatic sync (the scheduler calls this every 30 minutes): for each connected store whose last run is old enough,
   * brings in the customers and orders Shopify got since. A store that was only moved once would otherwise silently
   * fall behind its Shopify shop. Disconnecting turns it off. Products are left alone (price/stock edited here stay).
   */
  async autoSyncDue(): Promise<{ queued: number; failed: number }> {
    const now = Date.now();
    const due: any[] = await this.migrations.find({
      syncedFrom: { $ne: null },
      $or: [
        { status: 'done', finishedAt: { $lte: new Date(now - 25 * 60_000) } },
        { status: 'failed', finishedAt: { $lte: new Date(now - 6 * 60 * 60_000) } },
      ],
    }).select('storeId shopInfo').limit(50).lean();
    let queued = 0, failed = 0;
    for (const m of due) {
      try {
        // The shop's own address now serves Solvexo (switch-over done): new orders arrive here directly. Shopify itself still
        // answers at its myshopify.com address, so the sync goes on for the first week to catch what still reached it.
        const store: any = await this.db.repositories.storeModel.findOne({ _id: m.storeId, isDelete: false }).select('customDomain customDomainStatus customDomains').lean();
        if (!autoSyncAllowed(store, m.shopInfo?.primaryDomain, true)) continue;
        await this.start(String(m.storeId), { kind: 'admin', adminId: 'auto-sync', name: 'Automatic sync' }, { catchUp: true, ordersOnly: true });
        queued++;
      } catch (e: unknown) {
        failed++;
        this.log.warn(`Shopify auto sync ${m.storeId}: not started: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { queued, failed };
  }

  async run(storeId: string, catchUp: boolean, jobId?: string, ordersOnly = false) {
    // Whatever fails before or between the steps (the store, the keys, the writers) is recorded on the move: before,
    // the job failed only in the worker and the screen kept showing every step as waiting.
    try {
      await this.runNow(storeId, catchUp, jobId, ordersOnly);
    } catch (e: unknown) {
      if (e instanceof MoveInterruptedError) {
        // A deploy: the move stays 'running' with its step marked, and the job goes back to the queue (see the processor).
        this.log.warn(`Shopify move ${storeId}: stopped for a deploy; the next server picks it up`);
        throw e;
      }
      const message = e instanceof Error ? e.message : String(e);
      this.log.error(`Shopify move ${storeId}: the run failed: ${message}`, e instanceof Error ? e.stack : undefined);
      await this.migrations.updateOne(this.currentRun(await this.moveDoc(storeId), storeId, jobId), { $set: { status: 'failed', finishedAt: new Date(), error: `The move could not finish: ${message}`.slice(0, 300) } });
    }
  }

  /** The job died outside the run (stalled too often after deploys, killed): once BullMQ will not run it again, the
   *  move is marked failed with the reason, instead of sitting on 'running' until the screen calls it stalled. */
  async jobFailed(storeId: string | undefined, jobId: string | undefined, message: string, willRetry: boolean) {
    if (!storeId || willRetry) return;
    try {
      await this.migrations.updateOne({ ...this.currentRun(await this.moveDoc(storeId), storeId, jobId), status: { $in: ['queued', 'running'] } }, {
        $set: { status: 'failed', finishedAt: new Date(), error: `The background work stopped: ${message}. Start the move again: what came over is kept.`.slice(0, 300) },
      });
    } catch (e: unknown) {
      this.log.error(`Shopify move ${storeId}: could not record the failed job: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The store's move record (found by ObjectId or by the text form of the id, and repaired if saved as text). */
  private moveDoc(storeId: string): Promise<any> {
    return findMoveDoc(this.migrations, storeId, this.log, 'Shopify move');
  }

  /** Filter for the move only while this job is its current run (jobs queued before runs were recorded match any).
   *  Keyed by the record's own id when it is in hand: a store id saved as text must never make a write miss. */
  private currentRun(m: any, storeId: string, jobId?: string) {
    const key = moveKey(m, storeId);
    return jobId ? { ...key, jobId: { $in: [jobId, null] } } : key;
  }

  /** True when a newer start replaced this job: it must not touch the store or the move. */
  private async superseded(storeId: string, jobId?: string) {
    if (!jobId) return false;
    const cur: any = await this.moveDoc(storeId);
    const replaced = !!cur?.jobId && cur.jobId !== jobId;
    if (replaced) this.log.warn(`Shopify move job ${jobId} stopped for store ${storeId}: a newer start (${cur.jobId}) replaced it`);
    return replaced;
  }

  private async runNow(storeId: string, catchUp: boolean, jobId?: string, ordersOnly = false) {
    if (await this.superseded(storeId, jobId)) return;
    const m: any = await this.moveDoc(storeId);
    if (!m) return;
    // BullMQ ran this job again (a stall found just as the run finished): its result is already on the move.
    if (jobId && m.jobId === jobId && ['done', 'failed'].includes(String(m.status))) { this.log.warn(`Shopify move job ${jobId} for store ${storeId} already finished (${m.status})`); return; }
    const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId, isDelete: false }).select('sellerId baseCurrency status').lean();
    if (!store) { await this.migrations.updateOne(moveKey(m, storeId), { $set: { status: 'failed', error: 'The store no longer exists.' } }); return; }
    // Still 'running' when the job starts again = the last worker stopped mid-move (a deploy or crash). Pick it up where it
    // stopped: finished steps are skipped (everything is linked to its Shopify id, so the step that was cut off just re-runs
    // safely), problems found so far stay, and the catch-up point stays the original start.
    const resuming = m.status === 'running';
    const runStarted = resuming && m.startedAt ? new Date(m.startedAt) : new Date();
    await this.migrations.updateOne(moveKey(m, storeId), { $set: { status: 'running' } });
    const since = catchUp ? (m.syncedFrom ? new Date(m.syncedFrom) : null) : null;
    const client = this.clientFor(m);
    const deps = this.depsFor(storeId, String(store.sellerId), store.baseCurrency || m.shopInfo?.currencyCode || 'USD', client, m.scopes ?? [], m);
    const beat = startMoveHeartbeat(this.migrations, this.currentRun(m, storeId, jobId));
    deps.fetch = stopWhenReplaced(deps.fetch, beat);
    const report = scopeReport(m.scopes ?? []);
    const steps: [MigrationStep, () => Promise<void>][] = [
      ['products', () => importProducts(deps, since)],
      ['collections', () => importCollections(deps)],
      ['customers', () => importCustomers(deps, since)],
      ['orders', () => importOrders(deps, since)],
      ['pages', () => importPages(deps)],
      ['blogs', () => importBlogs(deps)],
      ['redirects', () => importRedirects(deps)],
      ['discounts', () => importDiscounts(deps)],
      ['giftCards', () => listGiftCards(deps)],
      ['shipping', () => importShopifyShipping(deps)],
    ];
    try {
      for (const [step, fn] of steps) {
        if (await this.superseded(storeId, jobId)) return;
        if (resuming && m.steps?.[step]?.status === 'done') continue;
        if (resuming && m.steps?.[step]?.status === 'running') await deps.progress(step, { note: 'Picked up again after a restart.' });
        if (catchUp && !(ordersOnly ? ['customers', 'orders'] : ['products', 'customers', 'orders', 'redirects']).includes(step)) { await deps.progress(step, { status: 'skipped', note: 'Not part of a catch-up.' }); continue; }
        if (!STEP_SCOPES[step].some((s) => report.has(s))) { await deps.progress(step, { status: 'skipped', note: `The Shopify app has no ${STEP_SCOPES[step].join(' or ')} access.` }); continue; }
        await deps.progress(step, { status: 'running' });
        try {
          this.log.warn(`Shopify move ${storeId}: ${step} started`);
          await fn();
          await deps.progress(step, { status: 'done' });
          this.log.warn(`Shopify move ${storeId}: ${step} done`);
        } catch (e: any) {
          if (e instanceof MoveReplacedError || e instanceof MoveInterruptedError) throw e;
          this.log.warn(`shopify move ${storeId} ${step}: ${e?.message}`);
          await deps.progress(step, { status: 'failed', note: String(e?.message ?? e).slice(0, 300) });
          if (e instanceof ShopifyConnectError) throw e; // the connection itself stopped working: nothing else will run
        }
      }
      // A full run on a store with physical products and no shipping zone makes the default one: without it nobody can order.
      if (!catchUp) await this.makeDefaultZone(storeId, String(store.sellerId), m);
      await this.migrations.updateOne(this.currentRun(m, storeId, jobId), { $set: { status: 'done', finishedAt: new Date(), syncedFrom: runStarted } });
    } catch (e: any) {
      if (e instanceof MoveReplacedError) { this.log.warn(`Shopify move job ${jobId} stopped for store ${storeId}: a newer start replaced it`); return; }
      if (e instanceof MoveInterruptedError) throw e; // the move stays 'running': the next server resumes it
      await this.migrations.updateOne(this.currentRun(m, storeId, jobId), { $set: { status: 'failed', finishedAt: new Date(), error: String(e?.message ?? e).slice(0, 300) } });
    } finally {
      beat.stop();
    }
  }

  /** Makes the default shipping zone for a store that sells physical products and has none (see store-move-default-zone.ts). */
  private async makeDefaultZone(storeId: string, sellerId: string, m: any) {
    try {
      const made = await ensureDefaultShippingZone(buildDefaultZoneDeps({ repos: this.db.repositories, svc: (t) => this.svc(t), storeId, sellerId, source: 'shopify' }));
      if (made) {
        await this.migrations.updateOne(moveKey(m, storeId), { $set: { defaultZone: { zoneId: made.zoneId, price: made.price, freeAbove: made.freeAbove, basis: made.basis, createdAt: new Date() } } });
        this.log.warn(`Shopify move ${storeId}: no shipping zone came over, made a default one (price ${made.price}: ${made.basis})`);
      }
      return made;
    } catch (e: unknown) {
      this.log.warn(`Shopify move ${storeId}: default shipping zone not made: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /** The go-live list's "make a shipping zone for me" button. Only for a store with physical products and no zone. */
  async createDefaultZone(storeId: string, actor: MigrationActor) {
    const store = await this.storeFor(storeId, actor);
    const m: any = await this.moveDoc(storeId);
    if (!m) throw new BadRequestException('This store has no move to work from.');
    const made = await this.makeDefaultZone(storeId, String(store.sellerId), m);
    if (!made) throw new BadRequestException('A shipping zone is not needed: the store already has one, or has nothing that ships.');
    return this.get(storeId, actor);
  }

  private clientFor(m: any) {
    const secret = decryptCredential(m.secretEnc, 'INTEGRATIONS');
    const auth: ShopifyAuth = m.authKind === 'client' ? { kind: 'client', clientId: m.clientId, clientSecret: secret } : { kind: 'token', accessToken: secret };
    const cachedToken = m.tokenEnc ? { accessToken: decryptCredential(m.tokenEnc, 'INTEGRATIONS'), expiresAt: m.tokenExpiresAt ? new Date(m.tokenExpiresAt) : null, scopes: m.scopes ?? [] } : null;
    return new ShopifyClient(m.shopDomain, auth, {
      cachedToken,
      onToken: (t) => { void this.migrations.updateOne({ storeId: m.storeId }, { $set: { tokenEnc: encryptCredential(t.accessToken, 'INTEGRATIONS'), tokenExpiresAt: t.expiresAt } }).catch(() => undefined); },
    });
  }

  /** The importer's hands: every write goes through the same services the dashboard uses, as the store's seller. */
  depsFor(storeId: string, sellerId: string, storeCurrency: string, client: ShopifyClient, _scopes: string[], m?: any): ImporterDeps {
    const r: any = this.db.repositories;
    const migrations = this.migrations;
    const links = this.links;
    const queryFor: Record<Exclude<MigrationStep, 'redirects' | 'shipping'>, (since: Date | null) => string> = {
      products: productsBulkQuery, collections: collectionsBulkQuery, customers: customersBulkQuery, orders: ordersBulkQuery,
      pages: pagesBulkQuery, blogs: blogsBulkQuery, discounts: discountsBulkQuery, giftCards: giftCardsBulkQuery,
    };
    const key = moveKey(m, storeId);
    const progress = stepProgressWriter(migrations, key);
    async function* fetch(step: MigrationStep, since: Date | null) {
      if (step === 'redirects') return; // built from what is already here, nothing to fetch
      if (step === 'shipping') { yield* client.paginate(deliveryProfilesQuery, 'deliveryProfiles'); return; } // a few records: no bulk export
      for (let attempt = 0; ; attempt++) {
        try {
          yield* runBulkQuery(client, queryFor[step](since), {
            onProgress: (p) => progress(step, { note: p.status === 'COMPLETED' ? null : `Shopify is preparing the data (${p.objectCount} rows so far)…` }),
          });
          return;
        } catch (e) {
          // One export per store at a time: another (the seller's own app, or an earlier run) is still going.
          if (e instanceof ShopifyBusyError && attempt < 40) { await new Promise((res) => setTimeout(res, 30_000)); continue; }
          throw e;
        }
      }
    }
    const writers = buildStoreMoveWriters({
      repos: r, svc: (type) => this.svc(type), storeId, sellerId,
      label: 'Shopify move', imageFolder: `uploads/images/${storeId}/shopify`, guestEmailPrefix: 'shopify-guest-',
      onOrderSaved: async (doc, orderId) => {
        await links.updateOne({ storeId, kind: 'order', shopifyId: doc.importedFrom.id }, { $set: { localId: new Types.ObjectId(orderId), handle: doc.importedFrom.name } }, { upsert: true });
      },
    });

    return {
      storeId, sellerId, storeCurrency,
      fetch,
      links: {
        get: async (kind: LinkKind, shopifyId: string) => {
          const l: any = await links.findOne({ storeId, kind, shopifyId }).select('localId').lean();
          return l ? String(l.localId) : null;
        },
        set: async (kind: LinkKind, shopifyId: string, localId: string, handle?: string | null) => {
          await links.updateOne({ storeId, kind, shopifyId }, { $set: { localId: new Types.ObjectId(localId), handle: handle ?? null } }, { upsert: true });
        },
        all: async (kind: LinkKind) => {
          const rows: any[] = await links.find({ storeId, kind }).select('shopifyId localId').lean();
          return new Map(rows.map((x) => [x.shopifyId, String(x.localId)]));
        },
      },
      ...writers,
      progress,
      problem: problemWriter(migrations, key),
      giftCard: async (g) => { await migrations.updateOne(key, { $push: { giftCardsToReissue: { $each: [g], $slice: -2000 } } }); },
      saveTotals: async (t) => { await migrations.updateOne(key, { $set: { shopifyTotals: t } }); },
      redirects: () => this.createRedirects(storeId),
    };
  }

  /**
   * Old Shopify links → 301 redirects to the new pages, through the store's normal redirects (Online Store → Redirects).
   * A redirect the seller already has for that old path is left alone.
   */
  async createRedirects(storeId: string) {
    const rows: any[] = await this.links.find({ storeId, kind: { $in: ['product', 'collection', 'page', 'blogPost'] }, handle: { $ne: null } }).select('kind handle localId').lean();
    return writeMoveRedirects(this.db.repositories, storeId, rows, (records) => redirectPairs(records.map((x) => ({ ...x, kind: x.kind as LinkedKind }))));
  }

  /** Check report: Shopify's own counts next to what came over, and the sales Shopify sent next to what was saved. */
  async report(storeId: string, actor: MigrationActor) {
    await this.storeFor(storeId, actor);
    const m: any = await this.moveDoc(storeId);
    if (!m) throw new BadRequestException('Connect the Shopify store first.');
    let live: Record<string, number | null> | null = null;
    try { live = (await this.clientFor(m).describe()).counts; } catch { live = m.shopInfo?.counts ?? null; }
    const count = (kind: string) => this.links.countDocuments({ storeId, kind });
    const r: any = this.db.repositories;
    const [products, customers, collections, pages, posts, coupons, redirects] = await Promise.all(
      ['product', 'customer', 'collection', 'page', 'blogPost', 'coupon'].map(count).concat([r.seoRedirectModel.countDocuments({ storeId, isDelete: false, source: /^\/(products|collections|pages|blogs)\//i })]),
    );
    const orderAgg: any[] = await r.orderModel.aggregate([
      { $match: { 'sellerOrders.storeId': storeId, 'importedFrom.source': 'shopify' } },
      { $group: { _id: '$currency', orders: { $sum: 1 }, sales: { $sum: '$totalAmount' } } },
    ]);
    const imported = { orders: orderAgg.reduce((t, x) => t + x.orders, 0), sales: Object.fromEntries(orderAgg.map((x) => [x._id ?? 'USD', Math.round(x.sales * 100) / 100])) };
    return {
      rows: [
        { id: 'products', label: 'Products', shopify: live?.products ?? null, solvexo: products },
        { id: 'customers', label: 'Customers', shopify: live?.customers ?? null, solvexo: customers },
        { id: 'orders', label: 'Orders', shopify: m.shopifyTotals?.orders ?? live?.orders ?? null, solvexo: imported.orders },
        { id: 'collections', label: 'Collections', shopify: null, solvexo: collections },
        { id: 'pages', label: 'Pages', shopify: null, solvexo: pages },
        { id: 'blogs', label: 'Blog posts', shopify: null, solvexo: posts },
        { id: 'discounts', label: 'Discount codes', shopify: null, solvexo: coupons },
        { id: 'redirects', label: 'Old links redirected', shopify: null, solvexo: redirects },
      ],
      sales: { shopify: m.shopifyTotals?.sales ?? null, solvexo: imported.sales },
      problems: (m.problems ?? []).length,
      giftCardsToReissue: (m.giftCardsToReissue ?? []).length,
    };
  }

  // ── Invites: "set your password" emails to imported customers ──────────────

  /** Imported customers who can get the email: a real address, never invited before, no password set yet. */
  private inviteTargets(storeId: string) { return moveInviteTargets(this.links, this.db.repositories, storeId); }

  async invitePreview(storeId: string, actor: MigrationActor) {
    await this.storeFor(storeId, actor);
    return moveInvitePreview(this.links, this.db.repositories, storeId);
  }

  async startInvites(storeId: string, actor: MigrationActor) {
    await this.storeFor(storeId, actor);
    const m: any = await this.moveDoc(storeId);
    if (!m) throw new BadRequestException('Connect the Shopify store first.');
    if (moveIsActive(m)) throw new BadRequestException('Wait for the move to finish first.');
    if (['queued', 'sending'].includes(m.invites?.status)) throw new BadRequestException('The invites are already being sent.');
    const total = (await this.inviteTargets(storeId)).length;
    if (!total) throw new BadRequestException('Every imported customer has already been invited or has a password.');
    if (!this.queue) throw new BadRequestException('Background jobs are not available right now. Try again shortly.');
    await this.migrations.updateOne({ storeId }, { $set: { invites: { status: 'queued', total, sent: 0, failed: 0, startedAt: new Date(), finishedAt: null, error: null } } });
    await this.queue.add(SHOPIFY_INVITES_JOB, { storeId }, { jobId: `shopify-invites-${storeId}-${Date.now()}` });
    return this.get(storeId, actor);
  }

  /** The worker: one email at a time; each customer is marked invited as soon as their email is accepted. */
  async runInvites(storeId: string, opts: { gapMs?: number } = {}) {
    await runMoveInvites({ migrations: this.migrations, links: this.links, repos: this.db.repositories, storeId, gapMs: opts.gapMs ?? INVITE_GAP_MS, email: this.svc(EmailService) });
  }

  /** For Sales Ops: every store's move, newest first, with what the onboarding team needs to follow up. */
  async listAll() {
    const rows: any[] = await this.migrations.find({}).sort({ updatedAt: -1 }).limit(500).lean();
    const stores: any[] = await this.db.repositories.storeModel.find({ _id: { $in: rows.map((x) => x.storeId) } }).select('name slug').lean();
    const storeOf = new Map(stores.map((s) => [String(s._id), s]));
    return rows.map((x) => ({
      storeId: String(x.storeId),
      storeName: storeOf.get(String(x.storeId))?.name ?? null,
      shopDomain: x.shopDomain,
      shopName: x.shopInfo?.name ?? null,
      ...moveListCommon(x),
      giftCardsToReissue: (x.giftCardsToReissue ?? []).length,
    }));
  }

}
