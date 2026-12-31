/* eslint-disable prettier/prettier */
import { composeSeoTitle } from '../services/seo-title.util';
import { Controller, Get, Param, Query, Req, Res, NotFoundException, BadRequestException } from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { DatabaseService } from '@/database/databaseservice';
import { SeoResolutionService, plainText, truncate } from '../services/seo-resolution.service';
import { SeoSchemaGeneratorService } from '../services/seo-schema-generator.service';
import { hiddenCategoryIds, isCategoryPubliclyVisible } from '@/categories/category-visibility.util';
import { SeoRedirectsService } from '../services/seo-redirects.service';
import { SeoCanonicalService } from '../services/seo-canonical.service';
import { availableStock } from '@/common/stock-availability.util';
import { CATALOG_JSON_LIMIT } from '@/storefront/public-throttle';
import { textDirection } from '../text-direction.util';
import { descriptionFromSections } from '../services/page-text.util';
import { emptyCategoryIds } from '@/categories/empty-category.util';

const PLATFORM_ROOT = 'solvexo.store';
const MAX_URLS_PER_SITEMAP = 45_000;

/** Host-routed crawl files for each live merchant storefront. The Vercel
 * storefront edge forwards /robots.txt and /sitemap*.xml here while keeping
 * the original host in X-Forwarded-Host. */
@Controller('api/storefront-seo')
export class StorefrontSeoController {
  constructor(
    private readonly db: DatabaseService,
    private readonly seo: SeoResolutionService,
    private readonly redirects: SeoRedirectsService,
    private readonly canonicalRules: SeoCanonicalService,
    private readonly schemaGenerator: SeoSchemaGeneratorService,
  ) {}

  /** Breadcrumb trail for a store page: Home > ...items. */
  private crumbs(store: any, ...items: Array<{ name: string; url: string }>) {
    return this.schemaGenerator.buildBreadcrumbSchema([{ name: store.name || 'Home', url: getCanonicalOrigin(store) }, ...items]);
  }

  /** Host-aware document metadata and route existence for the Vercel HTML
   * shell. The Vercel function injects these tags into index.html before the
   * browser/crawler receives it and forwards this status as the real HTTP
   * status (including 404). */
  @SkipThrottle()
  @Get('document')
  async document(@Query('host') host: string, @Query('path') path: string) {
    const store = await this.resolveStore(host);
    const meta = await this.metaForStore(store, path);
    // A store's primary domain is the one address it lives on (Shopify): any other host (the free <slug>.solvexo.store address,
    // a secondary domain) is sent there by the server, before any script loads. The browser used to do this after downloading
    // the whole app, so a visitor on the free address loaded everything twice. Never for a store without a different primary.
    const requestHost = String(host ?? '').split(',')[0].trim().toLowerCase().replace(/:\d+$/, '');
    const primary = String((store as any).primaryDomain ?? '').trim().toLowerCase();
    if (primary && primary !== requestHost && /^[a-z0-9.-]+$/.test(primary) && !(meta as any).redirect) {
      const target = typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') ? path : '/';
      return { redirect: `https://${primary}${target}`, statusCode: 301 };
    }
    // The tab icon is ONLY the seller's uploaded favicon (never the logo or the platform icon).
    // `googleSiteVerification`: the seller's Google Merchant / Search Console token, rendered into <head> by the Vercel shell.
    return (meta as any).redirect ? meta : { ...(meta as any), favicon: (store as any).faviconUrl || null, googleSiteVerification: (store as any).seo?.googleSiteVerification || null };
  }

  /** Crawler view of a page, in the language its URL asks for (`/ur/product/x`), with hreflang alternates. */
  async metaForStore(store: any, path: string, opts: { countHit?: boolean } = {}) {
    const storeId = String((store as any)._id);
    const languages = await this.storeLanguages(storeId, store);
    const defaultLanguage = languages[0] ?? 'en';
    const prefixed = /^\/([a-z]{2,3})(\/.*)?$/i.exec(String(path ?? ''));
    const prefix = prefixed?.[1].toLowerCase();
    const language = prefix && prefix !== defaultLanguage && languages.includes(prefix) ? prefix : defaultLanguage;
    const barePath = language !== defaultLanguage ? prefixed?.[2] || '/' : path;
    const routePath = normalizeRoutePath(barePath);

    const meta: any = await this.routeMeta(store, storeId, routePath, opts);
    if (meta.redirect) return meta;
    // The seller's path-pattern canonical rules (e.g. /collections/:handle -> one preferred URL). An override set on the page itself
    // (product / page / category / store) always wins, so a rule only applies when the page is still its own canonical.
    if (!meta.noindex && meta.canonicalUrl === `${getCanonicalOrigin(store)}${routePath}`) {
      const ruleTarget = await this.canonicalRules.resolveForPath(storeId, routePath).catch(() => null);
      if (ruleTarget) { meta.canonicalUrl = ruleTarget; meta.url = ruleTarget; }
    }
    const translation = meta._translations?.[language];
    delete meta._translations;
    if (language !== defaultLanguage && translation) {
      const title = translation.metaTitle || translation.title;
      const description = translation.metaDescription || translation.description;
      if (title) { meta.title = title; meta.ogTitle = title; }
      if (description) { meta.description = description; meta.ogDescription = description; }
    }
    meta.lang = language;
    meta.dir = textDirection(language); // the page itself must already read right to left in the first HTML, not only after the app loads
    if (languages.length > 1 && !meta.noindex) {
      const origin = getCanonicalOrigin(store);
      const plain = `${origin}${routePath}`;
      meta.alternates = [
        ...languages.map((code) => ({ hreflang: code, href: languageUrl(origin, plain, code, defaultLanguage) })),
        { hreflang: 'x-default', href: plain },
      ];
      // A seller-set canonical override wins; otherwise the page is its own canonical in the language being viewed.
      if (language !== defaultLanguage && meta.canonicalUrl === plain) {
        meta.canonicalUrl = languageUrl(origin, plain, language, defaultLanguage);
        meta.url = meta.canonicalUrl;
      }
    }
    return meta;
  }

