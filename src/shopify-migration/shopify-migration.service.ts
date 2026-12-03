/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ModuleRef } from '@nestjs/core';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Model, Types } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { decryptCredential, encryptCredential } from '../common/credential-encryption.util';
import { slugify } from '../common/slug.util';
import { QUEUE_NAMES, SHOPIFY_INVITES_JOB, SHOPIFY_MIGRATION_JOB } from '../queues/queue.constants';
import { ProductsService } from '../products/products.service';
import { ProductVariantsService } from '../product-variants/product-variants.service';
import { CollectionsService } from '../collections/collections.service';
import { StoreService } from '../store/store.service';
import { StorePagesService } from '../store-pages/store-pages.service';
import { StoreBlogService } from '../store-blog/store-blog.service';
import { MarketingService } from '../marketing/marketing.service';
import { SeoContentService } from '../seo/services/seo-content.service';
import { UploadService } from '../upload/upload.service';
import { EmailService } from '../otp/services/email.service';
import { LinkedKind, inviteEmail, redirectPairs } from './shopify-switchover';
import { redirectKey } from '../seo/services/seo-redirects.service';
import { ShopifyAuth, ShopifyBusyError, ShopifyClient, ShopifyConnectError, ShopifyToken, normalizeShopDomain, runBulkQuery, scopeReport } from './shopify-client';
import { blogsBulkQuery, collectionsBulkQuery, customersBulkQuery, discountsBulkQuery, giftCardsBulkQuery, ordersBulkQuery, pagesBulkQuery, productsBulkQuery } from './shopify-queries';
import { ImporterDeps, LinkKind, importBlogs, importCollections, importCustomers, importDiscounts, importOrders, importPages, importProducts, importRedirects, listGiftCards } from './shopify-importer';
import { MIGRATION_STEPS, MigrationStep, ShopifyIdLink, ShopifyIdLinkDocument, ShopifyMigration, ShopifyMigrationDocument } from './shopify-migration.schemas';

export type MigrationActor = { kind: 'seller'; sellerId: string; name?: string } | { kind: 'admin'; adminId: string; name?: string };

