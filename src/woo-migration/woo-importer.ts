/* eslint-disable prettier/prettier */
/**
 * The WooCommerce move itself: one step per kind of record, in dependency order (collections need products, orders
 * need products and customers). Every record is linked to its WooCommerce id, so running it again (over the API or
 * from an uploaded file) updates what is there instead of making copies, and a catch-up only fetches what changed.
 *
 * All writes go through `WooImporterDeps`, which the service fills with the same writers the Shopify move uses (the
 * dashboard's own services); tests fill it with fakes.
 */
import { StoreMoveWriters } from '../common/store-move/store-move-writers';
import { StepPatch, errText, stepCounter } from '../common/store-move/store-move.util';
import { categoryNameKey, WooCategory } from './woo-files';
import { SKIPPED_ORDER_STATUSES, WooUnits, WpEntry, isWooSystemPage, mapWooCoupon, mapWooCustomer, mapWooOrder, mapWooProduct, mapWooShipping, tallyWooOrder, wpBlocks } from './woo-mappers';
import { WooStep } from './woo-migration.schemas';
import { importShippingZones } from '../common/store-move/store-move-shipping';

export type WooLinkKind = 'product' | 'variant' | 'collection' | 'customer' | 'order' | 'page' | 'blogPost' | 'coupon';

export interface WooImporterDeps extends StoreMoveWriters {
  storeId: string;
  sellerId: string;
  storeCurrency: string;
  /** The store's own country, where a zone that applied everywhere in WooCommerce is made. */
  storeCountry?: () => Promise<string | null>;
  /** The units the source's weights and sizes are in. */
  units: WooUnits;
  /** The blog posts go into (WordPress has one blog). */
  blogTitle: string;
  /** Records of one kind (REST shape), from the API or an uploaded file; optionally only those changed since a date. */
  fetch(step: WooStep, since: Date | null): AsyncIterable<any>;
  links: {
    get(kind: WooLinkKind, wooId: string): Promise<string | null>;
    set(kind: WooLinkKind, wooId: string, localId: string, extra?: { handle?: string | null; categoryKeys?: string[] }): Promise<void>;
    all(kind: WooLinkKind): Promise<Map<string, string>>;
    /** Every linked product with the category keys it is in. */
    productCategories(): Promise<{ localId: string; categoryKeys: string[] }[]>;
  };
  progress(step: WooStep, patch: StepPatch): Promise<void>;
  problem(step: WooStep, ref: string, message: string): Promise<void>;
  /** What WooCommerce sent in this run's orders step (for the check report). */
  saveTotals?(t: { orders: number; sales: Record<string, number> }): Promise<void>;
  /** Old WordPress links → redirects to the new pages. */
  redirects?(): Promise<{ created: number; kept: number; problems: { ref: string; message: string }[] }>;
}

const counter = (deps: WooImporterDeps, step: WooStep) => stepCounter(deps.progress, step);