  private async routeMeta(store: any, storeId: string, routePath: string, opts: { countHit?: boolean } = {}): Promise<any> {
    const redirect = await this.redirects.resolve(storeId, routePath, opts);
    if (redirect) return { redirect: redirect.destination, statusCode: redirect.statusCode };
    if (routePath === '/') return this.seo.resolve('store', storeId);

    if (routePath === '/blog') {
      const blog = await this.db.repositories.blogModel.findOne({ storeId, isDelete: false }).sort({ createdAt: 1 }).select('title slug').lean() as any;
      const title = composeSeoTitle(null, blog?.title || 'Blog', (store as any).name);
      const url = `${getCanonicalOrigin(store)}/blog`;
      const description = `Stories, guides and news from ${(store as any).name}.`;
      return { title, description, canonicalUrl: url, url, ogTitle: title, ogDescription: description, ogImage: null, noindex: false, jsonLd: [this.schemaGenerator.buildWebPageSchema({ type: 'Blog', name: blog?.title || 'Blog', description, url, storeName: (store as any).name }), this.crumbs(store, { name: blog?.title || 'Blog', url })] };
    }

    if (routePath === '/collections') {
      const url = `${getCanonicalOrigin(store)}/collections`;
      const title = composeSeoTitle(null, 'Collections', (store as any).name);
      const description = `Browse every collection at ${(store as any).name}.`;
      return { title, description, canonicalUrl: url, url, ogTitle: title, ogDescription: description, ogImage: null, noindex: false, jsonLd: [this.schemaGenerator.buildWebPageSchema({ type: 'CollectionPage', name: 'Collections', description, url, storeName: (store as any).name }), this.crumbs(store, { name: 'Collections', url })] };
    }

    // The shop-all page (`/search`): same title/description the page itself sets in the browser. It stays out of search results
    // (robots.txt blocks /search like Shopify's does, and a ?q= result page is never indexable).
    if (routePath === '/search') {
      const url = `${getCanonicalOrigin(store)}/search`;
      const title = composeSeoTitle(null, 'All products', (store as any).name);
      const description = `Browse every product at ${(store as any).name}.`;
      return { title, description, canonicalUrl: url, url, ogTitle: title, ogDescription: description, ogImage: null, noindex: true, jsonLd: [this.schemaGenerator.buildWebPageSchema({ type: 'CollectionPage', name: 'All products', description, url, storeName: (store as any).name }), this.crumbs(store, { name: 'All products', url })] };
    }

    const productMatch = routePath.match(/^\/product\/([^/]+)$/);
    if (productMatch) {
      const slug = productMatch[1];
      const product = await this.db.repositories.productModel.findOne({ storeId, slug, status: 'active', isDelete: false }).select('_id translations').lean() as any;
      if (!product) throw new NotFoundException('Store product not found');
      return { ...(await this.seo.resolve('product', String(product._id))), _translations: product.translations };
    }

    const blogMatch = routePath.match(/^\/blog\/([^/]+)$/);
    if (blogMatch) {
      const blog = await this.db.repositories.blogModel.findOne({ storeId, isDelete: false }).sort({ createdAt: 1 }).select('_id title slug').lean() as any;
      const post = await this.db.repositories.blogPostModel.findOne({ storeId, blogId: blog?._id?.toString(), slug: blogMatch[1], status: 'published', isDelete: false }).select('title excerpt seoTitle seoDescription coverImage slug translations publishedAt authorName').lean() as any;
      if (!post) throw new NotFoundException('Blog article not found');
      const url = `${getCanonicalOrigin(store)}/blog/${encodeURIComponent(post.slug)}`;
      const title = composeSeoTitle(post.seoTitle, post.title, (store as any).name);
      const description = truncate(plainText(post.seoDescription || post.excerpt || ''), 160);
      const image = publicHttps(post.coverImage);
      return { title, description, canonicalUrl: url, url, ogTitle: title, ogDescription: description, ogImage: image, noindex: false, jsonLd: [this.schemaGenerator.buildArticleSchema({ headline: post.title, description, url, image, datePublished: post.publishedAt ? new Date(post.publishedAt).toISOString() : null, author: post.authorName, storeName: (store as any).name }), this.crumbs(store, { name: 'Blog', url: `${getCanonicalOrigin(store)}/blog` }, { name: post.title, url })], _translations: post.translations };
    }

    const namedBlogMatch = routePath.match(/^\/blogs\/([^/]+)(?:\/([^/]+))?$/);
    if (namedBlogMatch) {
      const blog = await this.db.repositories.blogModel.findOne({ storeId, slug: namedBlogMatch[1], isDelete: false }).select('_id title slug').lean() as any;
      if (!blog) throw new NotFoundException('Blog not found');
      if (!namedBlogMatch[2]) {
        const url = `${getCanonicalOrigin(store)}/blogs/${encodeURIComponent(blog.slug)}`;
        const listTitle = composeSeoTitle(null, blog.title, (store as any).name);
        const listDescription = `Stories, guides and news from ${(store as any).name}.`;
        return { title: listTitle, description: listDescription, canonicalUrl: url, url, ogTitle: listTitle, ogDescription: listDescription, ogImage: null, noindex: false, jsonLd: [this.schemaGenerator.buildWebPageSchema({ type: 'Blog', name: blog.title, description: listDescription, url, storeName: (store as any).name }), this.crumbs(store, { name: blog.title, url })] };
      }
      const post = await this.db.repositories.blogPostModel.findOne({ storeId, blogId: blog._id.toString(), slug: namedBlogMatch[2], status: 'published', isDelete: false }).select('title excerpt seoTitle seoDescription coverImage slug translations publishedAt authorName').lean() as any;
      if (!post) throw new NotFoundException('Blog article not found');
      const url = `${getCanonicalOrigin(store)}/blogs/${encodeURIComponent(blog.slug)}/${encodeURIComponent(post.slug)}`;
      const title = composeSeoTitle(post.seoTitle, post.title, (store as any).name);
      const description = truncate(plainText(post.seoDescription || post.excerpt || ''), 160);
      const image = publicHttps(post.coverImage);
      return { title, description, canonicalUrl: url, url, ogTitle: title, ogDescription: description, ogImage: image, noindex: false, jsonLd: [this.schemaGenerator.buildArticleSchema({ headline: post.title, description, url, image, datePublished: post.publishedAt ? new Date(post.publishedAt).toISOString() : null, author: post.authorName, storeName: (store as any).name }), this.crumbs(store, { name: 'Blog', url: `${getCanonicalOrigin(store)}/blog` }, { name: post.title, url })], _translations: post.translations };
    }

    const collectionMatch = routePath.match(/^\/collections\/([^/]+)$/);
    if (collectionMatch) {
      const segment = collectionMatch[1];
      const idOrSlug = /^[a-f0-9]{24}$/i.test(segment) ? [{ slug: segment }, { _id: segment }] : [{ slug: segment }];
      const collection = await this.db.repositories.collectionModel.findOne({ storeId, status: 'active', isDelete: false, $or: idOrSlug }).select('name description slug image seo translations').lean() as any;
      if (!collection) throw new NotFoundException('Collection not found');
      const url = `${getCanonicalOrigin(store)}/collections/${encodeURIComponent(collection.slug)}`;
      // The seller's own SEO title/description (collection form and SEO > Collections tab) wins over the plain name/description.
      const seo = collection.seo ?? {};
      const title = composeSeoTitle(seo.metaTitle, collection.name, (store as any).name);
      const description = truncate(plainText(seo.metaDescription || collection.description || `Shop ${collection.name} at ${(store as any).name}.`), 160);
      const image = publicHttps(collection.image);
      return { title, description, canonicalUrl: url, url, ogTitle: title, ogDescription: description, ogImage: image, noindex: !!seo.noindex, jsonLd: [this.schemaGenerator.buildWebPageSchema({ type: 'CollectionPage', name: collection.name, description, url, storeName: (store as any).name }), this.crumbs(store, { name: 'Collections', url: `${getCanonicalOrigin(store)}/collections` }, { name: collection.name, url })], _translations: collection.translations };
    }

    const categoryMatch = routePath.match(/^\/category\/([^/]+)$/);
    if (categoryMatch) {
      const segment = categoryMatch[1];
      const idOrSlug = /^[a-f0-9]{24}$/i.test(segment) ? [{ slug: segment }, { _id: segment }] : [{ slug: segment }];
      const category = await this.db.repositories.categoryModel.findOne({ storeId, status: 'active', isDelete: false, $or: idOrSlug }).select('name description image slug seo parentId status isDelete').lean() as any;
      // A category under a hidden parent is hidden too.
      if (!category || !(await isCategoryPubliclyVisible(this.db.repositories.categoryModel as any, category))) throw new NotFoundException('Category not found');
      const seo = category.seo ?? {};
      // An empty category page stays reachable but is not offered to search engines until a product is filed in it.
      const tree = await this.db.repositories.categoryModel.find({ storeId, isDelete: false }).select('_id parentId').lean() as any[];
      const isEmpty = (await emptyCategoryIds(this.db.repositories.productModel as any, storeId, tree)).has(String(category._id));
      const url = seo.canonicalUrlOverride || `${getCanonicalOrigin(store)}/category/${encodeURIComponent(category.slug || category._id.toString())}`;
      const title = composeSeoTitle(seo.metaTitle, category.name, (store as any).name);
      const description = truncate(plainText(seo.metaDescription || seo.metaDesc || category.description || `Shop ${category.name} at ${(store as any).name}.`), 160);
      return { title, description, canonicalUrl: url, url, ogTitle: seo.ogTitle || title, ogDescription: seo.ogDescription || description, ogImage: publicHttps(seo.ogImage) ?? publicHttps(category.image), noindex: !!seo.noindex || isEmpty, jsonLd: [this.schemaGenerator.buildWebPageSchema({ type: 'CollectionPage', name: category.name, description, url, storeName: (store as any).name }), this.crumbs(store, { name: category.name, url })] };
    }

    const pageSlug = routePath.slice(1);
    if (!pageSlug.includes('/') && !BUILT_IN_STOREFRONT_PATHS.has(pageSlug)) {
      const page = await this.db.repositories.storePageModel.findOne({ storeId, type: 'custom', slug: pageSlug, status: 'published', isDelete: false }).select('title seo slug translations requiresPlan sections').lean() as any;
      if (!page && pageSlug === 'faqs') {
        const faqUrl = `${getCanonicalOrigin(store)}/faqs`;
        const faqTitle = composeSeoTitle(null, 'FAQs', (store as any).name);
        const faqDescription = `Answers to common questions about shopping at ${(store as any).name}.`;
        const faqs = await this.db.repositories.storeFaqModel.find({ storeId, isActive: true }).sort({ order: 1 }).limit(50).select('question answer').lean() as any[];
        const entries = faqs.map((q) => ({ question: String(q.question), answer: plainText(q.answer) })).filter((q) => q.question && q.answer);
        return { title: faqTitle, description: faqDescription, canonicalUrl: faqUrl, url: faqUrl, ogTitle: faqTitle, ogDescription: faqDescription, ogImage: null, noindex: false, jsonLd: [...(entries.length ? [this.schemaGenerator.buildFaqPageSchema(entries)] : []), this.crumbs(store, { name: 'FAQs', url: faqUrl })] };
      }
      if (!page) throw new NotFoundException('Store page not found');
      const seo = page.seo ?? {};
      const url = seo.canonicalUrlOverride || `${getCanonicalOrigin(store)}/${encodeURIComponent(page.slug)}`;
      const title = composeSeoTitle(seo.metaTitle, page.title, (store as any).name);
      const description = truncate(plainText(seo.metaDescription || seo.metaDesc || descriptionFromSections(page.sections) || plainText((store as any).description || '') || `${page.title} – ${(store as any).name}`), 160);
      const pageType = /^(about|about-us)$/i.test(page.slug) ? 'AboutPage' : /^(contact|contact-us)$/i.test(page.slug) ? 'ContactPage' : 'WebPage';
      return { title, description, canonicalUrl: url, url, ogTitle: seo.ogTitle || title, ogDescription: seo.ogDescription || description, ogImage: publicHttps(seo.ogImage), noindex: !!seo.noindex || !!page.requiresPlan, jsonLd: [this.schemaGenerator.buildWebPageSchema({ type: pageType, name: page.title, description, url, storeName: (store as any).name }), this.crumbs(store, { name: page.title, url })], _translations: page.translations };
    }

    if (isBuiltInStorefrontPath(routePath)) {
      return { title: (store as any).name, description: '', canonicalUrl: `${getCanonicalOrigin(store)}${routePath}`, url: `${getCanonicalOrigin(store)}${routePath}`, ogTitle: (store as any).name, ogDescription: '', ogImage: null, noindex: true, jsonLd: [] };
    }
    throw new NotFoundException('Storefront page not found');
  }

