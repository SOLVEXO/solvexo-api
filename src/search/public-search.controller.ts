/* eslint-disable prettier/prettier */
import { BadRequestException, Controller, Get, Optional, Query } from '@nestjs/common';
import { SearchDiscoveryService } from '@/search-discovery/search-discovery.service';
import { searchBehaviour, soldOutLast } from '@/search-discovery/search-discovery.util';
import { availableStock } from '@/common/stock-availability.util';
import { DatabaseService } from '@/database/databaseservice';

const MIN_QUERY = 2;
const MAX_QUERY = 100;

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Shopify Predictive Search equivalent — lightweight, store-scoped, public.
 *  `suggest` powers the header dropdown (a few of each resource); `content`
 *  powers the Articles / Pages tabs on the search results page. Only ACTIVE
 *  products, active collections, published pages and published posts are
 *  returned; password / coming-soon stores are blocked before reaching here by
 *  the global storefront-access middleware (see RULES in
 *  storefront/storefront-access.service.ts). */
@Controller('api/public/search')
export class PublicSearchController {
  constructor(private readonly db: DatabaseService, @Optional() private readonly discovery?: SearchDiscoveryService) {}

  private async activeStore(storeId: string) {
    if (!storeId || typeof storeId !== 'string') throw new BadRequestException('storeId is required');
    let store: any = null;
    try {
      store = await this.db.repositories.storeModel.findOne({ _id: storeId, isDelete: false, status: 'active' }).select('_id').lean();
    } catch {
      /* invalid id */
    }
    if (!store) throw new BadRequestException('Store not found');
  }

  private cleanQuery(q: unknown): string {
    return String(typeof q === 'string' ? q : '').trim().slice(0, MAX_QUERY);
  }

  private async contentMatches(storeId: string, rx: RegExp, limit: number, skip = 0) {
    const { storePageModel, blogPostModel } = this.db.repositories;
    const [articles, pages, articleTotal, pageTotal] = await Promise.all([
      blogPostModel.find({ storeId, status: 'published', isDelete: false, $or: [{ title: rx }, { excerpt: rx }] })
        .select('title slug excerpt coverImage').sort({ publishedAt: -1 }).skip(skip).limit(limit).lean(),
      storePageModel.find({ storeId, type: 'custom', status: 'published', isDelete: false, title: rx })
        .select('title slug').sort({ title: 1 }).skip(skip).limit(limit).lean(),
      blogPostModel.countDocuments({ storeId, status: 'published', isDelete: false, $or: [{ title: rx }, { excerpt: rx }] }),
      storePageModel.countDocuments({ storeId, type: 'custom', status: 'published', isDelete: false, title: rx }),
    ]);
    return {
      articles: (articles as any[]).map((a) => ({ id: String(a._id), title: a.title, slug: a.slug, excerpt: (a.excerpt ?? '').slice(0, 160), image: a.coverImage ?? null })),
      pages: (pages as any[]).map((p) => ({ id: String(p._id), title: p.title, slug: p.slug })),
      totals: { articles: articleTotal, pages: pageTotal },
    };
  }

