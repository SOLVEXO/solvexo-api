/**
 * Real-MongoDB check that the review page is made by the REAL StorePagesService (create, sections validated by the real validator,
 * publish through the real ContentVersioningService) and that the site check then finds the section. Local MongoDB only.
 *   MONGO_URI=mongodb://127.0.0.1:27097/review_page_e2e
 *   NODE_OPTIONS=--max-old-space-size=6144 node node_modules/ts-node/dist/bin.js -r tsconfig-paths/register scripts/e2e-review-page-mongo.ts
 */
import 'reflect-metadata';
import mongoose from 'mongoose';
import { StoreSchema } from '../src/store/schemas/store.schema';
import { StorePageSchema } from '../src/store-pages/schemas/store-page.schema';
import { StoreThemeSchema } from '../src/store-theme/schemas/store-theme.schema';
import { CollectionTemplateSchema } from '../src/collection-template/schemas/collection-template.schema';
import { RatingSchema } from '../src/rating/schema/rating.schema';
import { StoreReviewSettingsSchema } from '../src/rating/schema/store-review-settings.schema';
import { StorePagesService } from '../src/store-pages/store-pages.service';
import { ContentVersioningService } from '../src/common/content-versioning/content-versioning.service';
import { StoreReviewsService } from '../src/rating/store-reviews.service';

const uri = process.env.MONGO_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) { console.error('Refusing: MONGO_URI must be local.'); process.exit(1); }
let failed = 0;
const check = (name: string, ok: unknown, extra = '') => { console.log((ok ? 'OK   ' : 'FAIL ') + name + (extra ? ' - ' + extra : '')); if (!ok) failed++; };

(async () => {
  const conn = await mongoose.createConnection(uri).asPromise();
  await conn.dropDatabase();
  const storeModel = conn.model('Store', StoreSchema);
  const storePageModel = conn.model('StorePage', StorePageSchema);
  const storeThemeModel = conn.model('StoreTheme', StoreThemeSchema);
  const collectionTemplateModel = conn.model('CollectionTemplate', CollectionTemplateSchema);
  const ratingModel = conn.model('Rating', RatingSchema);
  const settingsModel = conn.model('StoreReviewSettings', StoreReviewSettingsSchema);

  const sellerId = new mongoose.Types.ObjectId().toHexString();
  const store: any = await conn.collection('stores').insertOne({ name: 'Amara', slug: 'amara', sellerId, isDelete: false, createdAt: new Date() });
  const storeId = String(store.insertedId);
  await conn.collection('storethemes').insertOne({ storeId, themeDefinitionId: 'theme-03-fashion', status: 'active', createdAt: new Date() });

  const repositories: any = { storeModel, storePageModel, storeThemeModel, collectionTemplateModel, ratingModel, orderModel: conn.collection('orders'), productModel: conn.collection('products'), userModel: conn.collection('users') };
  const db: any = { repositories };
  const pages = new StorePagesService(db, new ContentVersioningService(), { assertBlocksAllowed: async () => undefined } as any, { assertDynamicSourceBindingsValid: async () => undefined } as any);
  const svc = new StoreReviewsService(db, settingsModel as any, { notify: async () => undefined } as any, undefined, pages as any);

  const first: any = await svc.getSettings(storeId, sellerId);
  check('settings say there is no review page yet', first.data.page?.exists === false);

  const made: any = await svc.ensureReviewPage(storeId, sellerId);
  check('page is created', made.created === true && !!made.data.pageId, JSON.stringify(made.data));
  const doc: any = await storePageModel.findOne({ storeId, slug: 'review', isDelete: false }).lean();
  check('page is published', doc?.status === 'published', doc?.status);
  check('page holds the review_form section live', [...(doc?.sections ?? []), ...(doc?.themeTemplates ?? []).flatMap((t: any) => t.sections ?? [])].some((s: any) => s.type === 'review_form'), JSON.stringify(Object.keys(doc ?? {})));
  check('page is noindex', doc?.seo?.noindex === true);

  const again: any = await svc.ensureReviewPage(storeId, sellerId);
  check('second call returns the same page (no duplicate)', again.created === false && again.data.pageId === made.data.pageId);
  check('only one review page exists', (await storePageModel.countDocuments({ storeId, slug: 'review', isDelete: false })) === 1);

  const after: any = await svc.getSettings(storeId, sellerId);
  check('settings now report the page + its id', after.data.page?.exists === true && after.data.page?.published === true && after.data.page?.pageId === made.data.pageId);

  // Site check: the review form is not the "customer reviews" section, so the site is still "missing" until the seller adds it.
  const missing: any = await svc.siteCheck(storeId, sellerId);
  check('site check: missing before any customer_reviews section', missing.data.status === 'missing');

  await pages.updateSections(storeId, sellerId, made.data.pageId, { sections: [{ type: 'customer_reviews', settings: { heading: 'What our customers say' }, blocks: [] }] } as any);
  const draftOnly: any = await svc.siteCheck(storeId, sellerId);
  check('site check: draft_only after adding the section to the draft', draftOnly.data.status === 'draft_only', JSON.stringify(draftOnly.data));
  await pages.publish(storeId, sellerId, made.data.pageId);
  const live: any = await svc.siteCheck(storeId, sellerId);
  check('site check: live after publishing', live.data.status === 'live', JSON.stringify(live.data));

  // A seller page that already uses the slug is left alone.
  await conn.dropDatabase();
  const store2: any = await conn.collection('stores').insertOne({ name: 'B', slug: 'b', sellerId, isDelete: false, createdAt: new Date() });
  const s2 = String(store2.insertedId);
  await conn.collection('storethemes').insertOne({ storeId: s2, themeDefinitionId: 'theme-03-fashion', status: 'active', createdAt: new Date() });
  await pages.createPage(s2, sellerId, { title: 'My own review page', slug: 'review' } as any);
  const own: any = await svc.ensureReviewPage(s2, sellerId);
  check('an existing page with the slug is reused, not overwritten', own.created === false);
  const ownDoc: any = await storePageModel.findOne({ storeId: s2, slug: 'review' }).lean();
  check('its title and sections stay as the seller made them', ownDoc.title === 'My own review page' && (ownDoc.sections ?? []).length === 0);

  await conn.dropDatabase();
  await conn.close();
  console.log(failed ? `\n${failed} FAILED` : '\nALL OK');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
