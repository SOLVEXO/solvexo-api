/* eslint-disable prettier/prettier */
/**
 * The store move itself: one step per kind of record, in dependency order (collections need products, orders need
 * products and customers). Every record is linked to its Shopify id, so running it again updates what is there
 * instead of making copies, and a later catch-up run only fetches what changed.
 *
 * All writes go through `ImporterDeps`, which the service fills with the same code paths the dashboard uses (plan
 * limits, SKU and slug rules, ownership); tests fill it with fakes.
 */
import { gidTail } from './shopify-client';
import { MigrationStep } from './shopify-migration.schemas';
import { CouponInput, MappedAddress, htmlToTextBlocks, mapCustomer, mapDiscount, mapOrder, mapProduct, mapShopifyShipping } from './shopify-mappers';
import { tallyOrder } from './shopify-switchover';
import { errText, stepCounter } from '../common/store-move/store-move.util';
import type { ShippingWriter } from '../common/store-move/store-move-shipping';
import { importShippingZones } from '../common/store-move/store-move-shipping';

export type LinkKind = 'product' | 'variant' | 'collection' | 'customer' | 'order' | 'page' | 'blogPost' | 'coupon';

export interface ImporterDeps {
  /** Records of one kind from Shopify (a bulk export), optionally only those changed since a date. */
  fetch(step: MigrationStep, since: Date | null): AsyncIterable<any>;
  links: {
    get(kind: LinkKind, shopifyId: string): Promise<string | null>;
    set(kind: LinkKind, shopifyId: string, localId: string, handle?: string | null): Promise<void>;
    all(kind: LinkKind): Promise<Map<string, string>>;
  };
  rehostImage(url: string): Promise<string>;
  products: {
    skusInUse(): Promise<Map<string, string>>; // sku (lower case) → local product id
    create(body: any): Promise<{ productId: string; variantIds: string[] }>;
    edit(productId: string, patch: any): Promise<void>;
    variantsOf(productId: string): Promise<{ id: string; options: { name: string; value: string }[] }[]>;
    addVariant(productId: string, input: any): Promise<string>;
    updateVariant(productId: string, variantId: string, patch: any): Promise<void>;
    setSeo(productId: string, seo: { metaTitle?: string; metaDescription?: string }): Promise<void>;
  };
  categories: {
    /** The store category (and subcategory) for a product, by its Shopify product type (see StoreMoveWriters). */
    resolve(names: string[]): Promise<{ categoryId: string; subCategoryId: string | null }>;
  };
  collections: {
    create(dto: { name: string; description?: string; image?: string; productIds: string[] }): Promise<string>;
    setProducts(collectionId: string, productIds: string[]): Promise<void>;
  };
  customers: {
    /** Creates the customer or links the store's existing one with this email; returns the user id. */
    upsertWithEmail(c: { name: string; email: string; phone?: string; marketingConsent: boolean }): Promise<string>;
    setDetails(userId: string, d: { tags: string[]; notes: string; smsConsent: boolean; address: MappedAddress | null }): Promise<void>;
    /** A customer known only by phone (Shopify allows it): kept as a shop customer. */
    upsertPhoneOnly(c: { name: string; phone: string; notes: string; address: MappedAddress | null }): Promise<void>;
    /** The owner of an order with no customer account (a guest): a guest user, by email when there is one. */
    guestFor(email: string | null, name: string, phone: string | null): Promise<string>;
  };
  orders: {
    upsert(doc: any): Promise<'created' | 'updated'>;
  };
  pages: {
    create(p: { title: string; handle: string; blocks: { type: 'heading' | 'paragraph'; text: string }[]; publish: boolean }): Promise<string>;
    update(pageId: string, p: { title: string; blocks: { type: 'heading' | 'paragraph'; text: string }[] }): Promise<void>;
  };
  blog: {
    create(a: { title: string; handle: string; excerpt: string; coverImage: string | null; authorName: string | null; tags: string[]; blocks: { type: 'heading' | 'paragraph'; text: string }[]; publish: boolean; blogTitle: string }): Promise<string>;
  };
  coupons: {
    exists(code: string): Promise<boolean>;
    create(c: CouponInput): Promise<string>;
  };
  shipping: ShippingWriter;
  storeCurrency: string;
  storeId: string;
  sellerId: string;
  /** Progress and problems, saved as they happen so the screen can show them. */
  progress(step: MigrationStep, patch: Partial<{ status: string; seen: number; created: number; updated: number; failed: number; note: string | null }>): Promise<void>;
  problem(step: MigrationStep, ref: string, message: string): Promise<void>;
  giftCard(g: { lastCharacters: string; balance: number; currency: string; customerEmail: string | null; expiresOn: string | null }): Promise<void>;
  /** What Shopify sent in this run's orders step (for the check report). */
  saveTotals?(t: { orders: number; sales: Record<string, number> }): Promise<void>;
  /** Old Shopify links → redirects to the new pages. Returns how many were added / already there. */
  redirects?(): Promise<{ created: number; kept: number; problems: { ref: string; message: string }[] }>;
}

