/* eslint-disable prettier/prettier */
import { diffFields } from '@/activity-log/activity-log-format.util';
import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { translatedHandleClause } from '../common/translated-handle.util';
import { isValidObjectId } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { verifyStoreOwnershipStrict } from '../common/store-ownership.util';
import { slugify } from '../common/slug.util';
import { hasPriceRule } from '../common/collection-rules.util';
import { AVAILABLE_STOCK_EXPR } from '../common/stock-availability.util';
import { CreateCollectionDto } from './dto/create-collection.dto';
import { UpdateCollectionDto } from './dto/update-collection.dto';
import { UpdateCollectionProductsDto } from './dto/update-collection-products.dto';
import { importCollectionsCsv } from './collections-bulk-import';

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Real cap on how many products an `automatic` collection resolves to at
// read time — same "bounded, not unlimited" spirit as other placement caps
// in the codebase (e.g. Store.pinnedProductIds' PlatformConfig.placementLimits).
const AUTOMATIC_COLLECTION_PRODUCT_CAP = 250;

@Injectable()
export class CollectionsService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly activityLogService: ActivityLogService,
  ) {}

  private get r() {
    return this.databaseService.repositories;
  }

  /** Slug uniqueness is scoped to ONE store here (unlike Store/Category's
   *  global generateUniqueSlug()) — a Collection is always a child of a
   *  single store, so two different stores each having a "sale" collection
   *  is completely fine. */
  private async generateStoreScopedSlug(storeId: string, name: string, excludeId?: string): Promise<string> {
    const base = slugify(name) || 'collection';
    let slug = base;
    let n = 1;
    while (
      await this.r.collectionModel.findOne({
        storeId,
        slug,
        isDelete: false,
        ...(excludeId ? { _id: { $ne: excludeId } } : {}),
      })
    ) {
      slug = `${base}-${n}`;
      n++;
    }
    return slug;
  }

  private async findOwned(storeId: string, sellerId: string, collectionId: string) {
    await verifyStoreOwnershipStrict(this.r.storeModel, storeId, sellerId);
    const collection = await this.r.collectionModel.findOne({ _id: collectionId, storeId, isDelete: false });
    if (!collection) throw new NotFoundException('Collection not found');
    return collection;
  }

  // ── Seller ─────────────────────────────────────────────────────────────

  async create(storeId: string, sellerId: string, dto: CreateCollectionDto) {
    await verifyStoreOwnershipStrict(this.r.storeModel, storeId, sellerId);
    // A manual collection may start empty (like Shopify): products are added later, here or from each product's form.
    const slug = await this.generateStoreScopedSlug(storeId, dto.name);

    const collection = await this.r.collectionModel.create({
      storeId,
      name: dto.name,
      slug,
      description: dto.description ?? null,
      image: dto.image ?? null,
      type: dto.type,
      productIds: dto.type === 'manual' ? (dto.productIds ?? []) : [],
      defaultSort: dto.defaultSort ?? 'manual',
      seo: { metaTitle: dto.seo?.metaTitle?.trim() || undefined, metaDescription: dto.seo?.metaDescription?.trim() || undefined },
      rules: dto.type === 'automatic' ? { categoryId: dto.rules?.categoryId ?? null, tags: dto.rules?.tags ?? [], matchType: dto.rules?.matchType ?? 'any', titleContains: dto.rules?.titleContains?.trim() || null, vendor: dto.rules?.vendor?.trim() || null, productType: dto.rules?.productType?.trim() || null, priceMin: dto.rules?.priceMin ?? null, priceMax: dto.rules?.priceMax ?? null, inStock: dto.rules?.inStock === true } : undefined,
      status: dto.status ?? 'draft',
    });

    this.activityLogService.log({
      storeId, category: 'marketing', action: 'collection_created',
      description: `${dto.name} (${dto.type})`, actorId: sellerId, actorRole: 'seller',
      targetId: String(collection._id), targetType: 'collection',
    });

    return { success: true, message: 'Collection created', data: collection };
  }

  async importCsv(storeId: string, sellerId: string, text: string) {
    await verifyStoreOwnershipStrict(this.r.storeModel, storeId, sellerId);
    return importCollectionsCsv(
      {
        collectionModel: this.r.collectionModel,
        productModel: this.r.productModel,
        productVariantModel: this.r.productVariantModel,
        collectionsService: this,
      },
      sellerId,
      storeId,
      text,
    );
  }

  async listForSeller(storeId: string, sellerId: string) {
    await verifyStoreOwnershipStrict(this.r.storeModel, storeId, sellerId);
    const collections = await this.r.collectionModel.find({ storeId, isDelete: false }).sort({ sortOrder: 1, createdAt: -1 }).lean();
    return { success: true, data: collections };
  }

  async getForSeller(storeId: string, sellerId: string, collectionId: string) {
    const collection = await this.findOwned(storeId, sellerId, collectionId);
    return { success: true, data: collection };
  }

  async update(storeId: string, sellerId: string, collectionId: string, dto: UpdateCollectionDto) {
    const collection = await this.findOwned(storeId, sellerId, collectionId);

    const set: Record<string, unknown> = {};
    if (dto.name !== undefined && dto.name !== collection.name) {
      set.name = dto.name;
      // A URL handle the seller chose themselves (Search engine listing) stays when the name changes.
      if (!(collection as any).slugCustom) set.slug = await this.generateStoreScopedSlug(storeId, dto.name, collectionId);
    }
    if (dto.description !== undefined) set.description = dto.description;
    if (dto.image !== undefined) set.image = dto.image;
    if (dto.type !== undefined) set.type = dto.type;
    if (dto.rules !== undefined) {
      set.rules = { categoryId: dto.rules.categoryId ?? null, tags: dto.rules.tags ?? [], matchType: dto.rules.matchType ?? 'any', titleContains: dto.rules.titleContains?.trim() || null, vendor: dto.rules.vendor?.trim() || null, productType: dto.rules.productType?.trim() || null, priceMin: dto.rules.priceMin ?? null, priceMax: dto.rules.priceMax ?? null, inStock: dto.rules.inStock === true };
    }
    if (dto.defaultSort !== undefined) set.defaultSort = dto.defaultSort;
    if (dto.seo?.metaTitle !== undefined) set['seo.metaTitle'] = dto.seo.metaTitle?.trim() || null;
    if (dto.seo?.metaDescription !== undefined) set['seo.metaDescription'] = dto.seo.metaDescription?.trim() || null;
    if (dto.status !== undefined) set.status = dto.status;
    if (dto.templateKey !== undefined) set.templateKey = dto.templateKey;

    const updated = await this.r.collectionModel.findOneAndUpdate({ _id: collectionId, storeId }, { $set: set }, { new: true });
    if (typeof set.slug === 'string' && set.slug !== collection.slug) await this.redirectOldSlug(storeId, collection.slug, set.slug);
    const changes = diffFields(typeof (collection as any).toObject === 'function' ? (collection as any).toObject() : collection, set, Object.keys(set).filter((k) => !k.startsWith('seo.')));
    const seoChanges = diffFields((collection as any).seo ?? {}, { metaTitle: set['seo.metaTitle'], metaDescription: set['seo.metaDescription'] }, ['metaTitle', 'metaDescription']).map((c) => ({ ...c, field: `seo.${c.field}` }));
    const all = [...changes, ...seoChanges];
    if (all.length) {
      void this.activityLogService.log({
        storeId, category: 'marketing', action: 'collection_updated',
        description: `${updated?.name ?? collection.name} updated (${all.map((c) => c.field).join(', ')})`,
        actorId: sellerId, actorRole: 'seller', targetId: collectionId, targetType: 'collection',
        metadata: { changes: all },
      });
    }
    return { success: true, message: 'Collection updated', data: updated };
  }

  /** Renaming changes the URL, so the old one must keep working: a 301 from the old path (re-pointing earlier redirects that
   *  ended there). Best-effort — the rename itself has already succeeded. */
  private async redirectOldSlug(storeId: string, oldSlug: string, newSlug: string) {
    try {
      const model = this.r.seoRedirectModel;
      await model.deleteMany({ storeId, source: `/collections/${newSlug}` });
      await model.updateMany({ storeId, destination: `/collections/${oldSlug}` }, { $set: { destination: `/collections/${newSlug}` } });
      await model.updateOne(
        { storeId, source: `/collections/${oldSlug}` },
        { $set: { destination: `/collections/${newSlug}`, statusCode: 301, isActive: true } },
        { upsert: true },
      );
    } catch (err) {
      console.warn(`Collection slug redirect failed for ${storeId}: ${(err as Error)?.message}`);
    }
  }

  async updateProducts(storeId: string, sellerId: string, collectionId: string, dto: UpdateCollectionProductsDto) {
    const collection = await this.findOwned(storeId, sellerId, collectionId);
    if (collection.type !== 'manual') {
      throw new BadRequestException('Only a manual collection has a directly-editable product list — an automatic collection resolves its products from its rules.');
    }
    const updated = await this.r.collectionModel.findOneAndUpdate(
      { _id: collectionId, storeId },
      { $set: { productIds: dto.productIds } },
      { new: true },
    );
    void this.activityLogService.log({
      storeId, category: 'marketing', action: 'collection_products_updated',
      description: `${collection.name}: products ${(collection as any).productIds?.length ?? 0} → ${dto.productIds.length}`,
      actorId: sellerId, actorRole: 'seller', targetId: collectionId, targetType: 'collection',
      metadata: { changes: [{ field: 'products', before: (collection as any).productIds?.length ?? 0, after: dto.productIds.length }] },
    });
    return { success: true, message: 'Collection products updated', data: updated };
  }

  /** Product form: the MANUAL collections this product is in (automatic ones follow their rules, not a list). */
  async collectionIdsForProduct(storeId: string, sellerId: string, productId: string) {
    await verifyStoreOwnershipStrict(this.r.storeModel, storeId, sellerId);
    const rows = await this.r.collectionModel.find({ storeId, isDelete: false, type: 'manual', productIds: productId }).select('_id').lean();
    return { success: true, data: { collectionIds: rows.map((c: any) => String(c._id)) } };
  }

  /** Product form: put the product in exactly the chosen manual collections (adds to the chosen ones, removes from the rest). */
  async setCollectionsForProduct(storeId: string, sellerId: string, productId: string, collectionIds: string[]) {
    await verifyStoreOwnershipStrict(this.r.storeModel, storeId, sellerId);
    if (!isValidObjectId(productId) || !(await this.r.productModel.exists({ _id: productId, storeId, isDelete: false }))) {
      throw new NotFoundException('Product not found');
    }
    const wanted = [...new Set((collectionIds ?? []).map(String))];
    if (wanted.some((id) => !isValidObjectId(id))) throw new BadRequestException('Invalid collection id');
    if (wanted.length > 200) throw new BadRequestException('Too many collections');
    const valid = await this.r.collectionModel.find({ _id: { $in: wanted }, storeId, isDelete: false, type: 'manual' }).select('_id').lean();
    if (valid.length !== wanted.length) throw new BadRequestException('Only manual collections of this store can be chosen');
    await this.r.collectionModel.updateMany({ _id: { $in: wanted }, storeId }, { $addToSet: { productIds: productId } });
    await this.r.collectionModel.updateMany(
      { storeId, isDelete: false, type: 'manual', _id: { $nin: wanted }, productIds: productId },
      { $pull: { productIds: productId } },
    );
    return { success: true, message: 'Collections updated', data: { collectionIds: wanted } };
  }

  async delete(storeId: string, sellerId: string, collectionId: string) {
    const collection = await this.findOwned(storeId, sellerId, collectionId);
    await this.r.collectionModel.findOneAndUpdate({ _id: collectionId, storeId }, { $set: { isDelete: true } });
    this.activityLogService.log({
      storeId, category: 'marketing', action: 'collection_deleted',
      description: collection.name, actorId: sellerId, actorRole: 'seller',
      targetId: collectionId, targetType: 'collection',
    });
    return { success: true, message: 'Collection deleted' };
  }

  // ── Product resolution (shared by public collection pages, the
  // FeaturedProductsSection 'collection' source, and ProductCatalogSection's
  // collectionId filter) — returns product ids only; callers already have
  // their own product-shaping (variants/seller/campaign pricing) pipeline
  // via StoreService.getPublicStoreProducts, so this deliberately does not
  // duplicate that. ─────────────────────────────────────────────────────

  async resolveProductIds(storeId: string, collectionIdOrSlug: string): Promise<string[]> {
    // Callers pass whatever a `FeaturedProductsSection`/`ProductCatalogSection`
    // settings field or a `CollectionDetailPage` route param happens to hold —
    // usually a real id (picked via `EntityPickerModal`), but the storefront
    // route resolves by slug-or-id (Phase 11), so this must accept either,
    // same `isValidObjectId` guard as `getPublicBySlug`/`findByIdOrSlugForStore`.
    const collection = await this.r.collectionModel.findOne({
      storeId, isDelete: false, status: 'active',
      $or: isValidObjectId(collectionIdOrSlug) ? [{ slug: collectionIdOrSlug }, { _id: collectionIdOrSlug }] : [{ slug: collectionIdOrSlug }],
    }).lean();
    if (!collection) return [];

    if (collection.type === 'manual') {
      if (collection.productIds.length === 0) return [];
      // Preserve the seller's chosen order, but only ever include products
      // that are still real/active — a collection never silently shows a
      // deleted/archived product.
      const active = await this.r.productModel
        .find({ _id: { $in: collection.productIds }, storeId, isDelete: false, status: 'active' })
        .select('_id')
        .lean();
      const activeIds = new Set(active.map((p: any) => p._id.toString()));
      return collection.productIds.filter((id) => activeIds.has(id));
    }

    // automatic
    const filter: any = { storeId, isDelete: false, status: 'active' };
    const clauses: any[] = [];
    // The picker (EntityPickerModal, categories mode) lets a seller choose
    // EITHER one of their own top-level categories OR a subcategory under
    // one — a product could be tagged either way (`categoryId` or
    // `subCategoryId`), so a rule must match whichever field the chosen id
    // actually landed in. Previously this only ever checked `categoryId`,
    // which the picker never even offered as a choice at the time (a real,
    // pre-existing bug — an automatic category-rule collection silently
    // matched zero products).
    if (collection.rules?.categoryId) {
      clauses.push({ $or: [{ categoryId: collection.rules.categoryId }, { subCategoryId: collection.rules.categoryId }] });
    }
    if (collection.rules?.tags?.length) clauses.push({ tags: collection.rules.matchType === 'all' ? { $all: collection.rules.tags } : { $in: collection.rules.tags } });
    if (collection.rules?.titleContains?.trim()) clauses.push({ name: { $regex: escapeRegex(collection.rules.titleContains.trim()), $options: 'i' } });
    const rules: any = collection.rules ?? {};
    for (const [field, value] of [['vendor', rules.vendor], ['merchantType', rules.productType]] as const) {
      if (value?.trim()) clauses.push({ [field]: { $regex: `^\\s*${escapeRegex(value.trim())}\\s*$`, $options: 'i' } });
    }
    // Price and stock live on the variants: find the products that have a matching one.
    if (hasPriceRule(rules)) {
      const price: Record<string, number> = {};
      if (typeof rules.priceMin === 'number') price.$gte = rules.priceMin;
      if (typeof rules.priceMax === 'number') price.$lte = rules.priceMax;
      clauses.push({ _id: { $in: await this.r.productVariantModel.distinct('productId', { storeId, isDelete: false, price }) } });
    }
    if (rules.inStock === true) {
      clauses.push({ _id: { $in: await this.r.productVariantModel.distinct('productId', { storeId, isDelete: false, $or: [{ unlimitedStock: true }, { $expr: { $gt: [AVAILABLE_STOCK_EXPR, 0] } }] }) } });
    }
    if (clauses.length > 0) {
      filter[collection.rules.matchType === 'all' ? '$and' : '$or'] = clauses;
    }
    const products = await this.r.productModel
      .find(filter)
      .select('_id')
      .sort({ createdAt: -1 })
      .limit(AUTOMATIC_COLLECTION_PRODUCT_CAP)
      .lean();
    return products.map((p: any) => p._id.toString());
  }

  /** `idOrSlug` matches either — never casts a non-ObjectId string into the
   *  `_id` clause (would throw a Mongoose CastError), same guard pattern
   *  `ProductsService.getProductById` already uses for its own slug-or-id
   *  resolution. Used by nav links (Phase 4), which store a `collectionId`,
   *  not a slug. */
  async findByIdOrSlugForStore(storeId: string, idOrSlug: string) {
    return this.r.collectionModel.findOne({
      storeId,
      isDelete: false,
      status: 'active',
      $or: isValidObjectId(idOrSlug) ? [{ slug: idOrSlug }, { _id: idOrSlug }] : [{ slug: idOrSlug }],
    }).lean();
  }

  // ── Public ─────────────────────────────────────────────────────────────

  async listPublic(storeId: string) {
    const collections = await this.r.collectionModel
      .find({ storeId, isDelete: false, status: 'active' })
      .select('name slug description image type sortOrder templateKey seo defaultSort translations')
      .sort({ sortOrder: 1, createdAt: -1 })
      .lean();
    return { success: true, data: collections };
  }

  /** Accepts a real slug OR an id — a nav link/section stores `collectionId`
   *  (Phase 4/3b), so the storefront's `/collections/:slugOrId` route
   *  (Phase 11) needs to resolve either, exactly like `/category/:slugOrId`
   *  already does for categories. */
  async getPublicBySlug(storeId: string, slugOrId: string, locale?: string) {
    const base = { storeId, isDelete: false, status: 'active' as const };
    const select = 'name slug description image type templateKey seo defaultSort translations';
    let collection = await this.r.collectionModel
      .findOne({ ...base, $or: isValidObjectId(slugOrId) ? [{ slug: slugOrId }, { _id: slugOrId }] : [{ slug: slugOrId }] })
      .select(select)
      .lean();
    const translated = translatedHandleClause(locale, slugOrId);
    if (!collection && translated) collection = await this.r.collectionModel.findOne({ ...base, ...translated }).select(select).lean();
    if (!collection) throw new NotFoundException('Collection not found');
    return { success: true, data: collection };
  }
}
