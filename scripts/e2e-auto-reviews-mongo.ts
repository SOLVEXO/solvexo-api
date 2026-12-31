/**
 * Real-MongoDB check of automatic review requests: the REAL ReviewRequest / Rating / settings schemas and their indexes, the REAL
 * ReviewRequestsService, StoreReviewsService, RatingService and BookingReviewsService. Email / WhatsApp / SMS are stand-ins.
 * Local MongoDB only; drops its own database.
 *   MONGO_URI=mongodb://127.0.0.1:27096/auto_reviews_e2e
 *   NODE_OPTIONS=--max-old-space-size=4096 node node_modules/ts-node/dist/bin.js -r tsconfig-paths/register scripts/e2e-auto-reviews-mongo.ts
 */
import 'reflect-metadata';
import mongoose from 'mongoose';
import { RatingSchema } from '../src/rating/schema/rating.schema';
import { StoreReviewSettingsSchema } from '../src/rating/schema/store-review-settings.schema';
import { ReviewRequestSchema } from '../src/rating/schema/review-request.schema';
import { ReviewRequestsService } from '../src/rating/review-requests.service';
import { StoreReviewsService } from '../src/rating/store-reviews.service';
import { RatingService } from '../src/rating/rating.service';
import { BookingReviewsService } from '../src/bookings/booking-reviews.service';
import { BookingReviewSchema } from '../src/bookings/schemas/booking-review.schema';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'e2e-secret-for-auto-reviews';
const uri = process.env.MONGO_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) { console.error('Refusing: MONGO_URI must be local.'); process.exit(1); }

let failed = 0;
const check = (name: string, ok: unknown, extra = '') => { console.log((ok ? 'OK   ' : 'FAIL ') + name + (extra ? ' - ' + extra : '')); if (!ok) failed++; };
const oid = () => new mongoose.Types.ObjectId();
const DAY = 24 * 3600 * 1000;