export async function importWooProducts(deps: WooImporterDeps, since: Date | null) {
  const step: WooStep = 'products';
  const n = counter(deps, step);
  const skuOwner = await deps.products.skusInUse();
  const rehosted = new Map<string, string | null>();
  // Images are copied to our storage; one that cannot be copied is kept only when it is already https.
  const host = async (url: string | null) => {
    if (!url) return null;
    if (!rehosted.has(url)) rehosted.set(url, await deps.rehostImage(url).catch(() => (/^https:\/\//i.test(url) ? url : null)));
    return rehosted.get(url)!;
  };
  for await (const raw of deps.fetch(step, since)) {
    const ref = String(raw?.name ?? raw?.sku ?? raw?.id);
    try {
      const existingId = await deps.links.get('product', String(raw.id));
      const taken = new Set([...skuOwner.entries()].filter(([, pid]) => pid !== existingId).map(([sku]) => sku));
      const m = mapWooProduct(raw, taken, { currency: deps.storeCurrency, units: deps.units });
      for (const p of m.problems) await deps.problem(step, ref, p);
      if (m.skip) { await deps.problem(step, ref, m.skip); await n.tick('skipped'); continue; }
      const images = (await Promise.all(m.imageUrls.map(host))).filter(Boolean) as string[];
      for (const v of m.variants) {
        const img = await host(v.imageUrl);
        // A simple product's hidden default variant keeps no photos; a real variant's photo is also a product photo.
        if (!v.input.options?.length) { v.input.images = []; continue; }
        v.input.images = img ? [img] : images.slice(0, 1);
        if (img && !images.includes(img)) images.push(img);
      }
      const category = await deps.categories.resolve(m.categoryNames);
      if (!existingId) {
        const res = await deps.products.create({ ...m.product, ...category, images, variants: m.variants.map((v) => v.input) });
        await deps.links.set('product', m.wooId, res.productId, { handle: m.path, categoryKeys: m.categoryKeys });
        for (let i = 0; i < m.variants.length; i++) if (res.variantIds[i]) await deps.links.set('variant', m.variants[i].wooId, res.variantIds[i]);
        for (const v of m.variants) if (v.input.sku) skuOwner.set(v.input.sku.toLowerCase(), res.productId);
        if (m.seo) await deps.products.setSeo(res.productId, m.seo).catch((e) => deps.problem(step, ref, `SEO title not saved: ${errText(e)}`));
        await n.tick('created');
        continue;
      }
      // Already brought over: refresh its details and variants (stock is left alone: it is counted here now).
      await deps.products.edit(existingId, { ...m.product, ...category, images });
      await deps.links.set('product', m.wooId, existingId, { handle: m.path, categoryKeys: m.categoryKeys });
      const local = await deps.products.variantsOf(existingId);
      const key = (opts: { name: string; value: string }[]) => opts.map((o) => `${o.name.toLowerCase()}=${o.value.toLowerCase()}`).sort().join('|');
      for (const v of m.variants) {
        const linked = await deps.links.get('variant', v.wooId);
        const target = (linked && local.find((l) => l.id === linked)) || local.find((l) => key(l.options) === key(v.input.options));
        const { stock: _stock, isDefault: _d, unlimitedStock: _u, ...patch } = v.input;
        if (target) {
          await deps.products.updateVariant(existingId, target.id, patch);
          if (!linked) await deps.links.set('variant', v.wooId, target.id);
        } else {
          const vid = await deps.products.addVariant(existingId, { ...v.input, isDefault: undefined });
          await deps.links.set('variant', v.wooId, vid);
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

/** Product categories → collections, each filled with the products in it. */
export async function importWooCategories(deps: WooImporterDeps) {
  const step: WooStep = 'collections';
  const n = counter(deps, step);
  const cats: WooCategory[] = [];
  for await (const c of deps.fetch(step, null)) cats.push(c);
  const byKey = new Map(cats.map((c) => [c.key, c]));
  const namePath = (c: WooCategory) => {
    const parts: string[] = [];
    for (let x: WooCategory | undefined = c, d = 0; x && d < 20; x = x.parentKey ? byKey.get(x.parentKey) : undefined, d++) parts.unshift(x.name);
    return parts.join(' > ');
  };
  const nameCount = new Map<string, number>();
  for (const c of cats) nameCount.set(c.name.toLowerCase(), (nameCount.get(c.name.toLowerCase()) ?? 0) + 1);
  const members = new Map<string, string[]>();
  for (const p of await deps.links.productCategories()) for (const k of p.categoryKeys) (members.get(k) ?? members.set(k, []).get(k)!).push(p.localId);
  for (const c of cats) {
    const ref = c.name;
    try {
      if (c.slug === 'uncategorized' || c.name.toLowerCase() === 'uncategorized') { await n.tick('skipped'); continue; }
      const nameKey = categoryNameKey(namePath(c));
      const productIds = [...new Set([...(members.get(c.key) ?? []), ...(c.key !== nameKey ? members.get(nameKey) ?? [] : [])])];
      let existing = await deps.links.get('collection', c.key);
      if (!existing && c.key !== nameKey) {
        // Brought over earlier from the product CSV (known by name only): keep that collection, now linked by id too.
        existing = await deps.links.get('collection', nameKey);
        if (existing) await deps.links.set('collection', c.key, existing, { handle: c.path });
      }
      if (existing) { await deps.collections.setProducts(existing, productIds); await n.tick('updated'); continue; }
      const parent = c.parentKey ? byKey.get(c.parentKey) : undefined;
      const name = (nameCount.get(c.name.toLowerCase())! > 1 && parent ? `${parent.name} / ${c.name}` : c.name).slice(0, 120);
      const image = c.imageUrl ? await deps.rehostImage(c.imageUrl).catch(() => undefined) : undefined;
      const description = wpBlocks(c.description ?? '').map((b) => b.text).join('\n\n').slice(0, 2000);
      const id = await deps.collections.create({ name, ...(description ? { description } : {}), ...(image ? { image } : {}), productIds });
      await deps.links.set('collection', c.key, id, { handle: c.path });
      await n.tick('created');
    } catch (e) {
      await deps.problem(step, ref, errText(e));
      await n.tick('failed');
    }
  }
  await n.flush();
}

export async function importWooCustomers(deps: WooImporterDeps, since: Date | null) {
  const step: WooStep = 'customers';
  const n = counter(deps, step);
  for await (const raw of deps.fetch(step, since)) {
    const c = mapWooCustomer(raw);
    const ref = c.email ?? c.phone ?? c.name;
    try {
      if (!c.email && !c.phone) { await deps.problem(step, ref, 'Has no email or phone; skipped.'); await n.tick('failed'); continue; }
      const had = await deps.links.get('customer', c.wooId);
      if (!c.email) {
        await deps.customers.upsertPhoneOnly({ name: c.name, phone: c.phone!, notes: '', address: c.address });
        await n.tick(had ? 'updated' : 'created');
        continue;
      }
      const userId = await deps.customers.upsertWithEmail({ name: c.name, email: c.email, ...(c.phone ? { phone: c.phone } : {}), marketingConsent: false });
      await deps.customers.setDetails(userId, { tags: [], notes: '', smsConsent: false, address: c.address });
      if (!had) await deps.links.set('customer', c.wooId, userId);
      await n.tick(had ? 'updated' : 'created');
    } catch (e) {
      await deps.problem(step, ref, errText(e));
      await n.tick('failed');
    }
  }
  await n.flush();
}

/** Shipping zones: one WooCommerce zone (with its locations, methods and state names) per record from the API. */
export async function importWooShipping(deps: WooImporterDeps) {
  async function* items() {
    for await (const raw of deps.fetch('shipping', null)) yield mapWooShipping(raw);
  }
  await importShippingZones({ step: 'shipping' as WooStep, shipping: deps.shipping, progress: deps.progress, problem: deps.problem, items: items(), storeCountry: deps.storeCountry });
}

export async function importWooOrders(deps: WooImporterDeps, since: Date | null) {
  const step: WooStep = 'orders';
  const n = counter(deps, step);
  const products = await deps.links.all('product');
  const variants = await deps.links.all('variant');
  const customers = await deps.links.all('customer');
  let otherCurrency = 0, custom = 0;
  const totals = { orders: 0, sales: {} as Record<string, number> };
  for await (const raw of deps.fetch(step, since)) {
    tallyWooOrder(totals, raw ?? {});
    const ref = `#${raw?.number ?? raw?.id}`;
    try {
      if (SKIPPED_ORDER_STATUSES.includes(String(raw.status))) { await n.tick('skipped'); continue; }
      const linked = Number(raw.customer_id) > 0 ? customers.get(String(raw.customer_id)) : undefined;
      const b = raw.billing ?? {};
      const email = String(b.email ?? '').trim().toLowerCase() || null;
      const name = [b.first_name, b.last_name].map((x: any) => String(x ?? '').trim()).filter(Boolean).join(' ') || email || 'Guest';
      // A guest checkout (or a customer not brought over): the buyer by e-mail, created or matched like the Shopify move does.
      const userId = linked ?? (await deps.customers.guestFor(email, name, String(b.phone ?? '').trim() || null));
      const doc = mapWooOrder(raw, {
        storeId: deps.storeId, sellerId: deps.sellerId, userId,
        productOf: (id) => products.get(id) ?? null,
        variantOf: (id) => variants.get(id) ?? null,
      });
      if (doc.currency && doc.currency !== deps.storeCurrency) otherCurrency++;
      if (!['pending', 'on-hold', 'processing', 'completed', 'cancelled', 'refunded', 'failed'].includes(String(raw.status))) custom++;
      await n.tick(await deps.orders.upsert(doc));
    } catch (e) {
      await deps.problem(step, ref, errText(e));
      await n.tick('failed');
    }
  }
  if (!since) await deps.saveTotals?.(totals); // a catch-up sees only some orders: keep the full run's totals
  const notes: string[] = [];
  if (otherCurrency) notes.push(`${otherCurrency} order(s) are in a different currency from this store's (${deps.storeCurrency}); they keep their own currency.`);
  if (custom) notes.push(`${custom} order(s) had a status added by a plugin; they came over as processing (paid) or pending (not paid).`);
  if (notes.length) await deps.progress(step, { note: notes.join(' ') });
  await n.flush();
}

export async function importWooPages(deps: WooImporterDeps) {
  const step: WooStep = 'pages';
  const n = counter(deps, step);
  for await (const e of deps.fetch(step, null) as AsyncIterable<WpEntry>) {
    const ref = e.title || e.slug || e.id;
    try {
      if (isWooSystemPage(e)) { await n.tick('skipped'); continue; } // Cart, Checkout, My account, Shop: the store here has its own
      const blocks = wpBlocks(e.html);
      const title = (e.title || 'Page').slice(0, 120);
      const existing = await deps.links.get('page', e.id);
      if (existing) { await deps.pages.update(existing, { title, blocks }); await n.tick('updated'); continue; }
      const id = await deps.pages.create({ title, handle: e.slug, blocks, publish: e.status === 'publish' });
      await deps.links.set('page', e.id, id, { handle: e.path });
      await n.tick('created');
    } catch (err) {
      await deps.problem(step, ref, errText(err));
      await n.tick('failed');
    }
  }
  await n.flush();
}

export async function importWooPosts(deps: WooImporterDeps) {
  const step: WooStep = 'blogs';
  const n = counter(deps, step);
  for await (const e of deps.fetch(step, null) as AsyncIterable<WpEntry>) {
    const ref = e.title || e.slug || e.id;
    try {
      if (await deps.links.get('blogPost', e.id)) { await n.tick('skipped'); continue; }
      const cover = e.coverUrl ? await deps.rehostImage(e.coverUrl).catch(() => null) : null;
      const excerpt = wpBlocks(e.excerptHtml).map((b) => b.text).join(' ').slice(0, 300);
      const tags = [...new Set([...e.categories, ...e.tags].map((t) => t.slice(0, 60)))].slice(0, 20);
      const id = await deps.blog.create({
        title: (e.title || 'Post').slice(0, 200), handle: e.slug, excerpt, coverImage: cover, authorName: e.author,
        tags, blocks: wpBlocks(e.html), publish: e.status === 'publish', blogTitle: deps.blogTitle,
      });
      await deps.links.set('blogPost', e.id, id, { handle: e.path });
      await n.tick('created');
    } catch (err) {
      await deps.problem(step, ref, errText(err));
      await n.tick('failed');
    }
  }
  await n.flush();
}

export async function importWooCoupons(deps: WooImporterDeps, since: Date | null) {
  const step: WooStep = 'discounts';
  const n = counter(deps, step);
  for await (const raw of deps.fetch(step, since)) {
    const m = mapWooCoupon(raw, deps.storeCurrency);
    const ref = m.code || String(raw?.id);
    try {
      if (!m.coupon) {
        if (!m.silent) await deps.problem(step, ref, `Not brought over: ${m.skip}.`);
        await n.tick('skipped');
        continue;
      }
      if ((await deps.links.get('coupon', String(raw.id))) || (await deps.coupons.exists(m.coupon.code))) { await n.tick('skipped'); continue; }
      const id = await deps.coupons.create(m.coupon);
      await deps.links.set('coupon', String(raw.id), id);
      if (m.notes.length) await deps.problem(step, ref, `Brought over without its ${m.notes.join(', ')}.`);
      await n.tick('created');
    } catch (e) {
      await deps.problem(step, ref, errText(e));
      await n.tick('failed');
    }
  }
  await n.flush();
}

/** Old WordPress links keep working: each redirects to its new page. */
export async function importWooRedirects(deps: WooImporterDeps) {
  const step: WooStep = 'redirects';
  if (!deps.redirects) return;
  const r = await deps.redirects();
  for (const p of r.problems) await deps.problem(step, p.ref, p.message);
  await deps.progress(step, { seen: r.created + r.kept + r.problems.length, created: r.created, updated: r.kept, failed: r.problems.length });
}
