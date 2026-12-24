/**
 * Real-MongoDB check of the review link (a review without an account): the REAL Rating schema and its unique index, the REAL
 * StoreReviewsService and RatingService. Only notifications, uploads and loyalty are stand-ins. Local MongoDB only; drops its own database.
 *   MONGO_URI=mongodb://127.0.0.1:27097/review_link_e2e
 *   NODE_OPTIONS=--max-old-space-size=6144 node node_modules/ts-node/dist/bin.js -r tsconfig-paths/register scripts/e2e-review-link-mongo.ts
 * (do NOT set TS_NODE_TRANSPILE_ONLY: schema decorators need the type information)
 */
import 'reflect-metadata';
import mongoose from 'mongoose';
import { RatingSchema } from '../src/rating/schema/rating.schema';
import { StoreReviewSettingsSchema } from '../src/rating/schema/store-review-settings.schema';
import { StoreReviewsService } from '../src/rating/store-reviews.service';
import { RatingService } from '../src/rating/rating.service';
import { signReviewOrderToken } from '../src/rating/review-link-token.util';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'e2e-secret-for-review-links';
const uri = process.env.MONGO_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) { console.error('Refusing: MONGO_URI must be local.'); process.exit(1); }

let failed = 0;
const check = (name: string, ok: unknown, extra = '') => { console.log((ok ? 'OK   ' : 'FAIL ') + name + (extra ? ' - ' + extra : '')); if (!ok) failed++; };
const throws = async (name: string, p: Promise<unknown>, pattern?: RegExp) => { try { await p; check(name, false, 'did not throw'); } catch (e: any) { const m = String(e?.message ?? e); check(name, !pattern || pattern.test(m), m.slice(0, 90)); } };
const oid = () => new mongoose.Types.ObjectId();

