/**
 * Real-MongoDB check of digital "versions": ProductsService.setDigitalVersions (real transaction) and
 * version-scoped delivery (DigitalAccessService.can + DigitalDeliveryService.mintToken).
 * Needs a LOCAL replica set (transactions):
 *   MONGO_URI="mongodb://127.0.0.1:27099/solvexo_versions_e2e?replicaSet=rs0"
 *   NODE_OPTIONS=--max-old-space-size=6144 npx ts-node -r tsconfig-paths/register scripts/e2e-digital-versions.ts
 * Refuses any non-local URI and drops its own database at the end.
 */
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { getConnectionToken, MongooseModule } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { DatabaseModule } from '../src/database/database.module';
import { DatabaseService } from '../src/database/databaseservice';
import { RedisService } from '../src/redis/redis.service';
import { UploadService } from '../src/upload/upload.service';
import { DigitalAccess, DigitalAccessSchema, DeliveryLog, DeliveryLogSchema } from '../src/digital-access/digital-access.schema';
import { DigitalAccessService } from '../src/digital-access/digital-access.service';
import { DigitalDeliveryService } from '../src/digital-access/digital-delivery.service';
import { DigitalMailerService } from '../src/digital-access/digital-mailer.service';
import { AccessPlan, AccessPlanSchema, MemberSubscription, MemberSubscriptionSchema } from '../src/memberships/membership.schema';
import { RenewalInvoice, RenewalInvoiceSchema } from '../src/memberships/renewal-invoice.schema';
import { MembershipsService } from '../src/memberships/memberships.service';
import { ProductsService } from '../src/products/products.service';
import { TicketsService } from '../src/tickets/tickets.service';
import { Ticket, TicketSchema } from '../src/tickets/ticket.schema';
import { FakeRedis } from '../src/digital-access/testing/fake-db.kit-spec';

const uri = process.env.MONGO_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) { console.error('Refusing: MONGO_URI must be local.'); process.exit(2); }