(async () => {
  const conn = await mongoose.createConnection(uri).asPromise();
  await conn.dropDatabase();
  const loose = (name: string, coll: string) => conn.model(name, new mongoose.Schema({}, { strict: false, timestamps: false }), coll);
  const col = (name: string) => conn.collection(name);

  const ratingModel = conn.model('Rating', RatingSchema);
  const settingsModel = conn.model('StoreReviewSettings', StoreReviewSettingsSchema);
  const requestModel = conn.model('ReviewRequest', ReviewRequestSchema);
  const bookingReviewModel = conn.model('BookingReview', BookingReviewSchema);
  await Promise.all([ratingModel.init(), settingsModel.init(), requestModel.init(), bookingReviewModel.init()]);

  const sellerId = oid().toHexString();
  const store = oid(); const storeId = store.toHexString();
  const p1 = oid().toHexString();
  const user = oid(); const guest = oid(); const order = oid(); const guestOrder = oid(); const refunded = oid();
  const service = oid(); const booking = oid(); const customer = oid(); const sale = oid();
  const now = new Date();
  const ago = (d: number) => new Date(now.getTime() - d * DAY);

  await col('stores').insertOne({ _id: store, name: 'Amara', slug: 'amara', sellerId, isDelete: false });
  await col('storepages').insertOne({ storeId, slug: 'review', status: 'published', isDelete: false });
  await col('products').insertOne({ _id: new mongoose.Types.ObjectId(p1), name: 'Tee', storeId, isDelete: false, status: 'active', images: [] });
  await col('users').insertMany([
    { _id: user, name: 'Bilal', email: 'bilal@example.com' },
    { _id: guest, name: 'Guest', email: 'guest-1@guest.invalid', contactEmail: 'sana@example.com', isGuest: true },
  ]);
  const orderDoc = (_id: any, userId: any, extra: any = {}) => ({
    _id, userId: userId.toHexString(), orderNumber: Math.floor(Math.random() * 9000), isDelete: false, shippingAddress: { recipientName: 'Sana', phoneNumber: '03001234567' },
    sellerOrders: [{ storeId, status: 'delivered', deliveredAt: ago(5), items: [{ productId: p1, name: 'Tee', status: 'delivered' }] }], ...extra,
  });
  await col('orders').insertMany([orderDoc(order, user), orderDoc(guestOrder, guest, { shippingAddress: { recipientName: 'Sana', phoneNumber: '03007654321' } }), orderDoc(refunded, user, { paymentStatus: 'refunded' })]);
  await col('bookableservices').insertOne({ _id: service, storeId, name: 'Haircut', status: 'active', isDelete: false });
  await col('bookings').insertOne({ _id: booking, storeId, serviceId: service.toHexString(), status: 'completed', buyerId: 'walkin:1', customerName: 'Omar Ali', customerEmail: 'omar@example.com', date: ago(3).toISOString().slice(0, 10), updatedAt: ago(3) });
  await col('poscustomers').insertOne({ _id: customer, storeId, name: 'Hina', email: 'hina@example.com', isDelete: false });
  await col('sales').insertOne({ _id: sale, storeId, status: 'completed', customerId: customer.toHexString(), saleNumber: 'POS-1', createdAt: ago(5), items: [{ productId: p1, name: 'Tee' }] });

  const repositories: any = {
    ratingModel,
    storeModel: loose('StoreX', 'stores'), productModel: loose('ProductX', 'products'), userModel: loose('UserX', 'users'), orderModel: loose('OrderX', 'orders'),
    storePageModel: loose('PageX', 'storepages'), bookingModel: loose('BookingX', 'bookings'), bookableServiceModel: loose('ServiceX', 'bookableservices'),
    saleModel: loose('SaleX', 'sales'), posCustomerModel: loose('PosCustX', 'poscustomers'),
    storeNotificationSettingsModel: loose('NotifX', 'storenotificationsettings'), storeIntegrationModel: loose('IntX', 'storeintegrations'),
  };
  const db: any = { repositories };
  const mails: any[] = [];
  const texts: string[] = [];
  const notifications: any = { sendCustomerEmail: async (a: any) => { mails.push(a); return 'sent'; }, sendWhatsAppEvent: async () => undefined, notify: async () => undefined };
  const sms: any = { activeConfig: async () => ({ dailyLimit: 100 }), sendTransactional: async (_s: string, _to: string, text: string) => { texts.push(text); return { success: true }; } };
  const engine = new ReviewRequestsService(db, {} as any, notifications, requestModel as any, settingsModel as any, sms);
  const rating = new RatingService(db, { awardReviewPoints: async () => undefined } as any);
  const reviews = new StoreReviewsService(db, settingsModel as any, notifications, undefined, undefined, rating, engine);

  // 1. Off: nothing. On: only from that moment, so move the switch-on time back for the test data.
  await engine.run(now);
  check('nothing is sent while switched off', mails.length === 0 && (await requestModel.countDocuments()) === 0);
  await engine.saveAuto(storeId, sellerId, { enabled: true, autoPublishVerified: true });
  await engine.run(now);
  check('old sales are not asked after switching on', mails.length === 0);
  await settingsModel.updateOne({ storeId }, { $set: { 'auto.enabledAt': ago(20) } });

  // 2. Two workers at once: each sale is asked once.
  await Promise.all([engine.run(now), engine.run(now)]);
  const rows: any[] = await requestModel.find().lean();
  const by = (id: any) => rows.find((r) => r.sourceId === id.toHexString());
  check('one request per sale', rows.length === new Set(rows.map((r) => `${r.source}:${r.sourceId}`)).size, `${rows.length} rows`);
  check('order, guest, appointment and in-store sale were sent', [order, guestOrder, booking, sale].every((id) => by(id)?.status === 'sent'), rows.map((r) => `${r.source}:${r.status}`).join(' '));
  check('refunded order is not asked', by(refunded)?.status === 'skipped', by(refunded)?.reason);
  check('each customer got exactly one email', mails.length === 4 && new Set(mails.map((m) => m.to)).size === 4, mails.map((m) => m.to).join(','));
  check('guest is written at the real address', mails.some((m) => m.to === 'sana@example.com'));
  check('customers with a phone also got an SMS', texts.length === 2);

  // 3. The link from the email works without an account, publishes at once, and stops the reminder.
  const tokenOf = (to: string) => decodeURIComponent(mails.find((m) => m.to === to).vars.reviewUrl.split('?o=')[1]);
  const form: any = await reviews.publicForm(storeId, tokenOf('bilal@example.com'));
  check('form lists only that order\'s product', form.data.products.length === 1 && form.data.products[0].id === p1);
  await reviews.submit(storeId, { rating: 2, comment: 'Small size', productId: p1, orderToken: tokenOf('bilal@example.com') } as any);
  const saved: any = await ratingModel.findOne({ orderId: order.toHexString() }).lean();
  check('verified low rating is published like any other', saved?.status === 'published' && saved.isVerifiedPurchase === true);
  check('request marked reviewed', (await requestModel.findOne({ sourceId: order.toHexString() }).lean() as any).status === 'reviewed');
  const product: any = await col('products').findOne({ _id: new mongoose.Types.ObjectId(p1) });
  check('product rating updated', product?.totalRatings === 1 && product?.averageRating === 2);
  const list: any = await rating.getProductReviews(p1, {});
  check('product page shows the typed name, not Unknown', list.data.reviews?.[0]?.customerName === 'Bilal' || list.data.list?.[0]?.customerName === 'Bilal', JSON.stringify(list.data).slice(0, 160));

  const bForm: any = await reviews.publicForm(storeId, tokenOf('omar@example.com'));
  check('appointment link offers that service', bForm.data.products[0]?.id === `svc_${service.toHexString()}`);
  await reviews.submit(storeId, { rating: 5, productId: `svc_${service.toHexString()}`, orderToken: tokenOf('omar@example.com') } as any);
  check('appointment review is verified and in the same list', !!(await ratingModel.findOne({ requestRef: `booking:${booking.toHexString()}`, kind: 'service', isVerifiedPurchase: true })));
  await reviews.submit(storeId, { rating: 4, productId: p1, orderToken: tokenOf('hina@example.com') } as any);
  check('in-store sale review saved', !!(await ratingModel.findOne({ requestRef: `sale:${sale.toHexString()}` })));

  const visit = new BookingReviewsService(db, bookingReviewModel as any);
  const done = await col('bookings').findOne({ _id: booking });
  check('the appointment page knows it was reviewed', (await visit.state(done)).canReview === false);
  const visible: any = await visit.publicList(storeId, service.toHexString());
  check('service page shows it', visible.count === 1 && visible.average === 5);

  // 4. Stop requests, then the reminder run.
  const stopToken = mails.find((m) => m.to === 'sana@example.com').extraHtml.match(/stop\/([^"]+)"/)[1];
  check('stop link works', await engine.stop(stopToken));
  const before = mails.length;
  await engine.run(new Date(now.getTime() + 6 * DAY));
  check('no reminder to reviewed or opted-out customers', mails.length === before, `${mails.length - before} extra`);

  const seller: any = await engine.list(storeId, sellerId);
  check('seller numbers', seller.data.stats.sent === 4 && seller.data.stats.reviewed === 3, JSON.stringify(seller.data.stats));

  await conn.dropDatabase();
  await conn.close();
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nALL OK');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
