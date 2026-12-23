/**
 * Real-MongoDB check of the DIGITAL product bulk import/export: 95 good rows + 5 bad ones (the engine's cap is 100 rows),
 * pay-what-you-want, license keys, key stock, event tickets (store time zone), bundle, SEO, image alt text, collections,
 * then re-upload (changes nothing), Export -> re-import (changes nothing) and an edit run.
 * Files are NOT downloaded here (the import only fetches public https links): rows deliver through Access Links or key stock.
 * Needs a LOCAL replica set:
 *   MONGO_URI="mongodb://127.0.0.1:27096/digital_bulk_e2e?replicaSet=rs0"
 *   NODE_OPTIONS=--max-old-space-size=6144 node node_modules/ts-node/dist/bin.js -r tsconfig-paths/register scripts/e2e-digital-bulk-mongo.ts
 * Refuses any non-local URI and drops its own database at the end. Do NOT set TS_NODE_TRANSPILE_ONLY.
 */
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { getConnectionToken } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { DatabaseModule } from '../src/database/database.module';
import { DatabaseService } from '../src/database/databaseservice';
import { ProductsService } from '../src/products/products.service';
import { ProductVariantsService } from '../src/product-variants/product-variants.service';
import { FakeRedis } from '../src/digital-access/testing/fake-db.kit-spec';
import { DIGITAL_IMPORT_COLUMNS } from '../src/products/digital-bulk-import';
import { toCsv, parseCsv } from '../src/analytics/utils/csv.util';

const uri = process.env.MONGO_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) { console.error('Refusing: MONGO_URI must be local.'); process.exit(2); }

let failed = 0;
const ok = (c: unknown, m: string) => { if (!c) { failed++; console.log('FAIL', m); } else console.log('ok  ', m); };
const noop = new Proxy({}, { get: () => async () => undefined }) as any;

const GOOD = 95;

