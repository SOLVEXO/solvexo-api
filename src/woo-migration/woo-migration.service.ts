/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ModuleRef } from '@nestjs/core';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Model, Types } from 'mongoose';
import { lookup } from 'dns/promises';
import { isIP } from 'net';
import { isPrivateIp } from '../notifications/smtp-host-guard.util';
import { DatabaseService } from '../database/databaseservice';
import { decryptCredential, encryptCredential } from '../common/credential-encryption.util';
import { QUEUE_NAMES, WOO_INVITES_JOB, WOO_MIGRATION_JOB } from '../queues/queue.constants';
import { EmailService } from '../otp/services/email.service';
import { redirectKey } from '../seo/services/seo-redirects.service';
import { MAX_PROBLEMS, MoveActor, autoSyncAllowed, moveHealth, movedSiteIsLive, findMoveDoc, freshSteps, moveIsActive, moveKey, moveIsStuck, MoveInterruptedError, MoveReplacedError, moveListCommon, saveMoveConnection, problemWriter, startMoveHeartbeat, stopWhenReplaced, startedByOf, stepProgressWriter, upsertMoveDoc } from '../common/store-move/store-move.util';
import { buildDefaultZoneDeps, buildStoreMoveWriters } from '../common/store-move/store-move-writers';
import { ensureDefaultShippingZone } from '../common/store-move/store-move-default-zone';
import { moveInvitePreview, moveInviteTargets, runMoveInvites, writeMoveRedirects } from '../common/store-move/store-move-switchover';
import { WooAccessError, WooAuthMode, WooClient, WooConnectError, WooRouteMode, decodeEntities, normalizeSiteUrl, wooDate } from './woo-client';
import { UPLOAD_MAX_BYTES, WooCategory, WooFileError, parseWooProductsCsv, parseWxr } from './woo-files';
import { WooUnits, wooPath, wpEntryFromRest } from './woo-mappers';
import { WooImporterDeps, WooLinkKind, importWooCategories, importWooCoupons, importWooShipping, importWooCustomers, importWooOrders, importWooPages, importWooPosts, importWooProducts, importWooRedirects } from './woo-importer';
import { wooRedirectPairs } from './woo-switchover';
import { UPLOAD_KINDS, UploadKind, WOO_STEPS, WooIdLink, WooIdLinkDocument, WooMigration, WooMigrationDocument, WooStep, WooUploadRecord, WooUploadRecordDocument } from './woo-migration.schemas';

export type WooMoveActor = MoveActor;
type Source = 'api' | 'upload' | null;

/** What the file upload cannot bring (WooCommerce core has no export file for these), for the screen to explain. */
export const UPLOAD_CANNOT_BRING: { step: WooStep; message: string }[] = [
  { step: 'customers', message: 'Customers come over only with the REST API keys: WooCommerce has no export file for them.' },
  { step: 'orders', message: 'Orders come over only with the REST API keys: WooCommerce has no export file for them.' },
  { step: 'discounts', message: 'Coupons come over only with the REST API keys: WooCommerce has no export file for them.' },
  { step: 'shipping', message: 'Shipping zones come over only with the REST API keys: WooCommerce has no export file for them. Only flat rates and free shipping are brought over.' },
  { step: 'redirects', message: 'Old product and category links are redirected only with the REST API keys (the product export has no links). Old page and post links from the WordPress export are redirected.' },
];
const NO_SOURCE_NOTE: Record<WooStep, string> = {
  products: 'Connect with REST API keys or upload the product CSV export to bring products.',
  collections: 'Connect with REST API keys or upload the product CSV export to bring categories.',
  customers: 'Only with the REST API keys (WooCommerce has no export file for customers).',
  orders: 'Only with the REST API keys (WooCommerce has no export file for orders).',
  pages: 'Connect with REST API keys or upload the WordPress export file to bring pages.',
  blogs: 'Connect with REST API keys or upload the WordPress export file to bring blog posts.',
  redirects: '',
  discounts: 'Only with the REST API keys (WooCommerce has no export file for coupons).',
  shipping: 'Only with the REST API keys (WooCommerce has no export file for shipping zones).',
};
/** What a catch-up runs again (the rest rarely changes and is cheap to run in full). */
const CATCH_UP_STEPS: WooStep[] = ['products', 'collections', 'customers', 'orders', 'discounts', 'redirects'];
/** What the automatic sync runs: only new customers and orders. Products stay as the seller edited them here (price/stock). */
const AUTO_SYNC_STEPS: WooStep[] = ['customers', 'orders'];
/** Automatic sync: how long after the last run the next one is due, and how long a failed one waits before another try. */
const AUTO_SYNC_GAP_MS = 25 * 60_000;
const AUTO_SYNC_RETRY_MS = 6 * 60 * 60_000;
/** Upload record kind per step. */
const UPLOAD_KIND_OF: Partial<Record<WooStep, string>> = { products: 'product', collections: 'category', pages: 'page', blogs: 'post' };
const INVITE_GAP_MS = 1500;

/** Which source each step uses: the API when connected; pages and posts from an uploaded WordPress export when there is one (it also has drafts). */
export function sourcesFor(m: any): Record<WooStep, Source | 'links'> {
  const api = !!m?.keyEnc;
  const csv = !!m?.uploads?.products_csv;
  const xml = !!m?.uploads?.wordpress_xml;
  return {
    products: api ? 'api' : csv ? 'upload' : null,
    collections: api ? 'api' : csv ? 'upload' : null,
    customers: api ? 'api' : null,
    orders: api ? 'api' : null,
    pages: xml ? 'upload' : api ? 'api' : null,
    blogs: xml ? 'upload' : api ? 'api' : null,
    redirects: 'links',
    discounts: api ? 'api' : null,
    shipping: api ? 'api' : null,
  };
}

/**
 * The public address(es) a shop's name resolves to right now (at most 4): its server while the domain still points
 * there. Saved so the sync can still reach that server after the domain has moved to Solvexo.
 */
