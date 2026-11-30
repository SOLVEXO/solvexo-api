/* eslint-disable prettier/prettier */
/**
 * Real-MongoDB tests: a buyer who signs up on a store (email / Google / Facebook) is a customer of that store at once,
 * with or without an order (Shopify creates the customer profile at sign-up). Skipped unless CUSTOMERS_IT_MONGO is set
 * (a plain standalone mongod is enough), e.g.
 *   CUSTOMERS_IT_MONGO="mongodb://127.0.0.1:27098" npx jest registered-customers.integration
 * Creates a throw-away database and drops it afterwards. NEVER point this at a shared/production cluster.
 */
import mongoose, { Connection } from 'mongoose';
import { StoreService } from './store.service';
import { StoreSchema } from './schemas/store.schema';
import { StoreCustomerMetaSchema } from './schemas/store-customer-meta.schema';
import { UserSchema } from '../users/schemas/user.schema';
import { OrderSchema } from '../orders/schemas/order.schema';
import { NewsletterSubscriberSchema } from '../newsletter/schemas/newsletter-subscriber.schema';
import { StoreCreditTransactionSchema } from '../store-credit/schemas/store-credit-transaction.schema';

const URI = process.env.CUSTOMERS_IT_MONGO;
const d = URI ? describe : describe.skip;

