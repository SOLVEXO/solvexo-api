/* eslint-disable prettier/prettier */
/**
 * The hands of a store move (Shopify, WooCommerce): every write goes through the same services the dashboard uses, as
 * the store's seller (plan limits, SKU and slug rules, ownership). The services are looked up at run time (ModuleRef),
 * so a move module adds no import cycles. Each move fills in only what differs: its label, image folder, guest e-mail
 * prefix and where an order's id link is kept.
 */
import { Types } from 'mongoose';
import { slugify } from '../slug.util';
import { MoveCategory, matchStoreCategory, newCategoryNameFor } from './store-move.util';
import { ProductsService } from '../../products/products.service';
import { ProductVariantsService } from '../../product-variants/product-variants.service';
import { CollectionsService } from '../../collections/collections.service';
import { StoreService } from '../../store/store.service';
import { StorePagesService } from '../../store-pages/store-pages.service';
import { StoreBlogService } from '../../store-blog/store-blog.service';
import { MarketingService } from '../../marketing/marketing.service';
import { SeoContentService } from '../../seo/services/seo-content.service';
import { UploadService } from '../../upload/upload.service';
import { ShippingZonesService } from '../../shipping-zones/shipping-zones.service';
import { zoneKey } from '../../shipping-zones/shipping-zones-bulk-import';
import type { ShippingWriter } from './store-move-shipping';
import type { DefaultZoneDeps } from './store-move-default-zone';

export const MAX_BLOG_BLOCKS = 60;

export type TextBlock = { type: 'heading' | 'paragraph'; text: string };

export interface MovedAddress {
  recipientName: string; phoneNumber: string; addressLine1: string; addressLine2: string | null; city: string; state: string; zipCode: string; country: string | null;
}

export type MovedCoupon = {
  code: string; discountType: 'percentage' | 'fixed'; discountValue: number; minOrderAmount?: number; minQuantity?: number;
  usageLimit?: number; oncePerCustomer?: boolean; startsAt?: string; expiresAt?: string;
};

/** What an importer can write. */
export interface StoreMoveWriters {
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
    /** The store category (and subcategory) for a product, by the names its source gives it: matched by name against
     *  the store's own categories; none matching, a main category named after the first one is created (every product
     *  needs a category here). */
    resolve(names: string[]): Promise<{ categoryId: string; subCategoryId: string | null }>;
  };
  collections: {
    create(dto: { name: string; description?: string; image?: string; productIds: string[] }): Promise<string>;
    setProducts(collectionId: string, productIds: string[]): Promise<void>;
  };
  customers: {
    /** Creates the customer or links the store's existing one with this email; returns the user id. */
    upsertWithEmail(c: { name: string; email: string; phone?: string; marketingConsent: boolean }): Promise<string>;
    setDetails(userId: string, d: { tags: string[]; notes: string; smsConsent: boolean; address: MovedAddress | null }): Promise<void>;
    /** A customer known only by phone: kept as a shop customer. */
    upsertPhoneOnly(c: { name: string; phone: string; notes: string; address: MovedAddress | null }): Promise<void>;
    /** The owner of an order with no customer account (a guest): a guest user, by email when there is one. */
    guestFor(email: string | null, name: string, phone: string | null): Promise<string>;
  };
  orders: {
    upsert(doc: any): Promise<'created' | 'updated'>;
  };
  pages: {
    create(p: { title: string; handle: string; blocks: TextBlock[]; publish: boolean }): Promise<string>;
    update(pageId: string, p: { title: string; blocks: TextBlock[] }): Promise<void>;
  };
  blog: {
    create(a: { title: string; handle: string; excerpt: string; coverImage: string | null; authorName: string | null; tags: string[]; blocks: TextBlock[]; publish: boolean; blogTitle: string }): Promise<string>;
  };
  coupons: {
    exists(code: string): Promise<boolean>;
    create(c: MovedCoupon): Promise<string>;
  };
  shipping: ShippingWriter;
}

export interface StoreMoveWriterContext {
  repos: any;
  /** A service by class (ModuleRef, not strict). */
  svc: <T>(type: new (...args: any[]) => T) => T;
  storeId: string;
  sellerId: string;
  /** Shown as the editor of SEO changes, e.g. "Shopify move". */
  label: string;
  /** Where re-hosted images go, e.g. uploads/images/<store>/shopify. */
  imageFolder: string;
  /** Local part prefix of the never-delivered address given to an order owner with no email, e.g. "shopify-guest-". */
  guestEmailPrefix: string;
  /** After an order is saved: keep its id link (the order's id at the source is in doc.importedFrom). */
  onOrderSaved(doc: any, orderId: string): Promise<void>;
  /**
   * Optional order-number guard: return false to refuse writing over an existing order with this number (it belongs
   * to another store). Called only when an order with the number already exists.
   */
  mayOverwriteOrder?(existing: any): boolean;
}

