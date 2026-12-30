import { StorefrontCachePurgeService } from '@/storefront/storefront-cache-purge.service';
import { bundleAvailability } from '../common/bundle.util';
import { preorderPublicView } from '../common/preorder.util';
import { availableStock } from '../common/stock-availability.util';
import { omitCostPriceFromVariants } from '../common/product-cost-visibility.util';
import { compareCheapestVariant } from '../markets/browse-price.util';
import { normalizeDigital, publicDigitalView } from './digital-input.util';
import { PREVIEW_PDF_PAGE_COUNT, PREVIEW_WATERMARK_MAX_LENGTH } from './constants/preview.constants';
import { parseDigitalVersions, VERSION_OPTION_NAME } from './digital-versions.util';
import { DigitalKeyStock, type DigitalKeyStockDocument } from '../licenses/key-stock.schema';
import { copiesLeft } from '../common/digital-copies.util';

const pickNewFile = (b: any) => ({ url: b?.url, name: b?.name, size: b?.size, mimeType: b?.mimeType });
import {
  Injectable,
  Optional,
  UnauthorizedException,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ConflictException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { assertBarcodesFreeInStore, barcodeConflictFromDuplicate } from './barcode-unique.util';
import { translatedHandleClause } from '../common/translated-handle.util';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { ClientSession, Connection, Model, Types, isValidObjectId } from 'mongoose';
import {
  PRODUCT_LIMITS, assertMoney, assertStockQuantity, copySku, findDuplicateSku, generateSkus, normalizeBarcode, normalizeDescription, normalizeShortDescription, normalizeProductTabs, normalizeSizeChart, normalizeOptionSwatches,
  normalizeImages, normalizeImageAlts, normalizeName, normalizeSku, normalizeStatus, normalizeTags, resolveScheduledAt, normalizeVideoUrl, normalizeMoreVideos } from './product-input.util';
import { reconcileVariantImages, removedImages } from './variant-images.util';
import { softDeleteProducts } from './product-cascade.util';
import { normalizeComplementaryIds } from './complementary-products.util';
import { buildStoreProductFilter, productSort } from './product-list-filter.util';

import { DatabaseService } from '@/database/databaseservice';
import { ProductType as StoreProductType, resolveTools } from '@/store/schemas/store.schema';
import { ActivityLogService } from '@/activity-log/activity-log.service';
import { diffFields } from '@/activity-log/activity-log-format.util';
import { EntitlementsService } from '@/platform-plans/entitlements.service';
import { MarketingService } from '@/marketing/marketing.service';
import { EducationLevel } from './schemas/product.schema';
import { toCsv } from '@/analytics/utils/csv.util';
import { buildProductExport } from './product-bulk-export';
import { buildFormSheetData, FORM_HELP } from './product-form-sheet';
import { buildFormSheet } from '../common/bulk-import/form-sheet';
import { storefrontOrigin } from '../common/storefront-origin.util';
import { buildXlsxExport } from '../common/bulk-import/bulk-xlsx.util';
import { buildDigitalExport } from './digital-bulk-export';
import { resolveStoreTimeZone } from '../common/store-timezone.util';
import { importProductsCsv as importProductsCsvRows } from './product-bulk-import';
import { importDigitalProductsCsvRows } from './digital-bulk-import';
import { assertPriceAllowed } from '../common/staff-import-limits.util';
import { EducationLevelService } from './education-level.service';
import { UploadService } from '@/upload/upload.service';
import { generateUniqueSlug } from '@/common/slug.util';
import { RedisService } from '@/redis/redis.service';
import { aggregateProductSales } from '@/analytics/utils/order-aggregation.util';
import {
  PREVIEW_RATE_LIMIT_MAX,
  PREVIEW_RATE_LIMIT_WINDOW_SECONDS,
} from './constants/preview.constants';
import { optionNameSet, optionsKey, validateOptions } from './variant-options.util';
import { toDimensionCm } from '@/shipping-rates/shipping-math.util';
import { parseCustomsInput } from '@/shipping-rates/customs.util';
import { parseSellingOptions } from './selling-options.util';
import { MembersGateService } from '../memberships/members-gate.service';
import { normalizePayWhatYouWant } from '../common/pay-what-you-want.util';
import { normalizeQuantityTiers, normalizeStoreQuantityOffer, effectiveTiers, offerAllowedFor } from '../common/quantity-offers.util';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';

const EDUCATION_LEVEL_VALUES: string[] = Object.values(EducationLevel);
/** Shopify allows 2000 variants per product; a store builder UI is unusable far earlier, so keep a sane ceiling. */
const MAX_VARIANTS_PER_PRODUCT = 250;

@Injectable()
export class ProductsService {
  constructor(
    private databaseService: DatabaseService,
    private activityLogService: ActivityLogService,
    private entitlementsService: EntitlementsService,
    private educationLevelService: EducationLevelService,
    private marketingService: MarketingService,
    private uploadService: UploadService,
    private redisService: RedisService,
    @InjectConnection() private readonly connection: Connection,
    @Optional() @InjectModel(DigitalKeyStock.name) private readonly keyStockModel?: Model<DigitalKeyStockDocument>,
    // Last + optional so positional-constructor specs keep working. "Members only" products.
    @Optional() private readonly membersGate?: MembersGateService,
  ) {}

  /** `requiresPlan` of a product body: undefined = not sent (unchanged), null / "" = public, otherwise an active plan of the store. */
  private async resolveRequiresPlan(storeId: string, requested: unknown, productId?: string): Promise<string | null> {
    if (requested === null || requested === '') return null;
    if (typeof requested !== 'string') throw new BadRequestException('requiresPlan must be a plan id or null');
    if (!this.membersGate) throw new BadRequestException('Members-only products are not available');
    return (await this.membersGate.assertCanLockWith(storeId, requested, { productId })).id;
  }

  /**
   * The onboarding "What you sell" answer is a starting point, never a restriction. Creating a product of a type the
   * store hasn't switched on yet enables that capability (additive only — nothing already enabled is removed).
   * An educational store already covers both physical and digital creation, as before.
   */
  private async ensureStoreSellsType(store: any, type: StoreProductType): Promise<void> {
    const current: StoreProductType[] = Array.isArray(store.productTypes) ? store.productTypes : [];
    if (current.includes(type) || current.includes(StoreProductType.EDUCATIONAL_RESOURCES)) return;
    const next = [...current, type];
    await this.databaseService.repositories.storeModel.updateOne(
      { _id: store._id },
      { $addToSet: { productTypes: type }, $set: { enabledTools: resolveTools(next) } },
    );
    store.productTypes = next;
  }

  /** True when a digital product can run out and has: a key-stock product with no unsold key left, or a product whose
   *  "copies limit" is used up. A failed lookup answers false (the product stays buyable; checkout still refuses it). */
  /** Tiers shown on the product page: the product's own, else the store-wide rule. Never for pay-what-you-want. */
  private async effectiveTiersFor(product: any, store: any) {
    if (!offerAllowedFor(product)) return [];
    const so = store?.quantityOffers;
    let inCol = false;
    if (!(product.quantityOffers?.length) && so?.enabled && so.collectionIds?.length) {
      const hit = await this.databaseService.repositories.collectionModel.exists({ storeId: String(product.storeId), _id: { $in: so.collectionIds }, isDelete: false, productIds: String(product._id) });
      inCol = !!hit;
    }
    return effectiveTiers(product, so, inCol);
  }

  /** Seller: read / save the store-wide quantity offer. */
  async getStoreQuantityOffer(sellerId: string, storeId: string) {
    await verifyStoreOwnershipOrForbidden(this.databaseService.repositories.storeModel, storeId, sellerId);
    const st: any = await this.databaseService.repositories.storeModel.findById(storeId).select('quantityOffers').lean();
    return st?.quantityOffers ?? { enabled: false, collectionIds: [], tiers: [] };
  }

  async setStoreQuantityOffer(sellerId: string, storeId: string, body: any) {
    await verifyStoreOwnershipOrForbidden(this.databaseService.repositories.storeModel, storeId, sellerId);
    const offer = normalizeStoreQuantityOffer(body);
    if (offer.enabled && !offer.tiers.length) throw new BadRequestException('Add at least one offer before turning it on');
    await this.databaseService.repositories.storeModel.updateOne({ _id: storeId }, { $set: { quantityOffers: offer } });
    return offer;
  }

  private async keysSoldOut(product: any): Promise<boolean> {
    if (product?.type !== 'digital') return false;
    try {
      if (product?.digital?.keyStock?.enabled) {
        const model = this.keyStockModel;
        if (!model) return false;
        return (await model.countDocuments({ storeId: String(product.storeId), productId: String(product._id), status: 'available' })) === 0;
      }
      if (!product?.digital?.copiesLimit) return false;
      return (await copiesLeft(this.databaseService.repositories.orderModel as any, product)) === 0;
    } catch {
      return false;
    }
  }

  // Strips the private Cloudinary file manifest (publicId/name/size/mimeType)
  // from a digital product's `digital.files` before it's shown to a
  // non-owner — pre-purchase browsers only need to know *how many* files
  // they'll get, never the storage manifest itself. The actual bytes are
  // only ever reachable through OrdersService's signed download flow after
  // payment, regardless of this — but the manifest shouldn't leak either.
  private sanitizeDigitalForPublicView<T extends { digital?: any }>(
    product: T,
  ): T {
    if (!product?.digital) return product;
    return { ...product, digital: publicDigitalView(product.digital) };
  }

  /**
   * Called from addDigitalProduct/editProduct whenever a seller's `digital`
   * payload is saved. If preview is enabled, resolves the chosen source file
   * and — for pdf/audio only, since those are stored under Cloudinary
   * resource_type 'raw' and can't be transformed in place — lazily prepares a
   * transform-capable shadow copy via UploadService.ensurePreviewSourceAsset.
   * `existingPreview` is the product's current `digital.preview` (or null for
   * a brand-new product) so we can skip re-preparing an unchanged source file.
   */
  private async prepareDigitalPreview(
    existingPreview: any,
    digital: any,
  ): Promise<any> {
    if (!digital?.preview?.enabled) {
      return {
        ...digital,
        preview: {
          enabled: false,
          sourceFileIndex: null,
          previewSourcePublicId: null,
          previewSourceResourceType: null,
          previewSourceFileUrl: null,
        },
      };
    }

    // The chosen file, or else the first one a preview can be made from (not a removed one, not a ZIP or document).
    const canPreview = (f: any) =>
      !!f && !f.archived && /^(application\/pdf$|image\/|video\/|audio\/)/.test(f.mimeType || this.uploadService.resolveMimeType(f.name, ''));
    const files: any[] = digital.files ?? [];
    const asked = digital.preview.sourceFileIndex ?? 0;
    const sourceFileIndex = canPreview(files[asked]) ? asked : files.findIndex(canPreview);
    const file = files[sourceFileIndex];
    if (!file)
      throw new BadRequestException(
        'A preview needs a PDF, image, video or audio file. Add one or switch Preview off.',
      );

    const mimeType =
      file.mimeType || this.uploadService.resolveMimeType(file.name, '');
    const unchanged =
      existingPreview?.enabled &&
      existingPreview?.sourceFileIndex === sourceFileIndex &&
      existingPreview?.previewSourceFileUrl === file.url &&
      existingPreview?.previewSourcePublicId;

    let previewSourcePublicId: string | null = unchanged
      ? existingPreview.previewSourcePublicId
      : null;
    let previewSourceResourceType: 'image' | 'video' | null = unchanged
      ? existingPreview.previewSourceResourceType
      : null;

    if (!unchanged) {
      if (mimeType === 'application/pdf') {
        previewSourcePublicId =
          await this.uploadService.ensurePreviewSourceAsset(
            file.url,
            'raw',
            'image',
          );
        previewSourceResourceType = 'image';
      } else if (mimeType.startsWith('audio/')) {
        previewSourcePublicId =
          await this.uploadService.ensurePreviewSourceAsset(
            file.url,
            'raw',
            'video',
          );
        previewSourceResourceType = 'video';
      } else if (
        mimeType.startsWith('image/') ||
        mimeType.startsWith('video/')
      ) {
        previewSourcePublicId = null; // already transform-capable in place
        previewSourceResourceType = null;
      } else {
        throw new BadRequestException(
          `Preview is not supported for file type "${mimeType}"`,
        );
      }
    }

    return {
      ...digital,
      preview: {
        enabled: true,
        sourceFileIndex,
        previewSourcePublicId,
        previewSourceResourceType,
        previewSourceFileUrl: file.url,
        pageCount: digital.preview.pageCount ?? null,
        watermarkText: digital.preview.watermarkText ?? null,
      },
    };
  }

  /** A new version of the previewed file needs a new preview. A failure never blocks publishing the version: the preview is switched off. */
  private async refreshDigitalPreview(productId: string, fileIndex: number): Promise<void> {
    const { productModel } = this.databaseService.repositories;
    const product: any = await productModel.findOne({ _id: productId }).select('digital').lean();
    const preview = product?.digital?.preview;
    if (!preview?.enabled || (preview.sourceFileIndex ?? 0) !== fileIndex) return;
    let next: any;
    try {
      next = (await this.prepareDigitalPreview(preview, product.digital)).preview;
    } catch {
      next = { enabled: false, sourceFileIndex: null, previewSourcePublicId: null, previewSourceResourceType: null, previewSourceFileUrl: null };
    }
    await productModel.updateOne({ _id: productId }, { $set: { 'digital.preview': next } });
  }

  /** Public, pre-purchase preview of a digital product — always a watermarked/trimmed derivative, never the original file. */
  async getProductPreview(idOrSlug: string, clientIp: string, storeId?: string) {
    const rateLimitKey = `preview:rl:${clientIp}:${idOrSlug}`;
    const count = await this.redisService.incrWithTtl(
      rateLimitKey,
      PREVIEW_RATE_LIMIT_WINDOW_SECONDS,
    );
    if (count !== null && count > PREVIEW_RATE_LIMIT_MAX) {
      throw new HttpException(
        {
          success: false,
          message: 'Too many preview requests — please try again later',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const { productModel } = this.databaseService.repositories;
    // Same slug-first, id-fallback resolution as getProductById — the
    // product-detail page passes whatever :slug route param it has.
    let product = await productModel
      .findOne({ slug: idOrSlug, status: 'active', isDelete: false })
      .lean();
    if (!product && isValidObjectId(idOrSlug)) {
      product = await productModel
        .findOne({ _id: idOrSlug, status: 'active', isDelete: false })
        .lean();
    }
    if (!product) throw new NotFoundException('Product not found');
    if (storeId && product.storeId && product.storeId !== storeId) {
      throw new NotFoundException('Product not found');
    }
    if (product.type !== 'digital' || !product.digital?.preview?.enabled) {
      throw new BadRequestException(
        'Preview is not available for this product',
      );
    }

    const sourceFileIndex = product.digital.preview.sourceFileIndex ?? 0;
    const file = product.digital.files?.[sourceFileIndex];
    if (!file) throw new BadRequestException('Preview source file not found');

    const mimeType =
      file.mimeType || this.uploadService.resolveMimeType(file.name, '');
    const expiresAt = Math.floor(Date.now() / 1000) + 300;
    // Watermarked with the seller's own words, else the store's name (never the platform's).
    const store: any = product.digital.preview.watermarkText ? null : await this.databaseService.repositories.storeModel.findOne({ _id: product.storeId }).select('name').lean();
    const watermark = String(product.digital.preview.watermarkText || store?.name || 'PREVIEW').slice(0, PREVIEW_WATERMARK_MAX_LENGTH);

    if (mimeType === 'application/pdf') {
      if (!product.digital.preview.previewSourcePublicId)
        throw new BadRequestException(
          'Preview is not ready for this product yet',
        );
      const pages = this.uploadService.generatePreviewPdfPageUrls(
        product.digital.preview.previewSourcePublicId,
        watermark,
        product.digital.preview.pageCount ?? PREVIEW_PDF_PAGE_COUNT,
      );
      return { success: true, data: { type: 'pdf', pages, expiresAt } };
    }
    if (mimeType.startsWith('image/')) {
      return {
        success: true,
        data: {
          type: 'image',
          url: this.uploadService.generatePreviewImageUrl(file.url, watermark),
          expiresAt,
        },
      };
    }
    if (mimeType.startsWith('video/')) {
      return {
        success: true,
        data: {
          type: 'video',
          url: this.uploadService.generatePreviewVideoUrl(file.url, watermark),
          expiresAt,
        },
      };
    }
    if (mimeType.startsWith('audio/')) {
      if (!product.digital.preview.previewSourcePublicId)
        throw new BadRequestException(
          'Preview is not ready for this product yet',
        );
      return {
        success: true,
        data: {
          type: 'audio',
          url: this.uploadService.generatePreviewAudioUrl(
            product.digital.preview.previewSourcePublicId,
          ),
          expiresAt,
        },
      };
    }
    throw new BadRequestException(
      'Preview is not supported for this file type',
    );
  }

  /** Constrains a product query to only stores with `status: 'active'` —
   *  `Product.status` alone isn't enough: a store can be suspended/rejected
   *  by an admin action *after* its products were created and left
   *  `status: 'active'` on the product itself, so public browse/search must
   *  independently re-check the owning store on every request rather than
   *  relying on product-creation-time gating alone. Intersects with any
   *  `storeId.$in` the query already has (e.g. a campaign's participating
   *  stores) instead of overwriting it. */
  private async restrictToActiveStores(query: any, excludeLocked = true): Promise<void> {
    // Marketplace-wide listings (no single storeId) also drop password-protected / coming_soon stores so a locked store never
    // leaks via search/category browse. A single exact storeId is left to the storefront-access middleware (owner/token bypass).
    // Seller-trust limited stores (`marketplaceHidden`) are likewise left out of marketplace-wide listings only — a store's own
    // storefront (single storeId) keeps showing its products.
    const wide = excludeLocked && typeof query.storeId !== 'string';
    const activeIds: string[] = (
      await this.databaseService.repositories.storeModel
        .find({ status: 'active', isDelete: false, ...(wide ? { privacyMode: { $nin: ['password', 'coming_soon'] }, marketplaceHidden: { $ne: true } } : {}) }, { _id: 1 })
        .lean()
    ).map((s: any) => s._id.toString());

    query.storeId = this.narrowStoreIdConstraint(query.storeId, activeIds);
  }

  /** Narrows an existing `storeId` query constraint (none | a single exact id |
   *  `{ $in: [...] }`) down to only the ids also present in `candidateIds`,
   *  without ever widening it. Used to layer independent storeId restrictions
   *  (a single-store app's own storeId, a campaign's participating stores,
   *  the active-stores gate) on top of each other safely — e.g. a caller that
   *  already scoped `query.storeId` to its own store keeps exactly that store
   *  (or nothing, if that store isn't itself in `candidateIds`), rather than
   *  having a later gate silently widen it back out to every candidate. */
  private narrowStoreIdConstraint(current: any, candidateIds: string[]): any {
    const candidates = new Set(candidateIds.map(String));
    if (current == null) {
      return { $in: Array.from(candidates) };
    }
    if (typeof current === 'string') {
      return candidates.has(current) ? current : { $in: [] };
    }
    if (current.$in) {
      return { $in: (current.$in as string[]).filter((id) => candidates.has(String(id))) };
    }
    return { $in: [] };
  }

  async getProductsByCategoryId(
    parentCategoryId?: string,
    page: number = 1,
    limit: number = 10,
    customerId?: string | null,
    productType?: string,
    educationLevel?: string,
    normalizedCustomLevel?: string,
    minPrice?: number,
    maxPrice?: number,
    minRating?: number,
    sortBy?: 'newest' | 'price_asc' | 'price_desc' | 'rating' | 'popularity',
    storeId?: string,
  ): Promise<any> {
    const productModel = this.databaseService.repositories.productModel;
    const productVariantModel =
      this.databaseService.repositories.productVariantModel;
    const sellerModel = this.databaseService.repositories.sellerModel;

    const query: any = {
      status: 'active',
      isDelete: false,
    };

    // A single-store app build passes its own storeId so category browsing
    // never surfaces another store's products — narrowed further below by
    // any campaign restriction and the active-stores gate, never widened.
    if (storeId) query.storeId = storeId;

    // 0️⃣ Optional productType/educationLevel filters — used by verticals like the
    // Education marketplace to show only `productType: 'educational'` listings
    // from the same shared catalog, instead of a separate one. normalizedCustomLevel
    // is the Tier-2 drill-down, only meaningful when educationLevel === 'other'.
    if (productType) query.productType = productType;
    if (educationLevel) query.educationLevel = educationLevel;
    if (normalizedCustomLevel)
      query.normalizedCustomLevel = normalizedCustomLevel;

    // 1️⃣ Agar category ID di gayi hai to filter lagao
    //
    // A `Product` stores its category as two separate flat fields, not a
    // nested chain: `categoryId` (always the seller's store's main category)
    // and an optional `subCategoryId`. Categories are also capped at exactly
    // 2 levels (main → sub, enforced in CategoriesService), so there's no
    // deeper tree to walk here.
    //
    // So: browsing a MAIN category means "any product under it, with or
    // without a subcategory" → filter by `categoryId`. Browsing a
    // SUBCATEGORY means "only products tagged with this specific
    // subcategory" → filter by `subCategoryId`.
    if (parentCategoryId) {
      const category =
        await this.databaseService.repositories.categoryModel.findOne({
          _id: parentCategoryId,
          status: 'active',
          isDelete: false,
        });

      if (category?.parentId) {
        query.subCategoryId = parentCategoryId;
      } else {
        query.categoryId = parentCategoryId;
      }
    }

    await this.restrictToActiveStores(query);

    // Rating lives directly on `Product`, so it's a plain query clause —
    // unlike price (see below), it never needs the variants aggregation.
    if (minRating !== undefined) {
      query.averageRating = { $gte: minRating };
    }

    const skip = (page - 1) * limit;

    // Price lives on `ProductVariant`, not `Product` (a product can have many
    // variants at different prices), so filtering/sorting by "price" — the
    // same cheapest-variant price shown to buyers as the "starting from"
    // price — requires a `$lookup` into variants rather than a plain
    // `find()`. Only pay for that join when price is actually in play;
    // every other browse (the overwhelming majority) keeps the cheap path.
    const needsPriceAggregation =
      minPrice !== undefined ||
      maxPrice !== undefined ||
      sortBy === 'price_asc' ||
      sortBy === 'price_desc';

    let total: number;
    let products: any[];

    if (needsPriceAggregation) {
      const priceRange: any = {};
      if (minPrice !== undefined) priceRange.$gte = minPrice;
      if (maxPrice !== undefined) priceRange.$lte = maxPrice;

      const pipeline: any[] = [
        { $match: query },
        {
          // `ProductVariant.productId` is stored as a plain string (not an
          // ObjectId ref), so the join needs `$toString` on the product side.
          $lookup: {
            from: productVariantModel.collection.name,
            let: { pid: { $toString: '$_id' } },
            pipeline: [
              {
                $match: {
                  $expr: { $eq: ['$productId', '$$pid'] },
                  status: 'active',
                  isDelete: false,
                },
              },
              { $project: { price: 1 } },
            ],
            as: '_variantsForFilter',
          },
        },
        { $addFields: { _minVariantPrice: { $min: '$_variantsForFilter.price' } } },
      ];

      if (Object.keys(priceRange).length) {
        // A product with no active variants has no price at all — exclude
        // it whenever a price filter is actually active rather than letting
        // it slip through as a false match.
        pipeline.push({ $match: { _minVariantPrice: { $ne: null, ...priceRange } } });
      }

      const sortStage =
        sortBy === 'price_asc'
          ? { _minVariantPrice: 1, _id: -1 }
          : sortBy === 'price_desc'
            ? { _minVariantPrice: -1, _id: -1 }
            : sortBy === 'rating'
              ? { averageRating: -1, _id: -1 }
              : sortBy === 'popularity'
                ? { purchaseCount: -1, _id: -1 }
                : { createdAt: -1, _id: -1 };

      pipeline.push({
        $facet: {
          metadata: [{ $count: 'total' }],
          data: [
            { $sort: sortStage },
            { $skip: skip },
            { $limit: limit },
            { $project: { _variantsForFilter: 0, _minVariantPrice: 0 } },
          ],
        },
      });

      const [result] = await productModel.aggregate(pipeline);
      total = result?.metadata?.[0]?.total ?? 0;
      products = result?.data ?? [];
    } else {
      const sortStage =
        sortBy === 'rating'
          ? { averageRating: -1, _id: -1 }
          : sortBy === 'popularity'
            ? { purchaseCount: -1, _id: -1 }
            : { createdAt: -1, _id: -1 };

      total = await productModel.countDocuments(query);
      products = await productModel
        .find(query)
        .sort(sortStage as any)
        .skip(skip)
        .limit(limit)
        .lean();
    }

    const productIds = products.map((p) => p._id.toString());

    // 2️⃣ Variants fetch
    const variants = await productVariantModel
      .find({
        productId: { $in: productIds },
        status: 'active',
        isDelete: false,
      })
      .lean();

    const variantMap: Record<string, any[]> = {};

    for (const v of variants) {
      if (!variantMap[v.productId]) {
        variantMap[v.productId] = [];
      }
      variantMap[v.productId].push(v);
    }

    // Batch-resolve seller name + verification badge across every distinct
    // seller present in this page — one query instead of N.
    const sellerIds = [
      ...new Set(products.map((p) => p.sellerId).filter(Boolean)),
    ];
    const sellers = await sellerModel
      .find({ _id: { $in: sellerIds } })
      .select('name isVerified')
      .lean();
    const sellerMap = new Map(
      sellers.map((s) => [s._id.toString(), s]),
    );

    const productsWithVariants = (
      products.map((p) => {
        const seller = sellerMap.get(p.sellerId?.toString());
        return this.sanitizeDigitalForPublicView({
          ...p,
          sellerName: seller ? seller.name : null,
          sellerVerified: seller ? !!seller.isVerified : false,
          variants: omitCostPriceFromVariants(variantMap[p._id.toString()] || []),
        });
      })
    );

    return {
      message: 'Products fetched successfully',
      success: true,
      data: {
        total,
        page,
        limit,
        products: productsWithVariants,
      },
    };
  }

  /** Variants + subscriber pricing for a page of lean product docs — the same
   *  shaping `getProductsByCategoryId` does, reusable for search/recently-viewed. */
  private async attachVariantsAndPricing(
    products: any[],
    customerId?: string | null,
  ) {
    const productVariantModel =
      this.databaseService.repositories.productVariantModel;
    const sellerModel = this.databaseService.repositories.sellerModel;

    const productIds = products.map((p) => p._id.toString());
    const variants = await productVariantModel
      .find({
        productId: { $in: productIds },
        status: 'active',
        isDelete: false,
      })
      .lean();

    const variantMap: Record<string, any[]> = {};
    for (const v of variants) {
      if (!variantMap[v.productId]) variantMap[v.productId] = [];
      variantMap[v.productId].push(v);
    }

    // Batch-resolve seller name + verification badge across every distinct
    // seller present in this batch — same one-query-instead-of-N pattern as
    // getProductsByCategoryId, so search results and getShapedProductsByIds
    // (recently-viewed, recent searches) carry the same badge.
    const sellerIds = [
      ...new Set(products.map((p) => p.sellerId).filter(Boolean)),
    ];
    const sellers = await sellerModel
      .find({ _id: { $in: sellerIds } })
      .select('name isVerified')
      .lean();
    const sellerMap = new Map(sellers.map((s) => [s._id.toString(), s]));

    return (
      products.map((p) => {
        const seller = sellerMap.get(p.sellerId?.toString());
        const list = variantMap[p._id.toString()] || [];
        // The same card fields as the store's product list: cards read these, not the variants.
        const cheapest = [...list].sort(compareCheapestVariant)[0];
        return this.sanitizeDigitalForPublicView({
          ...p,
          sellerName: seller ? seller.name : null,
          sellerVerified: seller ? !!seller.isVerified : false,
          variants: omitCostPriceFromVariants(list),
          defaultVariantPrice: cheapest?.price ?? null,
          compareAtPrice: cheapest?.compareAtPrice ?? null,
          variantId: cheapest?._id ?? null,
          stock: cheapest ? Math.max(0, cheapest.stock ?? 0) : null,
          inStock: p.type === 'digital' || list.some((v: any) => v.unlimitedStock || v.allowBackorder || availableStock(v) > 0),
        });
      })
    );
  }

  /** Keyword search over active products (name/description, case-insensitive).
   *  Same response shape as `getProductsByCategoryId` so the app parses both
   *  with one model. */
  async searchProducts(
    q: string,
    page: number = 1,
    limit: number = 20,
    customerId?: string | null,
    storeId?: string,
  ) {
    const productModel = this.databaseService.repositories.productModel;

    const term = (q || '').trim();
    if (!term) {
      return {
        message: 'Search query is required',
        success: true,
        data: { total: 0, page, limit, products: [] },
      };
    }

    // User input goes into a regex — escape it so "c++" or "50% off" can't
    // break the query or turn into a pathological pattern.
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');

    const query: any = {
      status: 'active',
      isDelete: false,
      $or: [{ name: regex }, { description: regex }],
    };

    // A single-store app build passes its own storeId so search never
    // surfaces another store's products — narrowed further below by the
    // active-stores gate, never widened.
    if (storeId) query.storeId = storeId;

    await this.restrictToActiveStores(query);

    const skip = (page - 1) * limit;
    const total = await productModel.countDocuments(query);
    const products = await productModel
      .find(query)
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const productsWithVariants = await this.attachVariantsAndPricing(
      products,
      customerId,
    );

    return {
      message: 'Products fetched successfully',
      success: true,
      data: { total, page, limit, products: productsWithVariants },
    };
  }

  /** Active products for an explicit id list, preserving the given order —
   *  ids whose product is gone/inactive are silently dropped. */
  async getShapedProductsByIds(
    productIds: string[],
    customerId?: string | null,
  ) {
    if (!productIds.length) return [];
    const productModel = this.databaseService.repositories.productModel;

    // Same active-store gate as getProductsByCategoryId/searchProducts —
    // without it, a product whose store was suspended after being pinned/
    // recently-viewed/etc. would still be servable through this id-list path.
    const query: any = {
      _id: { $in: productIds },
      status: 'active',
      isDelete: false,
    };
    await this.restrictToActiveStores(query, false); // explicit id list (pinned/recently viewed); direct reads are gated by middleware

    const products = await productModel.find(query).lean();

    const shaped = await this.attachVariantsAndPricing(products, customerId);
    const byId = new Map(shaped.map((p) => [p._id.toString(), p]));
    return productIds.map((id) => byId.get(id)).filter(Boolean);
  }

  // ── Storefront promotion sections (Best Seller / New Arrival / Trending / Pinned) ──
  // Public, read-only. No new schema — Best Seller/Trending are derived from the
  // same order-aggregation util analytics already uses; New Arrival is a plain
  // sort; Pinned reuses `getShapedProductsByIds` (order-preserving by id list).

  async getPinnedProducts(storeId: string, customerId?: string | null) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false }).lean();
    if (!store) return { success: true, data: { products: [] } };
    const products = await this.getShapedProductsByIds((store as any).pinnedProductIds ?? [], customerId);
    return { success: true, data: { products } };
  }

  async getNewArrivals(storeId: string, limit: number = 12, customerId?: string | null) {
    const productModel = this.databaseService.repositories.productModel;
    const products = await productModel
      .find({ storeId, status: 'active', isDelete: false })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    return { success: true, data: { products: await this.attachVariantsAndPricing(products, customerId) } };
  }

  private async getTopSellingProducts(storeId: string, from: Date, limit: number, customerId?: string | null) {
    const { orderModel, productModel } = this.databaseService.repositories;
    const sales = await aggregateProductSales(orderModel, from, new Date(), { 'sellerOrders.storeId': storeId });
    // Orders brought over from another platform can hold lines with no store product behind them ("woocommerce:123",
    // "woocommerce:fee"): they are sales, but nothing to show, and a non-id would make the lookup throw.
    const topIds = [...sales].filter((s) => isValidObjectId(s.productId)).sort((a, b) => b.unitsSold - a.unitsSold).slice(0, limit).map((s) => String(s.productId));
    if (!topIds.length) return { success: true, data: { products: [] } };

    const products = await productModel.find({ _id: { $in: topIds }, storeId, status: 'active', isDelete: false }).lean();
    const byId = new Map(products.map((p: any) => [p._id.toString(), p]));
    const ordered = topIds.map((id) => byId.get(id)).filter(Boolean);
    return { success: true, data: { products: await this.attachVariantsAndPricing(ordered, customerId) } };
  }

  /** All-time unit-sales leaderboard for a store. */
  async getBestSellers(storeId: string, limit: number = 12, customerId?: string | null) {
    return this.getTopSellingProducts(storeId, new Date(0), limit, customerId);
  }

  /** Same leaderboard, narrowed to the last 7 days — a different signal ("hot right now" vs. "sells well overall"). */
  async getTrendingProducts(storeId: string, limit: number = 12, customerId?: string | null) {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    return this.getTopSellingProducts(storeId, sevenDaysAgo, limit, customerId);
  }

  async getProductById(idOrSlug: string, customerId?: string | null, storeId?: string, locale?: string) {
    const productModel = this.databaseService.repositories.productModel;
    const productVariantModel =
      this.databaseService.repositories.productVariantModel;
    const sellerModel = this.databaseService.repositories.sellerModel;
    const storeModel = this.databaseService.repositories.storeModel;

    // 1️⃣ Get product — resolve by slug (the canonical public URL) first,
    // falling back to the raw Mongo id so old bookmarked/shared
    // /marketplace/:id links keep working forever (ids never change, even
    // if the product is later renamed and its slug regenerates).
    // Handles are unique per store only, so with a store the lookup must stay inside it (two stores can both have "gift-card").
    let product = await productModel
      .findOne({
        slug: idOrSlug,
        status: 'active',
        isDelete: false,
        ...(storeId ? { storeId } : {}),
      })
      .lean();

    if (!product && isValidObjectId(idOrSlug)) {
      product = await productModel
        .findOne({
          _id: idOrSlug,
          status: 'active',
          isDelete: false,
        })
        .lean();
    }

    // The handle a seller saved for this language (Translate & adapt); only with a store, as slugs are unique per store.
    const translatedHandle = storeId ? translatedHandleClause(locale, idOrSlug) : null;
    if (!product && translatedHandle) {
      product = await productModel.findOne({ storeId, status: 'active', isDelete: false, ...translatedHandle }).lean();
    }

    if (!product) {
      return {
        message: 'Product not found',
        success: false,
        data: null,
      };
    }

    // A single-store app build passes its own storeId — a product belonging
    // to a different store must 404 here exactly like a genuinely-missing
    // one, the same way category/search/products-by-category were already
    // scoped, so a raw id/slug lookup can't be used to bypass those.
    if (storeId && product.storeId && product.storeId !== storeId) {
      return {
        message: 'Product not found',
        success: false,
        data: null,
      };
    }

    // Internal: the preferred supplier is for the seller's reordering only.
    delete (product as any).supplierId;

    // 2️⃣ Get seller name
    const seller = await sellerModel
      .findOne({
        _id: product.sellerId,
      })
      .select('name isVerified')
      .lean();

    // 3️⃣ Get store slug
    const store = await storeModel
      .findOne({
        _id: product.storeId,
        isDelete: false,
      })
      .select('slug name logo followersCount status quantityOffers')
      .lean();

    // A suspended/rejected store's product must not be directly viewable
    // even by id — getProductsByCategoryId/searchProducts/getPublicStoreProducts
    // already gate on this via restrictToActiveStores(); this was the one
    // remaining gap where a direct product link stayed reachable.
    if (!store || store.status !== 'active') {
      return {
        message: 'Product not found',
        success: false,
        data: null,
      };
    }

    const keysGone = await this.keysSoldOut(product);
    const offerTiers = await this.effectiveTiersFor(product, store);
    const [productWithSeller] = ([
      this.sanitizeDigitalForPublicView({
        ...product,
        ...(keysGone ? { keysSoldOut: true } : {}),
        quantityOffers: offerTiers,
        sellerName: seller ? seller.name : null,
        sellerVerified: seller ? !!seller.isVerified : false,
        storeSlug: store ? store.slug : null,
        storeName: store ? store.name : null,
        storeLogo: store ? store.logo : null,
        storeFollowersCount: store ? (store.followersCount ?? 0) : 0,
      }),
    ]);

    // 4️⃣ Get variants — must key off the resolved document's real _id, not
    // the route param (which may be a slug string, not the product's id).
    const rawVariants = await productVariantModel
      .find({
        productId: product._id.toString(),
        status: 'active',
        isDelete: false,
      })
      .lean();

    const variants = rawVariants;

    const defaultVariant =
      variants.length > 0
        ? variants.reduce(
            (min, v) => (v.price < min.price ? v : min),
            variants[0],
          )
        : null;

    // Same real fix as getVariantById — a fully public route, and until now
    // every variant's `costPrice` (the seller's own margin data) leaked
    // straight through with no sanitization.
    // the public view never carries cost (costPrice / costPriceMinor — G3.0)
    // Pre-order: expose only what a buyer needs (label, date, message, remaining) — never the raw sold counter/limit.
    // `keysSoldOut` (key-stock digital products only) tells the storefront this variant can't be bought right now.
    const soldOutFlag = keysGone ? { keysSoldOut: true } : {};
    const publicVariants = variants.map((v: any) => { const { costPrice: _c, costPriceMinor: _cm, digitalFileIndexes: _di, preorder, ...rest } = v; return { ...rest, ...soldOutFlag, preorder: preorderPublicView(preorder, availableStock(v)) }; });
    const publicDefaultVariant = defaultVariant ? (() => { const { costPrice: _c, costPriceMinor: _cm, digitalFileIndexes: _di, preorder, ...rest } = defaultVariant as any; return { ...rest, ...soldOutFlag, preorder: preorderPublicView(preorder, availableStock(defaultVariant as any)) }; })() : null;

    // Bundles: "includes" list + derived availability (min over components of floor(available / qty)); null = unlimited.
    let bundle: { components: { name: string; image: string | null; quantity: number }[]; available: number | null } | null = null;
    if ((product as any).isBundle && ((product as any).bundleComponents?.length ?? 0) > 0) {
      const comps: any[] = (product as any).bundleComponents;
      const [compVariants, compProducts] = await Promise.all([
        productVariantModel.find({ _id: { $in: comps.map((c) => c.variantId) }, isDelete: false }).lean(),
        productModel.find({ _id: { $in: comps.map((c) => c.productId) } }).select('name images').lean(),
      ]);
      const vById = new Map((compVariants as any[]).map((v) => [String(v._id), v]));
      const pById = new Map((compProducts as any[]).map((x) => [String(x._id), x]));
      bundle = {
        components: comps.map((c) => ({ name: pById.get(String(c.productId))?.name ?? c.name ?? 'Item', image: pById.get(String(c.productId))?.images?.[0] ?? null, quantity: c.quantity })),
        available: bundleAvailability(comps, vById),
      };
    }

    return {
      message: 'Product fetched successfully',
      success: true,
      data: {
        product: productWithSeller,
        variants: publicVariants,
        defaultVariant: publicDefaultVariant,
        bundle,
      },
    };
  }
  async getVariantById(variantId: string, storeId?: string) {
    const productModel = this.databaseService.repositories.productModel;
    const productVariantModel =
      this.databaseService.repositories.productVariantModel;
    const sellerModel = this.databaseService.repositories.sellerModel;

    // 1️⃣ Get variant
    const variant = await productVariantModel
      .findOne({
        _id: variantId,
        status: 'active',
        isDelete: false,
      })
      .lean();

    if (!variant) {
      return {
        message: 'Variant not found',
        success: false,
        data: null,
      };
    }

    // 2️⃣ Get product using variant.productId
    const product = await productModel
      .findOne({
        _id: variant.productId,
        status: 'active',
        isDelete: false,
      })
      .lean();

    if (!product) {
      return {
        message: 'Product not found',
        success: false,
        data: null,
      };
    }

    // Same cross-store guard as getProductById.
    if (storeId && product.storeId && product.storeId !== storeId) {
      return {
        message: 'Variant not found',
        success: false,
        data: null,
      };
    }

    // 3️⃣ Get seller name
    const seller = await sellerModel
      .findOne({
        _id: product.sellerId,
      })
      .select('name')
      .lean();

    const productWithSeller = this.sanitizeDigitalForPublicView({
      ...product,
      ...((await this.keysSoldOut(product)) ? { keysSoldOut: true } : {}),
      // "Members only": tells the product page which plan unlocks buying (the storefront shows a join notice instead of a dead button).
      ...((product as any).requiresPlan && this.membersGate
        ? { membersOnly: (await this.membersGate.plan(String(product.storeId), String((product as any).requiresPlan))) ?? { id: String((product as any).requiresPlan), name: 'this membership' } }
        : {}),
      sellerName: seller ? seller.name : null,
    });

    // Real fix — this is a fully public, unauthenticated route (no
    // JwtAuthGuard at all, used for buyer-facing product pages); the raw
    // `.lean()` variant previously included `costPrice` (a seller's own
    // margin data) with no sanitization at all, unlike `product` above
    // (which already goes through `sanitizeDigitalForPublicView`). Found
    // while building the staff-facing `products.view_cost` permission split
    // — that split would have been cosmetic if the same cost figure leaked
    // to any anonymous caller regardless of permission.
    const { costPrice: _costPrice, costPriceMinor: _costPriceMinor, ...publicVariant } = variant as any;

    return {
      message: 'Variant & Product fetched successfully',
      success: true,
      data: {
        variant: publicVariant,
        product: productWithSeller,
      },
    };
  }

  // ─── NEW APIS ───────────────────────────────────────────────────────────────

  /** Resolves and validates the `categoryId` a product is saved under.
   *  Categories are now store-scoped (a seller builds their own tree,
   *  entirely at their own discretion — see CategoriesService) instead of
   *  every product being forced onto the store's single fixed legacy root.
   *  Accepts either: a category the seller created for THIS store
   *  (`category.storeId === storeId`), or a legacy global/admin category
   *  (`category.storeId` null) — the latter kept only so a pre-existing
   *  store that still has an old `store.categoryId` root, or a product
   *  request that hasn't been updated to the new picker yet, keeps working
   *  unchanged. Falls back to the store's legacy `categoryId` only when the
   *  request sends none at all. */
  private async resolveProductCategoryId(
    storeId: string,
    legacyStoreCategoryId: string | null,
    requestedCategoryId?: string,
  ): Promise<string> {
    const categoryId = requestedCategoryId || legacyStoreCategoryId;
    if (!categoryId) {
      throw new BadRequestException(
        'Select a category for this product — create one from your store\'s Categories page first.',
      );
    }
    if (!isValidObjectId(categoryId)) {
      throw new BadRequestException('Invalid category selected');
    }
    const category = await this.databaseService.repositories.categoryModel.findOne({
      _id: categoryId,
      status: 'active',
      isDelete: false,
    });
    if (!category) {
      throw new BadRequestException('Selected category not found');
    }
    const belongsToStore = !category.storeId || String(category.storeId) === String(storeId);
    if (!belongsToStore) {
      throw new ForbiddenException('That category does not belong to your store');
    }
    return categoryId;
  }

  /**
   * Shipping profile a product is assigned to. Empty / the General profile / unknown-or-foreign id => null
   * (= General). A real custom profile of THIS store => its id.
   */
  private async resolveShippingProfileId(storeId: string, raw: unknown): Promise<string | null> {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw !== 'string' || !isValidObjectId(raw)) throw new BadRequestException('Invalid shipping profile');
    const profile: any = await this.databaseService.repositories.shippingProfileModel
      .findOne({ _id: raw, storeId, isDelete: false })
      .select('isGeneral')
      .lean();
    if (!profile) throw new BadRequestException('Shipping profile not found');
    return profile.isGeneral ? null : String(profile._id);
  }

  // ── Shared helpers for the write paths below ──────────────────────────────

  private withTransaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
    return this.connection.transaction(fn);
  }

  /** Digital bundle members must be live digital products of THIS store and not bundles themselves (no nesting). */
  private async assertBundleMembers(storeId: string, ids: string[], selfId: string): Promise<void> {
    if (!ids.length) return;
    const found: any[] = await this.databaseService.repositories.productModel
      .find({ _id: { $in: ids }, storeId, type: 'digital', isDelete: false }).select('digital.bundleProductIds').lean();
    if (found.length !== ids.length) throw new BadRequestException('A bundle can only hold digital products of your own store');
    if (ids.includes(String(selfId))) throw new BadRequestException('A bundle cannot contain itself');
    if (found.some((p) => (p.digital?.bundleProductIds ?? []).length > 0)) throw new BadRequestException('A product that is already a bundle cannot be put inside another bundle');
  }

  /** A Mongo duplicate-key error (a concurrent request won the race) becomes a readable 409 instead of a raw 500. */
  private async rethrowDuplicate(err: any): Promise<never> {
    const bc = await barcodeConflictFromDuplicate(this.databaseService.repositories as any, err);
    if (bc) throw bc;
    if (err?.code === 11000) {
      const pattern = JSON.stringify(err?.keyPattern ?? err?.message ?? '');
      if (pattern.includes('sku')) {
        throw new ConflictException('A SKU is already used by another product in your store — SKUs must be unique.');
      }
      if (pattern.includes('slug')) {
        throw new ConflictException('A product with this name was just created — please try again.');
      }
    }
    throw err;
  }

  /** Every given SKU must be free inside the store (live variants only). `exceptProductId` lets a product keep its own SKUs. */
  private async assertSkusFree(storeId: string, skus: string[], exceptProductId?: string): Promise<void> {
    if (skus.length === 0) return;
    const filter: any = { storeId, sku: { $in: skus }, isDelete: false };
    if (exceptProductId) filter.productId = { $ne: exceptProductId };
    const clash: any = await this.databaseService.repositories.productVariantModel.findOne(filter).select('sku').lean();
    if (clash) throw new ConflictException(`SKU "${clash.sku}" is already used by another variant in your store — SKUs must be unique.`);
  }

  /**
   * The plan-limit pre-check is a count-then-insert and so can be beaten by two simultaneous creates. After the create is
   * committed we count again; if the store ended up over its limit this product is the one that crossed it, so it is removed
   * again and the caller is told (nothing was visible to buyers: it was created a moment ago, normally as a draft).
   */
  private async enforceProductLimitAfterCreate(storeId: string, productId: string): Promise<void> {
    if (!(await this.entitlementsService.isOverProductLimit(storeId))) return;
    const { productModel, productVariantModel } = this.databaseService.repositories;
    await productVariantModel.deleteMany({ productId });
    await productModel.deleteOne({ _id: productId });
    throw new BadRequestException('Product limit reached for your current plan — upgrade your platform plan to add more products.');
  }

  /** Validates + normalises one variant from a create request. Everything the database stores for a variant comes out of here. */
  private prepareVariantInput(v: any) {
    if (!v || typeof v !== 'object') throw new BadRequestException('Every variant must be an object');
    if (v.price === undefined || v.price === null) throw new BadRequestException('Every variant requires a price');
    const price = assertMoney(v.price, 'Price');
    const compareAtPrice = v.compareAtPrice === undefined || v.compareAtPrice === null ? null : assertMoney(v.compareAtPrice, 'Compare-at price');
    const unlimitedStock = !!v.unlimitedStock;
    const stock = v.stock === undefined || v.stock === null ? 0 : assertStockQuantity(v.stock);
    try {
      validateOptions(v.options);
    } catch (e: any) {
      throw new BadRequestException(e.message);
    }
    const customs = parseCustomsInput(v);
    if (customs.error) throw new BadRequestException(customs.error);
    return {
      price,
      compareAtPrice,
      stock: unlimitedStock ? 0 : stock,
      unlimitedStock,
      allowBackorder: !!v.allowBackorder,
      options: v.options ?? [],
      shippingWeight: v.shippingWeight ?? null,
      length: toDimensionCm(v.length),
      width: toDimensionCm(v.width),
      height: toDimensionCm(v.height),
      customs: { countryOfOrigin: null, hsCode: null, customsDescription: null, ...customs.value },
      taxable: v.taxable !== false,
      images: normalizeImages(v.images),
      videoUrl: normalizeVideoUrl(v.videoUrl),
      sku: normalizeSku(v.sku),
      barcode: normalizeBarcode(v.barcode),
      isDefault: v.isDefault === true,
    };
  }

  /** Redirect old product URLs to the new one after a rename (Shopify does the same), so shared links and search results keep working. */
  private async recordSlugRedirect(storeId: string, oldSlug: string, newSlug: string): Promise<void> {
    if (!oldSlug || !newSlug || oldSlug === newSlug) return;
    try {
      const { seoRedirectModel } = this.databaseService.repositories;
      const from = `/product/${oldSlug}`;
      const to = `/product/${newSlug}`;
      // renaming back to a slug that has an old redirect would otherwise create a loop
      await seoRedirectModel.deleteOne({ storeId, source: to });
      await seoRedirectModel.updateOne(
        { storeId, source: from },
        { $set: { destination: to, statusCode: 301, isActive: true, isDelete: false } },
        { upsert: true },
      );
      // earlier redirects that pointed at the old slug now go straight to the new one (no chains)
      await seoRedirectModel.updateMany({ storeId, destination: from }, { $set: { destination: to } });
    } catch {
      /* a failed redirect must never fail the rename */
    }
  }

  async addPhysicalProduct(sellerId: string, body: any) {
    const { storeModel, sellerModel, productModel, productVariantModel } = this.databaseService.repositories;

    const seller = await sellerModel.findOne({ _id: sellerId, status: 'active', isDelete: false });
    if (!seller) throw new UnauthorizedException('Unauthorized seller');

    const {
      storeId,
      categoryId: requestedCategoryId,
      subCategoryId,
      isListedOnSolvexo,
      variants,
      shippingProfileId: requestedShippingProfileId,
    } = body ?? {};

    if (!storeId) throw new BadRequestException('storeId is required');

    const store = await storeModel.findOne({ _id: storeId, sellerId, isDelete: false });
    if (!store) throw new BadRequestException('Store not found');
    if (store.status !== 'active') throw new BadRequestException('Your store is not active');

    // No product-type gate: the onboarding answer never restricts what can be sold. The capability is switched on
    // (additively) once the product has actually been created — see ensureStoreSellsType below.
    await this.entitlementsService.assertCanCreateProduct(storeId);

    const name = normalizeName(body.name);
    const description = normalizeDescription(body.description);
    const shortDescription = normalizeShortDescription(body.shortDescription);
    const tabs = normalizeProductTabs(body.tabs);
    const sizeChart = normalizeSizeChart(body.sizeChart);
    let images = normalizeImages(body.images);
    const tags = normalizeTags(body.tags);
    const status = normalizeStatus(body.status);
    const scheduledAt = resolveScheduledAt(status, body.scheduledAt);

    if (!Array.isArray(variants) || variants.length === 0) {
      throw new BadRequestException('At least one variant is required');
    }
    if (variants.length > MAX_VARIANTS_PER_PRODUCT) {
      throw new BadRequestException(`A product can have at most ${MAX_VARIANTS_PER_PRODUCT} variants`);
    }
    const prepared = variants.map((v: any) => this.prepareVariantInput(v));
    // One source of truth: a variant photo is always a product photo; a simple product's hidden default variant keeps none.
    const linked = reconcileVariantImages(images, prepared);
    images = linked.images;
    prepared.forEach((p, i) => { p.images = linked.variantImages[i]; });
    const nameSets = new Set(prepared.map((v) => optionNameSet(v.options)));
    if (nameSets.size > 1) throw new BadRequestException('All variants must use the same attributes');
    const keys = prepared.map((v) => optionsKey(v.options));
    if (new Set(keys).size !== keys.length) {
      throw new BadRequestException('Duplicate variants — each must have a unique combination of attributes');
    }
    if (prepared.filter((v) => v.isDefault).length > 1) {
      throw new BadRequestException('Only one variant may be marked as default');
    }
    const duplicatedSku = findDuplicateSku(prepared.map((v) => v.sku));
    if (duplicatedSku) throw new BadRequestException(`SKU "${duplicatedSku}" is used by more than one variant`);
    const explicitSkus = prepared.map((v) => v.sku).filter((s): s is string => !!s);
    await this.assertSkusFree(String(storeId), explicitSkus);
    await assertBarcodesFreeInStore(this.databaseService.repositories as any, String(storeId), prepared.map((v) => v.barcode));

    const categoryId = await this.resolveProductCategoryId(storeId, store.categoryId, requestedCategoryId);
    const shippingProfileId = await this.resolveShippingProfileId(storeId, requestedShippingProfileId);

    const productId = new Types.ObjectId();
    const missing = prepared.filter((v) => !v.sku);
    const generated = generateSkus(String(productId), missing.length, explicitSkus);
    missing.forEach((v, i) => { v.sku = generated[i]; });
    const defaultIndex = prepared.findIndex((v) => v.isDefault);
    const slug = await generateUniqueSlug(productModel, name, { scope: { storeId } });

    let created: { product: any; variants: any[] };
    try {
      created = await this.withTransaction(async (session) => {
        const [product] = await (productModel as any).create(
          [{
            _id: productId,
            sellerId,
            storeId: store._id.toString(),
            name,
            slug,
            description,
            shortDescription,
            tabs,
            ...(sizeChart ? { sizeChart } : {}),
            optionSwatches: normalizeOptionSwatches(body.optionSwatches),
            supplierId: await this.resolveSupplierId(storeId, body.supplierId),
            shippingProfileId,
            ...parseSellingOptions(body),
            requiresPlan: body.requiresPlan === undefined ? null : await this.resolveRequiresPlan(String(storeId), body.requiresPlan),
            quantityOffers: normalizeQuantityTiers(body.quantityOffers),
            productType: 'physical',
            type: 'physical',
            categoryId,
            subCategoryId: subCategoryId ?? null,
            images,
            imageAlts: normalizeImageAlts(body.imageAlts, images),
            videoUrl: normalizeVideoUrl(body.videoUrl),
            moreVideos: normalizeMoreVideos(body.moreVideos),
            videoFirst: body.videoFirst === true,
            tags,
            digital: null,
            isListedOnSolvexo: isListedOnSolvexo ?? false,
            status,
            scheduledAt,
          }],
          { session },
        );
        const docs = prepared.map((v, index) => ({
          productId: String(productId),
          storeId: store._id.toString(),
          sku: v.sku,
          barcode: v.barcode,
          price: v.price,
          // Stamped from the owning store's own pricing currency — never client-supplied (see Store.baseCurrency).
          currency: store.baseCurrency,
          compareAtPrice: v.compareAtPrice,
          options: v.options,
          stock: v.stock,
          unlimitedStock: v.unlimitedStock,
          allowBackorder: v.allowBackorder,
          shippingWeight: v.shippingWeight,
          length: v.length,
          width: v.width,
          height: v.height,
          ...v.customs,
          taxable: v.taxable,
          images: v.images,
          isDefault: defaultIndex === -1 ? index === 0 : index === defaultIndex,
        }));
        const createdVariants = await productVariantModel.insertMany(docs, { session });
        return { product, variants: createdVariants };
      });
    } catch (err) {
      throw await this.rethrowDuplicate(err);
    }

    await this.enforceProductLimitAfterCreate(String(storeId), String(productId));
    await this.ensureStoreSellsType(store, StoreProductType.PHYSICAL_PRODUCTS);

    const defaultVariant = created.variants.find((v: any) => v.isDefault) || created.variants[0] || null;
    return {
      success: true,
      message: 'Physical product created successfully',
      data: { product: created.product, variants: created.variants, defaultVariant },
    };
  }

  /**
   * M4: publish a new version of one digital file. The array slot (fileIndex) stays, so every
   * DigitalAccess / order that points at it automatically serves the latest version; the old
   * version is kept in file.history. Returns the saved file (without history urls).
   */
  async publishDigitalFileVersion(sellerId: string, productId: string, fileIndex: number, body: any) {
    const { productModel } = this.databaseService.repositories;
    const product: any = await productModel.findOne({ _id: productId, sellerId, isDelete: false });
    if (!product || product.type !== 'digital' || !product.digital?.files?.[fileIndex]) throw new NotFoundException('File not found');
    const old = product.digital.files[fileIndex];
    if (old.archived) throw new BadRequestException('This file was removed');

    const next = normalizeDigital({ files: [{ ...(old.toObject?.() ?? old), ...pickNewFile(body) }] }, { files: [] }).files[0];
    const version = body?.version ? String(body.version).trim().slice(0, 30) : null;
    const changelog = body?.changelog ? String(body.changelog).trim().slice(0, 1000) : null;
    if (!version) throw new BadRequestException('version is required');
    if (version === old.version) throw new BadRequestException('Use a new version number');

    const history = [
      ...(old.history ?? []).slice(-49),
      { url: old.url, name: old.name, size: old.size ?? null, mimeType: old.mimeType ?? null, version: old.version ?? null, changelog: old.changelog ?? null, replacedAt: new Date() },
    ];
    const set: any = {
      [`digital.files.${fileIndex}.url`]: next.url,
      [`digital.files.${fileIndex}.name`]: next.name,
      [`digital.files.${fileIndex}.size`]: next.size,
      [`digital.files.${fileIndex}.mimeType`]: next.mimeType,
      [`digital.files.${fileIndex}.version`]: version,
      [`digital.files.${fileIndex}.changelog`]: changelog,
      [`digital.files.${fileIndex}.updatedAt`]: new Date(),
      [`digital.files.${fileIndex}.history`]: history,
    };
    await productModel.updateOne({ _id: productId, sellerId }, { $set: set });
    await this.refreshDigitalPreview(productId, fileIndex);
    return { success: true, data: { fileIndex, version, name: next.name, storeId: String(product.storeId), productName: product.name, changelog } };
  }

  /**
   * Digital "versions": replaces the variant list of a digital product (Basic / Pro, ePub / PDF ...).
   * Each version = one variant with its own price and `digitalFileIndexes` (empty = every file).
   * Rows with an id update that variant, rows without one create it, variants not sent are soft-deleted
   * (their SKU is freed; buyers keep access through the DigitalAccess scope they were granted).
   */
  async setDigitalVersions(sellerId: string, productId: string, body: any) {
    const { productModel, productVariantModel } = this.databaseService.repositories;
    const product: any = await productModel.findOne({ _id: productId, sellerId, isDelete: false }).lean();
    if (!product || product.type !== 'digital') throw new NotFoundException('Digital product not found');
    const storeId = String(product.storeId);
    const liveIdx = (product.digital?.files ?? []).map((f: any, i: number) => (f?.archived ? -1 : i)).filter((i: number) => i >= 0);
    const { versions, named } = parseDigitalVersions(body?.versions, liveIdx);

    const existing: any[] = await productVariantModel.find({ productId: String(productId), isDelete: false }).lean();
    const byId = new Map(existing.map((v) => [String(v._id), v]));
    for (const v of versions) if (v.id && !byId.has(v.id)) throw new BadRequestException('A version does not belong to this product');
    const keepIds = new Set(versions.filter((v) => v.id).map((v) => v.id as string));
    const toRemove = existing.filter((v) => !keepIds.has(String(v._id)));

    const fresh = versions.filter((v) => !v.id);
    const taken = [...existing.map((v) => v.sku).filter(Boolean)];
    const newSkus = generateSkus(String(productId), fresh.length, taken, existing.length + 1);
    const currency = existing[0]?.currency;
    if (!currency) throw new BadRequestException('Product has no variant to copy the currency from');
    const option = (name: string) => (named ? [{ name: VERSION_OPTION_NAME, value: name }] : []);

    try {
      await this.withTransaction(async (session) => {
        let skuAt = 0;
        for (const [i, v] of versions.entries()) {
          const common = {
            price: v.price,
            compareAtPrice: v.compareAtPrice,
            options: option(v.name),
            digitalFileIndexes: v.fileIndexes,
            unlimitedStock: true,
            isDefault: i === 0,
          };
          if (v.id) {
            await productVariantModel.updateOne({ _id: v.id, productId: String(productId) }, { $set: common }, { session });
          } else {
            await (productVariantModel as any).create(
              [{ ...common, productId: String(productId), storeId, sku: newSkus[skuAt++], currency, stock: 0, shippingWeight: null, images: [] }],
              { session },
            );
          }
        }
        if (toRemove.length) {
          await productVariantModel.updateMany({ _id: { $in: toRemove.map((v) => v._id) } }, { $set: { isDelete: true, isDefault: false } }, { session });
        }
      });
    } catch (err) {
      throw await this.rethrowDuplicate(err);
    }

    await this.redisService.del(`seo:meta:product:${productId}`).catch(() => undefined);
    void StorefrontCachePurgeService.purge(storeId);
    return { success: true, data: { count: versions.length } };
  }

  async addDigitalProduct(sellerId: string, body: any) {
    const { storeModel, sellerModel, productModel, productVariantModel } = this.databaseService.repositories;

    const seller = await sellerModel.findOne({ _id: sellerId, status: 'active', isDelete: false });
    if (!seller) throw new UnauthorizedException('Unauthorized seller');

    const {
      storeId,
      productType,
      categoryId: requestedCategoryId,
      subCategoryId,
      isListedOnSolvexo,
      digital,
      educationLevel,
      customLevel,
    } = body ?? {};

    if (!storeId) throw new BadRequestException('storeId is required');

    const store = await storeModel.findOne({ _id: storeId, sellerId, isDelete: false });
    if (!store) throw new BadRequestException('Store not found');
    if (store.status !== 'active') throw new BadRequestException('Your store is not active');

    // Same rule as physical: never blocked by the onboarding answer; the capability is enabled once the product exists.
    await this.entitlementsService.assertCanCreateProduct(storeId);

    const name = normalizeName(body.name);
    const description = normalizeDescription(body.description);
    const shortDescription = normalizeShortDescription(body.shortDescription);
    const tabs = normalizeProductTabs(body.tabs);
    const sizeChart = normalizeSizeChart(body.sizeChart);
    const images = normalizeImages(body.images);
    const tags = normalizeTags(body.tags);
    const status = normalizeStatus(body.status);
    const scheduledAt = resolveScheduledAt(status, body.scheduledAt);
    if (body.price === undefined || body.price === null) throw new BadRequestException('Price is required');
    const price = assertMoney(body.price, 'Price');
    const compareAtPrice = body.compareAtPrice === undefined || body.compareAtPrice === null ? null : assertMoney(body.compareAtPrice, 'Compare-at price');

    const finalProductType = productType === 'educational' ? 'educational' : 'digital';

    // Tier-1/Tier-2 education taxonomy — required only for educational products.
    let finalEducationLevel: string | null = null;
    let normalizedFields: { customLevel: string | null; normalizedCustomLevel: string | null } = {
      customLevel: null,
      normalizedCustomLevel: null,
    };
    if (finalProductType === 'educational') {
      if (!educationLevel || !EDUCATION_LEVEL_VALUES.includes(educationLevel)) {
        throw new BadRequestException(`educationLevel is required and must be one of: ${EDUCATION_LEVEL_VALUES.join(', ')}`);
      }
      finalEducationLevel = educationLevel;
      if (educationLevel === EducationLevel.OTHER) {
        if (!customLevel || !String(customLevel).trim()) {
          throw new BadRequestException('customLevel is required when educationLevel is "other"');
        }
        const normalized = await this.educationLevelService.normalizeCustomLevel(String(customLevel));
        normalizedFields = { customLevel: normalized.customLevel, normalizedCustomLevel: normalized.normalizedCustomLevel };
      }
    }

    const categoryId = await this.resolveProductCategoryId(storeId, store.categoryId, requestedCategoryId);
    // Prepared BEFORE the transaction: it can upload/derive a preview file, which must not hold a transaction open.
    const normalizedDigital = digital ? normalizeDigital(digital) : null;
    if (normalizedDigital?.licenseKeys?.enabled) await this.entitlementsService.assertFeatureAllowed(storeId, 'digitalLicensesAllowed', 'License keys');
    const digitalPayload = normalizedDigital ? await this.prepareDigitalPreview(null, normalizedDigital) : null;

    const productId = new Types.ObjectId();
    await this.assertBundleMembers(String(storeId), normalizedDigital?.bundleProductIds ?? [], String(productId));
    const [sku] = generateSkus(String(productId), 1, []);
    const slug = await generateUniqueSlug(productModel, name, { scope: { storeId } });

    let created: { product: any; defaultVariant: any };
    try {
      created = await this.withTransaction(async (session) => {
        const [product] = await (productModel as any).create(
          [{
            _id: productId,
            sellerId,
            storeId: store._id.toString(),
            name,
            slug,
            description,
            shortDescription,
            tabs,
            ...(sizeChart ? { sizeChart } : {}),
            productType: finalProductType,
            type: 'digital',
            categoryId,
            subCategoryId: subCategoryId ?? null,
            educationLevel: finalEducationLevel,
            customLevel: normalizedFields.customLevel,
            normalizedCustomLevel: normalizedFields.normalizedCustomLevel,
            images,
            imageAlts: normalizeImageAlts(body.imageAlts, images),
            videoUrl: normalizeVideoUrl(body.videoUrl),
            moreVideos: normalizeMoreVideos(body.moreVideos),
            videoFirst: body.videoFirst === true,
            tags,
            digital: digitalPayload,
            ...parseSellingOptions({ vendor: body.vendor, merchantType: body.merchantType }),
            requiresPlan: body.requiresPlan === undefined ? null : await this.resolveRequiresPlan(String(storeId), body.requiresPlan),
            quantityOffers: normalizeQuantityTiers(body.quantityOffers),
            payWhatYouWant: normalizePayWhatYouWant(body.payWhatYouWant),
            isListedOnSolvexo: isListedOnSolvexo ?? false,
            status,
            scheduledAt,
          }],
          { session },
        );
        const [defaultVariant] = await (productVariantModel as any).create(
          [{
            productId: String(productId),
            storeId: store._id.toString(),
            sku,
            price,
            currency: store.baseCurrency,
            compareAtPrice,
            options: [],
            stock: 0,
            // Shopify: a digital product doesn't "Track quantity", so it is never sold out. Key-stock products
            // are limited by their loaded keys instead (see availableKeys in checkout).
            unlimitedStock: true,
            shippingWeight: null,
            images: [],
            isDefault: true,
          }],
          { session },
        );
        return { product, defaultVariant };
      });
    } catch (err) {
      throw await this.rethrowDuplicate(err);
    }

    await this.enforceProductLimitAfterCreate(String(storeId), String(productId));
    await this.ensureStoreSellsType(
      store,
      finalProductType === 'educational' ? StoreProductType.EDUCATIONAL_RESOURCES : StoreProductType.DIGITAL_DOWNLOADS,
    );

    return { success: true, message: 'Digital product created successfully', data: created };
  }

  async getSellerProductById(sellerId: string, productId: string) {
    const { productModel, productVariantModel } =
      this.databaseService.repositories;

    const product = await productModel
      .findOne({
        _id: productId,
        sellerId,
        isDelete: false,
      })
      .lean();

    if (!product) throw new NotFoundException('Product not found');

    const variants = await productVariantModel
      .find({
        productId,
        isDelete: false,
      })
      .lean();

    const defaultVariant =
      variants.find((v: any) => v.isDefault) || variants[0] || null;

    return {
      success: true,
      message: 'Product fetched successfully',
      data: { product, variants, defaultVariant },
    };
  }

  /** A product's preferred supplier must be a live supplier of the same store; empty clears it. */
  private async resolveSupplierId(storeId: string, raw: unknown): Promise<string | null> {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw !== 'string' || !isValidObjectId(raw)) throw new BadRequestException('Supplier not found');
    const found = await this.databaseService.repositories.supplierModel.exists({ _id: raw, storeId, isDelete: false });
    if (!found) throw new BadRequestException('Supplier not found');
    return raw;
  }

  /** What archiving these products would leave pointing at them: open draft orders, open purchase orders, menu links, carts. Read-only. */
  async archiveImpact(sellerId: string, storeId: string, rawIds: string) {
    const ids = String(rawIds ?? '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 200);
    if (!storeId || ids.length === 0) throw new BadRequestException('storeId and ids are required');
    const { storeModel, draftOrderModel, purchaseOrderModel, menuModel, cartModel } = this.databaseService.repositories as any;
    const store = await storeModel.findOne({ _id: storeId, sellerId, isDelete: false }).select('_id').lean();
    if (!store) throw new ForbiddenException('Store not found or unauthorized');
    const [draftOrders, purchaseOrders, menus, carts] = await Promise.all([
      draftOrderModel.countDocuments({ storeId, isDelete: false, status: 'open', 'items.productId': { $in: ids } }),
      purchaseOrderModel.countDocuments({ storeId, isDelete: { $ne: true }, status: { $in: ['draft', 'ordered', 'partially_received'] }, 'items.productId': { $in: ids } }),
      menuModel.countDocuments({ storeId, isDelete: { $ne: true }, $or: [{ 'items.productId': { $in: ids } }, { 'items.children.productId': { $in: ids } }, { 'items.children.children.productId': { $in: ids } }] }),
      this.databaseService.repositories.cartModel.countDocuments({ storeId, isDelete: false, 'items.productId': { $in: ids } }),
    ]);
    return { data: { draftOrders, purchaseOrders, menus, carts, total: draftOrders + purchaseOrders + menus + carts } };
  }

  async getStoreProducts(sellerId: string, storeId: string, query: any) {
    if (!storeId) throw new BadRequestException('storeId is required');

    const { productModel, productVariantModel, storeModel } =
      this.databaseService.repositories;

    const store = await storeModel.findOne({
      _id: storeId,
      sellerId,
      isDelete: false,
    });
    if (!store)
      throw new UnauthorizedException('Store not found or unauthorized');

    const page = parseInt(query.page) || 1;
    // Default 10 per page; pickers/exports may ask for more (capped). Search + sort now run server-side.
    const limit = Math.min(Math.max(parseInt(query.limit) || 10, 1), 1000);
    const skip = (page - 1) * limit;

    const filter = await buildStoreProductFilter({ productVariantModel }, storeId, sellerId, query);

    const total = await productModel.countDocuments(filter);
    const totalPages = Math.ceil(total / limit);

    const products = await productModel
      .find(filter)
      .sort(productSort(query.sort))
      .skip(skip)
      .limit(limit)
      .lean();

    const productIds = products.map((p: any) => p._id.toString());
    const allVariants = await productVariantModel
      .find({ productId: { $in: productIds }, isDelete: false })
      .lean();

    const variantMap: Record<string, any[]> = {};
    for (const v of allVariants) {
      if (!variantMap[v.productId]) variantMap[v.productId] = [];
      variantMap[v.productId].push(v);
    }

    const data = products.map((product: any) => ({
      ...product,
      variants: variantMap[product._id.toString()] || [],
    }));

    return {
      success: true,
      data: {
        pagination: { page, limit, totalPages, total },
        products: data,
      },
    };
  }

  async editProduct(sellerId: string, body: any) {
    const { productModel, productVariantModel, sellerModel } = this.databaseService.repositories;

    const {
      productId,
      name,
      description,
      categoryId: requestedCategoryId,
      subCategoryId,
      images,
      tags,
      isListedOnSolvexo,
      status,
      scheduledAt,
      digital,
      educationLevel,
      customLevel,
      price,
      compareAtPrice,
      templateKey,
      complementaryProductIds,
      shippingProfileId: requestedShippingProfileId,
    } = body ?? {};

    if (!productId) throw new BadRequestException('productId is required');
    if (!isValidObjectId(productId)) throw new BadRequestException('Invalid productId');

    const seller = await sellerModel.findOne({ _id: sellerId, status: 'active', isDelete: false });
    if (!seller) throw new UnauthorizedException('Unauthorized seller');

    const product = await productModel.findOne({ _id: productId, isDelete: false });
    if (!product) throw new BadRequestException('Product not found');
    if (product.sellerId !== sellerId) throw new UnauthorizedException('You are not authorized to edit this product');

    const productUpdate: any = {};
    const productUnset: Record<string, 1> = {};
    let renamedFrom: string | null = null;

    if (name !== undefined) {
      const cleanName = normalizeName(name);
      if (cleanName !== product.name) {
        productUpdate.name = cleanName;
        // A URL handle the seller chose themselves (Search engine listing) stays when the name changes.
        if (!product.slugCustom) {
          productUpdate.slug = await generateUniqueSlug(productModel, cleanName, { excludeId: productId, scope: { storeId: product.storeId } });
          renamedFrom = product.slug ?? null;
        }
      }
    }

    if (description !== undefined) productUpdate.description = normalizeDescription(description);
    if (body.shortDescription !== undefined) productUpdate.shortDescription = normalizeShortDescription(body.shortDescription);
    if (body.tabs !== undefined) productUpdate.tabs = normalizeProductTabs(body.tabs);
    if (body.sizeChart !== undefined) {
      const sc = normalizeSizeChart(body.sizeChart);
      if (sc) productUpdate.sizeChart = sc; else productUnset.sizeChart = 1;
    }
    if (body.optionSwatches !== undefined) productUpdate.optionSwatches = normalizeOptionSwatches(body.optionSwatches);
    if (body.supplierId !== undefined) productUpdate.supplierId = await this.resolveSupplierId(String(product.storeId), body.supplierId);
    if (requestedCategoryId !== undefined) {
      productUpdate.categoryId = await this.resolveProductCategoryId(String(product.storeId), null, requestedCategoryId);
    }
    if (subCategoryId !== undefined) productUpdate.subCategoryId = subCategoryId;
    if (images !== undefined) productUpdate.images = normalizeImages(images);
    // Descriptions follow the photos: a removed photo drops its description even when the form sent none.
    if (body?.imageAlts !== undefined || images !== undefined) {
      productUpdate.imageAlts = normalizeImageAlts(body?.imageAlts ?? (product as any).imageAlts, productUpdate.images ?? (product as any).images ?? []);
    }
    if (body?.videoUrl !== undefined) productUpdate.videoUrl = normalizeVideoUrl(body.videoUrl);
    if (body?.moreVideos !== undefined) productUpdate.moreVideos = normalizeMoreVideos(body.moreVideos);
    if (body?.videoFirst !== undefined) productUpdate.videoFirst = body.videoFirst === true;
    if (tags !== undefined) productUpdate.tags = normalizeTags(tags);
    if (isListedOnSolvexo !== undefined) productUpdate.isListedOnSolvexo = !!isListedOnSolvexo;
    if (templateKey !== undefined) productUpdate.templateKey = templateKey;
    if (complementaryProductIds !== undefined) {
      const wanted = normalizeComplementaryIds(complementaryProductIds, String(productId));
      // Only this store's own, live products — never another seller's.
      const owned = wanted.length
        ? await productModel.find({ _id: { $in: wanted }, storeId: product.storeId, isDelete: false }).select('_id').lean()
        : [];
      const ownedIds = new Set(owned.map((p: any) => String(p._id)));
      productUpdate.complementaryProductIds = wanted.filter(id => ownedIds.has(id));
    }
    if (requestedShippingProfileId !== undefined && product.type === 'physical') {
      productUpdate.shippingProfileId = await this.resolveShippingProfileId(String(product.storeId), requestedShippingProfileId);
    }
    Object.assign(productUpdate, parseSellingOptions(body, product as any));
    if (body.quantityOffers !== undefined) productUpdate.quantityOffers = normalizeQuantityTiers(body.quantityOffers);
    if (body.requiresPlan !== undefined) {
      productUpdate.requiresPlan = await this.resolveRequiresPlan(String(product.storeId), body.requiresPlan, String(productId));
    }
    if (body.payWhatYouWant !== undefined && product.type === 'digital') {
      productUpdate.payWhatYouWant = normalizePayWhatYouWant(body.payWhatYouWant, (product as any).payWhatYouWant);
    }
    if (status !== undefined) {
      const nextStatus = normalizeStatus(status);
      if (nextStatus === 'active' || nextStatus === 'scheduled') {
        // A product with no live variant has nothing to sell — never let it go live (or be scheduled).
        const liveVariants = await productVariantModel.countDocuments({ productId, isDelete: false });
        if (liveVariants === 0) throw new BadRequestException('Add at least one variant before publishing this product');
      }
      productUpdate.status = nextStatus;
      productUpdate.scheduledAt = resolveScheduledAt(nextStatus, scheduledAt);
    } else if (scheduledAt !== undefined && product.status === 'scheduled') {
      productUpdate.scheduledAt = resolveScheduledAt('scheduled', scheduledAt);
    }
    if (digital !== undefined && product.type === 'digital') {
      const nextDigital = normalizeDigital(digital, product.digital);
      await this.assertBundleMembers(String(product.storeId), nextDigital?.bundleProductIds ?? [], String(productId));
      // A product that other bundles contain cannot itself become a bundle (no nesting).
      if ((nextDigital?.bundleProductIds ?? []).length > 0 && (await this.databaseService.repositories.productModel.exists({ type: 'digital', isDelete: false, 'digital.bundleProductIds': String(productId) }))) {
        throw new BadRequestException('This product is part of another bundle, so it cannot be a bundle itself');
      }
      // Switching license keys ON is a plan feature; leaving them on (or switching off) for a store that downgraded is always allowed.
      if (nextDigital?.licenseKeys?.enabled && !product.digital?.licenseKeys?.enabled) {
        await this.entitlementsService.assertFeatureAllowed(String(product.storeId), 'digitalLicensesAllowed', 'License keys');
      }
      productUpdate.digital = await this.prepareDigitalPreview(product.digital?.preview, nextDigital);
    }

    if (educationLevel !== undefined && product.productType === 'educational') {
      if (!EDUCATION_LEVEL_VALUES.includes(educationLevel)) {
        throw new BadRequestException(`educationLevel must be one of: ${EDUCATION_LEVEL_VALUES.join(', ')}`);
      }
      productUpdate.educationLevel = educationLevel;
    }
    if (product.productType === 'educational') {
      const effectiveLevel = productUpdate.educationLevel ?? product.educationLevel;
      if (effectiveLevel === EducationLevel.OTHER) {
        if (customLevel !== undefined) {
          if (!String(customLevel).trim()) {
            throw new BadRequestException('customLevel is required when educationLevel is "other"');
          }
          const normalized = await this.educationLevelService.normalizeCustomLevel(String(customLevel));
          productUpdate.customLevel = normalized.customLevel;
          productUpdate.normalizedCustomLevel = normalized.normalizedCustomLevel;
        } else if (!product.customLevel) {
          throw new BadRequestException('customLevel is required when educationLevel is "other"');
        }
      } else if (productUpdate.educationLevel !== undefined) {
        productUpdate.customLevel = null;
        productUpdate.normalizedCustomLevel = null;
      }
    }

    // Digital/educational products still have exactly one (default) variant and no dedicated variant-management endpoints —
    // price/compareAtPrice edits for them stay routed through here. Physical products manage price per-variant exclusively
    // via the product-variants module.
    const variantUpdate: any = {};
    if (product.type !== 'physical') {
      if (price !== undefined) variantUpdate.price = assertMoney(price, 'Price');
      if (compareAtPrice !== undefined) variantUpdate.compareAtPrice = compareAtPrice === null ? null : assertMoney(compareAtPrice, 'Compare-at price');
    }

    // Pre-edit default variant — only read when the edit touches variant fields, so the activity log can show price before → after.
    const variantBefore = Object.keys(variantUpdate).length > 0
      ? await productVariantModel.findOne({ productId, isDefault: true, isDelete: false }).lean().catch(() => null)
      : null;

    let updatedProduct: any = product;
    let updatedVariant: any;
    try {
      await this.withTransaction(async (session) => {
        if (Object.keys(productUpdate).length > 0 || Object.keys(productUnset).length > 0) {
          // Scoped by seller as well as id: the write itself can never touch someone else's product.
          updatedProduct = await productModel.findOneAndUpdate(
            { _id: productId, isDelete: false, sellerId },
            {
              ...(Object.keys(productUpdate).length > 0 ? { $set: productUpdate } : {}),
              ...(Object.keys(productUnset).length > 0 ? { $unset: productUnset } : {}),
            },
            { new: true, session },
          );
          if (!updatedProduct) throw new ConflictException('This product was just deleted or changed — refresh and try again');
        }
        if (Object.keys(variantUpdate).length > 0) {
          updatedVariant = await productVariantModel.findOneAndUpdate(
            { productId, isDefault: true, isDelete: false },
            { $set: variantUpdate },
            { new: true, session },
          );
        }
      });
    } catch (err) {
      throw await this.rethrowDuplicate(err);
    }

    if (renamedFrom) await this.recordSlugRedirect(String(product.storeId), renamedFrom, productUpdate.slug);

    // A photo removed from the gallery can no longer be linked to a variant.
    if (productUpdate.images !== undefined) {
      const gone = removedImages((product as any).images ?? [], productUpdate.images);
      if (gone.length) await productVariantModel.updateMany({ productId: String(productId), isDelete: false }, { $pull: { images: { $in: gone } } });
    }

    const changed = [...Object.keys(productUpdate), ...Object.keys(variantUpdate)];
    if (changed.length > 0) {
      // Before → after for every field that really changed (long text is clipped) — shown in the activity detail and the CSV export.
      const changes = [
        ...diffFields(product.toObject?.() ?? product, productUpdate, Object.keys(productUpdate).filter((k) => !['updatedAt', 'slugHistory'].includes(k))),
        ...diffFields(variantBefore, variantUpdate, Object.keys(variantUpdate)),
      ];
      void this.activityLogService.log({
        storeId: String(product.storeId),
        category: 'products',
        action: 'product_updated',
        description: `Product "${updatedProduct?.name ?? product.name}" updated (${changed.join(', ')})`,
        actorId: sellerId,
        actorRole: 'seller',
        targetId: String(productId),
        targetType: 'product',
        metadata: changes.length ? { changes } : null,
      } as any);
    }

    void this.redisService.del(`seo:meta:product:${String(productId)}`).catch(() => undefined); // crawler title/description/price follow the edit
    StorefrontCachePurgeService.purge(product.storeId); // the store's cached pages (home, product, collections) show the edit within seconds

    return {
      success: true,
      message: 'Product updated successfully',
      data: { product: updatedProduct, variant: updatedVariant },
    };
  }

  async deleteProduct(sellerId: string, productId: string) {
    const { productModel, sellerModel } = this.databaseService.repositories;
    if (!isValidObjectId(productId)) throw new BadRequestException('Invalid productId');

    const seller = await sellerModel.findOne({ _id: sellerId, status: 'active', isDelete: false });
    if (!seller) throw new UnauthorizedException('Unauthorized seller');

    const product = await productModel.findOne({ _id: productId, isDelete: false });
    if (!product) throw new BadRequestException('Product not found');
    if (product.sellerId !== sellerId) throw new UnauthorizedException('You are not authorized to delete this product');

    await this.withTransaction((session) =>
      softDeleteProducts(this.databaseService.repositories as any, { storeId: String(product.storeId), productIds: [String(productId)], session }),
    );

    void this.activityLogService.log({
      storeId: String(product.storeId),
      category: 'products',
      action: 'product_deleted',
      description: `Product "${product.name}" deleted`,
      actorId: sellerId,
      actorRole: 'seller',
      targetId: String(productId),
      targetType: 'product',
    } as any);

    void this.redisService.del(`seo:meta:product:${String(productId)}`).catch(() => undefined);
    StorefrontCachePurgeService.purge(product.storeId);

    return { success: true, message: 'Product deleted successfully', data: null };
  }

  /**
   * Real "Duplicate" — copies a product and every one of its variants into a brand-new DRAFT product (Shopify's one-click
   * duplicate). The copy is a separate listing, so: it counts against the plan's product limit; every variant gets its own
   * SKU (`<sku>-COPY`, SKUs are unique per store); barcodes are NOT copied (they identify one physical item) and stock starts
   * at 0 (copying counts would invent inventory that does not exist); the whole copy is written in one transaction.
   */
  async duplicateProduct(sellerId: string, productId: string) {
    const { productModel, productVariantModel, sellerModel } = this.databaseService.repositories;
    if (!isValidObjectId(productId)) throw new BadRequestException('Invalid productId');

    const seller = await sellerModel.findOne({ _id: sellerId, status: 'active', isDelete: false });
    if (!seller) throw new UnauthorizedException('Unauthorized seller');

    const original = await productModel.findOne({ _id: productId, isDelete: false });
    if (!original) throw new BadRequestException('Product not found');
    if (original.sellerId !== sellerId) throw new UnauthorizedException('You are not authorized to duplicate this product');

    await this.entitlementsService.assertCanCreateProduct(original.storeId);

    const originalObj: any = original.toObject();
    const { _id: _origId, createdAt: _c, updatedAt: _u, __v: _v, ...copy } = originalObj;
    const newId = new Types.ObjectId();
    copy._id = newId;
    copy.name = `${String(copy.name).slice(0, PRODUCT_LIMITS.nameMax - 7)} (Copy)`;
    copy.slug = await generateUniqueSlug(productModel, copy.name, { scope: { storeId: copy.storeId } });
    copy.status = 'draft';
    copy.scheduledAt = null;
    copy.purchaseCount = 0;
    copy.viewCount = 0;
    copy.isFeatured = false;
    copy.earlyAccessUntil = null;

    const originalVariants: any[] = await productVariantModel.find({ productId, isDelete: false }).sort({ createdAt: 1 }).lean();
    const taken = new Set<string>(
      (await productVariantModel.find({ storeId: copy.storeId, isDelete: false, sku: /-COPY/ }).select('sku').lean()).map((v: any) => v.sku),
    );
    const fallbackSkus = generateSkus(String(newId), originalVariants.length, taken);
    const variantCopies = originalVariants.map((v: any, i: number) => {
      const { _id: _vid, createdAt: _vc, updatedAt: _vu, __v: _vv, ...rest } = v;
      return {
        ...rest,
        productId: String(newId),
        storeId: copy.storeId,
        sku: v.sku ? copySku(v.sku, taken) : fallbackSkus[i],
        barcode: null,
        stock: 0,
        committedStock: 0,
        damagedStock: 0,
        inTransitStock: 0,
      };
    });

    let created: any;
    try {
      created = await this.withTransaction(async (session) => {
        const [product] = await productModel.create([copy], { session });
        if (variantCopies.length > 0) await productVariantModel.insertMany(variantCopies, { session });
        return product;
      });
    } catch (err) {
      throw await this.rethrowDuplicate(err);
    }

    await this.enforceProductLimitAfterCreate(String(copy.storeId), String(newId));

    return { success: true, message: 'Product duplicated', data: created };
  }

  /** Real CSV export of a store's whole product catalog — the Products list
   *  had no bulk export at all (found during the Catalog audit; the CSV
   *  export elsewhere in this area is Product SEO metadata only, a
   *  different thing). Deliberately read-only for this pass — a matching
   *  bulk CSV *import* is a real, separate, larger feature (needs per-row
   *  validation, category resolution, and a clear partial-failure story)
   *  and isn't safe to rush in alongside this. */
  /** GET store-products/:storeId/export — the SAME columns the product import reads, one row per variant
   *  (physical products only), so an exported file can be edited and imported again. See `product-bulk-export.ts`. */
  async exportProductsCsv(sellerId: string, storeId: string, opts: { includeCost?: boolean; format?: string } = {}): Promise<string | Buffer> {
    const { productModel, productVariantModel, storeModel, categoryModel, collectionModel, supplierModel, shippingProfileModel, metafieldDefinitionModel, metafieldValueModel } = this.databaseService.repositories;
    const store = await storeModel.findOne({ _id: storeId, sellerId, isDelete: false });
    if (!store) throw new UnauthorizedException('Store not found or unauthorized');

    const products: any[] = await productModel.find({ storeId, sellerId, isDelete: false, type: 'physical' }).sort({ createdAt: -1 }).lean();
    const productIds = products.map((p) => String(p._id));
    const variants: any[] = await productVariantModel.find({ productId: { $in: productIds }, isDelete: false }).lean();
    const variantsByProduct = new Map<string, any[]>();
    for (const v of variants) {
      const list = variantsByProduct.get(String(v.productId)) ?? [];
      list.push(v);
      variantsByProduct.set(String(v.productId), list);
    }

    // id -> name for categories (and subcategories), suppliers and shipping profiles of this store.
    const nameById = new Map<string, string>();
    const isId = (x: unknown) => /^[a-f0-9]{24}$/i.test(String(x ?? ''));
    const catIds = [...new Set(products.flatMap((p) => [p.categoryId, p.subCategoryId]).filter(isId).map(String))];
    if (catIds.length) for (const c of (await categoryModel.find({ _id: { $in: catIds } }).select('_id name').lean()) as any[]) nameById.set(String(c._id), String(c.name));
    const supIds = [...new Set(products.map((p) => p.supplierId).filter(isId).map(String))];
    if (supIds.length && supplierModel) for (const s of (await supplierModel.find({ _id: { $in: supIds } }).select('_id name').lean()) as any[]) nameById.set(String(s._id), String(s.name));
    const profIds = [...new Set(products.map((p) => p.shippingProfileId).filter(isId).map(String))];
    if (profIds.length && shippingProfileModel) for (const s of (await shippingProfileModel.find({ _id: { $in: profIds } }).select('_id name').lean()) as any[]) nameById.set(String(s._id), String(s.name));

    // Manual collections only (the import cannot add a product to an automatic one).
    const collectionsByProduct = new Map<string, string[]>();
    if (collectionModel) {
      const cols: any[] = await collectionModel.find({ storeId, isDelete: false, type: 'manual' }).select('title name productIds').lean();
      for (const c of cols) {
        const title = String(c.title ?? c.name ?? '').trim();
        if (!title) continue;
        for (const pid of c.productIds ?? []) {
          const list = collectionsByProduct.get(String(pid)) ?? [];
          list.push(title);
          collectionsByProduct.set(String(pid), list);
        }
      }
    }

    // Specs: the first 10 filled custom fields of each product, in field order.
    const [specDefs, specValues] = await Promise.all([
      metafieldDefinitionModel.find({ storeId, ownerResource: 'product' }).sort({ createdAt: 1 }).lean(),
      metafieldValueModel.find({ storeId, ownerResource: 'product', ownerId: { $in: productIds } }).lean(),
    ]);
    const valueByProduct = new Map<string, Map<string, string>>();
    for (const v of specValues as any[]) {
      const m = valueByProduct.get(String(v.ownerId)) ?? new Map<string, string>();
      m.set(`${v.namespace}:${v.key}`, String(v.value ?? ''));
      valueByProduct.set(String(v.ownerId), m);
    }
    const specsByProduct = new Map<string, { name: string; value: string }[]>();
    for (const pid of productIds) {
      const m = valueByProduct.get(pid);
      const filled = (specDefs as any[]).map((d) => ({ name: String(d.name), value: m?.get(`${d.namespace}:${d.key}`) ?? '' })).filter((x) => x.value.trim() !== '');
      if (filled.length) specsByProduct.set(pid, filled);
    }

    const togetherIds = [...new Set(products.flatMap((p) => p.complementaryProductIds ?? []).filter(isId).map(String))];
    const productNameById = new Map<string, string>(products.map((p) => [String(p._id), String(p.name)]));
    const otherIds = togetherIds.filter((id) => !productNameById.has(id));
    if (otherIds.length) for (const p of (await productModel.find({ _id: { $in: otherIds }, storeId, isDelete: false }).select('_id name').lean()) as any[]) productNameById.set(String(p._id), String(p.name));

    const { headers, rows, productIds: rowProductIds } = buildProductExport({ products, variantsByProduct, nameById, collectionsByProduct, specsByProduct, productNameById, includeCost: opts.includeCost === true });
    if (opts.format !== 'xlsx') return toCsv(headers, rows);

    const categories = (await categoryModel.find({ storeId, isDelete: false, status: 'active' }).select('name parentId').lean()) as any[];
    const sheet = buildFormSheetData({
      headers,
      rows,
      productIds: rowProductIds,
      storeOrigin: storefrontOrigin(store),
      categories: [...new Set(categories.filter((c) => !c.parentId).map((c) => String(c.name)))].sort(),
      specNames: (specDefs as any[]).map((d) => String(d.name)),
    });
    return buildFormSheet(sheet.columns, sheet.rows, FORM_HELP);
  }

  /** GET store-products/:storeId/digital-export — the SAME columns the digital import reads, one row per product.
   *  File links stay empty (files are private); an exported file re-imported updates the products, it never touches their files. */
  async exportDigitalProductsCsv(sellerId: string, storeId: string, format?: string): Promise<string | Buffer> {
    const { productModel, productVariantModel, storeModel, categoryModel, collectionModel } = this.databaseService.repositories;
    const store: any = await storeModel.findOne({ _id: storeId, sellerId, isDelete: false });
    if (!store) throw new UnauthorizedException('Store not found or unauthorized');
    const products: any[] = await productModel.find({ storeId, sellerId, isDelete: false, type: 'digital' }).sort({ createdAt: -1 }).lean();
    const productIds = products.map((p) => String(p._id));
    const variants: any[] = await productVariantModel.find({ productId: { $in: productIds }, isDelete: false }).lean();
    const variantByProduct = new Map<string, any>();
    for (const v of variants) {
      const cur = variantByProduct.get(String(v.productId));
      if (!cur || (v.isDefault && !cur.isDefault)) variantByProduct.set(String(v.productId), v);
    }
    const isId = (x: unknown) => /^[a-f0-9]{24}$/i.test(String(x ?? ''));
    const categoryNameById = new Map<string, string>();
    const catIds = [...new Set(products.map((p) => p.categoryId).filter(isId).map(String))];
    if (catIds.length) for (const c of (await categoryModel.find({ _id: { $in: catIds } }).select('_id name').lean()) as any[]) categoryNameById.set(String(c._id), String(c.name));
    const collectionsByProduct = new Map<string, string[]>();
    if (collectionModel) {
      for (const c of (await collectionModel.find({ storeId, isDelete: false, type: 'manual' }).select('title name productIds').lean()) as any[]) {
        const title = String(c.title ?? c.name ?? '').trim();
        if (!title) continue;
        for (const pid of c.productIds ?? []) collectionsByProduct.set(String(pid), [...(collectionsByProduct.get(String(pid)) ?? []), title]);
      }
    }
    const bundleIds = [...new Set(products.flatMap((p) => p.digital?.bundleProductIds ?? []).filter(isId).map(String))];
    const productNameById = new Map<string, string>(products.map((p) => [String(p._id), String(p.name)]));
    const missing = bundleIds.filter((id) => !productNameById.has(id));
    if (missing.length) for (const p of (await productModel.find({ _id: { $in: missing } }).select('_id name').lean()) as any[]) productNameById.set(String(p._id), String(p.name));
    const { headers, rows } = buildDigitalExport({ products, variantByProduct, categoryNameById, collectionsByProduct, productNameById, timeZone: resolveStoreTimeZone(store) });
    return format === 'xlsx' ? buildXlsxExport(headers, rows, { frozenColumns: 3, serialBy: 'Title', plainText: { Description: 'Description' }, widths: { Title: 46, Description: 90 } }) : toCsv(headers, rows);
  }

  /** POST api/products/store-products/:storeId/import — shared bulk-import
   *  engine (see `product-bulk-import.ts`). Rows go through the real
   *  `addPhysicalProduct` / `editProduct` paths; `updateVariant` and `addVariant` are passed in
   *  by the controller (ProductVariantsService) to avoid a constructor change. */
  async importProductsCsv(
    sellerId: string,
    storeId: string,
    csvText: string,
    updateVariant: (sellerId: string, productId: string, variantId: string, dto: any) => Promise<any>,
    addVariant: (sellerId: string, productId: string, dto: any) => Promise<any>,
    opts: { dryRun?: boolean; canEditCost?: boolean } = {},
  ) {
    const { storeModel, categoryModel, productModel, productVariantModel, metafieldDefinitionModel, metafieldValueModel, collectionModel, supplierModel, shippingProfileModel } = this.databaseService.repositories;
    return importProductsCsvRows(
      {
        repos: { storeModel, categoryModel, productModel, productVariantModel, metafieldDefinitionModel, metafieldValueModel, collectionModel, supplierModel, shippingProfileModel },
        addPhysicalProduct: (s, body) => this.addPhysicalProduct(s, body),
        editProduct: (s, body) => this.editProduct(s, body),
        updateVariant,
        addVariant,
        afterSeoWrite: (pid) => {
          void this.redisService.del(`seo:meta:product:${pid}`).catch(() => undefined);
          StorefrontCachePurgeService.purge(storeId);
        },
      },
      sellerId,
      storeId,
      csvText,
      opts,
    );
  }

  /** Bulk import of DIGITAL products (files are downloaded from public https links into private storage). */
  async importDigitalProductsCsv(
    sellerId: string,
    storeId: string,
    csvText: string,
    updateVariant: (sellerId: string, productId: string, variantId: string, dto: any) => Promise<any>,
    opts: { dryRun?: boolean; canEditPrice?: boolean } = {},
  ) {
    const { storeModel, categoryModel, productModel, productVariantModel, collectionModel } = this.databaseService.repositories;
    return importDigitalProductsCsvRows(
      {
        repos: { storeModel, categoryModel, productModel, productVariantModel, collectionModel },
        addDigitalProduct: (s, body) => this.addDigitalProduct(s, body),
        editProduct: async (s, body) => {
          assertPriceAllowed(opts.canEditPrice !== false, body);
          return this.editProduct(s, body);
        },
        updateVariant,
        upload: this.uploadService,
        afterSeoWrite: (pid) => {
          void this.redisService.del(`seo:meta:product:${pid}`).catch(() => undefined);
          StorefrontCachePurgeService.purge(storeId);
        },
        assertFeature: (sid, feature, label) => this.entitlementsService.assertFeatureAllowed(sid, feature as any, label),
      },
      sellerId,
      storeId,
      csvText,
      opts,
    );
  }

  /** GET /api/products/education/facets — public, backs the Education marketplace's dynamic filter chips. */
  async getEducationFacets() {
    const facets = await this.educationLevelService.getFacets();
    return { success: true, data: facets };
  }

  /** GET /api/products/education/custom-level-suggestions — seller-only autocomplete while typing a custom level. */
  async getCustomLevelSuggestions(q: string) {
    const suggestions =
      await this.educationLevelService.getCustomLevelSuggestions(q);
    return { success: true, data: suggestions };
  }
}
