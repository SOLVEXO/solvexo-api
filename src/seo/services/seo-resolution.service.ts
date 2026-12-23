/* eslint-disable prettier/prettier */
import { Injectable, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import { DatabaseService } from '@/database/databaseservice';
import { RedisService } from '@/redis/redis.service';
import { PlatformSeoService } from './platform-seo-settings.service';
import { SeoSchemaGeneratorService } from './seo-schema-generator.service';
import { availableStock } from '@/common/stock-availability.util';
import { firstPublicImage, publicImageUrl } from './seo-image.util';

export type SeoEntityType = 'product' | 'category' | 'store';

export interface ResolvedSeoMeta {
  entityType: SeoEntityType;
  entityId: string;
  url: string;
  title: string;
  description: string;
  canonicalUrl: string;
  noindex: boolean;
  ogTitle: string;
  ogDescription: string;
  ogImage: string | null;
  twitterCard: string;
  jsonLd: Record<string, any>[];
}

const PLATFORM_ORIGIN = 'https://solvexo.store';
// Short on purpose: product, variant (price/stock) and store edits made outside the SEO module cannot all reach invalidate(),
// so a minute is the longest a crawler can see an old title. SEO-module saves still invalidate immediately.
const CACHE_TTL_SECONDS = 60;

/**
 * The meta-delivery engine (see architecture plan Refinement #1). Given
 * `(entityType, entityId)`, walks the fallback chain — entity override →
 * parent (category for products / nothing further for category-store) →
 * global token-templated default — and returns everything a page's `<head>`
 * needs: title, description, canonical, robots, Open Graph, Twitter Card,
 * and JSON-LD. Consumed by `SeoRenderController` (public) and by seller
 * preview endpoints (Phase 7).
 *
 * Redis-cached per entity, invalidated explicitly via `invalidate()` by
 * whatever service writes to that entity's `.seo` field — not on a bare TTL
 * alone, so an edit is reflected immediately rather than up to 10 minutes
 * later.
 */
@Injectable()
export class SeoResolutionService {
  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly platformSeoService: PlatformSeoService,
    private readonly schemaGenerator: SeoSchemaGeneratorService,
  ) {}

  async resolve(entityType: SeoEntityType, entityIdOrSlug: string): Promise<ResolvedSeoMeta> {
    const cacheKey = this.cacheKey(entityType, entityIdOrSlug);
    if (this.redis.isConnected) {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        try { return JSON.parse(cached) as ResolvedSeoMeta; } catch { /* fall through and recompute */ }
      }
    }

    const resolved = await this.compute(entityType, entityIdOrSlug);
    if (this.redis.isConnected) {
      await this.redis.set(cacheKey, JSON.stringify(resolved), CACHE_TTL_SECONDS);
    }
    return resolved;
  }

  /** Called by any service that writes to Product.seo/Category.seo/Store.seo — must be invoked with the real entityId (not a slug), since that's how the cache key is built for writes. */
  async invalidate(entityType: SeoEntityType, entityId: string): Promise<void> {
    await this.redis.del(this.cacheKey(entityType, entityId));
  }

  private cacheKey(entityType: SeoEntityType, entityIdOrSlug: string): string {
    return `seo:meta:${entityType}:${entityIdOrSlug}`;
  }

  private async compute(entityType: SeoEntityType, entityIdOrSlug: string): Promise<ResolvedSeoMeta> {
    if (entityType === 'product') return this.resolveProduct(entityIdOrSlug);
    if (entityType === 'category') return this.resolveCategory(entityIdOrSlug);
    return this.resolveStore(entityIdOrSlug);
  }

  private async resolveProduct(idOrSlug: string): Promise<ResolvedSeoMeta> {
    const { productModel, productVariantModel, categoryModel, storeModel } = this.db.repositories;
    const product = await this.findByIdOrSlug(productModel, idOrSlug);
    if (!product) throw new NotFoundException('Product not found.');

    const [category, store, variants] = await Promise.all([
      // Some old products hold a category NAME instead of an id: that must not fail the whole page (it used to answer 400).
      product.categoryId && Types.ObjectId.isValid(String(product.categoryId)) ? categoryModel.findById(product.categoryId).lean() : null,
      storeModel.findById(product.storeId).lean(),
      productVariantModel.find({ productId: product._id.toString(), isDelete: false }).lean(),
    ]);
    const defaultVariant = (variants as any[]).find((v) => v.isDefault) ?? (variants as any[])[0] ?? null;

    const seo = (product).seo ?? {};
    const storeSeo = (store as any)?.seo ?? {};
    const storeName = (store as any)?.name ?? '';

    // Shopify behaviour: a product with no SEO of its own gets "Product – Store" and its own description.
    // The category's or the store's meta title/description, and the platform admin's meta templates, must never
    // shape a seller's storefront: only the seller writes it. An emptied field ("") counts as unset, hence `||` not `??`.
    const title = seo.metaTitle
      || (storeName ? `${product.name} – ${storeName}` : product.name);

    // The description is rich text (often imported HTML): tags and entities must never reach a meta tag or a search snippet.
    const plainDescription = plainText(product.description);
    // No description anywhere: use the store's own (the storefront does the same in the browser), never an empty tag.
    const description = seo.metaDescription
      || truncate(plainDescription, 160)
      || truncate(plainText((store as any)?.description || (store as any)?.tagline || ''), 160);

    const ogImage = firstPublicImage([seo.ogImage, product.images?.[0], storeSeo.ogImage]);
    // Product pages belong to the merchant storefront domain, not the
    // platform marketplace host. This is also the URL crawlers must index.
    const storefrontOrigin = getStorefrontOrigin(store as any);
    const canonicalUrl = seo.canonicalUrlOverride || `${storefrontOrigin}/product/${product.slug}`;

    const jsonLd = [
      this.schemaGenerator.buildProductSchema({
        productId: product._id.toString(),
        name: product.name,
        description: truncate(plainDescription, 5000),
        images: ((product.images ?? []) as unknown[]).map(publicImageUrl).filter((u): u is string => !!u),
        slug: product.slug,
        price: defaultVariant?.price ?? null,
        // Prices are in the store's own currency (older stores without one were backfilled as PKR).
        currency: (store as any)?.baseCurrency || 'PKR',
        availability: isSellable(product, variants as SellableVariant[]) ? 'InStock' : 'OutOfStock',
        storeName,
        averageRating: product.averageRating,
        // `ratingSum` is the total of the stars; the number of ratings is `totalRatings`.
        ratingCount: product.totalRatings,
        url: canonicalUrl,
      }),
      this.schemaGenerator.buildBreadcrumbSchema([
        { name: storeName || 'Home', url: storefrontOrigin },
        ...(category ? [{ name: (category as any).name, url: `${storefrontOrigin}/category/${(category as any).slug ?? (category as any)._id}` }] : []),
        { name: product.name, url: canonicalUrl },
      ]),
    ];

    return {
      entityType: 'product',
      entityId: product._id.toString(),
      url: canonicalUrl,
      title,
      description,
      canonicalUrl,
      noindex: !!seo.noindex,
      ogTitle: seo.ogTitle || title,
      ogDescription: seo.ogDescription || description,
      ogImage,
      twitterCard: seo.twitterCard ?? 'summary_large_image',
      jsonLd,
    };
  }

  private async resolveCategory(idOrSlug: string): Promise<ResolvedSeoMeta> {
    const { categoryModel } = this.db.repositories;
    const category = await categoryModel.findById(idOrSlug).lean();
    if (!category) throw new NotFoundException('Category not found.');

    const settings = await this.platformSeoService.getSettings();
    const template = settings.metaTemplates?.find((t: any) => t.key === 'category');
    const seo = (category as any).seo ?? {};

    const title = seo.metaTitle
      || renderTemplate(template?.titleTemplate, { categoryName: (category as any).name })
      || `${(category as any).name} | Solvexo Marketplace`;
    const description = seo.metaDescription
      || renderTemplate(template?.descriptionTemplate, { categoryName: (category as any).name })
      || `Shop ${(category as any).name} on Solvexo.`;
    const canonicalUrl = seo.canonicalUrlOverride || `${PLATFORM_ORIGIN}/marketplace?category=${(category as any)._id}`;

    return {
      entityType: 'category',
      entityId: (category as any)._id.toString(),
      url: canonicalUrl,
      title,
      description,
      canonicalUrl,
      noindex: !!seo.noindex,
      ogTitle: seo.ogTitle || title,
      ogDescription: seo.ogDescription || description,
      ogImage: firstPublicImage([seo.ogImage, (category as any).image]),
      twitterCard: seo.twitterCard ?? 'summary_large_image',
      jsonLd: [this.schemaGenerator.buildBreadcrumbSchema([
        { name: 'Marketplace', url: `${PLATFORM_ORIGIN}/marketplace` },
        { name: (category as any).name, url: canonicalUrl },
      ])],
    };
  }

  private async resolveStore(idOrSlug: string): Promise<ResolvedSeoMeta> {
    const { storeModel } = this.db.repositories;
    const store = await this.findByIdOrSlug(storeModel, idOrSlug, 'slug');
    if (!store) throw new NotFoundException('Store not found.');

    const seo = (store).seo ?? {};

    // Only the seller sets a store's title/description (Shopify): the platform admin's meta templates never apply here.
    const title = seo.metaTitle || store.name;
    const description = seo.metaDescription || truncate(plainText(store.description), 160);
    const canonicalUrl = seo.canonicalUrlOverride || getStorefrontOrigin(store as any);

    return {
      entityType: 'store',
      entityId: store._id.toString(),
      url: canonicalUrl,
      title,
      description,
      canonicalUrl,
      noindex: !!seo.noindex,
      ogTitle: seo.ogTitle || title,
      ogDescription: seo.ogDescription || description,
      ogImage: firstPublicImage([seo.ogImage, store.logo]),
      twitterCard: seo.twitterCard ?? 'summary_large_image',
      jsonLd: [this.schemaGenerator.buildStoreSchema({
        storeId: store._id.toString(),
        name: store.name,
        slug: store.slug,
        description: plainText(store.description) || undefined,
        logo: publicImageUrl(store.logo),
        url: canonicalUrl,
      })],
    };
  }

  /** Products/Stores are addressable by either Mongo _id or their unique slug — tries id first (cheap, indexed), falls back to slug. */
  private async findByIdOrSlug(model: any, idOrSlug: string, slugField = 'slug') {
    if (/^[a-f0-9]{24}$/i.test(idOrSlug)) {
      const byId = await model.findOne({ _id: idOrSlug, isDelete: false }).lean();
      if (byId) return byId;
    }
    return model.findOne({ [slugField]: idOrSlug, isDelete: false }).lean();
  }
}