/** Counts for one step, saved every 25 records. */
const counter = (deps: ImporterDeps, step: MigrationStep) => stepCounter(deps.progress, step);

export async function importProducts(deps: ImporterDeps, since: Date | null) {
  const step: MigrationStep = 'products';
  const n = counter(deps, step);
  const skuOwner = await deps.products.skusInUse();
  const rehosted = new Map<string, string>();
  const host = async (url: string | null) => {
    if (!url) return null;
    if (!rehosted.has(url)) rehosted.set(url, await deps.rehostImage(url).catch(() => url));
    return rehosted.get(url)!;
  };
  for await (const raw of deps.fetch(step, since)) {
    const ref = String(raw?.title ?? raw?.handle ?? raw?.id);
    try {
      const existingId = await deps.links.get('product', gidTail(raw.id));
      // A SKU this very product already holds is not a clash.
      const taken = new Set([...skuOwner.entries()].filter(([, pid]) => pid !== existingId).map(([sku]) => sku));
      const m = mapProduct(raw, taken);
      for (const p of m.problems) await deps.problem(step, ref, p);
      if (!m.variants.length) { await deps.problem(step, ref, 'Has no variants; skipped.'); await n.tick('failed'); continue; }
      const images = (await Promise.all(m.imageUrls.map(host))).filter(Boolean) as string[];
      for (const v of m.variants) {
        const img = await host(v.imageUrl);
        v.input.images = img ? [img] : images.slice(0, 1);
      }
      const category = await deps.categories.resolve(m.categoryNames);
      if (!existingId) {
        const res = await deps.products.create({ ...m.product, ...category, images, variants: m.variants.map((v) => v.input) });
        await deps.links.set('product', m.shopifyId, res.productId, m.handle);
        for (let i = 0; i < m.variants.length; i++) if (res.variantIds[i]) await deps.links.set('variant', m.variants[i].shopifyId, res.variantIds[i]);
        for (const v of m.variants) if (v.input.sku) skuOwner.set(v.input.sku.toLowerCase(), res.productId);
        if (m.seo) await deps.products.setSeo(res.productId, m.seo).catch((e) => deps.problem(step, ref, `SEO title not saved: ${errText(e)}`));
        await n.tick('created');
        continue;
      }
      // Already brought over: refresh its details and variants (stock is left alone: it is counted here now).
      await deps.products.edit(existingId, { ...m.product, ...category, images });
      const local = await deps.products.variantsOf(existingId);
      const key = (opts: { name: string; value: string }[]) => opts.map((o) => `${o.name.toLowerCase()}=${o.value.toLowerCase()}`).sort().join('|');
      for (const v of m.variants) {
        const linked = await deps.links.get('variant', v.shopifyId);
        const target = (linked && local.find((l) => l.id === linked)) || local.find((l) => key(l.options) === key(v.input.options));
        const { stock: _stock, isDefault: _d, unlimitedStock: _u, ...patch } = v.input;
        if (target) {
          await deps.products.updateVariant(existingId, target.id, patch);
          if (!linked) await deps.links.set('variant', v.shopifyId, target.id);
        } else {
          const vid = await deps.products.addVariant(existingId, { ...v.input, isDefault: undefined });
          await deps.links.set('variant', v.shopifyId, vid);
        }
        if (v.input.sku) skuOwner.set(v.input.sku.toLowerCase(), existingId);
      }
      if (m.seo) await deps.products.setSeo(existingId, m.seo).catch(() => undefined);
      await n.tick('updated');
    } catch (e) {
      await deps.problem(step, ref, errText(e));
      await n.tick('failed');
    }
  }
  await n.flush();
}