(async () => {
  const conn = await mongoose.createConnection(uri).asPromise();
  await conn.dropDatabase();

  // The documents the review code only READS are inserted as plain collections (no schema validation needed for them).
  const col = (name: string) => conn.collection(name);
  const ratingModel = conn.model('Rating', RatingSchema);
  const settingsModel = conn.model('StoreReviewSettings', StoreReviewSettingsSchema);
  await ratingModel.init();
  await settingsModel.init();

  const sellerId = oid().toHexString();
  const store = oid(); const storeId = store.toHexString();
  const otherStore = oid(); const otherStoreId = otherStore.toHexString();
  const p1 = oid(); const p2 = oid();
  const user = oid(); const order = oid();
  await col('stores').insertMany([
    { _id: store, name: 'Amara', slug: 'amara', sellerId, isDelete: false },
    { _id: otherStore, name: 'Other', slug: 'other', sellerId: oid().toHexString(), isDelete: false },
  ]);
  await col('products').insertMany([
    { _id: p1, name: 'Tee', storeId, isDelete: false, status: 'active', images: ['t.jpg'] },
    { _id: p2, name: 'Mug', storeId, isDelete: false, status: 'active', images: [] },
  ]);
  await col('users').insertOne({ _id: user, name: 'Bilal' });
  await col('orders').insertOne({ _id: order, userId: user.toHexString(), isDelete: false, sellerOrders: [{ storeId, items: [{ productId: p1.toHexString(), status: 'delivered' }, { productId: p2.toHexString(), status: 'shipped' }] }] });

  const repositories: any = {
    ratingModel,
    storeModel: conn.model('StoreX', new mongoose.Schema({}, { strict: false }), 'stores'),
    productModel: conn.model('ProductX', new mongoose.Schema({}, { strict: false }), 'products'),
    userModel: conn.model('UserX', new mongoose.Schema({}, { strict: false }), 'users'),
    orderModel: conn.model('OrderX', new mongoose.Schema({}, { strict: false }), 'orders'),
    storePageModel: conn.model('StorePageX', new mongoose.Schema({}, { strict: false }), 'storepages'),
  };
  const db: any = { repositories };
  const notified: any[] = [];
  const notifications: any = { notify: async (n: any) => { notified.push(n); } };
  const svc = new StoreReviewsService(db, settingsModel as any, notifications, undefined);
  const rating = new RatingService(db, { awardReviewPoints: async () => undefined } as any);
  const body = { name: 'Ayesha', contact: 'Ayesha@Example.com', rating: 5, comment: 'Lovely shop' };

  // 1. The index exists and only constrains link reviews.
  const idx = await ratingModel.collection.indexes();
  const uniq = idx.find((i: any) => i.unique && i.key?.contactKey === 1);
  check('unique partial index on contactKey exists', !!uniq && !!uniq.partialFilterExpression, JSON.stringify(uniq?.partialFilterExpression));

  // 2. A link review of the store: pending, no account, contact kept.
  const r1: any = await svc.submit(storeId, body as any);
  check('submit answers success', r1.success === true);
  const saved: any = await ratingModel.findOne({ storeId }).lean();
  check('stored kind=store source=link status=pending', saved?.kind === 'store' && saved?.source === 'link' && saved?.status === 'pending', `${saved?.kind}/${saved?.source}/${saved?.status}`);
  check('no account, no product', saved?.userId === null && saved?.productId === null);
  check('contact and name kept for the seller', saved?.reviewerContact === 'ayesha@example.com' && saved?.reviewerName === 'Ayesha');
  const noKey: any = await ratingModel.findOne({ storeId }).lean();
  check('contactKey is not returned by a normal read', noKey && noKey.contactKey === undefined);
  check('seller was told', notified.length === 1 && notified[0].recipientId === sellerId);

  // 3. Same person again (different capital letters) is refused; a different person is not; the same person may review a product.
  await throws('same email again is refused (409)', svc.submit(storeId, { ...body, contact: ' AYESHA@example.COM ' } as any), /already reviewed this store/);
  await svc.submit(storeId, { ...body, name: 'Bilal', contact: 'bilal@example.com' } as any);
  check('a different person can review the store', (await ratingModel.countDocuments({ storeId, kind: 'store' })) === 2);
  await svc.submit(storeId, { ...body, productId: p1.toHexString() } as any);
  check('the same person can review a product', (await ratingModel.countDocuments({ storeId, kind: 'product', source: 'link' })) === 1);
  await throws('...but only once per product', svc.submit(storeId, { ...body, productId: p1.toHexString() } as any), /already reviewed this product/);
  await svc.submit(otherStore.toHexString(), { ...body } as any);
  check('the same email may review another store', (await ratingModel.countDocuments({ storeId: otherStoreId })) === 1);

  // 4. The index does not touch reviews written by account holders (no contactKey).
  let twice = true;
  const u1 = oid(); const u2 = oid();
  await col('users').insertMany([{ _id: u1, name: 'Old One', email: 'one@example.com' }, { _id: u2, name: 'Old Two', email: 'two@example.com' }]);
  try {
    await ratingModel.create({ userId: u1.toHexString(), productId: p2.toHexString(), storeId, rating: 4 });
    await ratingModel.create({ userId: u1.toHexString(), productId: p2.toHexString(), storeId, rating: 3, isDelete: true });
    await ratingModel.create({ userId: u2.toHexString(), productId: p2.toHexString(), storeId, rating: 3 });
  } catch (e: any) { twice = false; console.log(e?.message); }
  check('old-style reviews are not affected by the index', twice);
  const oldDoc: any = await ratingModel.findOne({ userId: u1.toHexString(), isDelete: false }).lean();
  check('old-style review defaults: kind=product source=product_page showOnSite=false', oldDoc?.kind === 'product' && oldDoc?.source === 'product_page' && oldDoc?.showOnSite === false);

  // 5. Order link: verified purchase, no contact asked, one review per order+product.
  const token = signReviewOrderToken(order.toHexString(), storeId);
  const form: any = await svc.publicForm(storeId, token);
  check('order form lists only the order\'s products', form.data.products.length === 2 && form.data.order.buyerName === 'Bilal');
  await svc.submit(storeId, { rating: 4, productId: p1.toHexString(), orderToken: token } as any);
  const ov: any = await ratingModel.findOne({ orderId: order.toHexString(), productId: p1.toHexString() }).lean();
  check('delivered item => Verified purchase, source=order_link, status pending', ov?.isVerifiedPurchase === true && ov?.source === 'order_link' && ov?.status === 'pending');
  await svc.submit(storeId, { rating: 3, productId: p2.toHexString(), orderToken: token } as any);
  const ov2: any = await ratingModel.findOne({ orderId: order.toHexString(), productId: p2.toHexString() }).lean();
  check('shipped (not delivered) item => not verified', ov2?.isVerifiedPurchase === false);
  await throws('the order link cannot review the same product twice', svc.submit(storeId, { rating: 4, productId: p1.toHexString(), orderToken: token } as any), /already reviewed/);
  await throws('an order link of another store is refused', svc.submit(otherStore.toHexString(), { rating: 4, orderToken: token } as any), /not valid/);
  const after: any = await svc.publicForm(storeId, token);
  check('the form remembers what was already reviewed', after.data.order.reviewedProductIds.length === 2);

  // 6. Seller side: list, filters, show-on-site, approve counts in the rating.
  const list: any = await rating.getStoreReviews(sellerId, 'seller', storeId, { source: 'link' });
  const names = list.data.reviews.map((r: any) => r.customer.name).sort();
  check('seller list shows link reviews with the typed name/contact', names.includes('Ayesha') && list.data.reviews.every((r: any) => r.source !== 'product_page'), names.join(','));
  const ay = list.data.reviews.find((r: any) => r.customer.name === 'Ayesha' && r.kind === 'store');
  check('contact is shown to the seller', ay?.customer.email === 'ayesha@example.com');
  const onlyStore: any = await rating.getStoreReviews(sellerId, 'seller', storeId, { kind: 'store' });
  check('filter kind=store', onlyStore.data.reviews.length === 2 && onlyStore.data.reviews.every((r: any) => r.kind === 'store'));
  const onlyProduct: any = await rating.getStoreReviews(sellerId, 'seller', storeId, { kind: 'product', source: 'product_page' });
  check('filter source=product_page finds the old-style reviews', onlyProduct.data.reviews.length >= 2 && onlyProduct.data.reviews.every((r: any) => r.source === 'product_page'));

  let storeDoc: any = await repositories.storeModel.findById(storeId).lean();
  check('pending reviews do not count in the store rating yet', !storeDoc.averageRating);
  await rating.approveReview(sellerId, 'seller', String(ay.reviewId));
  storeDoc = await repositories.storeModel.findById(storeId).lean();
  // The store rating counts every published review of the store: the two old-style product reviews (4 and 3) plus this one (5).
  check('approving a STORE review updates the store rating', storeDoc.reviewCount === 3 && storeDoc.averageRating === 4, `${storeDoc.reviewCount}/${storeDoc.averageRating}`);
  const prodRev = (await rating.getStoreReviews(sellerId, 'seller', storeId, { kind: 'product', source: 'link' })).data.reviews.find((r: any) => r.productId === p1.toHexString() && r.source === 'link');
  await rating.approveReview(sellerId, 'seller', String(prodRev!.reviewId));
  const prodDoc: any = await repositories.productModel.findById(p1).lean();
  check('approving a PRODUCT link review updates the product rating', prodDoc.totalRatings === 1 && prodDoc.averageRating === 5, `${prodDoc.totalRatings}/${prodDoc.averageRating}`);

  const vis: any = await rating.setShowOnSite(sellerId, 'seller', String(ay.reviewId), true);
  check('Show on website switch saved', vis.data.showOnSite === true && (await ratingModel.findById(ay.reviewId).lean() as any).showOnSite === true);
  await rating.setShowOnSite(sellerId, 'seller', String(ay.reviewId), false);
  check('...and switched off again', (await ratingModel.findById(ay.reviewId).lean() as any).showOnSite === false);
  const shown: any = await rating.getStoreReviews(sellerId, 'seller', storeId, { showOnSite: 'yes' });
  check('filter showOnSite=yes', shown.data.reviews.length === 0);
  await throws('another seller cannot change it', rating.setShowOnSite(oid().toHexString(), 'seller', String(ay.reviewId), true), /unauthorized/);

  // 7. Rejecting / deleting a store review (no product) must not crash the recalculation.
  const bil = list.data.reviews.find((r: any) => r.customer.name === 'Bilal' && r.kind === 'store');
  await rating.approveReview(sellerId, 'seller', String(bil.reviewId));
  await rating.moderateDeleteReview(sellerId, 'seller', String(bil.reviewId));
  storeDoc = await repositories.storeModel.findById(storeId).lean();
  check('deleting a store review recalculates without a product', storeDoc.reviewCount === 4 || storeDoc.reviewCount === 3, String(storeDoc.reviewCount));

  // 7b. The reviews a "Customer reviews" section shows: approved only, the seller's own switch by default, no contact details.
  await rating.setShowOnSite(sellerId, 'seller', String(ay.reviewId), true);
  const pub1: any = await svc.publicList(storeId, {});
  check('public list (default) = only the review the seller switched on', pub1.data.reviews.length === 1 && pub1.data.reviews[0].name === 'Ayesha', JSON.stringify(pub1.data.reviews.map((r: any) => r.name)));
  check('public list never carries the contact', !JSON.stringify(pub1).includes('ayesha@example.com'));
  const pubAll: any = await svc.publicList(storeId, { mode: 'all' });
  check('mode=all shows every APPROVED review, no pending ones', pubAll.data.reviews.length >= 3 && pubAll.data.reviews.every((r: any) => r.rating >= 1), String(pubAll.data.reviews.length));
  const pendingId = String((await ratingModel.findOne({ storeId, status: 'pending' }).lean() as any)._id);
  check('a pending review is not in mode=all', !pubAll.data.reviews.some((r: any) => r.id === pendingId));
  const pubProd: any = await svc.publicList(storeId, { mode: 'all', kind: 'product' });
  check('kind=product leaves store reviews out and names the product', pubProd.data.reviews.every((r: any) => r.productName !== undefined) && pubProd.data.reviews.some((r: any) => r.productName === 'Tee'));
  const pubMin: any = await svc.publicList(storeId, { mode: 'all', minRating: '5' });
  check('minRating=5 keeps only five-star reviews', pubMin.data.reviews.length >= 1 && pubMin.data.reviews.every((r: any) => r.rating === 5));
  check('summary counts the same set', pubAll.data.stats.count === (await ratingModel.countDocuments({ storeId, status: 'published', isDelete: false, rating: { $ne: null } })));
  const lim: any = await svc.publicList(storeId, { mode: 'all', limit: '1' });
  check('limit is applied', lim.data.reviews.length === 1);
  await throws('public list of a store that does not exist is a 404', svc.publicList(oid().toHexString(), {}), /not found/i);

  // 7c. Is the section on the live site?
  const check0: any = await svc.siteCheck(storeId, sellerId);
  check('site check: missing when no page has the section', check0.data.status === 'missing');
  const pages = repositories.storePageModel;
  const draftPage = await pages.create({ storeId, type: 'custom', title: 'About', slug: 'about', status: 'published', isDelete: false, sections: [], draft: { sections: [{ type: 'customer_reviews' }] } });
  check('site check: draft_only when added but not published', (await svc.siteCheck(storeId, sellerId) as any).data.status === 'draft_only');
  await pages.updateOne({ _id: draftPage._id }, { $set: { sections: [{ type: 'customer_reviews' }] } });
  const live: any = await svc.siteCheck(storeId, sellerId);
  check('site check: live once the page holds it', live.data.status === 'live' && live.data.pages[0].title === 'About');
  await pages.updateOne({ _id: draftPage._id }, { $set: { status: 'draft' } });
  check('site check: an unpublished page is not live', (await svc.siteCheck(storeId, sellerId) as any).data.status === 'draft_only');
  await throws('site check: another seller is refused', svc.siteCheck(storeId, oid().toHexString()), /denied|Forbidden|not/i);

  // 8. Seller settings.
  const s1: any = await svc.getSettings(storeId, sellerId);
  check('defaults before anything is saved', s1.data.form.enabled === true && s1.data.link.url === 'https://amara.solvexo.store/review');
  check('settings say there is no review page yet', s1.data.page.exists === false);
  await svc.saveSettings(storeId, sellerId, { contactMode: 'email', extraQuestions: [{ label: 'How did you find us?', required: true }], thankYouTitle: 'Shukriya' });
  const s2: any = await svc.getSettings(storeId, sellerId);
  check('saved settings are read back', s2.data.form.contactMode === 'email' && s2.data.form.extraQuestions.length === 1 && s2.data.form.thankYouTitle === 'Shukriya');
  await throws('phone is refused when the seller asks for email only', svc.submit(storeId, { name: 'Zed', contact: '03001234567', rating: 5 } as any), /email/);
  await throws('the required extra question is enforced', svc.submit(storeId, { name: 'Zed', contact: 'zed@example.com', rating: 5 } as any), /How did you find us/);
  await svc.submit(storeId, { name: 'Zed', contact: 'zed@example.com', rating: 5, answers: [{ questionId: s2.data.form.extraQuestions[0].id, value: 'Instagram' }] } as any);
  const zed: any = await ratingModel.findOne({ reviewerName: 'Zed' }).lean();
  check('the extra answer is stored with its question', zed?.extraAnswers?.[0]?.answer === 'Instagram' && zed?.extraAnswers?.[0]?.question === 'How did you find us?');
  await svc.saveSettings(storeId, sellerId, { enabled: false });
  await throws('a switched-off link refuses reviews', svc.submit(storeId, { name: 'Q', contact: 'q@example.com', rating: 5 } as any), /not collecting/);
  const closed: any = await svc.publicForm(storeId);
  check('the public form says it is closed', closed.data.enabled === false);
  const o: any = await svc.orderLink(storeId, sellerId, order.toHexString());
  check('seller can make an order link', /\/review\?o=/.test(o.data.url));

  await conn.dropDatabase();
  await conn.close();
  console.log(failed ? `\n${failed} FAILED` : '\nALL OK');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