  @SkipThrottle()
  @Get('robots.txt')
  async robots(@Req() req: any, @Query('host') explicitHost: string | undefined, @Res() res: Response) {
    const store = await this.resolveStore(explicitHost || req.headers['x-forwarded-host'] || req.headers.host);
    const origin = getCanonicalOrigin(store);
    const override = (store as any).seo?.robotsTxtOverride?.trim();
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
    // Password-protected / coming-soon storefronts must not be indexed, and expose no sitemap.
    if (isLockedStore(store)) {
      res.send('User-agent: *\nDisallow: /\n');
      return;
    }
    const body = override
      ? `${override.replace(/\s*$/, '')}\nSitemap: ${origin}/sitemap.xml\n`
      : `User-agent: *\nAllow: /\nDisallow: /account\nDisallow: /cart\nDisallow: /checkout\nDisallow: /search\nDisallow: /*?*filter.\nDisallow: /*?*sort_by=\nSitemap: ${origin}/sitemap.xml\n`;
    res.send(body);
  }

  /** Public machine-readable catalog, Shopify-shaped (`/products.json`, `/products/<handle>.json`, `/collections.json`, `/cart.js`):
   * the de-facto "is this a <platform> store" probes that scrapers, price tools and technology detectors request. Public fields only
   * (no cost, stock counts or seller data); a locked (password / coming-soon) store exposes nothing. */
  @Throttle(CATALOG_JSON_LIMIT)
  @Get('products.json')
  async productsJson(@Req() req: any, @Query('host') explicitHost: string | undefined, @Query('page') pageParam: string | undefined, @Query('limit') limitParam: string | undefined, @Res() res: Response) {
    const store = await this.resolveStore(explicitHost || req.headers['x-forwarded-host'] || req.headers.host);
    if (isLockedStore(store)) throw new NotFoundException('Catalog not available');
    const page = Math.max(1, Math.floor(Number(pageParam)) || 1);
    const limit = Math.min(250, Math.max(1, Math.floor(Number(limitParam)) || 30));
    const products = await this.db.repositories.productModel
      .find({ storeId: String(store._id), status: 'active', isDelete: false })
      .select(PRODUCT_JSON_FIELDS)
      .sort({ _id: 1 }).skip((page - 1) * limit).limit(limit).lean() as any[];
    const variants = await this.variantsOf(products);
    this.sendCatalogJson(res, store, { products: products.map((p) => toProductJson(p, variants.get(String(p._id)) ?? [])) });
  }