/** A page body as one rich-text section (headings and paragraphs), the same shape the policy pages use. */
export function richTextSection(title: string, blocks: TextBlock[]) {
  return {
    type: 'rich_text',
    settings: { heading: title.slice(0, 120), alignment: 'left' },
    blocks: blocks.slice(0, 50).map((b) => ({ type: b.type, settings: b.type === 'heading' ? { text: b.text, level: 'h2' } : { text: b.text } })),
  };
}

/** Posts hold paragraphs (at most 60): headings become their own paragraph; long posts are folded together. */
export function blogContentBlocks(blocks: { type: string; text: string }[]) {
  let paras = blocks.map((b) => b.text);
  while (paras.length > MAX_BLOG_BLOCKS) {
    const next: string[] = [];
    for (let i = 0; i < paras.length; i += 2) next.push(paras.slice(i, i + 2).join('\n\n'));
    paras = next;
  }
  return paras.map((text) => ({ type: 'paragraph', settings: { text } }));
}

/**
 * The hands of the default shipping zone (see store-move-default-zone.ts): counts and past orders read from the store,
 * and the zone itself made through the dashboard's own shipping-zone service (so it is stored exactly like one the
 * seller made by hand). `source` is the move's order source ('woocommerce' | 'shopify').
 */
export function buildDefaultZoneDeps(ctx: { repos: any; svc: StoreMoveWriterContext['svc']; storeId: string; sellerId: string; source: string }): DefaultZoneDeps {
  const { repos: r, svc, storeId, sellerId, source } = ctx;
  return {
    physicalProducts: () => r.productModel.countDocuments({ storeId, isDelete: false, status: 'active', productType: 'physical' }),
    zoneCount: () => r.shippingZoneModel.countDocuments({ storeId, isDelete: false }),
    recentOrders: async () => {
      const rows: any[] = await r.orderModel.find({ 'sellerOrders.storeId': storeId, 'importedFrom.source': source, isDelete: { $ne: true } })
        .sort({ createdAt: -1 }).limit(400).select('shippingFee subtotal').lean();
      return rows.map((o) => ({ shippingFee: typeof o.shippingFee === 'number' ? o.shippingFee : null, subtotal: typeof o.subtotal === 'number' ? o.subtotal : null }));
    },
    country: async () => {
      const st: any = await r.storeModel.findById(storeId).select('country').lean();
      return st?.country ?? null;
    },
    create: async (z) => {
      const res: any = await svc(ShippingZonesService).createForSeller(storeId, sellerId, {
        country: z.country, name: z.name.slice(0, 80), shippingPrice: z.price, freeShippingThreshold: z.freeAbove, status: 'active',
      } as any);
      return String((res?.data ?? res)._id);
    },
  };
}