export async function importCollections(deps: ImporterDeps) {
  const step: MigrationStep = 'collections';
  const n = counter(deps, step);
  const products = await deps.links.all('product');
  for await (const raw of deps.fetch(step, null)) {
    const ref = String(raw?.title ?? raw?.id);
    try {
      const productIds = (raw.Products ?? []).map((p: any) => products.get(gidTail(p.id))).filter(Boolean) as string[];
      const existing = await deps.links.get('collection', gidTail(raw.id));
      if (existing) { await deps.collections.setProducts(existing, productIds); await n.tick('updated'); continue; }
      const image = raw.image?.url ? await deps.rehostImage(raw.image.url).catch(() => undefined) : undefined;
      const description = htmlToTextBlocks(raw.descriptionHtml ?? '').map((b) => b.text).join('\n\n').slice(0, 2000);
      const id = await deps.collections.create({ name: String(raw.title ?? 'Collection').slice(0, 120), ...(description ? { description } : {}), ...(image ? { image } : {}), productIds });
      await deps.links.set('collection', gidTail(raw.id), id, raw.handle ?? null);
      await n.tick('created');
    } catch (e) {
      await deps.problem(step, ref, errText(e));
      await n.tick('failed');
    }
  }
  await n.flush();
}

export async function importCustomers(deps: ImporterDeps, since: Date | null) {
  const step: MigrationStep = 'customers';
  const n = counter(deps, step);
  for await (const raw of deps.fetch(step, since)) {
    const c = mapCustomer(raw);
    const ref = c.email ?? c.phone ?? c.name;
    try {
      if (!c.email && !c.phone) { await deps.problem(step, ref, 'Has no email or phone; skipped.'); await n.tick('failed'); continue; }
      const had = await deps.links.get('customer', c.shopifyId);
      if (!c.email) {
        await deps.customers.upsertPhoneOnly({ name: c.name, phone: c.phone!, notes: c.note, address: c.address });
        await n.tick(had ? 'updated' : 'created');
        continue;
      }
      const userId = await deps.customers.upsertWithEmail({ name: c.name, email: c.email, ...(c.phone ? { phone: c.phone } : {}), marketingConsent: c.emailMarketing });
      await deps.customers.setDetails(userId, { tags: c.tags, notes: c.note, smsConsent: c.smsMarketing, address: c.address });
      if (!had) await deps.links.set('customer', c.shopifyId, userId);
      await n.tick(had ? 'updated' : 'created');
    } catch (e) {
      await deps.problem(step, ref, errText(e));
      await n.tick('failed');
    }
  }
  await n.flush();
}

export async function importOrders(deps: ImporterDeps, since: Date | null) {
  const step: MigrationStep = 'orders';
  const n = counter(deps, step);
  const products = await deps.links.all('product');
  const variants = await deps.links.all('variant');
  const customers = await deps.links.all('customer');
  let otherCurrency = 0;
  const totals = { orders: 0, sales: {} as Record<string, number> };
  for await (const raw of deps.fetch(step, since)) {
    tallyOrder(totals, raw ?? {});
    const ref = String(raw?.name ?? raw?.id);
    try {
      if (raw.test) { await n.tick('skipped'); continue; } // Shopify test orders are not sales
      const linkedCustomer = raw.customer?.id ? customers.get(gidTail(raw.customer.id)) : undefined;
      const name = [raw.shippingAddress?.firstName, raw.shippingAddress?.lastName].filter(Boolean).join(' ') || raw.email || 'Guest';
      const userId = linkedCustomer ?? (await deps.customers.guestFor(raw.email ? String(raw.email).toLowerCase() : null, name, raw.phone ?? null));
      const doc = mapOrder(raw, {
        storeId: deps.storeId, sellerId: deps.sellerId, userId,
        productOf: (id) => products.get(id) ?? null,
        variantOf: (id) => variants.get(id) ?? null,
      });
      if (doc.currency && doc.currency !== deps.storeCurrency) otherCurrency++;
      const outcome = await deps.orders.upsert(doc);
      await n.tick(outcome);
    } catch (e) {
      await deps.problem(step, ref, errText(e));
      await n.tick('failed');
    }
  }
  if (!since) await deps.saveTotals?.(totals); // a catch-up sees only some orders: keep the full run's totals
  if (otherCurrency) await deps.progress(step, { note: `${otherCurrency} order(s) are in a different currency from this store's (${deps.storeCurrency}); they keep their own currency.` });
  await n.flush();
}