  @Throttle(CATALOG_JSON_LIMIT)
  @Get('products/:file')
  async productJson(@Req() req: any, @Query('host') explicitHost: string | undefined, @Param('file') file: string, @Res() res: Response) {
    const handle = /^(.{1,200})\.json$/.exec(String(file ?? ''))?.[1];
    if (!handle) throw new NotFoundException('Not found');
    const store = await this.resolveStore(explicitHost || req.headers['x-forwarded-host'] || req.headers.host);
    if (isLockedStore(store)) throw new NotFoundException('Catalog not available');
    const product = await this.db.repositories.productModel
      .findOne({ storeId: String(store._id), slug: handle, status: 'active', isDelete: false })
      .select(PRODUCT_JSON_FIELDS).lean() as any;
    if (!product) throw new NotFoundException('Product not found');
    const variants = await this.variantsOf([product]);
    this.sendCatalogJson(res, store, { product: toProductJson(product, variants.get(String(product._id)) ?? []) });
  }

  @Throttle(CATALOG_JSON_LIMIT)
  @Get('collections.json')
  async collectionsJson(@Req() req: any, @Query('host') explicitHost: string | undefined, @Query('page') pageParam: string | undefined, @Query('limit') limitParam: string | undefined, @Res() res: Response) {
    const store = await this.resolveStore(explicitHost || req.headers['x-forwarded-host'] || req.headers.host);
    if (isLockedStore(store)) throw new NotFoundException('Catalog not available');
    const page = Math.max(1, Math.floor(Number(pageParam)) || 1);
    const limit = Math.min(250, Math.max(1, Math.floor(Number(limitParam)) || 30));
    const collections = await this.db.repositories.collectionModel
      .find({ storeId: String(store._id), status: 'active', isDelete: false })
      .select('name slug description image productIds createdAt updatedAt')
      .sort({ _id: 1 }).skip((page - 1) * limit).limit(limit).lean() as any[];
    this.sendCatalogJson(res, store, {
      collections: collections.map((c) => ({
        id: String(c._id),
        title: c.name,
        handle: c.slug,
        body_html: c.description ?? '',
        published_at: c.createdAt,
        updated_at: c.updatedAt,
        products_count: Array.isArray(c.productIds) ? c.productIds.length : 0,
        image: c.image ? { src: c.image } : null,
      })),
    });
  }