export function buildStoreMoveWriters(ctx: StoreMoveWriterContext): StoreMoveWriters {
  const { repos: r, svc, storeId, sellerId } = ctx;
  const products = () => svc(ProductsService);
  const variants = () => svc(ProductVariantsService);
  const storeService = () => svc(StoreService);
  const guests = new Map<string, string>();
  const blogIds = new Map<string, string>();
  const actor = { id: sellerId, name: ctx.label, role: 'seller' };
  const freeSlug = async (model: any, base: string, extra: Record<string, unknown> = {}) => {
    const root = slugify(base).slice(0, 80) || 'imported';
    for (let n = 1; ; n++) {
      const slug = n === 1 ? root : `${root}-${n}`;
      if (!(await model.exists({ storeId, slug, isDelete: false, ...extra }))) return slug;
    }
  };

  let categories: MoveCategory[] | null = null;
  const storeCategories = async () => {
    if (!categories) {
      const rows: any[] = await r.categoryModel.find({ storeId, status: 'active', isDelete: false }).select('_id name parentId').lean();
      categories = rows.map((c) => ({ _id: String(c._id), name: String(c.name ?? ''), parentId: c.parentId ? String(c.parentId) : null }));
    }
    return categories;
  };

  return {
    rehostImage: async (url: string) => (await svc(UploadService).uploadFromUrl(url, { folder: ctx.imageFolder, maxDimension: 2048, timeoutMs: 30_000 })).url,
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
      setSeo: async (productId: string, seo: any) => { await svc(SeoContentService).updateProductSeo(storeId, productId, seo, actor); },
    },
    categories: {
      resolve: async (names) => {
        const all = await storeCategories();
        const found = matchStoreCategory(all, names);
        if (found) return found;
        const name = newCategoryNameFor(names);
        const made: any = await r.categoryModel.create({ name, slug: await freeSlug(r.categoryModel, name), parentId: null, storeId, sortOrder: 0, createdBy: sellerId, createdByRole: 'seller' });
        const c: MoveCategory = { _id: String(made._id), name, parentId: null };
        all.push(c);
        return { categoryId: c._id, subCategoryId: null };
      },
    },
    collections: {
      create: async (dto) => {
        const res: any = await svc(CollectionsService).create(storeId, sellerId, { ...dto, type: 'manual', status: 'active' } as any);
        return String(res.data._id);
      },
      setProducts: async (id, productIds) => { await svc(CollectionsService).updateProducts(storeId, sellerId, id, { productIds } as any); },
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
          const u = await r.userModel.create({ name: name.slice(0, 200), email: `${ctx.guestEmailPrefix}${new Types.ObjectId()}@guest.invalid`, phone: phone || undefined, storeId, role: 'user', isGuest: true, isVerified: false, status: 'active' });
          id = String(u._id);
        }
        guests.set(key, id);
        return id;
      },
    },
    orders: {
      upsert: async (doc: any) => {
        // Validated like any order, then written without the order hooks: history must not wake fulfilment,
        // digital delivery or webhooks, and keeps the source's own dates.
        const probe = new r.orderModel(doc);
        const err = probe.validateSync();
        if (err) throw new Error(Object.values(err.errors).map((x: any) => x.message).join('; ').slice(0, 300));
        if (ctx.mayOverwriteOrder) {
          const existing = await r.orderModel.collection.findOne({ orderNumber: doc.orderNumber }, { projection: { _id: 1, 'sellerOrders.storeId': 1 } });
          if (existing && !ctx.mayOverwriteOrder(existing)) throw new Error(`Order number ${doc.orderNumber} is already used by another store.`);
        }
        const plain: any = probe.toObject({ depopulate: true });
        const { _id, createdAt, ...rest } = plain;
        const res = await r.orderModel.collection.updateOne(
          { orderNumber: doc.orderNumber },
          { $set: { ...rest, isDelete: false }, $setOnInsert: { _id, createdAt } },
          { upsert: true },
        );
        const created = !!res.upsertedCount;
        const orderId = created ? String(res.upsertedId) : String((await r.orderModel.collection.findOne({ orderNumber: doc.orderNumber }, { projection: { _id: 1 } }))?._id);
        await ctx.onOrderSaved(doc, orderId);
        return created ? 'created' : 'updated';
      },
    },
    pages: {
      create: async (p) => {
        const pagesSvc = svc(StorePagesService);
        const slug = await freeSlug(r.storePageModel, p.handle || p.title);
        const created: any = await pagesSvc.createPage(storeId, sellerId, { title: p.title, slug } as any);
        const pageId = String(created.data._id);
        try {
          await pagesSvc.updateSections(storeId, sellerId, pageId, { sections: [richTextSection(p.title, p.blocks)] } as any);
          if (p.publish) await pagesSvc.publish(storeId, sellerId, pageId);
        } catch (e) {
          await r.storePageModel.updateOne({ _id: pageId, storeId }, { $set: { isDelete: true } }).catch(() => undefined);
          throw e;
        }
        return pageId;
      },
      update: async (pageId, p) => {
        await svc(StorePagesService).updateSections(storeId, sellerId, pageId, { sections: [richTextSection(p.title, p.blocks)] } as any);
      },
    },
    blog: {
      create: async (a) => {
        const blogSvc = svc(StoreBlogService);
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
        const content = blogContentBlocks(a.blocks);
        if (content.length) await blogSvc.updateContent(storeId, sellerId, postId, { content } as any);
        if (a.tags.length) await blogSvc.updatePost(storeId, sellerId, postId, { tags: a.tags } as any).catch(() => undefined);
        if (a.publish) await blogSvc.publish(storeId, sellerId, postId);
        return postId;
      },
    },
    coupons: {
      exists: async (code) => !!(await r.couponModel.exists({ storeId, code: code.toUpperCase() })),
      create: async (c) => {
        const res: any = await svc(MarketingService).createCoupon(sellerId, storeId, c as any);
        return String((res?.data ?? res)._id);
      },
    },
    shipping: {
      existingKeys: async () => {
        const res: any = await svc(ShippingZonesService).listForSeller(storeId, sellerId);
        const keys = new Set<string>();
        for (const z of res?.data ?? []) {
          if (z.isDelete || (z.zoneType ?? 'shipping') !== 'shipping' || z.profileId) continue;
          keys.add(zoneKey(z.country, z.province, z.city));
        }
        return keys;
      },
      create: async (z) => {
        await svc(ShippingZonesService).createForSeller(storeId, sellerId, {
          country: z.country, province: z.province ?? undefined, name: z.name.slice(0, 80),
          shippingPrice: z.price, freeShippingThreshold: z.freeAbove, status: 'active',
        } as any);
      },
    },
  };
}
