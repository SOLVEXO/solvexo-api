/**
 * Real-MongoDB check of the storefront SEO document, sitemap, redirects, canonical rules, robots.txt and the product-with-a-category-name
 * regression (audit B1/B7/B8/B9/B11-B14). Uses the REAL schemas, the REAL controller and the REAL services; only the activity log and
 * Redis are stand-ins. Local MongoDB only; drops its own database.
 *   MONGO_URI=mongodb://127.0.0.1:27097/seo_e2e
 *   NODE_OPTIONS=--max-old-space-size=6144 node node_modules/ts-node/dist/bin.js -r tsconfig-paths/register scripts/e2e-seo-mongo.ts
 * (do NOT set TS_NODE_TRANSPILE_ONLY: schema decorators need the type information)
 */
import 'reflect-metadata';
import mongoose from 'mongoose';
import { StoreSchema } from '../src/store/schemas/store.schema';
import { ProductSchema } from '../src/products/schemas/product.schema';
import { ProductVariantSchema } from '../src/products/schemas/productVariant.schema';
import { CategorySchema } from '../src/categories/schemas/category.schema';
import { CollectionSchema } from '../src/collections/schemas/collection.schema';
import { StorePageSchema } from '../src/store-pages/schemas/store-page.schema';
import { BlogSchema } from '../src/store-blog/schemas/blog.schema';
import { BlogPostSchema } from '../src/store-blog/schemas/blog-post.schema';
import { StoreFaqSchema } from '../src/store-faq/schemas/store-faq.schema';
import { MarketSchema } from '../src/markets/schemas/market.schema';
import { SeoRedirectSchema } from '../src/seo/schemas/seo-redirect.schema';
import { SeoCanonicalRuleSchema } from '../src/seo/schemas/seo-canonical-rule.schema';
import { StorefrontSeoController } from '../src/seo/public/storefront-seo.controller';
import { SeoResolutionService } from '../src/seo/services/seo-resolution.service';
import { SeoSchemaGeneratorService } from '../src/seo/services/seo-schema-generator.service';
import { SeoRedirectsService } from '../src/seo/services/seo-redirects.service';
import { SeoCanonicalService } from '../src/seo/services/seo-canonical.service';
import { StoreSeoService } from '../src/seo/services/store-seo.service';
import { checkRobotsTxt } from '../src/seo/robots-txt.util';

const uri = process.env.MONGO_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) { console.error('Refusing: MONGO_URI must be local.'); process.exit(1); }

let failed = 0;
const check = (name: string, ok: unknown, extra = '') => { console.log((ok ? 'OK   ' : 'FAIL ') + name + (extra ? ' - ' + extra : '')); if (!ok) failed++; };
const throws = async (name: string, p: Promise<unknown>, pattern?: RegExp) => { try { await p; check(name, false, 'did not throw'); } catch (e: any) { const m = String(e?.message ?? e); check(name, !pattern || pattern.test(m), m.slice(0, 90)); } };
const oid = () => new mongoose.Types.ObjectId();