  /** `/cart.js` probe. The shopper's real cart lives in their own browser/session (never on a shared, cacheable response), so this
   * answers with the same shape as an empty cart; themes' own cart code does not use it. */
  @Throttle(CATALOG_JSON_LIMIT)
  @Get('cart.js')
  async cartJson(@Req() req: any, @Query('host') explicitHost: string | undefined, @Res() res: Response) {
    const store = await this.resolveStore(explicitHost || req.headers['x-forwarded-host'] || req.headers.host);
    if (isLockedStore(store)) throw new NotFoundException('Cart not available');
    const full = await this.db.repositories.storeModel.findById(String(store._id)).select('baseCurrency').lean() as any;
    this.sendCatalogJson(res, store, { token: '', note: null, attributes: {}, original_total_price: 0, total_price: 0, total_discount: 0, total_weight: 0, item_count: 0, items: [], requires_shipping: false, currency: full?.baseCurrency || 'USD', items_subtotal_price: 0, cart_level_discount_applications: [] }, 'private, no-store');
  }

  private sendCatalogJson(res: Response, store: any, body: unknown, cacheControl = 'public, max-age=300, stale-while-revalidate=3600') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', cacheControl);
    res.setHeader('X-Powered-By', 'Solvexo');
    res.setHeader('X-Solvexo-Platform', '1');
    res.setHeader('X-Solvexo-Store', String(store._id));
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.send(body);
  }

  /** Live (non-deleted, non-inactive) variants of the given products, grouped by product id, in the seller's order. */
  private async variantsOf(products: any[]): Promise<Map<string, any[]>> {
    const grouped = new Map<string, any[]>();
    if (!products.length) return grouped;
    const rows = await this.db.repositories.productVariantModel
      .find({ productId: { $in: products.map((p) => String(p._id)) }, isDelete: false, status: { $ne: 'inactive' } })
      .select('productId sku price compareAtPrice options stock committedStock damagedStock inTransitStock expiredStock expiryBuckets unlimitedStock allowBackorder taxable shippingWeight isDefault images createdAt updatedAt')
      .sort({ isDefault: -1, _id: 1 }).lean() as any[];
    for (const row of rows) {
      const key = String(row.productId);
      grouped.set(key, [...(grouped.get(key) ?? []), row]);
    }
    return grouped;
  }

  @SkipThrottle()
  @Get('sitemap.xml')
  async sitemap(@Req() req: any, @Query('host') explicitHost: string | undefined, @Res() res: Response) {
    const store = await this.resolveStore(explicitHost || req.headers['x-forwarded-host'] || req.headers.host);
    if (isLockedStore(store)) throw new NotFoundException('Sitemap not available');
    const origin = getCanonicalOrigin(store);
    const storeId = String((store as any)._id);
    const languages = await this.storeLanguages(storeId, store);
    const urls = await this.sitemapUrls(store, false);
    const chunkCount = Math.max(1, Math.ceil(urls.length / MAX_URLS_PER_SITEMAP));
    let xml: string;
    if (chunkCount === 1) {
      xml = urlset(urls, origin, languages);
    } else {
      xml = `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${Array.from({ length: chunkCount }, (_, i) => `  <sitemap><loc>${xmlEscape(`${origin}/sitemap-${i + 1}.xml`)}</loc></sitemap>`).join('\n')}\n</sitemapindex>`;
    }
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
    res.send(xml);
  }

  @SkipThrottle()
  @Get('sitemap-:page.xml')
  async sitemapPage(@Req() req: any, @Query('host') explicitHost: string | undefined, @Query('page') pageParam: string | undefined, @Res() res: Response) {
    const rawHost = explicitHost || req.headers['x-forwarded-host'] || req.headers.host;
    const match = String(req.path ?? '').match(/sitemap-(\d+)\.xml$/);
    const page = Number(pageParam ?? match?.[1]);
    if (!Number.isInteger(page) || page < 1) throw new BadRequestException('Invalid sitemap page');
    const store = await this.resolveStore(rawHost);
    if (isLockedStore(store)) throw new NotFoundException('Sitemap not available');
    const origin = getCanonicalOrigin(store);
    const storeId = String((store as any)._id);
    const languages = await this.storeLanguages(storeId, store);
    const urls = await this.sitemapUrls(store, true);
    const slice = urls.slice((page - 1) * MAX_URLS_PER_SITEMAP, page * MAX_URLS_PER_SITEMAP);
    if (!slice.length) throw new NotFoundException('Sitemap chunk not found');
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
    res.send(urlset(slice, origin, languages));
  }

  /**
   * Every address of the store that belongs in the sitemap, in one place for the single file and the numbered chunks.
   * A page, product, collection or category the seller set to "noindex" is NOT listed (a sitemap must only offer pages that may be indexed).
   */
  private async sitemapUrls(store: any, stable: boolean): Promise<SitemapUrl[]> {
    const origin = getCanonicalOrigin(store);
    const { productModel, storePageModel, blogPostModel, collectionModel, blogModel, categoryModel } = this.db.repositories;
    const storeId = String(store._id);
    const visible = { 'seo.noindex': { $ne: true } };
    const order = (q: any) => (stable ? q.sort({ _id: 1 }) : q);
    const [products, pages, posts, collections, blogs, categoryRows, hiddenCategories] = await Promise.all([
      order(productModel.find({ storeId, status: 'active', isDelete: false, ...visible }).select('slug updatedAt images seo.canonicalUrlOverride')).lean(),
      order(storePageModel.find({ storeId, type: 'custom', status: 'published', isDelete: false, requiresPlan: null, ...visible }).select('slug updatedAt seo.canonicalUrlOverride')).lean(),
      order(blogPostModel.find({ storeId, status: 'published', isDelete: false }).select('slug blogId updatedAt')).lean(),
      order(collectionModel.find({ storeId, status: 'active', isDelete: false, ...visible }).select('slug updatedAt image')).lean(),
      blogModel.find({ storeId, isDelete: false }).sort({ createdAt: 1 }).select('_id slug updatedAt').lean(),
      order(categoryModel.find({ storeId, status: 'active', isDelete: false, slug: { $exists: true, $ne: null }, ...visible }).select('slug updatedAt parentId seo.canonicalUrlOverride')).lean(),
      hiddenCategoryIds(categoryModel as any, { storeId }),
    ]);
    const ruleFor = await this.canonicalRules.pathResolver(storeId);
    // A category under a hidden parent is not listed either, and neither is one with no live product in it (an empty page).
    const emptyCategories = await emptyCategoryIds(productModel as any, storeId, categoryRows as any[]);
    const categories = categoryRows.filter((c: any) => !hiddenCategories.has(String(c._id)) && !emptyCategories.has(String(c._id)));
    const blogSlugById = new Map(blogs.map((blog: any) => [blog._id.toString(), blog.slug]));
    const defaultBlogId = blogs[0]?._id?.toString();
    const entry = (path: string, item: any, images: unknown[] = []) => ({
      loc: `${origin}${path}`,
      lastmod: item.updatedAt,
      images: images.map((src) => publicHttps(src)).filter((src): src is string => !!src),
      override: item.seo?.canonicalUrlOverride as string | undefined,
    });
    const urls = [
      { loc: `${origin}/`, lastmod: store.updatedAt },
      ...(blogs[0] ? [{ loc: `${origin}/blog`, lastmod: blogs[0].updatedAt }] : []),
      ...products.map((item: any) => entry(`/product/${encodeURIComponent(item.slug)}`, item, item.images ?? [])),
      ...categories.map((item: any) => entry(`/category/${encodeURIComponent(item.slug)}`, item)),
      ...pages.map((item: any) => entry(`/${encodeURIComponent(item.slug)}`, item)),
      ...blogs.slice(1).map((blog: any) => ({ loc: `${origin}/blogs/${encodeURIComponent(blog.slug)}`, lastmod: blog.updatedAt })),
      ...posts.filter((item: any) => String(item.blogId) === defaultBlogId || !item.blogId).map((item: any) => ({ loc: `${origin}/blog/${encodeURIComponent(item.slug)}`, lastmod: item.updatedAt })),
      ...posts.filter((item: any) => item.blogId && blogSlugById.get(String(item.blogId)) && String(item.blogId) !== defaultBlogId).map((item: any) => ({ loc: `${origin}/blogs/${encodeURIComponent(String(blogSlugById.get(String(item.blogId))))}/${encodeURIComponent(item.slug)}`, lastmod: item.updatedAt })),
      ...collections.map((item: any) => entry(`/collections/${encodeURIComponent(item.slug)}`, item, [item.image])),
    ];
    // A page whose canonical is another address is a duplicate, and a sitemap lists only canonical addresses.
    // Same order as the page itself: its own override first, else the store's path rules. The home page is always listed.
    const bare = (url: string) => url.replace(/\/+$/, '');
    return urls.filter((u: any) => {
      if (u.loc === `${origin}/`) return true;
      const own = bare(u.loc);
      if (u.override && bare(u.override) !== own) return false;
      const target = ruleFor(decodeURIComponent(u.loc.slice(origin.length)));
      return !target || bare(target) === own || bare(target) === bare(decodeURIComponent(u.loc));
    });
  }

  /** Every language the store offers (default + its active markets), lowercase; one entry = a single-language store. */
  private async storeLanguages(storeId: string, store: any): Promise<string[]> {
    const { marketModel, storeModel } = this.db.repositories as any;
    const [markets, row] = await Promise.all([
      marketModel.find({ storeId, isActive: true, isDelete: false }).select('languages').lean(),
      storeModel.findById(storeId).select('defaultLanguage').lean(),
    ]);
    const fallback = String(row?.defaultLanguage || store?.defaultLanguage || 'en').toLowerCase();
    return Array.from(new Set([fallback, ...markets.flatMap((m: any) => (m.languages ?? []).map((l: string) => String(l).toLowerCase()))])) as string[];
  }

  private async resolveStore(hostValue: unknown): Promise<any> {
    const host = String(hostValue ?? '').split(',')[0].trim().toLowerCase().replace(/:\d+$/, '');
    if (!host || host.length > 253) throw new BadRequestException('A valid storefront host is required');
    const { storeModel } = this.db.repositories;
    let store: any = null;
    if (host.endsWith(`.${PLATFORM_ROOT}`)) {
      const slug = host.slice(0, -(`.${PLATFORM_ROOT}`).length);
      if (slug && !slug.includes('.')) store = await storeModel.findOne({ slug, status: 'active', isDelete: false }).select('name description tagline slug primaryDomain customDomains customDomain customDomainStatus seo privacyMode updatedAt faviconUrl _id').lean();
    } else {
      store = await storeModel.findOne({
        $or: [
          { customDomains: { $elemMatch: { domain: host, status: 'verified' } } },
          { customDomain: host, customDomainStatus: 'verified' },
        ], status: 'active', isDelete: false,
      }).select('name description tagline slug primaryDomain customDomains customDomain customDomainStatus seo privacyMode updatedAt faviconUrl _id').lean();
    }
    if (!store) throw new NotFoundException('No active store is connected to this host');
    return store;
  }
}