export async function resolveSourceIps(siteUrl: string): Promise<string[]> {
  try {
    const host = new URL(siteUrl).hostname;
    const addrs = await lookup(host, { all: true });
    return [...new Set(addrs.map((a) => a.address).filter((a) => isIP(a) && !isPrivateIp(a)))].slice(0, 4);
  } catch { return []; }
}

@Injectable()
export class WooMigrationService {
  private readonly log = new Logger(WooMigrationService.name);

  constructor(
    @InjectModel(WooMigration.name) private readonly migrations: Model<WooMigrationDocument>,
    @InjectModel(WooIdLink.name) private readonly links: Model<WooIdLinkDocument>,
    @InjectModel(WooUploadRecord.name) private readonly uploadRecords: Model<WooUploadRecordDocument>,
    private readonly db: DatabaseService,
    private readonly moduleRef: ModuleRef,
    @Optional() @InjectQueue(QUEUE_NAMES.WOO_MIGRATION) private readonly queue?: Queue,
  ) {}

  private svc<T>(type: new (...args: any[]) => T): T { return this.moduleRef.get(type, { strict: false }); }

  /** The store, checked against who is asking: its own seller, or an admin acting for it (sales / onboarding). */
  private async storeFor(storeId: string, actor: MoveActor) {
    if (!Types.ObjectId.isValid(storeId)) throw new NotFoundException('Store not found');
    const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId, isDelete: false }).select('sellerId status name baseCurrency customDomain customDomainStatus customDomains contactPhone codEnabled country').lean();
    if (!store) throw new NotFoundException('Store not found');
    if (actor.kind === 'seller' && String(store.sellerId) !== actor.sellerId) throw new ForbiddenException('Not your store');
    return store;
  }

  private async assertNotRunning(storeId: string, message = 'A move is running. Wait for it to finish first.') {
    if (moveIsActive(await this.moveDoc(storeId))) throw new BadRequestException(message);
  }

  /** What the screen shows. Keys never leave the server (the consumer key only as ck_…last4). */
  private view(m: any, store?: any) {
    const base = { uploadCannotBring: UPLOAD_CANNOT_BRING, storeCurrency: store?.baseCurrency ?? null };
    if (!m) return { connected: false, api: null, uploads: { productsCsv: null, wordpressXml: null }, sources: sourcesFor(null), ...base };
    return {
      connected: true,
      siteUrl: m.siteUrl ?? null,
      api: m.keyEnc ? { siteUrl: m.siteUrl, keyHint: m.keyHint, authMode: m.authMode, routeMode: m.routeMode, site: m.siteInfo ?? null, connectedAt: m.connectedAt ?? null } : null,
      uploads: { productsCsv: m.uploads?.products_csv ?? null, wordpressXml: m.uploads?.wordpress_xml ?? null },
      sources: sourcesFor(m),
      status: m.status,
      stuck: moveIsStuck(m),
      steps: m.steps ?? {},
      problems: (m.problems ?? []).slice(-MAX_PROBLEMS),
      startedAt: m.startedAt ?? null, finishedAt: m.finishedAt ?? null, syncedFrom: m.syncedFrom ?? null, error: m.error ?? null,
      startedBy: m.startedBy ? { kind: m.startedBy.kind, name: m.startedBy.name ?? null } : null,
      wooTotals: m.wooTotals ?? null,
      invites: m.invites ?? null,
      canCatchUp: !!(m.keyEnc && m.syncedFrom),
      sourceAddress: m.keyEnc ? { saved: !!m.sourceIps?.length, ips: m.sourceIps ?? [], from: m.sourceIpFrom ?? null, at: m.sourceIpAt ?? null } : null,
      ...base,
    };
  }

  /** The store's move record, found by ObjectId, then by string / text form of the id (a record written either way is still found). */
  private moveDoc(storeId: string): Promise<any> {
    return findMoveDoc(this.migrations, storeId, this.log, 'WordPress move');
  }

  async get(storeId: string, actor: MoveActor) {
    const store = await this.storeFor(storeId, actor);
    const m = await this.moveDoc(storeId);
    const health = m ? await moveHealth(this.db.repositories, storeId, store, m, m.siteUrl ?? null, !!(m.keyEnc && m.syncedFrom), await this.healthExtras(storeId, m)) : {};
    return { ...this.view(m, store), ...health };
  }

  /** What the go-live list needs besides the store: the old shop's page/post counts, what came over, the made zone, the saved address. */
  private async healthExtras(storeId: string, m: any) {
    let imported: { pages: number; posts: number } | null = null;
    try { imported = { pages: await this.links.countDocuments({ storeId, kind: 'page' }), posts: await this.links.countDocuments({ storeId, kind: 'blogPost' }) }; } catch { imported = null; }
    const c = m?.siteInfo?.counts ?? {};
    const u = m?.uploads?.wordpress_xml?.counts ?? {};
    return {
      source: { pages: c.pages ?? u.pages ?? null, posts: c.posts ?? u.posts ?? null },
      imported,
      defaultZone: m?.defaultZone ? { zoneId: String(m.defaultZone.zoneId), price: m.defaultZone.price, basis: m.defaultZone.basis } : null,
      canCatchUp: !!(m?.keyEnc && m?.syncedFrom),
      canSyncAfterSwitch: !!(m?.keyEnc && m?.sourceIps?.length),
    };
  }

  /** Checks the WooCommerce keys work, then saves them (encrypted). Replaces any earlier keys; uploaded files stay. */
  async connect(storeId: string, actor: MoveActor, body: { siteUrl?: string; consumerKey?: string; consumerSecret?: string }) {
    const store = await this.storeFor(storeId, actor);
    await this.assertNotRunning(storeId, 'A move is running. Wait for it to finish before changing the connection.');
    const site = normalizeSiteUrl(body?.siteUrl ?? '');
    if ('error' in site) throw new BadRequestException(site.error);
    const key = String(body?.consumerKey ?? '').trim();
    const secret = String(body?.consumerSecret ?? '').trim();
    if (/^cs_/.test(key) && /^ck_/.test(secret)) throw new BadRequestException('The Consumer key and Consumer secret are swapped. The key starts with ck_, the secret with cs_.');
    if (!/^ck_[A-Za-z0-9]{8,80}$/.test(key)) throw new BadRequestException('Enter the Consumer key from WooCommerce (it starts with ck_).');
    if (!/^cs_[A-Za-z0-9]{8,80}$/.test(secret)) throw new BadRequestException('Enter the Consumer secret from WooCommerce (it starts with cs_).');
    let modes: { authMode: WooAuthMode; routeMode: WooRouteMode } = { authMode: 'header', routeMode: 'pretty' };
    const client = new WooClient(site.url, { consumerKey: key, consumerSecret: secret }, { onModes: (m) => { modes = m; } });
    let info: Awaited<ReturnType<WooClient['describe']>>;
    try {
      info = await client.describe();
    } catch (e: any) {
      if (e instanceof WooConnectError) throw new BadRequestException(e.message);
      throw new BadRequestException(`Your site could not be read: ${String(e?.message ?? e).slice(0, 200)}`);
    }
    // The keys just worked through the shop's name, so what the name points to now is the shop's server: keep it.
    const ips = await resolveSourceIps(site.url);
    const doc = await saveMoveConnection(this.log, `WordPress move ${storeId}`, () => upsertMoveDoc(this.migrations, storeId, {
      siteUrl: site.url,
      ...(ips.length ? { sourceIps: ips, sourceIpAt: new Date(), sourceIpFrom: 'dns' } : {}),
      keyEnc: encryptCredential(key, 'INTEGRATIONS'),
      secretEnc: encryptCredential(secret, 'INTEGRATIONS'),
      keyHint: `ck_…${key.slice(-4)}`,
      authMode: modes.authMode, routeMode: modes.routeMode,
      siteInfo: info, connectedAt: new Date(),
      status: 'connected', error: null,
    }, { steps: {}, problems: [], uploads: {} }));
    return this.view(doc, store);
  }

  /** An export file for the upload path: checked, read, and kept until the move runs (replacing the last file of that kind). */
  async upload(storeId: string, actor: MoveActor, file: { buffer?: Buffer; originalname?: string; size?: number } | undefined, kindRaw: string) {
    const store = await this.storeFor(storeId, actor);
    await this.assertNotRunning(storeId);
    const kind = String(kindRaw ?? '').trim() as UploadKind;
    if (!(UPLOAD_KINDS as readonly string[]).includes(kind)) throw new BadRequestException('Choose which file this is: products_csv (the product export) or wordpress_xml (the WordPress export).');
    if (!file?.buffer?.length) throw new BadRequestException('Choose a file to upload.');
    if (file.buffer.length > UPLOAD_MAX_BYTES) throw new BadRequestException(`The file is larger than ${UPLOAD_MAX_BYTES / 1048576} MB. Export in smaller parts and upload each.`);
    const name = String(file.originalname ?? '').slice(0, 200);
    const ext = name.toLowerCase().split('.').pop();
    if (kind === 'products_csv' && name && ext !== 'csv') throw new BadRequestException('The product export is a .csv file (WooCommerce → Products → Export).');
    if (kind === 'wordpress_xml' && name && ext !== 'xml') throw new BadRequestException('The WordPress export is an .xml file (WordPress → Tools → Export).');
    const text = file.buffer.toString('utf8');
    const records: { kind: string; data: any }[] = [];
    let info: { counts: Record<string, number>; warnings: string[]; units?: { weight: string; dimension: string } | null };
    try {
      if (kind === 'products_csv') {
        const r = parseWooProductsCsv(text);
        if (!r.products.length) throw new WooFileError('The file has no products in it.');
        r.products.forEach((p) => records.push({ kind: 'product', data: p }));
        r.categories.forEach((c) => records.push({ kind: 'category', data: c }));
        info = { counts: r.counts, warnings: r.warnings, units: r.units };
      } else {
        const r = parseWxr(text);
        if (!r.entries.length) throw new WooFileError('The file has no pages or blog posts in it.');
        r.entries.forEach((e) => records.push({ kind: e.type, data: e }));
        info = { counts: r.counts, warnings: r.warnings, units: null };
      }
    } catch (e: any) {
      if (e instanceof WooFileError) throw new BadRequestException(e.message);
      throw new BadRequestException('The file could not be read. Upload the file exactly as WooCommerce or WordPress exported it.');
    }
    const sid = new Types.ObjectId(storeId);
    await this.uploadRecords.deleteMany({ storeId: sid, file: kind });
    for (let i = 0; i < records.length; i += 500) {
      await this.uploadRecords.insertMany(records.slice(i, i + 500).map((r, j) => ({ storeId: sid, file: kind, kind: r.kind, seq: i + j, data: r.data })), { ordered: false });
    }
    const doc = await upsertMoveDoc(this.migrations, storeId, {
      [`uploads.${kind}`]: { fileName: name || (kind === 'products_csv' ? 'products.csv' : 'wordpress.xml'), uploadedAt: new Date(), ...info },
    }, { status: 'connected', steps: {}, problems: [], uploads: {} });
    return this.view(doc, store);
  }

  async disconnect(storeId: string, actor: MoveActor) {
    await this.storeFor(storeId, actor);
    await this.assertNotRunning(storeId);
    // The id links stay: connecting again and running updates the records already brought over.
    await this.migrations.deleteOne({ storeId });
    await this.uploadRecords.deleteMany({ storeId: new Types.ObjectId(storeId) });
    return this.view(null);
  }

  /** Starts the move (all of it, or with `catchUp` only what changed in WooCommerce since the last full run). */
  async start(storeId: string, actor: MoveActor, opts: { catchUp?: boolean; ordersOnly?: boolean } = {}) {
    const store = await this.storeFor(storeId, actor);
    if (store.status !== 'active') throw new BadRequestException('The store must be active to bring products in.');
    const m: any = await this.moveDoc(storeId);
    if (!m || (!m.keyEnc && !Object.keys(m.uploads ?? {}).length)) throw new BadRequestException('Connect with WooCommerce REST API keys or upload an export file first.');
    if (moveIsActive(m)) throw new BadRequestException('A move is already running.');
    if (opts.catchUp && !m.keyEnc) throw new BadRequestException('A catch-up needs the REST API keys. Upload fresh export files and run the move again instead.');
    if (opts.catchUp && !m.syncedFrom) throw new BadRequestException('Run the full move once before a catch-up.');
    if (!this.queue) throw new BadRequestException('Background jobs are not available right now. Try again shortly.');
    // A catch-up brings only new orders and customers (what its button says). It must never rewrite products: a
    // product WooCommerce touched (every sale changes its stock) would overwrite what the seller edited here.
    if (opts.catchUp) opts = { ...opts, ordersOnly: true };
    // The move remembers which job is its current run: an older job still in the queue (or still running) stops
    // instead of working on the store alongside it.
    const jobId = `woo-${storeId}-${Date.now()}`;
    // An automatic orders-only sync keeps the problems the seller has not read yet from the full run.
    await this.migrations.updateOne({ _id: m._id }, { $set: { status: 'queued', steps: freshSteps(WOO_STEPS), ...(opts.ordersOnly ? {} : { problems: [] }), error: null, startedBy: startedByOf(actor), startedAt: new Date(), finishedAt: null, catchUp: !!opts.catchUp, jobId } });
    const job = await this.queue.add(WOO_MIGRATION_JOB, { storeId, catchUp: !!opts.catchUp, ...(opts.ordersOnly ? { ordersOnly: true } : {}) }, { jobId });
    this.log.warn(`WordPress move job ${job?.id ?? "?"} queued for store ${storeId}`);
    return this.get(storeId, actor);
  }

  // ── The run (called by the worker) ──────────────────────────────────────────

  /**
   * Automatic sync (the scheduler calls this every 30 minutes): for each connected store whose last run is old enough,
   * brings in the customers and orders WooCommerce got since. A store that was only moved once (no new orders ever
   * arriving here) would otherwise silently fall behind its WooCommerce shop. Disconnecting turns it off.
   */
  async autoSyncDue(): Promise<{ queued: number; failed: number }> {
    const now = Date.now();
    const due: any[] = await this.migrations.find({
      keyEnc: { $ne: null }, syncedFrom: { $ne: null },
      $or: [
        { status: 'done', finishedAt: { $lte: new Date(now - AUTO_SYNC_GAP_MS) } },
        { status: 'failed', finishedAt: { $lte: new Date(now - AUTO_SYNC_RETRY_MS) } },
      ],
    }).select('storeId siteUrl sourceIps').limit(50).lean();
    let queued = 0, failed = 0;
    for (const m of due) {
      try {
        // The shop's address now serves Solvexo (switch-over done): its name no longer reaches the old server, so the
        // sync goes on only through the server address saved earlier, and only for the first week.
        const store: any = await this.db.repositories.storeModel.findOne({ _id: m.storeId, isDelete: false }).select('customDomain customDomainStatus customDomains').lean();
        if (!autoSyncAllowed(store, m.siteUrl, !!m.sourceIps?.length)) continue;
        await this.start(String(m.storeId), { kind: 'admin', adminId: 'auto-sync', name: 'Automatic sync' }, { catchUp: true, ordersOnly: true });
        queued++;
      } catch (e: unknown) {
        failed++;
        this.log.warn(`WordPress auto sync ${m.storeId}: not started: ${e instanceof Error ? e.message : String(e)}`);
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
        this.log.warn(`WordPress move ${storeId}: stopped for a deploy; the next server picks it up`);
        throw e;
      }
      const message = e instanceof Error ? e.message : String(e);
      this.log.error(`WordPress move ${storeId}: the run failed: ${message}`, e instanceof Error ? e.stack : undefined);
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
      this.log.error(`WordPress move ${storeId}: could not record the failed job: ${e instanceof Error ? e.message : String(e)}`);
    }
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
    if (replaced) this.log.warn(`WordPress move job ${jobId} stopped for store ${storeId}: a newer start (${cur.jobId}) replaced it`);
    return replaced;
  }

  private async runNow(storeId: string, catchUp: boolean, jobId?: string, ordersOnly = false) {
    if (await this.superseded(storeId, jobId)) return;
    const m: any = await this.moveDoc(storeId);
    if (!m) return;
    // BullMQ ran this job again (a stall found just as the run finished): its result is already on the move.
    if (jobId && m.jobId === jobId && ['done', 'failed'].includes(String(m.status))) { this.log.warn(`WordPress move job ${jobId} for store ${storeId} already finished (${m.status})`); return; }
    const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId, isDelete: false }).select('sellerId baseCurrency status customDomain customDomainStatus customDomains').lean();
    if (!store) { await this.migrations.updateOne(moveKey(m, storeId), { $set: { status: 'failed', error: 'The store no longer exists.' } }); return; }
    // Still 'running' when the job starts again = the last worker stopped mid-move (a deploy or crash): finished steps
    // are skipped (everything is linked to its WooCommerce id, so the step that was cut off re-runs safely), problems
    // found so far stay, and the catch-up point stays the original start.
    const resuming = m.status === 'running';
    const runStarted = resuming && m.startedAt ? new Date(m.startedAt) : new Date();
    await this.migrations.updateOne(moveKey(m, storeId), { $set: { status: 'running' } });
    const since = catchUp ? (m.syncedFrom ? new Date(m.syncedFrom) : null) : null;
    const client = m.keyEnc ? this.clientFor(m, store) : null;
    const deps = this.depsFor(storeId, String(store.sellerId), store.baseCurrency || m.siteInfo?.currency || 'USD', client, m);
    const beat = startMoveHeartbeat(this.migrations, this.currentRun(m, storeId, jobId));
    deps.fetch = stopWhenReplaced(deps.fetch, beat);
    const src = sourcesFor(m);
    const steps: [WooStep, () => Promise<void>][] = [
      ['products', () => importWooProducts(deps, since)],
      ['collections', () => importWooCategories(deps)],
      ['customers', () => importWooCustomers(deps, since)],
      ['orders', () => importWooOrders(deps, since)],
      ['pages', () => importWooPages(deps)],
      ['blogs', () => importWooPosts(deps)],
      ['redirects', () => importWooRedirects(deps)],
      ['discounts', () => importWooCoupons(deps, since)],
      ['shipping', () => importWooShipping(deps)],
    ];
    try {
      for (const [step, fn] of steps) {
        if (await this.superseded(storeId, jobId)) return;
        if (resuming && m.steps?.[step]?.status === 'done') continue;
        if (resuming && m.steps?.[step]?.status === 'running') await deps.progress(step, { note: 'Picked up again after a restart.' });
        if (catchUp && !(ordersOnly ? AUTO_SYNC_STEPS : CATCH_UP_STEPS).includes(step)) { await deps.progress(step, { status: 'skipped', note: 'Not part of a catch-up.' }); continue; }
        if (!src[step]) { await deps.progress(step, { status: 'skipped', note: NO_SOURCE_NOTE[step] }); continue; }
        await deps.progress(step, { status: 'running', ...(src[step] === 'upload' ? { note: 'From the uploaded file.' } : {}) });
        try {
          this.log.warn(`WordPress move ${storeId}: ${step} started`);
          await fn();
          await deps.progress(step, { status: 'done' });
          this.log.warn(`WordPress move ${storeId}: ${step} done`);
        } catch (e: any) {
          if (e instanceof MoveReplacedError || e instanceof MoveInterruptedError) throw e;
          this.log.warn(`woo move ${storeId} ${step}: ${e?.message}`);
          await deps.progress(step, { status: 'failed', note: String(e?.message ?? e).slice(0, 300) });
          if (e instanceof WooConnectError) throw e; // the connection itself stopped working: nothing else will run
        }
      }
      // A full run on a store with physical products and no shipping zone makes the default one: without it nobody can order.
      if (!catchUp) await this.makeDefaultZone(storeId, String(store.sellerId), m);
      // Still on the shop's own name: remember where that name points now, for when the domain moves (see sourceIps).
      if (client && !movedSiteIsLive(store, m.siteUrl) && m.sourceIpFrom !== 'manual') {
        const ips = await resolveSourceIps(m.siteUrl);
        if (ips.length) await this.migrations.updateOne(moveKey(m, storeId), { $set: { sourceIps: ips, sourceIpAt: new Date(), sourceIpFrom: 'dns' } });
      }
      await this.migrations.updateOne(this.currentRun(m, storeId, jobId), { $set: { status: 'done', finishedAt: new Date(), ...(client ? { syncedFrom: runStarted } : {}) } });
    } catch (e: any) {
      if (e instanceof MoveReplacedError) { this.log.warn(`WordPress move job ${jobId} stopped for store ${storeId}: a newer start replaced it`); return; }
      if (e instanceof MoveInterruptedError) throw e; // the move stays 'running': the next server resumes it
      await this.migrations.updateOne(this.currentRun(m, storeId, jobId), { $set: { status: 'failed', finishedAt: new Date(), error: String(e?.message ?? e).slice(0, 300) } });
    } finally {
      beat.stop();
    }
  }

  private clientFor(m: any, store?: any, connectIp?: string | null) {
    // After the switch-over the shop's name reaches Solvexo, not the old server: connect to the saved server address.
    const pin = connectIp !== undefined ? connectIp : (store && movedSiteIsLive(store, m.siteUrl) ? (m.sourceIps?.[0] ?? null) : null);
    return new WooClient(m.siteUrl, { consumerKey: decryptCredential(m.keyEnc, 'INTEGRATIONS'), consumerSecret: decryptCredential(m.secretEnc, 'INTEGRATIONS') }, {
      connectIp: pin,
      authMode: m.authMode ?? undefined,
      routeMode: m.routeMode ?? undefined,
      onModes: (x) => { void this.migrations.updateOne(moveKey(m, String(m.storeId)), { $set: x }).catch(() => undefined); },
    });
  }

  /** Records of one step from the API (100 a page, in id order). */
  private async *apiRecords(client: WooClient, step: WooStep, since: Date | null): AsyncGenerator<any> {
    const changed: Record<string, string> = since ? { modified_after: wooDate(since), dates_are_gmt: 'true' } : {};
    const sorted = { orderby: 'id', order: 'asc' };
    const wp = async function* (route: string, params: Record<string, string | number>, type: 'page' | 'post') {
      try {
        // WordPress' own routes do not take WooCommerce keys (sending them can count as failed logins), so only published ones.
        for await (const x of client.list(route, params, { auth: false })) yield wpEntryFromRest(x, type);
      } catch (e) {
        if (e instanceof WooAccessError) throw new Error(`Your site does not share its ${type}s over the REST API. Upload the WordPress export file (Tools → Export) instead.`);
        throw e;
      }
    };
    switch (step) {
      case 'products':
        for await (const p of client.list('wc/v3/products', { status: 'any', ...sorted, ...changed })) {
          if (p?.type === 'variable') {
            p._variations = [];
            for await (const v of client.list(`wc/v3/products/${Number(p.id)}/variations`, {})) p._variations.push(v);
          }
          yield p;
        }
        return;
      case 'collections': {
        const links = new Map<string, string | null>();
        try { for await (const t of client.list('wp/v2/product_cat', { _fields: 'id,link' }, { auth: false })) links.set(String(t.id), wooPath(t.link)); } catch { /* the default address pattern is used */ }
        const raw: any[] = [];
        for await (const c of client.list('wc/v3/products/categories', { orderby: 'id', order: 'asc' })) raw.push(c);
        const byId = new Map(raw.map((c) => [String(c.id), c]));
        const base = new URL(client.siteUrl).pathname.replace(/\/+$/, '');
        for (const c of raw) {
          const chain: string[] = [];
          for (let x: any = c, d = 0; x && d < 20; x = Number(x.parent) > 0 ? byId.get(String(x.parent)) : null, d++) chain.unshift(String(x.slug ?? ''));
          const cat: WooCategory = {
            key: String(c.id), name: decodeEntities(String(c.name ?? '')) || 'Category', slug: String(c.slug ?? ''),
            parentKey: Number(c.parent) > 0 ? String(c.parent) : null, description: String(c.description ?? ''),
            imageUrl: c.image?.src ?? null,
            path: links.get(String(c.id)) ?? (client.routeMode === 'pretty' && chain.every(Boolean) ? `${base}/product-category/${chain.join('/')}` : null),
          };
          yield cat;
        }
        return;
      }
      case 'customers': yield* client.list('wc/v3/customers', { role: 'all', ...sorted, ...changed }); return;
      case 'orders': yield* client.list('wc/v3/orders', { status: 'any', ...sorted, ...changed }); return;
      case 'discounts': yield* client.list('wc/v3/coupons', { ...sorted, ...changed }); return;
      case 'shipping': {
        const stateNames = new Map<string, Record<string, string>>();
        const statesOf = async (cc: string) => {
          if (!stateNames.has(cc)) {
            const names: Record<string, string> = {};
            try { for (const s of (await client.get<any>(`wc/v3/data/countries/${encodeURIComponent(cc)}`)).data?.states ?? []) names[`${cc}:${s.code}`] = decodeEntities(String(s.name ?? s.code)); } catch { /* the state code is used */ }
            stateNames.set(cc, names);
          }
          return stateNames.get(cc)!;
        };
        for await (const zone of client.list('wc/v3/shipping/zones', {})) {
          if (!Number(zone?.id)) continue; // zone 0 is "everywhere else": it names no country
          const [locations, methods] = await Promise.all([
            client.get<any[]>(`wc/v3/shipping/zones/${Number(zone.id)}/locations`).then((r) => (Array.isArray(r.data) ? r.data : [])),
            client.get<any[]>(`wc/v3/shipping/zones/${Number(zone.id)}/methods`).then((r) => (Array.isArray(r.data) ? r.data : [])),
          ]);
          const states: Record<string, string> = {};
          for (const l of locations) if (l?.type === 'state') Object.assign(states, await statesOf(String(l.code).split(':')[0]));
          yield { zone, locations, methods, states };
        }
        return;
      }
      case 'pages': yield* wp('wp/v2/pages', { status: 'publish', ...sorted }, 'page'); return;
      case 'blogs': yield* wp('wp/v2/posts', { status: 'publish', _embed: 1, ...sorted }, 'post'); return;
      default: return;
    }
  }

  /** Records of one step from the uploaded file, in file order. */
  private async *uploadedRecords(storeId: string, kind: string): AsyncGenerator<any> {
    // Pages and posts carry the WordPress id: one that an earlier upload of the same file left behind is not read twice.
    const seen = new Set<string>();
    const dedupe = kind === 'page' || kind === 'post';
    const sid = new Types.ObjectId(storeId);
    let cursor: { seq: number; id: Types.ObjectId } | null = null;
    for (;;) {
      const filter: Record<string, unknown> = { storeId: sid, kind };
      if (cursor) filter.$or = [{ seq: { $gt: cursor.seq } }, { seq: cursor.seq, _id: { $gt: cursor.id } }];
      const rows: any[] = await this.uploadRecords.find(filter).sort({ seq: 1, _id: 1 }).limit(200).lean();
      if (!rows.length) return;
      for (const r of rows) {
        if (dedupe && r.data?.id != null) { const k = String(r.data.id); if (seen.has(k)) continue; seen.add(k); }
        yield r.data;
      }
      const last = rows[rows.length - 1];
      cursor = { seq: last.seq, id: last._id };
    }
  }

  /** The importer's hands: the same writers the Shopify move uses (the dashboard's services, as the store's seller). */
  depsFor(storeId: string, sellerId: string, storeCurrency: string, client: WooClient | null, m: any): WooImporterDeps {
    const links = this.links;
    const migrations = this.migrations;
    const src = sourcesFor(m);
    const progress = stepProgressWriter(migrations, moveKey(m, storeId));
    const units: WooUnits = src.products === 'upload'
      ? { weight: m.uploads?.products_csv?.units?.weight ?? 'kg', dimension: m.uploads?.products_csv?.units?.dimension ?? 'cm' }
      : { weight: m.siteInfo?.weightUnit ?? 'kg', dimension: m.siteInfo?.dimensionUnit ?? 'cm' };
    const uploaded = (kind: string) => this.uploadedRecords(storeId, kind);
    const fromApi = (c: WooClient, step: WooStep, since: Date | null) => this.apiRecords(c, step, since);
    async function* fetch(step: WooStep, since: Date | null) {
      if (step === 'redirects') return;
      if (src[step] === 'upload') { yield* uploaded(UPLOAD_KIND_OF[step]!); return; }
      if (src[step] === 'api' && client) yield* fromApi(client, step, since);
    }
    const writers = buildStoreMoveWriters({
      repos: this.db.repositories, svc: (type) => this.svc(type), storeId, sellerId,
      label: 'WooCommerce move', imageFolder: `uploads/images/${storeId}/woocommerce`, guestEmailPrefix: 'woo-guest-',
      onOrderSaved: async (doc, orderId) => {
        await links.updateOne({ storeId, kind: 'order', wooId: doc.importedFrom.id }, { $set: { localId: new Types.ObjectId(orderId), handle: doc.importedFrom.name } }, { upsert: true });
      },
      // WooCommerce order ids repeat across sites: never write over an order of another store that has the same number.
      mayOverwriteOrder: (existing) => (existing?.sellerOrders ?? []).some((so: any) => String(so?.storeId) === storeId),
    });
    return {
      storeId, sellerId, storeCurrency, units, blogTitle: 'Blog',
      storeCountry: async () => { const st: any = await this.db.repositories.storeModel.findById(storeId).select('country').lean(); return st?.country ?? null; },
      fetch,
      links: {
        get: async (kind: WooLinkKind, wooId: string) => {
          const l: any = await links.findOne({ storeId, kind, wooId }).select('localId').lean();
          return l ? String(l.localId) : null;
        },
        set: async (kind: WooLinkKind, wooId: string, localId: string, extra: { handle?: string | null; categoryKeys?: string[] } = {}) => {
          const set: Record<string, unknown> = { localId: new Types.ObjectId(localId) };
          if (extra.handle !== undefined) set.handle = extra.handle;
          if (extra.categoryKeys !== undefined) set.categoryKeys = extra.categoryKeys;
          await links.updateOne({ storeId, kind, wooId }, { $set: set }, { upsert: true });
        },
        all: async (kind: WooLinkKind) => {
          const rows: any[] = await links.find({ storeId, kind }).select('wooId localId').lean();
          return new Map(rows.map((x) => [x.wooId, String(x.localId)]));
        },
        productCategories: async () => {
          const rows: any[] = await links.find({ storeId, kind: 'product', 'categoryKeys.0': { $exists: true } }).select('localId categoryKeys').lean();
          return rows.map((x) => ({ localId: String(x.localId), categoryKeys: x.categoryKeys ?? [] }));
        },
      },
      ...writers,
      progress,
      problem: problemWriter(migrations, moveKey(m, storeId)),
      saveTotals: async (t) => { await migrations.updateOne(moveKey(m, storeId), { $set: { wooTotals: t } }); },
      redirects: () => this.createRedirects(storeId),
    };
  }

  /** Makes the default shipping zone for a store that sells physical products and has none (see store-move-default-zone.ts). */
  private async makeDefaultZone(storeId: string, sellerId: string, m: any) {
    try {
      const made = await ensureDefaultShippingZone(buildDefaultZoneDeps({ repos: this.db.repositories, svc: (t) => this.svc(t), storeId, sellerId, source: 'woocommerce' }));
      if (made) {
        await this.migrations.updateOne(moveKey(m, storeId), { $set: { defaultZone: { zoneId: made.zoneId, price: made.price, freeAbove: made.freeAbove, basis: made.basis, createdAt: new Date() } } });
        this.log.warn(`WordPress move ${storeId}: no shipping zone came over, made a default one (Rs ${made.price}: ${made.basis})`);
      }
      return made;
    } catch (e: unknown) {
      this.log.warn(`WordPress move ${storeId}: default shipping zone not made: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /** The go-live list's "make a shipping zone for me" button. Only for a store with physical products and no zone. */
  async createDefaultZone(storeId: string, actor: MoveActor) {
    const store = await this.storeFor(storeId, actor);
    const m: any = await this.moveDoc(storeId);
    if (!m) throw new BadRequestException('This store has no move to work from.');
    const made = await this.makeDefaultZone(storeId, String(store.sellerId), m);
    if (!made) throw new BadRequestException('A shipping zone is not needed: the store already has one, or has nothing that ships.');
    return this.get(storeId, actor);
  }

  /**
   * The old shop's server address, typed in by the seller or an admin (for a shop that was connected before the address
   * was saved automatically, or whose address changed). It is saved only once the shop answers there with the saved keys.
   */
  async setSourceAddress(storeId: string, actor: MoveActor, body: { ip?: string }) {
    const store = await this.storeFor(storeId, actor);
    await this.assertNotRunning(storeId, 'A move is running. Wait for it to finish first.');
    const m: any = await this.moveDoc(storeId);
    if (!m?.keyEnc) throw new BadRequestException('Connect with WooCommerce REST API keys first.');
    const ip = String(body?.ip ?? '').trim();
    if (!isIP(ip)) throw new BadRequestException('Enter the server address as numbers, for example 203.0.113.10.');
    if (isPrivateIp(ip)) throw new BadRequestException('That address is not a public server address.');
    // The modes saved on the move may have been learned while the shop's name already reached Solvexo (an HTML page
    // answered, so the client settled on the ?rest_route= form, which this host answers with 401). Test from the normal
    // ones again and save what works at this address.
    const client = this.clientFor(m, store, ip);
    client.routeMode = 'pretty';
    client.authMode = 'header';
    try {
      await client.describe();
    } catch (e: any) {
      throw new BadRequestException(e instanceof WooConnectError ? `Your shop did not answer at that address: ${e.message}` : 'Your shop did not answer at that address.');
    }
    await this.migrations.updateOne(moveKey(m, storeId), { $set: { sourceIps: [ip], sourceIpAt: new Date(), sourceIpFrom: 'manual', routeMode: client.routeMode, authMode: client.authMode } });
    return this.get(storeId, actor);
  }

  /** Old WordPress links → 301 redirects to the new pages, through the store's normal redirects. The seller's own redirects are left alone. */
  async createRedirects(storeId: string) {
    const rows: any[] = await this.links.find({ storeId, kind: { $in: ['product', 'collection', 'page', 'blogPost'] }, handle: { $ne: null } }).select('kind handle localId').lean();
    return writeMoveRedirects(this.db.repositories, storeId, rows, wooRedirectPairs);
  }

  /** Check report: WooCommerce's own counts next to what came over, and the sales WooCommerce sent next to what was saved. */
  async report(storeId: string, actor: MoveActor) {
    const store = await this.storeFor(storeId, actor);
    const m: any = await this.moveDoc(storeId);
    if (!m) throw new BadRequestException('Connect with WooCommerce REST API keys or upload an export file first.');
    let live: Record<string, number | null> | null = null;
    if (m.keyEnc) { try { live = (await this.clientFor(m, store).describe()).counts; } catch { live = m.siteInfo?.counts ?? null; } }
    const up = (k: UploadKind, c: string) => m.uploads?.[k]?.counts?.[c] ?? null;
    const source = (k: 'products' | 'pages' | 'posts') => (live?.[k] != null ? live[k] : k === 'products' ? up('products_csv', 'products') : up('wordpress_xml', k));
    const count = (kind: string) => this.links.countDocuments({ storeId, kind });
    const r: any = this.db.repositories;
    const handles: any[] = await this.links.find({ storeId, kind: { $in: ['product', 'collection', 'page', 'blogPost'] }, handle: { $ne: null } }).select('handle').lean();
    const keys = [...new Set(handles.map((h) => redirectKey(h.handle)))];
    const [products, customers, collections, pages, posts, coupons, redirects] = await Promise.all([
      ...['product', 'customer', 'collection', 'page', 'blogPost', 'coupon'].map(count),
      keys.length ? r.seoRedirectModel.countDocuments({ storeId, isDelete: false, sourceKey: { $in: keys } }) : Promise.resolve(0),
    ]);
    const orderAgg: any[] = await r.orderModel.aggregate([
      { $match: { 'sellerOrders.storeId': storeId, 'importedFrom.source': 'woocommerce' } },
      { $group: { _id: '$currency', orders: { $sum: 1 }, sales: { $sum: '$totalAmount' } } },
    ]);
    const imported = { orders: orderAgg.reduce((t, x) => t + x.orders, 0), sales: Object.fromEntries(orderAgg.map((x) => [x._id ?? 'USD', Math.round(x.sales * 100) / 100])) };
    const src = sourcesFor(m);
    return {
      rows: [
        { id: 'products', label: 'Products', woocommerce: source('products'), solvexo: products },
        { id: 'customers', label: 'Customers', woocommerce: live?.customers ?? null, solvexo: customers },
        { id: 'orders', label: 'Orders', woocommerce: m.wooTotals?.orders ?? live?.orders ?? null, solvexo: imported.orders },
        { id: 'collections', label: 'Categories', woocommerce: m.keyEnc ? null : up('products_csv', 'categories'), solvexo: collections },
        { id: 'pages', label: 'Pages', woocommerce: source('pages'), solvexo: pages },
        { id: 'blogs', label: 'Blog posts', woocommerce: source('posts'), solvexo: posts },
        { id: 'discounts', label: 'Coupons', woocommerce: live?.coupons ?? null, solvexo: coupons },
        { id: 'redirects', label: 'Old links redirected', woocommerce: null, solvexo: redirects },
      ],
      sales: { woocommerce: m.wooTotals?.sales ?? null, solvexo: imported.sales },
      problems: (m.problems ?? []).length,
      /** Steps with nothing to bring them from (no API keys): the screen explains each with uploadCannotBring. */
      notAvailable: (Object.keys(src) as WooStep[]).filter((s) => !src[s]),
      uploadCannotBring: UPLOAD_CANNOT_BRING,
    };
  }

  // ── Invites: "set your password" emails to imported customers ──────────────

  async invitePreview(storeId: string, actor: MoveActor) {
    await this.storeFor(storeId, actor);
    return moveInvitePreview(this.links, this.db.repositories, storeId);
  }

  async startInvites(storeId: string, actor: MoveActor) {
    await this.storeFor(storeId, actor);
    const m: any = await this.moveDoc(storeId);
    if (!m) throw new BadRequestException('Connect with WooCommerce REST API keys first.');
    if (moveIsActive(m)) throw new BadRequestException('Wait for the move to finish first.');
    if (['queued', 'sending'].includes(m.invites?.status)) throw new BadRequestException('The invites are already being sent.');
    const total = (await moveInviteTargets(this.links, this.db.repositories, storeId)).length;
    if (!total) throw new BadRequestException('Every imported customer has already been invited or has a password.');
    if (!this.queue) throw new BadRequestException('Background jobs are not available right now. Try again shortly.');
    await this.migrations.updateOne({ storeId }, { $set: { invites: { status: 'queued', total, sent: 0, failed: 0, startedAt: new Date(), finishedAt: null, error: null } } });
    await this.queue.add(WOO_INVITES_JOB, { storeId }, { jobId: `woo-invites-${storeId}-${Date.now()}` });
    return this.get(storeId, actor);
  }

  /** The worker: one email at a time; each customer is marked invited as soon as their email is accepted. */
  async runInvites(storeId: string, opts: { gapMs?: number } = {}) {
    await runMoveInvites({ migrations: this.migrations, links: this.links, repos: this.db.repositories, storeId, gapMs: opts.gapMs ?? INVITE_GAP_MS, email: this.svc(EmailService) });
  }

  /** For Sales Ops: every store's WooCommerce move, newest first, with what the onboarding team needs to follow up. */
  async listAll() {
    const rows: any[] = await this.migrations.find({}).sort({ updatedAt: -1 }).limit(500).lean();
    const stores: any[] = await this.db.repositories.storeModel.find({ _id: { $in: rows.map((x) => x.storeId) } }).select('name slug').lean();
    const storeOf = new Map(stores.map((s) => [String(s._id), s]));
    return rows.map((x) => ({
      storeId: String(x.storeId),
      storeName: storeOf.get(String(x.storeId))?.name ?? null,
      siteUrl: x.siteUrl ?? null,
      siteName: x.siteInfo?.name ?? null,
      via: { api: !!x.keyEnc, uploads: Object.keys(x.uploads ?? {}) },
      ...moveListCommon(x),
    }));
  }
}