async function main() {
  const mod = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
  const db = mod.get(DatabaseService);
  const conn = mod.get<Connection>(getConnectionToken());
  const r: any = db.repositories;
  await Promise.all(Object.values(conn.models).map((m: any) => m.init().catch(() => undefined)));

  const variantsSvc = new (ProductVariantsService as any)(db, noop, conn) as ProductVariantsService;
  const products = new (ProductsService as any)(db, noop, noop, noop, noop, noop, new FakeRedis(), conn, undefined) as ProductsService;
  const upd = (s: string, p: string, v: string, d: any) => variantsSvc.updateVariant(s, p, v, d);

  const sellerOid = new Types.ObjectId(); const SELLER = String(sellerOid);
  await r.sellerModel.collection.insertOne({ _id: sellerOid, email: 'seller@example.com', name: 'Seller', isDelete: false, status: 'active' });
  const storeId = new Types.ObjectId(); const S = String(storeId);
  await r.storeModel.collection.insertOne({ _id: storeId, name: 'Digital Store', slug: 'digital-store', sellerId: SELLER, isDelete: false, status: 'active', baseCurrency: 'USD', country: 'PK', timezone: 'Asia/Karachi' });
  const cat = new Types.ObjectId();
  await r.categoryModel.collection.insertOne({ _id: cat, storeId: S, name: 'Design', slug: 'design', status: 'active', isDelete: false, parentId: null });
  const col = new Types.ObjectId();
  await r.collectionModel.collection.insertOne({ _id: col, storeId: S, title: 'Summer Sale', type: 'manual', isDelete: false, productIds: [] });

  const H = DIGITAL_IMPORT_COLUMNS.map((c) => c.key);
  const rows: string[][] = [];
  for (let i = 0; i < GOOD; i++) {
    const c: Record<string, string> = {
      Title: `Digital ${i}`, Price: String(10 + (i % 5)), Description: `Description ${i}`, 'Short Description': `Short ${i}`, Vendor: 'Studio North',
      Collections: 'Summer Sale', Category: 'Design', Tags: 'brushes; design', Status: 'active',
      'Image Src': `https://example.com/d${i}-1.jpg; https://example.com/d${i}-2.jpg`, 'Image Alt Text': `Cover ${i} | Samples ${i}`,
      'SEO Title': `Digital ${i} | Studio`, 'SEO Description': `Great digital product ${i}`,
      'Access Links': `Group|https://chat.example.com/g${i}`, 'Download Limit': i % 3 === 0 ? '3' : 'unlimited', 'Link Expiry Days': i % 3 === 0 ? '30' : '',
      'Delivery Message': `Read me ${i}`,
    };
    if (i % 5 === 0) Object.assign(c, { 'Pay What You Want': 'yes', 'Minimum Price': '5' });
    if (i % 7 === 0) Object.assign(c, { 'License Keys': 'yes', 'Devices Per Key': '2' });
    if (i % 11 === 0 && i % 7 !== 0) Object.assign(c, { 'Key Stock': 'yes', 'Access Links': '' });
    if (i % 10 === 0) Object.assign(c, { 'Event Ticket': 'yes', 'Event Date': '2027-03-15 19:00', Venue: 'City Hall' });
    if (i % 4 === 0) c['Copies Limit'] = '200';
    if (i === GOOD - 1) c['Bundle Products'] = 'Digital 1; Digital 2';
    rows.push(H.map((h) => c[h] ?? ''));
  }
  const bad = [
    { Title: 'Bad cat', Price: '5', Category: 'Nope', 'Access Links': 'x|https://a.example.com/x' },
    { Title: 'Nothing to deliver', Price: '5' },
    { Title: 'PWYW no min', Price: '5', 'Pay What You Want': 'yes', 'Access Links': 'x|https://a.example.com/y' },
    { Title: 'Bad date', Price: '5', 'Event Ticket': 'yes', 'Event Date': 'next friday', 'Access Links': 'x|https://a.example.com/z' },
    { Title: 'Bad bundle', Price: '5', 'Bundle Products': 'Missing Product', 'Access Links': 'x|https://a.example.com/w' },
  ];
  for (const b of bad) rows.push(H.map((h) => (b as any)[h] ?? ''));
  const csv1 = toCsv(H, rows);

  // ---- 1. import ----
  let t = Date.now();
  const res1: any = await products.importDigitalProductsCsv(SELLER, S, csv1, upd);
  console.log(`     import of ${rows.length} rows took ${Math.round((Date.now() - t) / 1000)}s`);
  if (res1.data.failedCount !== 5) console.log('     errors:', [...new Set(res1.data.failed.map((x: any) => x.error))].slice(0, 6));
  ok(res1.data.created === GOOD, `${GOOD} digital products created (got ${res1.data.created})`);
  ok(res1.data.failedCount === 5, `5 bad rows reported (got ${res1.data.failedCount})`);
  ok((await r.productModel.countDocuments({ storeId: S, isDelete: false, type: 'digital' })) === GOOD, `${GOOD} digital products in Mongo`);
  const p = (n: number) => r.productModel.findOne({ storeId: S, name: `Digital ${n}` }).lean();
  const p5: any = await p(5), p7: any = await p(7), p10: any = await p(10), p11: any = await p(11), p3: any = await p(3), last: any = await p(GOOD - 1);
  ok(p5.payWhatYouWant?.enabled === true && p5.payWhatYouWant.minPrice === 5, 'pay what you want + minimum');
  ok(p7.digital?.licenseKeys?.enabled === true && p7.digital.licenseKeys.activationLimit === 2, 'license keys + devices per key');
  ok(p11.digital?.keyStock?.enabled === true, 'key stock product (no link needed)');
  ok(p10.digital?.ticket?.enabled === true && p10.digital.ticket.venue === 'City Hall' && new Date(p10.digital.ticket.startsAt).toISOString() === '2027-03-15T14:00:00.000Z', 'event ticket: 19:00 Karachi = 14:00 UTC');
  ok(p3.digital?.downloadLimit === '3' && p3.digital.linkExpiryDays === 30, 'download limit + link expiry');
  ok((p3.digital?.accessLinks ?? [])[0]?.url === 'https://chat.example.com/g3', 'access link saved');
  ok(p3.seo?.metaTitle === 'Digital 3 | Studio' && p3.seo?.metaDescription === 'Great digital product 3', 'SEO title/description saved');
  ok((p3.imageAlts ?? []).length === 2 && p3.imageAlts[1].alt === 'Samples 3', 'image alt texts saved');
  ok(String(p3.categoryId) === String(cat) && p3.vendor === 'Studio North', 'category + vendor');
  ok(p3.digital?.buyerDeliveryMessage === 'Read me 3', 'delivery message');
  ok((last.digital?.bundleProductIds ?? []).length === 2, 'bundle holds its 2 members');
  const v3: any = await r.productVariantModel.findOne({ productId: String(p3._id) }).lean();
  ok(v3.price === 13, 'variant price saved');
  ok((await r.collectionModel.findById(col).lean()).productIds.length === GOOD, 'every product joined the manual collection');
  ok(/not found/i.test(res1.data.failed.map((f: any) => f.error).join(' ')), 'unknown category / bundle named in the errors');

  // ---- 2. same file again ----
  const res2: any = await products.importDigitalProductsCsv(SELLER, S, csv1, upd);
  ok(res2.data.created === 0 && res2.data.updated === 0 && res2.data.skipped === GOOD, `re-upload skips all ${GOOD} (created ${res2.data.created}, updated ${res2.data.updated}, skipped ${res2.data.skipped})`);
  ok((await r.productModel.countDocuments({ storeId: S, isDelete: false, type: 'digital' })) === GOOD, 'no duplicate products');

  // ---- 3. export, then import the export ----
  const exported = await products.exportDigitalProductsCsv(SELLER, S);
  const ex = parseCsv(exported, ',');
  ok(ex.length === GOOD, `export has one row per digital product (${ex.length})`);
  ok(Object.keys(ex[0]).join('|') === H.join('|'), 'export header = import header');
  const e3 = ex.find((x) => x.Title === 'Digital 3')!;
  ok(e3['Access Links'] === 'Group|https://chat.example.com/g3' && e3['Download Limit'] === '3' && e3['SEO Title'] === 'Digital 3 | Studio', 'exported cells carry the saved settings');
  const e10 = ex.find((x) => x.Title === 'Digital 10')!;
  ok(e10['Event Date'] === '2027-03-15 19:00' && e10['Event Ticket'] === 'yes', 'event date exported in the store time zone');
  ok(ex.find((x) => x.Title === `Digital ${GOOD - 1}`)!['Bundle Products'] === 'Digital 1; Digital 2', 'bundle members exported by name');
  const res3: any = await products.importDigitalProductsCsv(SELLER, S, exported, upd);
  console.log(`     export re-import: created ${res3.data.created}, updated ${res3.data.updated}, skipped ${res3.data.skipped}, failed ${res3.data.failedCount}`);
  if (res3.data.failedCount) console.log('     errors:', [...new Set(res3.data.failed.map((x: any) => x.error))].slice(0, 5));
  ok(res3.data.failedCount === 0 && res3.data.created === 0, 'importing the untouched export: no failures, nothing created');
  ok(res3.data.updated === 0, `importing the untouched export updates nothing (updated ${res3.data.updated})`);

  // ---- 4. edit run ----
  const edited = ex.map((row, i) => { const c: Record<string, string> = { ...row }; if (i < 10) c['Price'] = '99'; if (i >= 10 && i < 15) c['SEO Title'] = `Edited ${i}`; return H.map((h) => c[h] ?? ''); });
  const res4: any = await products.importDigitalProductsCsv(SELLER, S, toCsv(H, edited), upd);
  if (res4.data.failedCount) console.log('     edit errors:', res4.data.failed.slice(0, 4).map((x: any) => x.row + ': ' + x.error));
  ok(res4.data.failedCount === 0 && res4.data.created === 0, 'edited export: no failures');
  ok(res4.data.updated === 15, `exactly the 15 edited rows are updated (updated ${res4.data.updated})`);
  ok((await r.productVariantModel.countDocuments({ storeId: S, price: 99 })) === 10, '10 variants now cost 99');
  ok((await r.productModel.countDocuments({ storeId: S, 'seo.metaTitle': /^Edited / })) === 5, '5 products got the edited SEO title');

  // ---- 5. preview never writes ----
  const before = await r.productModel.countDocuments({ storeId: S });
  const prev: any = await products.importDigitalProductsCsv(SELLER, S, toCsv(H, [H.map((h) => ({ Title: 'Preview only', Price: '5', 'Access Links': 'x|https://a.example.com/p' } as any)[h] ?? '')]), upd, { dryRun: true });
  ok(prev.data.created === 1 && (await r.productModel.countDocuments({ storeId: S })) === before, 'a preview counts a new product but saves nothing');

  await conn.dropDatabase();
  await mod.close();
  console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nALL OK');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