const BUILT_IN_STOREFRONT_PATHS = new Set([
  'blog', 'cart', 'checkout', 'login', 'register', 'verify-otp', 'forgot-password', 'new-password',
  'account', 'wishlist', 'loyalty', 'messages', 'notifications', 'returns', 'gift-cards', 'store-credit',
  'orders', 'addresses', 'reviews', 'search',
  // Customer area / digital pages the storefront router also owns (never a seller page; not for search engines).
  'library', 'memberships', 'licenses', 'learn', 'wholesale', 'subscriptions', 'messaging-preferences',
]);

const PRODUCT_JSON_FIELDS = 'name slug description productType images tags vendor createdAt updatedAt';

const money = (value: unknown): string | null => (value === null || value === undefined || Number.isNaN(Number(value)) ? null : Number(value).toFixed(2));

/** A product in Shopify's public JSON shape. Public fields only: no cost price, stock counts, supplier or seller data. */
function toProductJson(p: any, variants: any[]) {
  const options: { name: string; position: number; values: string[] }[] = [];
  for (const v of variants) {
    for (const o of Array.isArray(v.options) ? v.options : []) {
      let entry = options.find((x) => x.name === o.name);
      if (!entry) { entry = { name: o.name, position: options.length + 1, values: [] }; options.push(entry); }
      if (!entry.values.includes(o.value)) entry.values.push(o.value);
    }
  }
  const images = (p.images ?? []).map((src: string, index: number) => ({ id: `${p._id}-${index + 1}`, product_id: String(p._id), position: index + 1, src }));
  return {
    id: String(p._id),
    title: p.name,
    handle: p.slug,
    body_html: p.description ?? '',
    published_at: p.createdAt,
    created_at: p.createdAt,
    updated_at: p.updatedAt,
    vendor: p.vendor ?? '',
    product_type: p.productType,
    tags: Array.isArray(p.tags) ? p.tags : [],
    variants: variants.map((v, index) => ({
      id: String(v._id),
      product_id: String(p._id),
      title: (v.options ?? []).map((o: any) => o.value).join(' / ') || 'Default Title',
      option1: v.options?.[0]?.value ?? null,
      option2: v.options?.[1]?.value ?? null,
      option3: v.options?.[2]?.value ?? null,
      sku: v.sku ?? '',
      requires_shipping: p.productType === 'physical',
      taxable: v.taxable !== false,
      available: v.unlimitedStock === true || v.allowBackorder === true || availableStock(v) > 0,
      price: money(v.price),
      compare_at_price: money(v.compareAtPrice),
      position: index + 1,
      created_at: v.createdAt,
      updated_at: v.updatedAt,
    })),
    options,
    images,
    image: images[0] ?? null,
  };
}