(async () => {
  const conn = await mongoose.createConnection(uri).asPromise();
  await conn.dropDatabase();
  const repositories: any = {
    storeModel: conn.model('Store', StoreSchema),
    productModel: conn.model('Product', ProductSchema),
    productVariantModel: conn.model('ProductVariant', ProductVariantSchema),
    categoryModel: conn.model('Category', CategorySchema),
    collectionModel: conn.model('Collection', CollectionSchema),
    storePageModel: conn.model('StorePage', StorePageSchema),
    blogModel: conn.model('Blog', BlogSchema),
    blogPostModel: conn.model('BlogPost', BlogPostSchema),
    storeFaqModel: conn.model('StoreFaq', StoreFaqSchema),
    marketModel: conn.model('Market', MarketSchema),
    seoRedirectModel: conn.model('SeoRedirect', SeoRedirectSchema),
    seoCanonicalRuleModel: conn.model('SeoCanonicalRule', SeoCanonicalRuleSchema),
  };
  const db: any = { repositories };
  const activity: any = { log: async () => undefined };
  const redis: any = { isConnected: false, del: async () => 0 };
  const schemaGen = new (SeoSchemaGeneratorService as any)();
  const resolution = new SeoResolutionService(db, redis, {} as any, schemaGen);
  const redirects = new SeoRedirectsService(db, activity);
  const canonical = new SeoCanonicalService(db, activity);
  const controller = new StorefrontSeoController(db, resolution, redirects, canonical, schemaGen);
  const storeSeo = new StoreSeoService(db, activity, resolution);

  // Raw inserts (no validation): minimal documents are enough for what the crawler reads.
  const raw = (model: string, doc: Record<string, unknown>) => repositories[model].collection.insertOne(doc);
  const storeId = oid();
  const sid = String(storeId);
  const host = 'e2e-shop.solvexo.store';
  await raw('storeModel', { _id: storeId, name: 'E2E Shop', slug: 'e2e-shop', status: 'active', isDelete: false, privacyMode: 'public', defaultLanguage: 'en', description: 'A shop for tests', seo: {}, baseCurrency: 'USD', updatedAt: new Date() });
  const pets = oid();
  await raw('categoryModel', { _id: pets, storeId: sid, name: 'Pets', slug: 'pets', status: 'active', isDelete: false, parentId: null, seo: {} });
  const mkProduct = (slug: string, extra: Record<string, unknown> = {}) => ({ _id: oid(), storeId: sid, name: slug.replace(/-/g, ' '), slug, status: 'active', isDelete: false, description: `<p>About ${slug}</p>`, images: [], categoryId: String(pets), productType: 'physical', seo: {}, updatedAt: new Date(), ...extra });
  const plain = mkProduct('plain-a');
  const hidden = mkProduct('hidden-b', { seo: { noindex: true } });
  const nameCat = mkProduct('name-cat', { categoryId: 'Education & Learning' });
  for (const p of [plain, hidden, nameCat]) {
    await raw('productModel', p);
    await raw('productVariantModel', { _id: oid(), productId: String(p._id), storeId: sid, sku: `SKU-${p.slug}`, price: 10, stock: 5, isDefault: true, isDelete: false, status: 'active', options: [] });
  }
  await raw('collectionModel', { _id: oid(), storeId: sid, name: 'Summer', slug: 'summer', status: 'active', isDelete: false, productIds: [String(plain._id)], seo: {}, updatedAt: new Date() });
  await raw('storePageModel', { _id: oid(), storeId: sid, type: 'custom', slug: 'about-us', title: 'About Us', status: 'published', isDelete: false, requiresPlan: null, seo: {}, updatedAt: new Date(), sections: [{ type: 'rich_text', settings: {}, blocks: [{ type: 'paragraph', settings: { text: '<p>We are a small family run pet shop in Lahore.</p>' } }] }] });
  await raw('storePageModel', { _id: oid(), storeId: sid, type: 'custom', slug: 'secret-page', title: 'Secret', status: 'published', isDelete: false, requiresPlan: null, seo: { noindex: true }, updatedAt: new Date(), sections: [] });
  const blogId = oid();
  await raw('blogModel', { _id: blogId, storeId: sid, title: 'Journal', slug: 'journal', isDelete: false, createdAt: new Date(), updatedAt: new Date() });

  const doc = (path: string) => controller.document(host, path) as Promise<any>;
  const run = async <T>(p: Promise<T>) => { try { return { ok: true as const, value: await p }; } catch (e: any) { return { ok: false as const, error: e }; } };

  // ---- B1: a product whose categoryId is a NAME must not break the page
  const b1 = await run(doc('/product/name-cat'));
  check('B1 product with a category NAME answers (no 400)', b1.ok && /name cat/i.test((b1 as any).value.title ?? ''), b1.ok ? (b1 as any).value.title : String((b1 as any).error?.message));
  const b1b = await run(doc('/product/plain-a'));
  check('B1 normal product title is "Product – Store"', b1b.ok && (b1b as any).value.title === 'plain a – E2E Shop', b1b.ok ? (b1b as any).value.title : '');

  // ---- B7/B8/B9: titles and descriptions
  const home = await doc('/');
  check('home title is the store name', home.title === 'E2E Shop', home.title);
  const search = await doc('/search');
  check('shop page /search: title, description, JSON-LD, noindex', search.title === 'All products – E2E Shop' && /Browse every product/.test(search.description) && search.noindex === true && search.jsonLd.length >= 1, `${search.title} | noindex=${search.noindex}`);
  const about = await doc('/about-us');
  check('About page description comes from the page text', /small family run pet shop in Lahore/.test(about.description), about.description);
  check('About page has AboutPage + breadcrumb JSON-LD', about.jsonLd.some((j: any) => j['@type'] === 'AboutPage') && about.jsonLd.some((j: any) => j['@type'] === 'BreadcrumbList'));
  const collections = await doc('/collections');
  check('collections list has description + CollectionPage JSON-LD', !!collections.description && collections.jsonLd.some((j: any) => j['@type'] === 'CollectionPage'));
  const blogIndex = await doc('/blog');
  check('blog index has description + Blog JSON-LD', !!blogIndex.description && blogIndex.jsonLd.some((j: any) => j['@type'] === 'Blog'));
  const faqs = await doc('/faqs');
  check('FAQs page has a description and breadcrumb', !!faqs.description && faqs.jsonLd.some((j: any) => j['@type'] === 'BreadcrumbList'));
  const missing = await run(doc('/no-such-page'));
  check('unknown page is a 404', !missing.ok && (missing as any).error?.status === 404);

  // ---- Blocked test 4: a noindex product / page is not in the sitemap
  const sent: any = { headers: {} as Record<string, string>, body: '' };
  const res: any = { setHeader: (k: string, v: string) => { sent.headers[k] = v; }, send: (b: string) => { sent.body = b; } };
  await controller.sitemap({ headers: { host } } as any, host, res);
  const xml: string = sent.body;
  check('sitemap lists the normal product', xml.includes('/product/plain-a'));
  check('sitemap leaves out the noindex product', !xml.includes('/product/hidden-b'));
  check('sitemap leaves out the noindex page', !xml.includes('/secret-page'));
  check('sitemap lists the About page and the collection', xml.includes('/about-us') && xml.includes('/collections/summer'));
  const hiddenDoc = await doc('/product/hidden-b');
  check('the noindex product page itself says noindex', hiddenDoc.noindex === true);

  // ---- Blocked test 2: a path canonical rule changes the canonical address
  const actor = { id: 'seller1', name: 'Seller', role: 'seller' };
  const before = await doc('/collections/summer');
  check('collection is its own canonical before any rule', before.canonicalUrl === `https://${host}/collections/summer`, before.canonicalUrl);
  const rule: any = await canonical.create(sid, { pathPattern: '/collections/:handle', canonicalUrl: `https://${host}/collections/all` } as any, actor);
  const afterRule = await doc('/collections/summer');
  check('canonical rule is applied to the page', afterRule.canonicalUrl === `https://${host}/collections/all`, afterRule.canonicalUrl);
  await canonical.update(sid, String(rule._id), { isActive: false } as any, actor);
  const afterOff = await doc('/collections/summer');
  check('switching the rule off brings the own canonical back', afterOff.canonicalUrl === `https://${host}/collections/summer`, afterOff.canonicalUrl);
  await canonical.update(sid, String(rule._id), { isActive: true } as any, actor);
  await canonical.delete(sid, String(rule._id), actor);
  const afterDelete = await doc('/collections/summer');
  check('deleting the rule removes its effect', afterDelete.canonicalUrl === `https://${host}/collections/summer`);

  // ---- Blocked test 3: redirect active toggle
  const redirect: any = await redirects.create(sid, { source: '/old-pet-food', destination: '/product/plain-a', statusCode: 301 } as any, actor);
  const r1: any = await doc('/old-pet-food');
  check('redirect is served', r1.redirect === `/product/plain-a` || /plain-a/.test(String(r1.redirect)), JSON.stringify({ redirect: r1.redirect, status: r1.statusCode }));
  check('redirect uses status 301', r1.statusCode === 301);
  const r1b: any = await doc('/OLD-pet-food/');
  check('redirect matches ignoring case and trailing slash', !!r1b.redirect);
  await redirects.update(sid, String(redirect._id), { isActive: false } as any, actor);
  const r2 = await run(doc('/old-pet-food'));
  check('inactive redirect is not served (page is a 404)', !r2.ok && (r2 as any).error?.status === 404);
  await redirects.update(sid, String(redirect._id), { isActive: true } as any, actor);
  const r3: any = await doc('/old-pet-food');
  check('re-activated redirect is served again', !!r3.redirect);
  await throws('a redirect to itself is refused', redirects.create(sid, { source: '/loop-a', destination: '/loop-a', statusCode: 301 } as any, actor));
  const hits: any = await repositories.seoRedirectModel.findById(redirect._id).lean();
  check('redirect hit counter counted the real visits', (hits.hitCount ?? 0) >= 2, `hits=${hits.hitCount}`);

  // ---- Blocked test 1: robots.txt editor
  check('robots: a valid file passes', checkRobotsTxt('User-agent: *\nDisallow: /private').warnings.length === 0);
  check('robots: blocking everything warns', checkRobotsTxt('User-agent: *\nDisallow: /').warnings.length === 1);
  try { checkRobotsTxt('Disalow: /x'); check('robots: a typo is refused', false); } catch (e: any) { check('robots: a typo is refused', /not a known directive/.test(e.message), e.message.slice(0, 70)); }
  try { checkRobotsTxt('<html>'); check('robots: HTML is refused', false); } catch (e: any) { check('robots: HTML is refused', /plain text/.test(e.message)); }
  const robotsOf = async () => { const out: any = { body: '' }; await controller.robots({ headers: { host } } as any, host, { setHeader: () => undefined, send: (b: string) => { out.body = b; } } as any); return out.body as string; };
  check('robots default blocks cart/checkout and points to the sitemap', /Disallow: \/cart/.test(await robotsOf()) && /Sitemap: https:\/\/e2e-shop\.solvexo\.store\/sitemap\.xml/.test(await robotsOf()));
  await storeSeo.updateStoreSeo(sid, { robotsTxtOverride: 'User-agent: *\nDisallow: /private' } as any, actor);
  const custom = await robotsOf();
  check('robots: the seller file is served with the sitemap line added', /Disallow: \/private/.test(custom) && /Sitemap: /.test(custom) && !/Disallow: \/cart/.test(custom));
  await storeSeo.updateStoreSeo(sid, { robotsTxtOverride: null } as any, actor);
  check('robots: clearing the file brings the default back', /Disallow: \/cart/.test(await robotsOf()));

  // ---- B2: store SEO save never fails because of an old invalid field elsewhere in the store
  await repositories.storeModel.collection.updateOne({ _id: storeId }, { $set: { baseCurrency: 12345, status: 'active' } });
  const saved: any = await storeSeo.updateStoreSeo(sid, { metaTitle: 'Best pet shop', metaDescription: 'Everything for pets' } as any, actor);
  check('B2 store SEO saves even with an odd value elsewhere in the store', saved.metaTitle === 'Best pet shop');
  const home2 = await doc('/');
  check('home title is now the seller title, exactly as written', home2.title === 'Best pet shop', home2.title);

  console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nALL CHECKS OK');
  await conn.dropDatabase();
  await conn.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