d('Registered store buyers are customers (real MongoDB)', () => {
  let conn: Connection;
  let r: any;
  let svc: StoreService;
  let storeId: string;
  let otherStoreId: string;
  const SELLER = 'SELLER';
  const ids: Record<string, string> = {};

  const user = async (key: string, doc: any) => {
    const res = await r.userModel.collection.insertOne({
      storeId, role: 'user', isDelete: false, isVerified: true, createdAt: new Date(), ...doc,
    });
    ids[key] = String(res.insertedId);
  };
  const list = async (query: any = {}) => (await svc.getStoreCustomers(SELLER, storeId, { limit: 100, ...query })).data as any;
  const emails = (data: any) => data.customers.map((c: any) => c.email).sort();

  beforeAll(async () => {
    conn = await mongoose.createConnection(URI as string, { dbName: `registered_it_${Date.now()}` }).asPromise();
    r = {
      storeModel: conn.model('Store', StoreSchema),
      orderModel: conn.model('Order', OrderSchema),
      userModel: conn.model('User', UserSchema),
      storeCustomerMetaModel: conn.model('StoreCustomerMeta', StoreCustomerMetaSchema),
      newsletterSubscriberModel: conn.model('NewsletterSubscriber', NewsletterSubscriberSchema),
      storeCreditTransactionModel: conn.model('StoreCreditTransaction', StoreCreditTransactionSchema),
    };
    storeId = String((await r.storeModel.collection.insertOne({ name: 'S', slug: 'reg-s', sellerId: SELLER, isDelete: false })).insertedId);
    otherStoreId = String((await r.storeModel.collection.insertOne({ name: 'Other', slug: 'reg-other', sellerId: SELLER, isDelete: false })).insertedId);

    // listed: registered, no order, no seller-made profile
    await user('google', { name: 'Gina Google', email: 'gina.google@x.com', authProvider: 'google', providerId: 'g-1', lastSignInAt: new Date('2026-11-29T10:00:00Z') });
    await user('mail', { name: 'Mia Mail', email: 'mia@x.com', authProvider: 'email', password: '$2b$10$hash' });
    // listed once only: also has an order / a seller-made profile
    await user('buyer', { name: 'Bo Buyer', email: 'bo@x.com' });
    await user('tagged', { name: 'Tia Tagged', email: 'tia@x.com' });
    // subscribed through the footer with the same email as a registered account: one row, not two
    await user('subscribed', { name: 'Sam Sub', email: 'sam@x.com', authProvider: 'google' });
    // Facebook, and a login method that does not exist yet, must show their own name without any code change
    await user('fb', { name: 'Fay Facebook', email: 'fay@x.com', authProvider: 'facebook', providerId: 'fb-1' });
    await user('future', { name: 'Fred Future', email: 'fred@x.com', authProvider: 'passkey', providerId: 'pk-1' });
    // NOT listed
    await user('unverified', { name: 'Una Unverified', email: 'una@x.com', isVerified: false });
    await user('guest', { name: 'Guest', email: 'guest-9@guest.local', contactEmail: 'gus@x.com', isGuest: true });
    await user('deleted', { name: 'Dee Deleted', email: 'dee@x.com', isDelete: true });
    await user('legacy', { name: 'Leo Legacy', email: 'leo@x.com', storeId: null });
    await user('elsewhere', { name: 'Eli Elsewhere', email: 'eli@x.com', storeId: otherStoreId });

    await r.orderModel.collection.insertOne({
      orderNumber: 'ORD-1', userId: ids.buyer, isDelete: false, createdAt: new Date(), sellerOrders: [{ storeId, subtotal: 50 }],
    });
    await r.storeCustomerMetaModel.create({ storeId, userId: ids.tagged, tags: ['vip'] });
    await r.newsletterSubscriberModel.create({
      storeId, email: 'sam@x.com', unsubscribeToken: 't-sam', source: 'store_footer', consentAt: new Date(), isActive: true,
    });

    svc = Object.assign(Object.create(StoreService.prototype), {
      databaseService: { repositories: r },
      activityLogService: { log: jest.fn() },
    });
  });

  afterAll(async () => {
    await conn?.dropDatabase();
    await conn?.close();
  });

  it('lists a verified sign-up with no order, once, and nobody who is not a registered buyer of this store', async () => {
    const data = await list();
    expect(emails(data)).toEqual(['bo@x.com', 'fay@x.com', 'fred@x.com', 'gina.google@x.com', 'mia@x.com', 'sam@x.com', 'tia@x.com']);
    expect(data.pagination.total).toBe(7);
    expect(new Set(data.customers.map((c: any) => String(c._id))).size).toBe(7);
  });

  it('shows the order-less sign-ups as normal customer rows (zero orders, "no_orders"), not subscriber-only', async () => {
    const data = await list();
    const gina = data.customers.find((c: any) => c.email === 'gina.google@x.com');
    expect(gina).toMatchObject({ name: 'Gina Google', orderCount: 0, totalSpent: 0, segment: 'no_orders', isSubscriberOnly: false });
    expect(String(gina._id)).toBe(ids.google);
    expect(gina.createdAt).toBeTruthy();
    const bo = data.customers.find((c: any) => c.email === 'bo@x.com');
    expect(bo).toMatchObject({ orderCount: 1, totalSpent: 50 });
    expect(data.summary).toMatchObject({ totalOrders: 1, totalRevenue: 50 });
  });

  it('does not list the same person again as a subscriber-only row and still shows their marketing status', async () => {
    const data = await list();
    expect(data.customers.filter((c: any) => c.email === 'sam@x.com')).toHaveLength(1);
    const sam = data.customers.find((c: any) => c.email === 'sam@x.com');
    expect(sam).toMatchObject({ isSubscriberOnly: false, marketingStatus: 'subscribed' });
    expect(String(sam._id)).toBe(ids.subscribed);
  });

  it('filters: search finds them, the "no orders" segment holds them, an unknown id is ignored', async () => {
    expect(emails(await list({ search: 'google' }))).toEqual(['gina.google@x.com']);
    expect(emails(await list({ segment: 'no_orders' }))).toEqual(['fay@x.com', 'fred@x.com', 'gina.google@x.com', 'mia@x.com', 'sam@x.com', 'tia@x.com']);
    expect(emails(await list({ ids: `${ids.mail},${ids.unverified}` }))).toEqual(['mia@x.com']);
  });

  it('says how each account was made (Google / email) and who has no account yet; the Account filter follows it', async () => {
    const data = await list();
    const by = Object.fromEntries(data.customers.map((c: any) => [c.email, c]));
    expect(by['gina.google@x.com']).toMatchObject({ accountEnabled: true, signUpMethod: 'google' });
    expect(by['sam@x.com']).toMatchObject({ accountEnabled: true, signUpMethod: 'google' });
    expect(by['mia@x.com']).toMatchObject({ accountEnabled: true, signUpMethod: 'email' });
    expect(new Date(by['gina.google@x.com'].lastSignInAt).toISOString()).toBe('2026-11-29T10:00:00.000Z');
    expect(by['mia@x.com'].lastSignInAt ?? null).toBeNull();
    expect(by['fay@x.com']).toMatchObject({ accountEnabled: true, signUpMethod: 'facebook' });
    expect(by['fred@x.com']).toMatchObject({ accountEnabled: true, signUpMethod: 'passkey' }); // a future provider needs no code change
    // a buyer who ordered but has no password / provider id, and a seller-tagged profile: not signed in yet
    expect(by['bo@x.com']).toMatchObject({ accountEnabled: false, signUpMethod: null });
    expect(by['tia@x.com']).toMatchObject({ accountEnabled: false, signUpMethod: null });
    expect(emails(await list({ account: 'enabled' }))).toEqual(['fay@x.com', 'fred@x.com', 'gina.google@x.com', 'mia@x.com', 'sam@x.com']);
    expect(emails(await list({ account: 'not_signed_in' }))).toEqual(['bo@x.com', 'tia@x.com']);
    expect((await list({ account: '$ne' })).pagination.total).toBe(7); // unknown value = no filter
    expect(JSON.stringify(data)).not.toContain('$2b$10$hash'); // the password hash never leaves the pipeline
  });

  it('the admin list sees the same registered customers (and no subscriber-only rows)', async () => {
    const res: any = await svc.getStoreCustomersAdmin(storeId, { limit: 100 });
    expect(emails(res.data)).toEqual(['bo@x.com', 'fay@x.com', 'fred@x.com', 'gina.google@x.com', 'mia@x.com', 'sam@x.com', 'tia@x.com']);
  });

  it('exports them too', async () => {
    const csv = await svc.exportStoreCustomers(SELLER, storeId, {});
    expect(csv).toContain('gina.google@x.com');
    expect(csv.split('\n')[0]).toContain('Account');
    expect(csv).toContain('Signed up with Google');
    expect(csv).toContain('Signed up with Facebook');
    expect(csv).toContain('Not signed in');
    expect(csv).not.toContain('una@x.com');
    expect(csv).not.toContain('leo@x.com');
  });

  it('lets the seller act on an order-less sign-up (tags, notes, block) and rejects people who are not this store\'s customers', async () => {
    const res: any = await svc.bulkTagCustomers(SELLER, storeId, { customerIds: [ids.google, ids.mail], addTags: ['new'] });
    expect(res.success).toBe(true);
    expect(await r.storeCustomerMetaModel.findOne({ storeId, userId: ids.google }).lean()).toMatchObject({ tags: ['new'] });
    expect((await list({ ids: ids.google })).customers[0].tags).toEqual(['new']);
    await expect(svc.bulkTagCustomers(SELLER, storeId, { customerIds: [ids.guest, ids.legacy, ids.elsewhere, ids.unverified], addTags: ['x'] })).rejects.toThrow();
    await svc.setCustomerBlockedAdmin(storeId, ids.mail, true, { adminId: 'ADMIN' });
    expect(await r.storeCustomerMetaModel.findOne({ storeId, userId: ids.mail }).lean()).toMatchObject({ isBlocked: true });
    await expect(svc.setCustomerBlockedAdmin(storeId, ids.elsewhere, true, { adminId: 'ADMIN' })).rejects.toThrow();
  });

  it('keeps a customer listed after the seller edits their email (which resets isVerified)', async () => {
    await svc.updateStoreCustomer(SELLER, storeId, ids.subscribed, { email: 'sam.new@x.com' } as any);
    expect((await r.userModel.findById(ids.subscribed).lean()).isVerified).toBe(false);
    const data = await list();
    expect(data.customers.some((c: any) => String(c._id) === ids.subscribed && c.email === 'sam.new@x.com')).toBe(true);
    expect(data.customers.filter((c: any) => String(c._id) === ids.subscribed)).toHaveLength(1);
  });

  describe('merge customers', () => {
    let mid: string;
    const mu: Record<string, string> = {};
    const mkUser = async (key: string, doc: any) => {
      mu[key] = String((await r.userModel.collection.insertOne({ storeId: mid, role: 'user', isDelete: false, isVerified: true, createdAt: new Date(), ...doc })).insertedId);
    };
    const mkOrder = (key: string, no: string, stores: string[] = [mid], extra: any = {}) => r.orderModel.collection.insertOne({
      orderNumber: no, userId: mu[key], isDelete: false, createdAt: new Date(), sellerOrders: stores.map((storeId) => ({ storeId, subtotal: 40 })), ...extra,
    });
    const mlist = async (query: any = {}) => (await svc.getStoreCustomers(SELLER, mid, { limit: 100, ...query })).data as any;

    beforeAll(async () => {
      mid = String((await r.storeModel.collection.insertOne({ name: 'M', slug: 'reg-merge', sellerId: SELLER, isDelete: false })).insertedId);
      await mkUser('keep', { name: 'Kay Keep', email: 'kay@x.com', password: 'h', authProvider: 'email' });
      await mkUser('guest', { name: 'Guest Gus', email: 'guest-5@guest.local', contactEmail: 'gus@x.com', isGuest: true });
      await mkUser('credit', { name: 'Cleo Credit', email: 'cleo@x.com' });
      await mkUser('plain', { name: 'Pat Plain', email: 'pat@x.com' });
      await mkOrder('keep', 'M-1');
      await mkOrder('guest', 'M-2');
      await mkOrder('guest', 'M-3');
      await mkOrder('guest', 'M-4', [mid, otherStoreId]); // also belongs to another store: stays where it is
      await mkOrder('credit', 'M-5');
      await r.storeCustomerMetaModel.create({ storeId: mid, userId: mu.keep, tags: ['vip'], notes: 'likes red' });
      await r.storeCustomerMetaModel.create({ storeId: mid, userId: mu.guest, tags: ['vip', 'guest'], notes: 'phone orders' });
      await r.storeCreditTransactionModel.collection.insertOne({ storeId: mid, customerId: mu.credit, remaining: 10, type: 'issue', amount: 10 });
    });

    it('merges a guest into an account: orders count for the kept profile, tags and notes are combined, the other row is hidden', async () => {
      const res: any = await svc.mergeStoreCustomers(SELLER, mid, { primaryId: mu.keep, secondaryId: mu.guest });
      expect(res.data).toMatchObject({ movedOrders: 2, skippedOrders: 1 });
      const keep = (await mlist()).customers.find((c: any) => String(c._id) === mu.keep);
      expect(keep).toMatchObject({ orderCount: 3, totalSpent: 120 });
      expect([...keep.tags].sort()).toEqual(['guest', 'vip']);
      expect(keep.notes).toBe('likes red\n\nphone orders');
      expect((await mlist()).customers.some((c: any) => String(c._id) === mu.guest)).toBe(false);
      const moved = await r.orderModel.collection.findOne({ orderNumber: 'M-2' });
      expect(moved.customerId).toBe(mu.keep);
      expect(moved.userId).toBe(mu.guest); // who may open the order does not change
      expect((await r.orderModel.collection.findOne({ orderNumber: 'M-4' })).customerId ?? null).toBeNull();
      expect(await r.storeCustomerMetaModel.findOne({ storeId: mid, userId: mu.guest }).lean()).toMatchObject({ isArchived: true, mergedInto: mu.keep });
    });

    it('refuses: same person twice, store credit, a stranger, an already merged profile, or the wrong seller', async () => {
      await expect(svc.mergeStoreCustomers(SELLER, mid, { primaryId: mu.keep, secondaryId: mu.keep })).rejects.toThrow(/different/);
      await expect(svc.mergeStoreCustomers(SELLER, mid, { primaryId: mu.keep, secondaryId: mu.credit })).rejects.toThrow(/store credit/i);
      await expect(svc.mergeStoreCustomers(SELLER, mid, { primaryId: mu.keep, secondaryId: ids.elsewhere })).rejects.toThrow(/customers of this store/);
      await expect(svc.mergeStoreCustomers(SELLER, mid, { primaryId: mu.guest, secondaryId: mu.plain })).rejects.toThrow(/already merged/);
      await expect(svc.mergeStoreCustomers('SOMEONE_ELSE', mid, { primaryId: mu.keep, secondaryId: mu.plain })).rejects.toThrow();
      await expect(svc.mergeStoreCustomers(SELLER, mid, { primaryId: 'nope', secondaryId: mu.plain })).rejects.toThrow();
    });

    it('a chain re-points: merging the kept profile into a third keeps every order together', async () => {
      await svc.mergeStoreCustomers(SELLER, mid, { primaryId: mu.plain, secondaryId: mu.keep });
      expect(await r.storeCustomerMetaModel.findOne({ storeId: mid, userId: mu.guest }).lean()).toMatchObject({ mergedInto: mu.plain });
      const plain = (await mlist()).customers.find((c: any) => String(c._id) === mu.plain);
      expect(plain).toMatchObject({ orderCount: 3 });
      expect((await mlist({ view: 'archived' })).customers.map((c: any) => String(c._id)).sort()).toEqual([mu.guest, mu.keep].sort());
    });
  });

  it('a store never lists another store\'s buyers', async () => {
    const other: any = (await svc.getStoreCustomers(SELLER, otherStoreId, { limit: 100 })).data;
    // (the merge fixtures add one shared order, so the guest who placed it shows here too, through that order only)
    expect(emails(other)).toContain('eli@x.com');
    for (const mine of ['gina.google@x.com', 'mia@x.com', 'kay@x.com', 'pat@x.com']) expect(emails(other)).not.toContain(mine);
  });
});