  @Get('suggest')
  async suggest(@Query('storeId') storeId: string, @Query('q') qRaw: string, @Query('limit') limitRaw?: string) {
    await this.activeStore(storeId);
    const q = this.cleanQuery(qRaw);
    if (q.length < MIN_QUERY) return { success: true, data: { query: q, products: [], collections: [], articles: [], pages: [], queries: [] } };
    const limit = Math.min(10, Math.max(1, parseInt(limitRaw as string) || 4));
    // Seller synonyms widen the product match (a typed word also finds its synonyms).
    const rx = new RegExp((await this.discovery?.regexSource(storeId, q)) ?? escapeRegex(q), 'i');
    const { productModel, productVariantModel, collectionModel } = this.db.repositories;
    const how = (await this.discovery?.behaviour(storeId)) ?? { ...searchBehaviour(null), outOfStock: 'show' as const };
    const wants = (type: string) => how.predictiveTypes.includes(type);
    // Sold-out products are moved or dropped after matching, so more candidates than shown are read.
    const read = how.outOfStock === 'show' ? limit : limit * 10;

    // A variant SKU also finds its product (SKUs live on the variants).
    const skuProductIds: string[] = await productVariantModel.distinct('productId', { storeId, isDelete: false, sku: rx });
    const boostedIds = (await this.discovery?.boosted(storeId, q)) ?? [];
    const [matched, collections, content, tagRows, boosted] = await Promise.all([
      productModel.find({ storeId, isDelete: false, status: 'active', $or: [{ name: rx }, { vendor: rx }, { productType: rx }, { merchantType: rx }, { tags: rx }, ...(skuProductIds.length ? [{ _id: { $in: skuProductIds.slice(0, 200) } }] : [])] }).select('name slug images').sort({ createdAt: -1 }).limit(read).lean(),
      collectionModel.find({ storeId, isDelete: false, status: 'active', name: rx }).select('name slug image').limit(limit).lean(),
      this.contentMatches(storeId, rx, limit),
      productModel.aggregate([
        { $match: { storeId, isDelete: false, status: 'active', $or: [{ name: rx }, { tags: rx }, { vendor: rx }] } },
        { $project: { name: 1, tags: 1, vendor: 1 } },
        { $limit: 200 },
      ]),
      boostedIds.length ? productModel.find({ _id: { $in: boostedIds }, storeId, isDelete: false, status: 'active' }).select('name slug images').limit(limit).lean() : Promise.resolve([]),
    ]);
    const boostedSet = new Set((boosted as any[]).map((p) => String(p._id)));
    const products: any[] = [...(boosted as any[]), ...(matched as any[]).filter((p) => !boostedSet.has(String(p._id)))];

    const productIds = (products as any[]).map((p) => String(p._id));
    const variants: any[] = productIds.length
      ? await productVariantModel.find({ productId: { $in: productIds }, status: 'active', isDelete: false }).select('productId price compareAtPrice stock committedStock damagedStock inTransitStock expiredStock expiryBuckets unlimitedStock allowBackorder').sort({ price: 1 }).lean()
      : [];
    const cheapest = new Map<string, any>();
    for (const v of variants) if (!cheapest.has(v.productId)) cheapest.set(v.productId, v);
    const buyable = new Set(variants.filter((v) => v.unlimitedStock || v.allowBackorder || availableStock(v) > 0).map((v) => String(v.productId)));
    const inStock = (p: any) => buyable.has(String(p._id));
    // A sold-out product gets no boost, whatever the sold-out setting.
    const ranked = [...products.filter((p) => boostedSet.has(String(p._id)) && inStock(p)), ...products.filter((p) => !boostedSet.has(String(p._id)) || !inStock(p))];
    const shown = (how.outOfStock === 'hide' ? ranked.filter(inStock) : how.outOfStock === 'last' ? soldOutLast(ranked, inStock) : ranked).slice(0, limit);

    // Query suggestions: matching tags + the title words/phrases that start with what was typed.
    const lower = q.toLowerCase();
    // A misspelled word suggests from its correction.
    const needles = [...new Set([lower, ...((await this.discovery?.terms(storeId, q)) ?? [])])];
    const queries = new Set<string>();
    for (const row of tagRows as any[]) {
      for (const t of row.tags ?? []) if (needles.some((n) => String(t).toLowerCase().includes(n))) queries.add(String(t).toLowerCase());
      const name = String(row.name ?? '').toLowerCase();
      const at = needles.map((n) => name.indexOf(n)).find((i) => i >= 0) ?? -1;
      if (at >= 0) {
        const tail = name.slice(at).split(/\s+/).slice(0, 3).join(' ').replace(/[^\p{L}\p{N}\s-]/gu, '').trim();
        if (tail) queries.add(tail);
      }
      if (queries.size >= 12) break;
    }
    queries.delete(lower);

    return {
      success: true,
      data: {
        query: q,
        products: (wants('product') ? shown : []).map((p: any) => {
          const v = cheapest.get(String(p._id));
          return {
            id: String(p._id), name: p.name, slug: p.slug, image: p.images?.[0] ?? null,
            price: v?.price ?? null, compareAtPrice: v?.compareAtPrice ?? null,
          };
        }),
        collections: (wants('collection') ? (collections as any[]) : []).map((c) => ({ id: String(c._id), name: c.name, slug: c.slug, image: c.image ?? null })),
        articles: wants('article') ? content.articles : [],
        pages: wants('page') ? content.pages : [],
        queries: wants('query') ? [...queries].slice(0, 5) : [],
      },
    };
  }

  @Get('content')
  async content(@Query('storeId') storeId: string, @Query('q') qRaw: string, @Query('page') pageRaw?: string, @Query('limit') limitRaw?: string) {
    await this.activeStore(storeId);
    const q = this.cleanQuery(qRaw);
    if (!q) return { success: true, data: { articles: [], pages: [], totals: { articles: 0, pages: 0 } } };
    const limit = Math.min(30, Math.max(1, parseInt(limitRaw as string) || 12));
    const page = Math.max(1, parseInt(pageRaw as string) || 1);
    const rx = new RegExp((await this.discovery?.typoSource(storeId, q)) ?? escapeRegex(q), 'i');
    const data = await this.contentMatches(storeId, rx, limit, (page - 1) * limit);
    const { resultTypes } = (await this.discovery?.behaviour(storeId)) ?? searchBehaviour(null);
    if (!resultTypes.includes('article')) { data.articles = []; data.totals.articles = 0; }
    if (!resultTypes.includes('page')) { data.pages = []; data.totals.pages = 0; }
    return { success: true, data: { ...data, page, limit } };
  }
}