export async function importPages(deps: ImporterDeps) {
  const step: MigrationStep = 'pages';
  const n = counter(deps, step);
  for await (const raw of deps.fetch(step, null)) {
    const ref = String(raw?.title ?? raw?.id);
    try {
      const blocks = htmlToTextBlocks(raw.body ?? '');
      const title = String(raw.title ?? 'Page').slice(0, 120);
      const existing = await deps.links.get('page', gidTail(raw.id));
      if (existing) { await deps.pages.update(existing, { title, blocks }); await n.tick('updated'); continue; }
      const id = await deps.pages.create({ title, handle: String(raw.handle ?? ''), blocks, publish: !!raw.isPublished });
      await deps.links.set('page', gidTail(raw.id), id, raw.handle ?? null);
      await n.tick('created');
    } catch (e) {
      await deps.problem(step, ref, errText(e));
      await n.tick('failed');
    }
  }
  await n.flush();
}

export async function importBlogs(deps: ImporterDeps) {
  const step: MigrationStep = 'blogs';
  const n = counter(deps, step);
  for await (const blog of deps.fetch(step, null)) {
    for (const a of blog.Articles ?? []) {
      const ref = String(a?.title ?? a?.id);
      try {
        if (await deps.links.get('blogPost', gidTail(a.id))) { await n.tick('skipped'); continue; }
        const cover = a.image?.url ? await deps.rehostImage(a.image.url).catch(() => null) : null;
        const excerpt = htmlToTextBlocks(a.summary ?? '').map((b) => b.text).join(' ').slice(0, 300);
        const id = await deps.blog.create({
          title: String(a.title ?? 'Post').slice(0, 200), handle: String(a.handle ?? ''), excerpt, coverImage: cover,
          authorName: a.author?.name ?? null, tags: (a.tags ?? []).slice(0, 20), blocks: htmlToTextBlocks(a.body ?? ''),
          publish: !!a.isPublished, blogTitle: String(blog.title ?? 'Blog'),
        });
        await deps.links.set('blogPost', gidTail(a.id), id, `${blog.handle}/${a.handle}`);
        await n.tick('created');
      } catch (e) {
        await deps.problem(step, ref, errText(e));
        await n.tick('failed');
      }
    }
  }
  await n.flush();
}

/** Shipping zones: the delivery profiles (read directly, a handful of records) mapped to flat-rate zones. */
export async function importShopifyShipping(deps: ImporterDeps) {
  async function* items() {
    for await (const profile of deps.fetch('shipping', null)) for (const z of mapShopifyShipping(profile, deps.storeCurrency)) yield z;
  }
  await importShippingZones({ step: 'shipping' as MigrationStep, shipping: deps.shipping, progress: deps.progress, problem: deps.problem, items: items() });
}

export async function importDiscounts(deps: ImporterDeps) {
  const step: MigrationStep = 'discounts';
  const n = counter(deps, step);
  for await (const raw of deps.fetch(step, null)) {
    const m = mapDiscount(raw);
    if (m.skip) {
      if (m.skip !== 'expired') await deps.problem(step, m.title, `Not brought over: ${m.skip}.`);
      await n.tick('skipped');
      continue;
    }
    for (const c of m.coupons) {
      try {
        if (await deps.coupons.exists(c.code)) { await n.tick('skipped'); continue; }
        const id = await deps.coupons.create(c);
        await deps.links.set('coupon', `${gidTail(raw.id)}:${c.code}`, id);
        await n.tick('created');
      } catch (e) {
        await deps.problem(step, c.code, errText(e));
        await n.tick('failed');
      }
    }
  }
  await n.flush();
}

/** Gift cards: Shopify never reveals a full code, so they are listed with their balance for the seller to reissue. */
export async function listGiftCards(deps: ImporterDeps) {
  const step: MigrationStep = 'giftCards';
  const n = counter(deps, step);
  for await (const g of deps.fetch(step, null)) {
    const balance = Number(g.balance?.amount ?? 0);
    if (!g.enabled || !(balance > 0) || (g.expiresOn && new Date(g.expiresOn) < new Date())) { await n.tick('skipped'); continue; }
    await deps.giftCard({ lastCharacters: String(g.lastCharacters ?? ''), balance, currency: String(g.balance?.currencyCode ?? deps.storeCurrency), customerEmail: g.customer?.defaultEmailAddress?.emailAddress ?? null, expiresOn: g.expiresOn ?? null });
    await n.tick('created');
  }
  await n.flush();
}

/** Old Shopify links (/products/…, /collections/…, /pages/…, /blogs/…) keep working: each redirects to its new page. */
export async function importRedirects(deps: ImporterDeps) {
  const step: MigrationStep = 'redirects';
  if (!deps.redirects) return;
  const r = await deps.redirects();
  for (const p of r.problems) await deps.problem(step, p.ref, p.message);
  await deps.progress(step, { seen: r.created + r.kept + r.problems.length, created: r.created, updated: r.kept, failed: r.problems.length });
}