/** Which access each step needs (any one of the listed scopes; a write scope includes its read). */
const STEP_SCOPES: Record<MigrationStep, string[]> = {
  products: ['read_products'], collections: ['read_products'], customers: ['read_customers'], orders: ['read_orders'],
  pages: ['read_online_store_pages', 'read_content'], blogs: ['read_content'], redirects: ['read_products'], discounts: ['read_discounts'], giftCards: ['read_gift_cards'],
};
const MAX_PROBLEMS = 500;
const MAX_BLOG_BLOCKS = 60;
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
    const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId, isDelete: false }).select('sellerId status name baseCurrency').lean();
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
    return this.view(await this.migrations.findOne({ storeId }).lean(), store);
  }

  /** Checks the Shopify connection works, then saves it (secret encrypted). Replaces any earlier connection. */
  async connect(storeId: string, actor: MigrationActor, body: { shopDomain?: string; clientId?: string; secret?: string }) {
    const store = await this.storeFor(storeId, actor);
    const running = await this.migrations.exists({ storeId, status: { $in: ['queued', 'running'] } });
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
    const doc = await this.migrations.findOneAndUpdate(
      { storeId },
      {
        $set: {
          shopDomain: shop, authKind: auth.kind, clientId: auth.kind === 'client' ? clientId : null,
          secretEnc: encryptCredential(secret, 'INTEGRATIONS'),
          tokenEnc: t ? encryptCredential(t.accessToken, 'INTEGRATIONS') : null,
          tokenExpiresAt: t?.expiresAt ?? null,
          scopes: info.scopes,
          shopInfo: { name: info.shop?.name, currencyCode: info.shop?.currencyCode, primaryDomain: info.shop?.primaryDomain?.host, plan: info.shop?.plan?.displayName, counts: info.counts },
          status: 'connected', error: null,
        },
        $setOnInsert: { storeId: new Types.ObjectId(storeId), steps: {}, problems: [], giftCardsToReissue: [] },
      },
      { upsert: true, new: true },
    ).lean();
    return this.view(doc, store);
  }

  async disconnect(storeId: string, actor: MigrationActor) {
    await this.storeFor(storeId, actor);
    const running = await this.migrations.exists({ storeId, status: { $in: ['queued', 'running'] } });
    if (running) throw new BadRequestException('A move is running. Wait for it to finish first.');
    // The id links stay: connecting again and running updates the records already brought over.
    await this.migrations.deleteOne({ storeId });
    return { connected: false };
  }

  /** Starts the move (all of it, or with `catchUp` only what changed in Shopify since the last full run). */
  async start(storeId: string, actor: MigrationActor, opts: { catchUp?: boolean } = {}) {
    const store = await this.storeFor(storeId, actor);
    if (store.status !== 'active') throw new BadRequestException('The store must be active to bring products in.');
    const m: any = await this.migrations.findOne({ storeId }).lean();
    if (!m) throw new BadRequestException('Connect the Shopify store first.');
    if (['queued', 'running'].includes(m.status)) throw new BadRequestException('A move is already running.');
    if (opts.catchUp && !m.syncedFrom) throw new BadRequestException('Run the full move once before a catch-up.');
    if (!this.queue) throw new BadRequestException('Background jobs are not available right now. Try again shortly.');
    const startedBy = actor.kind === 'seller' ? { kind: 'seller' as const, id: actor.sellerId, name: actor.name } : { kind: 'admin' as const, id: actor.adminId, name: actor.name };
    const steps: Record<string, any> = {};
    for (const s of MIGRATION_STEPS) steps[s] = { status: 'pending', seen: 0, created: 0, updated: 0, failed: 0, note: null };
    await this.migrations.updateOne({ _id: m._id }, { $set: { status: 'queued', steps, problems: [], giftCardsToReissue: [], error: null, startedBy, startedAt: new Date(), finishedAt: null, catchUp: !!opts.catchUp } });
    await this.queue.add(SHOPIFY_MIGRATION_JOB, { storeId, catchUp: !!opts.catchUp }, { jobId: `shopify-${storeId}-${Date.now()}` });
    return this.get(storeId, actor);
  }

  // ── The run (called by the worker) ──────────────────────────────────────────

  async run(storeId: string, catchUp: boolean) {
    const m: any = await this.migrations.findOne({ storeId }).lean();
    if (!m) return;
    const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId, isDelete: false }).select('sellerId baseCurrency status').lean();
    if (!store) { await this.migrations.updateOne({ storeId }, { $set: { status: 'failed', error: 'The store no longer exists.' } }); return; }
    // Still 'running' when the job starts again = the last worker stopped mid-move (a deploy or crash). Pick it up where it
    // stopped: finished steps are skipped (everything is linked to its Shopify id, so the step that was cut off just re-runs
    // safely), problems found so far stay, and the catch-up point stays the original start.
    const resuming = m.status === 'running';
    const runStarted = resuming && m.startedAt ? new Date(m.startedAt) : new Date();
    await this.migrations.updateOne({ storeId }, { $set: { status: 'running' } });
    const since = catchUp ? (m.syncedFrom ? new Date(m.syncedFrom) : null) : null;
    const client = this.clientFor(m);
    const deps = this.depsFor(storeId, String(store.sellerId), store.baseCurrency || m.shopInfo?.currencyCode || 'USD', client, m.scopes ?? []);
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
    ];
    try {
      for (const [step, fn] of steps) {
        if (resuming && m.steps?.[step]?.status === 'done') continue;
        if (resuming && m.steps?.[step]?.status === 'running') await deps.progress(step, { note: 'Picked up again after a restart.' });
        if (catchUp && !['products', 'customers', 'orders', 'redirects'].includes(step)) { await deps.progress(step, { status: 'skipped', note: 'Not part of a catch-up.' }); continue; }
        if (!STEP_SCOPES[step].some((s) => report.has(s))) { await deps.progress(step, { status: 'skipped', note: `The Shopify app has no ${STEP_SCOPES[step].join(' or ')} access.` }); continue; }
        await deps.progress(step, { status: 'running' });
        try {
          await fn();
          await deps.progress(step, { status: 'done' });
        } catch (e: any) {
          this.log.warn(`shopify move ${storeId} ${step}: ${e?.message}`);
          await deps.progress(step, { status: 'failed', note: String(e?.message ?? e).slice(0, 300) });
          if (e instanceof ShopifyConnectError) throw e; // the connection itself stopped working: nothing else will run
        }
      }
      await this.migrations.updateOne({ storeId }, { $set: { status: 'done', finishedAt: new Date(), syncedFrom: runStarted } });
    } catch (e: any) {
      await this.migrations.updateOne({ storeId }, { $set: { status: 'failed', finishedAt: new Date(), error: String(e?.message ?? e).slice(0, 300) } });
    }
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
  depsFor(storeId: string, sellerId: string, storeCurrency: string, client: ShopifyClient, _scopes: string[]): ImporterDeps {
    const r: any = this.db.repositories;
    const migrations = this.migrations;
    const links = this.links;
    const queryFor: Record<Exclude<MigrationStep, 'redirects'>, (since: Date | null) => string> = {
      products: productsBulkQuery, collections: collectionsBulkQuery, customers: customersBulkQuery, orders: ordersBulkQuery,
      pages: pagesBulkQuery, blogs: blogsBulkQuery, discounts: discountsBulkQuery, giftCards: giftCardsBulkQuery,
    };
    const progress = async (step: MigrationStep, patch: Record<string, unknown>) => {
      const set: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(patch)) set[`steps.${step}.${k}`] = v;
      await migrations.updateOne({ storeId }, { $set: set });
    };
    async function* fetch(step: MigrationStep, since: Date | null) {
      if (step === 'redirects') return; // built from what is already here, nothing to fetch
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
    const products = () => this.svc(ProductsService);
    const variants = () => this.svc(ProductVariantsService);
    const storeService = () => this.svc(StoreService);
    const guests = new Map<string, string>();
    const blogIds = new Map<string, string>();
    const actor = { id: sellerId, name: 'Shopify move', role: 'seller' };
    const freeSlug = async (model: any, base: string, extra: Record<string, unknown> = {}) => {
      const root = slugify(base).slice(0, 80) || 'imported';
      for (let n = 1; ; n++) {
        const slug = n === 1 ? root : `${root}-${n}`;
        if (!(await model.exists({ storeId, slug, isDelete: false, ...extra }))) return slug;
      }
    };
    const blogBlocks = (blocks: { type: string; text: string }[]) => {
      // Posts hold paragraphs (at most 60): headings become their own paragraph; long posts are folded together.
      let paras = blocks.map((b) => b.text);
      while (paras.length > MAX_BLOG_BLOCKS) {
        const next: string[] = [];
        for (let i = 0; i < paras.length; i += 2) next.push(paras.slice(i, i + 2).join('\n\n'));
        paras = next;
      }
      return paras.map((text) => ({ type: 'paragraph', settings: { text } }));
    };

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
      rehostImage: async (url: string) => (await this.svc(UploadService).uploadFromUrl(url, { folder: `uploads/images/${storeId}/shopify`, maxDimension: 2048 })).url,
      products: {
        skusInUse: async () => {
          const ids = (await r.productModel.find({ storeId, isDelete: false }).select('_id').lean()).map((p: any) => p._id);
          const vs: any[] = ids.length ? await r.productVariantModel.find({ productId: { $in: ids }, isDelete: false, sku: { $nin: [null, ''] } }).select('sku productId').lean() : [];
          return new Map(vs.map((v) => [String(v.sku).toLowerCase(), String(v.productId)]));
        },
        create: async (body: any) => {
          const res: any = await products().addPhysicalProduct(sellerId, { storeId, ...body });
          const created = res?.data?.variants ?? [];
          return { productId: String(res.data.product._id), variantIds: created.map((v: any) => String(v._id)) };
        },
        edit: async (productId: string, patch: any) => { await products().editProduct(sellerId, { productId, ...patch }); },
        variantsOf: async (productId: string) => (await r.productVariantModel.find({ productId, isDelete: false }).select('_id options').lean()).map((v: any) => ({ id: String(v._id), options: v.options ?? [] })),
        addVariant: async (productId: string, input: any) => {
          const res: any = await variants().addVariant(sellerId, productId, input);
          return String((res?.data?.variant ?? res?.data ?? res)._id);
        },
        updateVariant: async (productId: string, variantId: string, patch: any) => { await variants().updateVariant(sellerId, productId, variantId, patch); },
        setSeo: async (productId: string, seo: any) => { await this.svc(SeoContentService).updateProductSeo(storeId, productId, seo, actor); },
      },
      collections: {
        create: async (dto) => {
          const res: any = await this.svc(CollectionsService).create(storeId, sellerId, { ...dto, type: 'manual', status: 'active' } as any);
          return String(res.data._id);
        },
        setProducts: async (id, productIds) => { await this.svc(CollectionsService).updateProducts(storeId, sellerId, id, { productIds } as any); },
      },
      customers: {
        upsertWithEmail: async (c) => {
          const res: any = await storeService().createStoreCustomer(sellerId, storeId, c);
          return String(res.data._id);
        },
        setDetails: async (userId, d) => {
          const set: Record<string, unknown> = {};
          if (d.tags.length) set.tags = d.tags;
          if (d.notes) set.notes = d.notes;
          if (d.smsConsent) Object.assign(set, { smsMarketingOptIn: true, smsMarketingConsentAt: new Date() });
          if (Object.keys(set).length) await r.storeCustomerMetaModel.updateOne({ storeId, userId }, { $set: set });
          if (d.address && !(await r.addressModel.exists({ userId, isDelete: false }))) {
            await r.addressModel.create({ userId, label: 'Home', ...d.address, addressLine2: d.address.addressLine2 ?? undefined, country: d.address.country ?? undefined, isDefault: true });
          }
        },
        upsertPhoneOnly: async (c) => {
          const line = c.address ? [c.address.addressLine1, c.address.city, c.address.zipCode].join(', ') : null;
          await r.posCustomerModel.updateOne(
            { storeId, phone: c.phone, isDelete: false },
            { $set: { name: c.name, notes: c.notes || undefined, ...(line ? { address: line.slice(0, 300) } : {}) }, $setOnInsert: { storeId, phone: c.phone, email: null, userId: null, createdBy: sellerId, source: 'import' } },
            { upsert: true },
          );
        },
        guestFor: async (email, name, phone) => {
          const key = email ?? `${name}|${phone ?? ''}`;
          if (guests.has(key)) return guests.get(key)!;
          let id: string;
          if (email && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
            const res: any = await storeService().createStoreCustomer(sellerId, storeId, { name, email, ...(phone ? { phone } : {}) });
            id = String(res.data._id);
          } else {
            // No email at all: an order owner that can never sign in or be mailed (".invalid" is never delivered to).
            const u = await r.userModel.create({ name: name.slice(0, 200), email: `shopify-guest-${new Types.ObjectId()}@guest.invalid`, phone: phone || undefined, storeId, role: 'user', isGuest: true, isVerified: false, status: 'active' });
            id = String(u._id);
          }
          guests.set(key, id);
          return id;
        },
      },
      orders: {
        upsert: async (doc: any) => {
          // Validated like any order, then written without the order hooks: history must not wake fulfilment,
          // digital delivery or webhooks, and keeps Shopify's own dates.
          const probe = new r.orderModel(doc);
          const err = probe.validateSync();
          if (err) throw new Error(Object.values(err.errors).map((x: any) => x.message).join('; ').slice(0, 300));
          const plain: any = probe.toObject({ depopulate: true });
          const { _id, createdAt, ...rest } = plain;
          const res = await r.orderModel.collection.updateOne(
            { orderNumber: doc.orderNumber },
            { $set: { ...rest, isDelete: false }, $setOnInsert: { _id, createdAt } },
            { upsert: true },
          );
          const created = !!res.upsertedCount;
          const orderId = created ? String(res.upsertedId) : String((await r.orderModel.collection.findOne({ orderNumber: doc.orderNumber }, { projection: { _id: 1 } }))?._id);
          await links.updateOne({ storeId, kind: 'order', shopifyId: doc.importedFrom.id }, { $set: { localId: new Types.ObjectId(orderId), handle: doc.importedFrom.name } }, { upsert: true });
          return created ? 'created' : 'updated';
        },
      },
      pages: {
        create: async (p) => {
          const pagesSvc = this.svc(StorePagesService);
          const slug = await freeSlug(r.storePageModel, p.handle || p.title);
          const created: any = await pagesSvc.createPage(storeId, sellerId, { title: p.title, slug } as any);
          const pageId = String(created.data._id);
          try {
            await pagesSvc.updateSections(storeId, sellerId, pageId, { sections: [this.richText(p.title, p.blocks)] } as any);
            if (p.publish) await pagesSvc.publish(storeId, sellerId, pageId);
          } catch (e) {
            await r.storePageModel.updateOne({ _id: pageId, storeId }, { $set: { isDelete: true } }).catch(() => undefined);
            throw e;
          }
          return pageId;
        },
        update: async (pageId, p) => {
          await this.svc(StorePagesService).updateSections(storeId, sellerId, pageId, { sections: [this.richText(p.title, p.blocks)] } as any);
        },
      },
      blog: {
        create: async (a) => {
          const blogSvc = this.svc(StoreBlogService);
          let blogId = blogIds.get(a.blogTitle);
          if (!blogId) {
            const existing: any = await r.blogModel.findOne({ storeId, title: a.blogTitle, isDelete: false }).select('_id').lean();
            blogId = existing ? String(existing._id) : String((await blogSvc.createBlog(storeId, sellerId, { title: a.blogTitle.slice(0, 120) } as any) as any).data._id);
            blogIds.set(a.blogTitle, blogId);
          }
          const slug = await freeSlug(r.blogPostModel, a.handle || a.title);
          const created: any = await blogSvc.createPost(storeId, sellerId, {
            title: a.title.slice(0, 120), slug, blogId,
            ...(a.excerpt ? { excerpt: a.excerpt.slice(0, 240) } : {}),
            ...(a.coverImage ? { coverImage: a.coverImage } : {}),
            ...(a.authorName ? { authorName: a.authorName.slice(0, 120) } : {}),
          } as any);
          const postId = String(created.data._id);
          const content = blogBlocks(a.blocks);
          if (content.length) await blogSvc.updateContent(storeId, sellerId, postId, { content } as any);
          if (a.tags.length) await blogSvc.updatePost(storeId, sellerId, postId, { tags: a.tags } as any).catch(() => undefined);
          if (a.publish) await blogSvc.publish(storeId, sellerId, postId);
          return postId;
        },
      },
      coupons: {
        exists: async (code) => !!(await r.couponModel.exists({ storeId, code: code.toUpperCase() })),
        create: async (c) => {
          const res: any = await this.svc(MarketingService).createCoupon(sellerId, storeId, c as any);
          return String((res?.data ?? res)._id);
        },
      },
      progress,
      problem: async (step, ref, message) => {
        await migrations.updateOne({ storeId }, { $push: { problems: { $each: [{ step, ref: String(ref).slice(0, 200), message: String(message).slice(0, 300) }], $slice: -MAX_PROBLEMS } } });
      },
      giftCard: async (g) => { await migrations.updateOne({ storeId }, { $push: { giftCardsToReissue: { $each: [g], $slice: -2000 } } }); },
      saveTotals: async (t) => { await migrations.updateOne({ storeId }, { $set: { shopifyTotals: t } }); },
      redirects: () => this.createRedirects(storeId),
    };
  }

  /**
   * Old Shopify links → 301 redirects to the new pages, through the store's normal redirects (Online Store → Redirects).
   * A redirect the seller already has for that old path is left alone.
   */
  async createRedirects(storeId: string) {
    const r: any = this.db.repositories;
    const rows: any[] = await this.links.find({ storeId, kind: { $in: ['product', 'collection', 'page', 'blogPost'] }, handle: { $ne: null } }).select('kind handle localId').lean();
    const idsOf = (kind: string) => rows.filter((x) => x.kind === kind).map((x) => x.localId);
    const [products, collections, pages, posts] = await Promise.all([
      r.productModel.find({ _id: { $in: idsOf('product') }, isDelete: false }).select('slug').lean(),
      r.collectionModel.find({ _id: { $in: idsOf('collection') }, isDelete: { $ne: true } }).select('slug').lean(),
      r.storePageModel.find({ _id: { $in: idsOf('page') }, isDelete: false }).select('slug').lean(),
      r.blogPostModel.find({ _id: { $in: idsOf('blogPost') }, isDelete: false }).select('slug blogId').lean(),
    ]);
    const blogs: any[] = await r.blogModel.find({ _id: { $in: posts.map((p: any) => p.blogId).filter(Boolean) } }).select('slug').lean();
    const slugOf = new Map<string, string>([...products, ...collections, ...pages, ...posts].map((d: any) => [String(d._id), d.slug]));
    const blogOf = new Map<string, string | null>(posts.map((p: any) => [String(p._id), blogs.find((b: any) => String(b._id) === String(p.blogId))?.slug ?? null]));
    const pairs = redirectPairs(rows.map((x) => ({ kind: x.kind as LinkedKind, handle: x.handle, slug: slugOf.get(String(x.localId)) ?? null, blogSlug: blogOf.get(String(x.localId)) ?? null })));
    let created = 0, kept = 0;
    const problems: { ref: string; message: string }[] = [];
    for (const p of pairs) {
      const sourceKey = redirectKey(p.source);
      try {
        const res = await r.seoRedirectModel.updateOne(
          { storeId, isDelete: false, $or: [{ sourceKey }, { source: p.source }] },
          { $setOnInsert: { storeId, source: p.source, sourceKey, destination: p.destination, statusCode: 301, isActive: true, isDelete: false } },
          { upsert: true },
        );
        if (res.upsertedCount) created++; else kept++;
      } catch (e: any) {
        problems.push({ ref: p.source, message: `Redirect not added: ${String(e?.message ?? e).slice(0, 200)}` });
      }
    }
    return { created, kept, problems };
  }

  /** Check report: Shopify's own counts next to what came over, and the sales Shopify sent next to what was saved. */
  async report(storeId: string, actor: MigrationActor) {
    await this.storeFor(storeId, actor);
    const m: any = await this.migrations.findOne({ storeId }).lean();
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
  private async inviteTargets(storeId: string) {
    const links: any[] = await this.links.find({ storeId, kind: 'customer', invitedAt: null }).select('localId').lean();
    if (!links.length) return [];
    const users: any[] = await this.db.repositories.userModel
      .find({ _id: { $in: links.map((l) => l.localId) }, storeId, isDelete: { $ne: true }, isGuest: { $ne: true }, $or: [{ password: null }, { password: { $exists: false } }] })
      .select('name email').lean();
    return users.filter((u) => u.email && !/\.invalid$/i.test(u.email));
  }

  private async storeOrigin(storeId: string) {
    const store: any = await this.db.repositories.storeModel.findOne({ _id: storeId }).select('name slug primaryDomain customDomain customDomainStatus').lean();
    const host = store?.primaryDomain || (store?.customDomain && store?.customDomainStatus === 'verified' ? store.customDomain : null);
    return { name: store?.name ?? 'Our store', origin: host ? `https://${String(host).replace(/^https?:\/\//, '')}` : `https://${store?.slug}.solvexo.store` };
  }

  async invitePreview(storeId: string, actor: MigrationActor) {
    await this.storeFor(storeId, actor);
    const targets = await this.inviteTargets(storeId);
    const { name, origin } = await this.storeOrigin(storeId);
    const sample = inviteEmail({ storeName: name, origin, name: targets[0]?.name ?? 'Ayesha Khan', email: targets[0]?.email ?? 'customer@example.com' });
    return { count: targets.length, subject: sample.subject, html: sample.html, link: sample.link };
  }

  async startInvites(storeId: string, actor: MigrationActor) {
    await this.storeFor(storeId, actor);
    const m: any = await this.migrations.findOne({ storeId }).lean();
    if (!m) throw new BadRequestException('Connect the Shopify store first.');
    if (['queued', 'running'].includes(m.status)) throw new BadRequestException('Wait for the move to finish first.');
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
    const gap = opts.gapMs ?? INVITE_GAP_MS;
    await this.migrations.updateOne({ storeId }, { $set: { 'invites.status': 'sending' } });
    const email = this.svc(EmailService);
    const { name, origin } = await this.storeOrigin(storeId);
    let sent = 0, failed = 0;
    try {
      for (const u of await this.inviteTargets(storeId)) {
        const msg = inviteEmail({ storeName: name, origin, name: u.name ?? null, email: u.email });
        // A store's customer mail: through the store's own email server when it has one, else the platform sender.
        const ok = await email.sendMail(u.email, msg.subject, msg.html, null, undefined, undefined, name, storeId);
        if (ok) { sent++; await this.links.updateOne({ storeId, kind: 'customer', localId: u._id }, { $set: { invitedAt: new Date() } }); }
        else failed++;
        await this.migrations.updateOne({ storeId }, { $set: { 'invites.sent': sent, 'invites.failed': failed } });
        if (gap) await new Promise((res) => setTimeout(res, gap));
      }
      await this.migrations.updateOne({ storeId }, { $set: { 'invites.status': 'done', 'invites.finishedAt': new Date() } });
    } catch (e: any) {
      await this.migrations.updateOne({ storeId }, { $set: { 'invites.status': 'failed', 'invites.finishedAt': new Date(), 'invites.error': String(e?.message ?? e).slice(0, 300) } });
    }
  }

  /** A page body as one rich-text section (headings and paragraphs), the same shape the policy pages use. */
  private richText(title: string, blocks: { type: 'heading' | 'paragraph'; text: string }[]) {
    return {
      type: 'rich_text',
      settings: { heading: title.slice(0, 120), alignment: 'left' },
      blocks: blocks.slice(0, 50).map((b) => ({ type: b.type, settings: b.type === 'heading' ? { text: b.text, level: 'h2' } : { text: b.text } })),
    };
  }

  /** For Sales Ops: every store's move, newest first, with what the onboarding team needs to follow up. */
  async listAll() {
    const rows: any[] = await this.migrations.find({}).sort({ updatedAt: -1 }).limit(500).lean();
    const stores: any[] = await this.db.repositories.storeModel.find({ _id: { $in: rows.map((x) => x.storeId) } }).select('name slug').lean();
    const storeOf = new Map(stores.map((s) => [String(s._id), s]));
    const STALE_MS = 20 * 60_000;
    return rows.map((x) => {
      const steps = x.steps ?? {};
      const sum = (k: string): number => (Object.values(steps) as any[]).reduce((t: number, st: any) => t + (Number(st?.[k]) || 0), 0);
      const running = ['queued', 'running'].includes(x.status);
      return {
        storeId: String(x.storeId),
        storeName: storeOf.get(String(x.storeId))?.name ?? null,
        shopDomain: x.shopDomain,
        shopName: x.shopInfo?.name ?? null,
        status: x.status,
        // Running but nothing written for a while: worth a look (Shopify slow, or the worker stopped).
        stuck: running && x.updatedAt && Date.now() - new Date(x.updatedAt).getTime() > STALE_MS,
        startedAt: x.startedAt, finishedAt: x.finishedAt, updatedAt: x.updatedAt,
        startedBy: x.startedBy ? { kind: x.startedBy.kind, name: x.startedBy.name ?? null } : null,
        brought: sum('created') + sum('updated'),
        notBrought: sum('failed'),
        problems: (x.problems ?? []).length,
        giftCardsToReissue: (x.giftCardsToReissue ?? []).length,
        invites: x.invites ? { status: x.invites.status, sent: x.invites.sent, total: x.invites.total } : null,
        caughtUpAt: x.syncedFrom ?? null,
        error: x.error ?? null,
      };
    });
  }

}