let failed = 0;
const ok = (c: unknown, m: string) => { if (!c) { failed++; console.log('FAIL', m); } else console.log('ok  ', m); };
const rejects = async (p: Promise<unknown>, m: string) => { try { await p; ok(false, m); } catch { ok(true, m); } };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const upload: any = { resolveMimeType: (_n: string, fb?: string) => fb ?? 'application/pdf', generateSignedUrl: (id: string) => `https://signed.invalid/${id}` };
  const mailer: any = { purchaseDelivered: () => undefined, fileUpdated: () => undefined, membership: () => undefined };
  (global as any).fetch = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });

  const mod = await Test.createTestingModule({
    imports: [DatabaseModule, MongooseModule.forFeature([
      { name: DigitalAccess.name, schema: DigitalAccessSchema }, { name: DeliveryLog.name, schema: DeliveryLogSchema },
      { name: AccessPlan.name, schema: AccessPlanSchema }, { name: MemberSubscription.name, schema: MemberSubscriptionSchema },
      { name: RenewalInvoice.name, schema: RenewalInvoiceSchema }, { name: Ticket.name, schema: TicketSchema },
    ])],
    providers: [DigitalAccessService, DigitalDeliveryService, MembershipsService, TicketsService,
      { provide: RedisService, useValue: new FakeRedis() }, { provide: UploadService, useValue: upload }, { provide: DigitalMailerService, useValue: mailer }],
  }).compile();

  const db = mod.get(DatabaseService);
  const conn = mod.get<Connection>(getConnectionToken());
  const r: any = db.repositories;
  const access = mod.get(DigitalAccessService);
  const delivery = mod.get(DigitalDeliveryService);
  access.onModuleInit();
  await Promise.all(Object.values(conn.models).map((m: any) => m.init().catch(() => undefined)));
  const products = new (ProductsService as any)(db, { log: async () => undefined }, null, null, null, upload, new FakeRedis(), conn, undefined) as ProductsService;

  const storeId = new Types.ObjectId(), productId = new Types.ObjectId();
  const S = String(storeId), P = String(productId);
  await r.storeModel.collection.insertOne({ _id: storeId, name: 'V Store', slug: 'v-store', sellerId: 'seller1', isDelete: false, status: 'active', baseCurrency: 'USD' });
  const files = ['a.pdf', 'b.pdf', 'c.pdf'].map((n, i) => ({ url: `private/digital-products/${n}`, name: n, size: 10, mimeType: 'application/pdf', position: i, archived: false }));
  await r.productModel.collection.insertOne({ _id: productId, storeId: S, sellerId: 'seller1', name: 'Course Pack', slug: 'course-pack', type: 'digital', isDelete: false, status: 'active', digital: { downloadLimit: 'unlimited', linkExpiryDays: null, files } });
  const def = await r.productVariantModel.collection.insertOne({ productId: P, storeId: S, sku: 'SKU-V-1', price: 10, currency: 'USD', options: [], stock: 0, unlimitedStock: true, isDefault: true, isDelete: false, status: 'active', images: [] });
  const defId = String(def.insertedId);

  // ---- 1. save two versions (real transaction) ----
  await products.setDigitalVersions('seller1', P, { versions: [{ id: defId, name: 'Basic', price: 10, fileIndexes: [0] }, { name: 'Pro', price: 25, compareAtPrice: 40, fileIndexes: [] }] });
  const vs: any[] = await r.productVariantModel.find({ productId: P, isDelete: false }).sort({ price: 1 }).lean();
  ok(vs.length === 2, 'two live variants after saving two versions');
  ok(vs[0].options?.[0]?.value === 'Basic' && JSON.stringify(vs[0].digitalFileIndexes) === '[0]' && vs[0].isDefault === true, 'Basic: option, files [0], default');
  ok(vs[1].options?.[0]?.value === 'Pro' && vs[1].digitalFileIndexes.length === 0 && vs[1].unlimitedStock === true && vs[1].compareAtPrice === 40 && !!vs[1].sku && vs[1].sku !== vs[0].sku, 'Pro: all files, unlimited, own SKU');
  ok(String(vs[0]._id) === defId, 'the existing variant was updated, not replaced');
  const basicId = String(vs[0]._id), proId = String(vs[1]._id);

  // ---- 2. validation ----
  await rejects(products.setDigitalVersions('seller1', P, { versions: [{ name: 'A', price: 1, fileIndexes: [9] }, { name: 'B', price: 1 }] }), 'a file index that does not exist is refused');
  await rejects(products.setDigitalVersions('seller1', P, { versions: [{ id: String(new Types.ObjectId()), name: 'A', price: 1 }, { name: 'B', price: 1 }] }), 'a foreign version id is refused');
  await rejects(products.setDigitalVersions('someone-else', P, { versions: [{ price: 1 }] }), 'another seller cannot edit the versions');
  ok((await r.productVariantModel.countDocuments({ productId: P, isDelete: false })) === 2, 'a refused save changes nothing');

  // ---- 3. delivery follows the bought version ----
  const mkOrder = async (buyer: string, variantId: string, n: string) => {
    const o = await new r.orderModel({ orderNumber: n, userId: buyer, isPaid: true, isDelete: false,
      sellerOrders: [{ storeId: S, sellerId: 'seller1', items: [{ productId: P, variantId, type: 'digital', status: 'pending', quantity: 1, price: 10, totalPrice: 10 }] }] }).save({ validateBeforeSave: false });
    await wait(900);
    return o;
  };
  const basicBuyer = String(new Types.ObjectId()), proBuyer = String(new Types.ObjectId()), bothBuyer = String(new Types.ObjectId());
  await mkOrder(basicBuyer, basicId, 'V-1');
  await mkOrder(proBuyer, proId, 'V-2');
  await mkOrder(bothBuyer, basicId, 'V-3');
  await mkOrder(bothBuyer, proId, 'V-4');
  const ctx = { ip: '10.0.0.1', userAgent: 'e2e' };
  const can = (buyer: string, i: number) => delivery.mintToken(S, buyer, P, i, ctx).then(() => true, () => false);
  ok(await can(basicBuyer, 0), 'Basic buyer gets file 0');
  ok(!(await can(basicBuyer, 1)) && !(await can(basicBuyer, 2)), 'Basic buyer is refused files 1 and 2');
  ok((await can(proBuyer, 0)) && (await can(proBuyer, 1)) && (await can(proBuyer, 2)), 'Pro buyer gets every file');
  ok((await can(bothBuyer, 1)), 'a buyer of both versions gets the union');
  const lib: any = await access.library(S, basicBuyer);
  const item = (lib?.items ?? lib ?? []).find?.((x: any) => String(x.productId) === P);
  ok(!item || (item.files ?? []).length === 1, 'library shows only the bought version\'s files');

  // ---- 4. the seller removes the Basic version: its buyer keeps what they bought ----
  await products.setDigitalVersions('seller1', P, { versions: [{ id: proId, name: 'Pro', price: 25, fileIndexes: [] }] });
  const left: any[] = await r.productVariantModel.find({ productId: P, isDelete: false }).lean();
  ok(left.length === 1 && String(left[0]._id) === proId, 'Basic is gone (soft-deleted), Pro remains');
  ok((await r.productVariantModel.countDocuments({ _id: basicId, isDelete: true })) === 1, 'Basic variant kept as soft-deleted');
  ok(await can(basicBuyer, 0) && !(await can(basicBuyer, 1)), 'old Basic buyer still gets file 0 only');

  // ---- 5. one row = plain product ----
  await products.setDigitalVersions('seller1', P, { versions: [{ id: proId, price: 30, fileIndexes: [0] }] });
  const one: any = await r.productVariantModel.findOne({ _id: proId }).lean();
  ok(one.options.length === 0 && one.price === 30 && one.digitalFileIndexes.length === 0, 'single row: no option, price updated, files reset to all');

  // ---- 6. digital bundle: one purchase gives several products; a refund takes them all back ----
  const SELL = String(new Types.ObjectId());
  await r.sellerModel.collection.insertOne({ _id: new Types.ObjectId(SELL), status: 'active', isDelete: false, email: 'b@example.com' });
  const mkProduct = async (name: string, extra: any = {}) => {
    const id = new Types.ObjectId();
    await r.productModel.collection.insertOne({ _id: id, storeId: S, sellerId: SELL, name, slug: name.toLowerCase().replace(/ /g, '-'), type: 'digital', isDelete: false, status: 'active',
      digital: { downloadLimit: 'unlimited', linkExpiryDays: null, files: [{ url: `private/digital-products/${name}.pdf`, name: `${name}.pdf`, size: 1, mimeType: 'application/pdf', position: 0, archived: false }], ...extra } });
    await r.productVariantModel.collection.insertOne({ productId: String(id), storeId: S, sku: 'SKU-' + name, price: 5, currency: 'USD', options: [], stock: 0, unlimitedStock: true, isDefault: true, isDelete: false, status: 'active', images: [] });
    return String(id);
  };
  const m1 = await mkProduct('Member One'), m2 = await mkProduct('Member Two');
  const otherStore = new Types.ObjectId();
  await r.productModel.collection.insertOne({ _id: new Types.ObjectId(), storeId: String(otherStore), sellerId: 'x', name: 'Foreign', type: 'digital', isDelete: false, digital: { files: [] } });
  const bundleId = await mkProduct('Big Bundle');
  await products.editProduct(SELL, { productId: bundleId, digital: { bundleProductIds: [m1, m2] } } as any);
  const stored: any = await r.productModel.findOne({ _id: bundleId }).lean();
  ok(JSON.stringify(stored.digital.bundleProductIds) === JSON.stringify([m1, m2]), 'bundle members saved through editProduct (real validation)');
  await rejects(products.editProduct(SELL, { productId: bundleId, digital: { bundleProductIds: [bundleId] } } as any), 'a bundle cannot contain itself');
  await rejects(products.editProduct(SELL, { productId: bundleId, digital: { bundleProductIds: [String(new Types.ObjectId())] } } as any), 'unknown member product refused');
  await rejects(products.editProduct(SELL, { productId: m1, digital: { bundleProductIds: [m2] } } as any), 'a product inside a bundle cannot become a bundle (no nesting)');
  const bvar: any = await r.productVariantModel.findOne({ productId: bundleId }).lean();
  const bb = String(new Types.ObjectId());
  const bo = await new r.orderModel({ orderNumber: 'V-B1', userId: bb, isPaid: true, isDelete: false,
    sellerOrders: [{ storeId: S, sellerId: 'seller1', items: [{ productId: bundleId, variantId: String(bvar._id), type: 'digital', status: 'pending', quantity: 1, price: 5, totalPrice: 5 }] }] }).save({ validateBeforeSave: false });
  await wait(900);
  ok(await delivery.mintToken(S, bb, bundleId, 0, ctx).then(() => true, () => false), 'bundle buyer gets the bundle file');
  ok(await delivery.mintToken(S, bb, m1, 0, ctx).then(() => true, () => false) && await delivery.mintToken(S, bb, m2, 0, ctx).then(() => true, () => false), 'bundle buyer also gets both member products');
  ok(!(await delivery.mintToken(S, String(new Types.ObjectId()), m1, 0, ctx).then(() => true, () => false)), 'a stranger gets no member product');
  ok((await (access as any).accessModel.countDocuments({ storeId: S, customerId: bb })) === 3, 'three access records (bundle + 2 members)');
  await (access as any).onOrderChanged(String(bo._id)); await (access as any).onOrderChanged(String(bo._id));
  ok((await (access as any).accessModel.countDocuments({ storeId: S, customerId: bb })) === 3, 'repeat paid events do not duplicate member access');
  await r.orderModel.updateOne({ _id: bo._id }, { $set: { 'sellerOrders.0.items.0.status': 'refunded' } });
  await wait(900);
  ok(!(await delivery.mintToken(S, bb, m1, 0, ctx).then(() => true, () => false)) && !(await delivery.mintToken(S, bb, bundleId, 0, ctx).then(() => true, () => false)), 'refunding the bundle revokes the bundle and its members');

  // ---- 7. event tickets: one per unit, QR code check-in once, voided by a refund ----
  const tickets = mod.get(TicketsService);
  const evId = await mkProduct('Launch Night', { ticket: { enabled: true, startsAt: new Date(Date.now() + 7 * 86400000), venue: 'Hall 1' } });
  const evVar: any = await r.productVariantModel.findOne({ productId: evId }).lean();
  const guest = String(new Types.ObjectId());
  await r.userModel.collection.insertOne({ _id: new Types.ObjectId(guest), name: 'Sana', email: 's@example.com', storeId: S, isDelete: false });
  const evOrder = await new r.orderModel({ orderNumber: 'V-T1', userId: guest, isPaid: true, isDelete: false,
    sellerOrders: [{ storeId: S, sellerId: SELL, items: [{ productId: evId, variantId: String(evVar._id), type: 'digital', status: 'pending', quantity: 3, price: 20, totalPrice: 60 }] }] }).save({ validateBeforeSave: false });
  await wait(1200);
  const tk: any[] = await (tickets as any).ticketModel.find({ storeId: S, productId: evId }).sort({ seq: 1 }).lean();
  ok(tk.length === 3 && tk.map((t) => t.seq).join() === '1,2,3', 'quantity 3 => three tickets (seq 1..3)');
  ok(new Set(tk.map((t) => t.code)).size === 3 && tk.every((t) => /^TK-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(t.code)), 'codes are unique and well formed');
  await tickets.issueForOrder(String(evOrder._id)); await tickets.issueForOrder(String(evOrder._id));
  ok((await (tickets as any).ticketModel.countDocuments({ storeId: S, productId: evId })) === 3, 'issuing again creates no duplicates');
  const mine: any[] = await tickets.listMine(S, guest);
  ok(mine.length === 3 && mine.every((t) => t.status === 'issued' && t.productName === 'Launch Night' && t.venue === 'Hall 1'), 'buyer sees 3 valid tickets with event details');
  ok((await tickets.listMine(S, String(new Types.ObjectId()))).length === 0, 'another customer sees none');
  const first = await tickets.checkIn(S, tk[0].code.toLowerCase().replace(/-/g, ' '), 'door1');
  ok(first.result === 'ok' && first.ticket?.holder === 'Sana', 'check-in works (typed lowercase / spaces) and shows the holder');
  ok((await tickets.checkIn(S, tk[0].code, 'door2')).result === 'already_used', 'second scan of the same ticket is refused');
  const race = await Promise.all([tickets.checkIn(S, tk[1].code, 'a'), tickets.checkIn(S, tk[1].code, 'b')]);
  ok(race.filter((x) => x.result === 'ok').length === 1, 'two simultaneous scans: exactly one is admitted');
  ok((await tickets.checkIn(String(new Types.ObjectId()), tk[2].code, 'x')).result === 'not_found', 'a ticket does not work at another store');
  ok((await tickets.checkIn(S, 'TK-NOPE-NOPE-NOPE', 'x')).result === 'not_found', 'unknown code: not found');
  ok((await tickets.stats(S, evId)).checkedIn === 2 && (await tickets.stats(S, evId)).notYetUsed === 1, 'stats: 2 checked in, 1 not yet used');
  ok(await tickets.undoCheckIn(S, String(tk[0]._id)) && (await tickets.checkIn(S, tk[0].code, 'door1')).result === 'ok', 'undo allows the ticket to be scanned again');
  await r.orderModel.updateOne({ _id: evOrder._id }, { $set: { 'sellerOrders.0.items.0.status': 'refunded' } });
  ok((await tickets.checkIn(S, tk[2].code, 'door1')).result === 'void', 'a refunded order voids its tickets at the door');
  ok((await tickets.listMine(S, guest)).every((t: any) => t.status === 'void'), 'buyer sees refunded tickets as void');

  // ---- 8. streaming: play-only video, proxy with Range, access re-checked on every request ----
  process.env.API_PUBLIC_URL = 'https://api.example.test'; process.env.JWT_SECRET = process.env.JWT_SECRET || 'e2e-secret';
  const seen: any[] = [];
  (global as any).fetch = async (url: string, init: any) => { seen.push({ url, headers: init?.headers ?? {} }); return { ok: true, status: init?.headers?.range ? 206 : 200, body: {}, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(8) }; };
  const vid = await mkProduct('Masterclass', { files: [
    { url: 'private/digital-products/lesson.mp4', name: 'lesson.mp4', size: 5, mimeType: 'video/mp4', position: 0, archived: false, streamOnly: true },
    { url: 'private/digital-products/slides.pdf', name: 'slides.pdf', size: 5, mimeType: 'application/pdf', position: 1, archived: false },
  ] });
  const vvar: any = await r.productVariantModel.findOne({ productId: vid }).lean();
  const viewer = String(new Types.ObjectId());
  const vo = await new r.orderModel({ orderNumber: 'V-S1', userId: viewer, isPaid: true, isDelete: false,
    sellerOrders: [{ storeId: S, sellerId: SELL, items: [{ productId: vid, variantId: String(vvar._id), type: 'digital', status: 'pending', quantity: 1, price: 9, totalPrice: 9 }] }] }).save({ validateBeforeSave: false });
  await wait(900);
  const ms = await delivery.mintStream(S, viewer, vid, 0, ctx);
  ok(ms.url.startsWith('https://api.example.test/api/digital/stream/') && ms.mimeType === 'video/mp4', 'buyer gets a stream address for the video');
  const tokenOf = (u: string) => u.split('/').pop() as string;
  const played = await delivery.openStream(tokenOf(ms.url), 'bytes=100-199');
  ok(played.res.status === 206 && seen[seen.length - 1].headers.range === 'bytes=100-199' && played.mimeType === 'video/mp4', 'stream forwards the Range header (seeking works)');
  await delivery.openStream(tokenOf(ms.url), 'garbage; drop table');
  ok(!seen[seen.length - 1].headers.range, 'a malformed Range header is not forwarded');
  ok(!(await delivery.mintToken(S, viewer, vid, 0, ctx).then(() => true, () => false)), 'a stream-only video cannot be downloaded');
  ok(await delivery.mintToken(S, viewer, vid, 1, ctx).then(() => true, () => false), 'the normal PDF in the same product still downloads');
  await rejects(delivery.mintStream(S, viewer, vid, 1, ctx), 'a PDF is not streamable');
  await rejects(delivery.mintStream(S, String(new Types.ObjectId()), vid, 0, ctx), 'a stranger gets no stream address');
  await rejects(delivery.openStream('not-a-token'), 'a forged token is refused');
  await r.orderModel.updateOne({ _id: vo._id }, { $set: { 'sellerOrders.0.items.0.status': 'refunded' } });
  await wait(900);
  await rejects(delivery.openStream(tokenOf(ms.url)), 'after a refund the old stream link stops working');
  await rejects(products.editProduct(SELL, { productId: vid, digital: { files: [{ url: 'private/digital-products/slides.pdf', name: 'slides.pdf', size: 5, mimeType: 'application/pdf', streamOnly: true }] } } as any), 'stream-only on a PDF is refused when saving the product');

  await conn.dropDatabase();
  await mod.close();
  console.log(failed ? `\n${failed} FAILED` : '\nALL OK');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