function renderTemplate(template: string | undefined | null, tokens: Record<string, string | undefined>): string | null {
  if (!template) return null;
  return template.replace(/\{\{(\w+)\}\}/g, (_match, key) => tokens[key] ?? '');
}

export function truncate(text: string | null | undefined, maxLength: number): string {
  if (!text) return '';
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1).trimEnd()}…`;
}

function getStorefrontOrigin(store: { primaryDomain?: string | null; slug?: string | null }): string {
  const domain = store.primaryDomain?.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
  if (domain && /^[a-z0-9.-]+(?::\d+)?$/.test(domain)) return `https://${domain}`;
  return store.slug ? `https://${store.slug}.solvexo.store` : PLATFORM_ORIGIN;
}

/**
 * Can a buyer order this product online right now? The same rule the cart and the theme use: anything that is not a
 * physical good, or any variant with unlimited stock (stock not tracked), backorders, an open preorder or units on hand.
 */
type SellableVariant = Parameters<typeof availableStock>[0] & { unlimitedStock?: boolean | null; allowBackorder?: boolean | null; preorder?: { enabled?: boolean | null } | null };

export function isSellable(product: { type?: string | null }, variants: SellableVariant[]): boolean {
  if (product?.type && product.type !== 'physical') return true;
  return (variants ?? []).some((v) => !!v && !!(v.unlimitedStock || v.allowBackorder || v.preorder?.enabled || availableStock(v) > 0));
}

const ENTITIES: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', ndash: '–', mdash: '—', hellip: '…' };

/** Rich text / HTML → one line of plain text for meta descriptions and JSON-LD. */
export function plainText(html: string | null | undefined): string {
  if (!html) return '';
  return String(html)
    .replace(/<\s*(script|style)[^>]*>[\s\S]*?<\/\s*\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_m: string, hex: string) => safeChar(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m: string, dec: string) => safeChar(Number(dec)))
    .replace(/&([a-z]+);/gi, (m: string, name: string) => ENTITIES[name.toLowerCase()] ?? m)
    .replace(/\s+/g, ' ')
    .trim();
}

function safeChar(code: number): string {
  return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
}