function normalizeRoutePath(value: string | undefined): string {
  if (!value || value === '/') return '/';
  let decoded: string;
  try { decoded = decodeURIComponent(value); } catch { throw new BadRequestException('Invalid storefront path'); }
  if (!decoded.startsWith('/') || decoded.startsWith('//') || decoded.includes('\\') || decoded.includes('\0')) throw new BadRequestException('Invalid storefront path');
  return decoded.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/';
}

function isBuiltInStorefrontPath(path: string): boolean {
  const parts = path.split('/').filter(Boolean);
  if (parts.length === 1) return BUILT_IN_STOREFRONT_PATHS.has(parts[0]);
  if (parts.length === 2 && ['orders', 'order-status', 'blog', 'blogs', 'category', 'collections', 'product', 'discount', 'cod-confirm'].includes(parts[0])) return true;
  if (parts.length === 3 && parts[0] === 'blogs') return true;
  if (parts.length === 3 && parts[0] === 'gift-cards' && parts[1] === 'view') return true;
  if (parts.length === 3 && parts[0] === 'checkout' && parts[2] === 'return') return true;
  return false;
}

function isLockedStore(store: any): boolean {
  return store?.privacyMode === 'password' || store?.privacyMode === 'coming_soon';
}

function getCanonicalOrigin(store: any): string {
  const primary = String(store.primaryDomain ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
  if (primary && /^[a-z0-9.-]+(?::\d+)?$/.test(primary)) return `https://${primary}`;
  return `https://${store.slug}.${PLATFORM_ROOT}`;
}

/** The English (default) URL has no language prefix; every other language is /<code><path>. */
function languageUrl(origin: string, loc: string, code: string, defaultLanguage: string): string {
  if (code === defaultLanguage) return loc;
  const path = loc.slice(origin.length) || '/';
  return `${origin}/${code}${path}`;
}

type SitemapUrl = { loc: string; lastmod?: Date; images?: string[] };

function urlset(urls: SitemapUrl[], origin: string, languages: string[]): string {
  // The store's own (default) language comes first in `languages` and has no URL prefix.
  const defaultLanguage = languages[0] ?? 'en';
  const multi = languages.length > 1;
  const alternates = (loc: string) => (multi
    ? languages.map((code) => `<xhtml:link rel="alternate" hreflang="${xmlEscape(code)}" href="${xmlEscape(languageUrl(origin, loc, code, defaultLanguage))}" />`).join('')
      + `<xhtml:link rel="alternate" hreflang="x-default" href="${xmlEscape(loc)}" />`
    : '');
  const images = (item: SitemapUrl) => (item.images ?? []).map((src) => `<image:image><image:loc>${xmlEscape(src)}</image:loc></image:image>`).join('');
  const ns = (multi ? ' xmlns:xhtml="http://www.w3.org/1999/xhtml"' : '')
    + (urls.some((u) => u.images?.length) ? ' xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"' : '');
  const rows = urls.map((item) => `  <url><loc>${xmlEscape(item.loc)}</loc>${item.lastmod ? `<lastmod>${new Date(item.lastmod).toISOString()}</lastmod>` : ''}${alternates(item.loc)}${images(item)}</url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"${ns}>\n${rows.join('\n')}\n</urlset>`;
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** A picture address that is safe to put in a meta tag or JSON-LD: a real http(s) link only (never embedded data). */
function publicHttps(value: unknown): string | null {
  return typeof value === 'string' && /^https?:\/\//i.test(value) && value.length <= 2048 ? value : null;
}
