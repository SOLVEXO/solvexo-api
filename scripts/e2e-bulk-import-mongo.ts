/**
 * Real-MongoDB check of the product bulk import at scale: 1200 variant rows (400 products x 3 variants) + a few bad rows,
 * then Export -> re-import (must change nothing), an update run, and the background-job path.
 * Needs a LOCAL replica set (the product writes use transactions):
 *   MONGO_URI="mongodb://127.0.0.1:27096/bulk_e2e?replicaSet=rs0"
 *   NODE_OPTIONS=--max-old-space-size=6144 node node_modules/ts-node/dist/bin.js -r tsconfig-paths/register scripts/e2e-bulk-import-mongo.ts
 * Refuses any non-local URI and drops its own database at the end. Do NOT set TS_NODE_TRANSPILE_ONLY (schema decorators need types).
 */
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { getConnectionToken } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { DatabaseModule } from '../src/database/database.module';
import { DatabaseService } from '../src/database/databaseservice';
import { ProductsService } from '../src/products/products.service';
import { ProductVariantsService } from '../src/product-variants/product-variants.service';
import { ImportJobsService } from '../src/products/import-jobs.service';
import { FakeRedis } from '../src/digital-access/testing/fake-db.kit-spec';
import { PRODUCT_IMPORT_COLUMNS } from '../src/products/product-bulk-import';
import { toCsv, parseCsv } from '../src/analytics/utils/csv.util';

const uri = process.env.MONGO_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) { console.error('Refusing: MONGO_URI must be local.'); process.exit(2); }

let failed = 0;
const ok = (c: unknown, m: string) => { if (!c) { failed++; console.log('FAIL', m); } else console.log('ok  ', m); };
const noop = new Proxy({}, { get: () => async () => undefined }) as any;

const PRODUCTS = Number(process.env.BULK_PRODUCTS ?? 400);
const SIZES = ['S', 'M', 'L'];

async function main() {
  const mod = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
  const db = mod.get(DatabaseService);
  const conn = mod.get<Connection>(getConnectionToken());
  const r: any = db.repositories;
  await Promise.all(Object.values(conn.models).map((m: any) => m.init().catch(() => undefined)));

  const variantsSvc = new (ProductVariantsService as any)(db, noop, conn) as ProductVariantsService;
  const products = new (ProductsService as any)(db, noop, noop, noop, noop, noop, new FakeRedis(), conn, undefined) as ProductsService;
  const queue: any = { add: async () => undefined }; // the job is run by hand below, like the worker would
  const jobs = new (ImportJobsService as any)(db, products, variantsSvc, queue) as ImportJobsService;
  const upd = (s: string, p: string, v: string, d: any) => variantsSvc.updateVariant(s, p, v, d);
  const add = (s: string, p: string, d: any) => variantsSvc.addVariant(s, p, d);

  const sellerOid = new Types.ObjectId(); const SELLER = String(sellerOid);
  await r.sellerModel.collection.insertOne({ _id: sellerOid, email: 'seller@example.com', name: 'Seller', isDelete: false, status: 'active' });
  const storeId = new Types.ObjectId(); const S = String(storeId);
  await r.storeModel.collection.insertOne({ _id: storeId, name: 'Bulk Store', slug: 'bulk-store', sellerId: SELLER, isDelete: false, status: 'active', baseCurrency: 'USD', country: 'US' });
  const cat = new Types.ObjectId(), sub = new Types.ObjectId();
  await r.categoryModel.collection.insertMany([
    { _id: cat, storeId: S, name: 'Clothing', slug: 'clothing', status: 'active', isDelete: false, parentId: null },
    { _id: sub, storeId: S, name: 'T-Shirts', slug: 't-shirts', status: 'active', isDelete: false, parentId: String(cat) },
  ]);
  const col = new Types.ObjectId();
  await r.collectionModel.collection.insertOne({ _id: col, storeId: S, title: 'Summer Sale', type: 'manual', isDelete: false, productIds: [] });
  await r.supplierModel.collection.insertOne({ storeId: S, name: 'Acme Wholesale', isDelete: false });

  const H = PRODUCT_IMPORT_COLUMNS.map((c) => c.key);
  const pad = (n: number, w: number) => String(n).padStart(w, '0');
  const rowsFor = (from: number, to: number) => {
    const out: string[][] = [];
    for (let n = from; n < to; n++) {
      SIZES.forEach((size, k) => {
        const c: Record<string, string> = { Handle: `tee-${n}`, 'Option1 Name': 'Size', 'Option1 Value': size, 'Variant SKU': `T${pad(n, 4)}-${size}`, 'Variant Price': String(10 + k), 'Variant Inventory Qty': '5', 'Variant Barcode': `97${pad(n, 7)}${k}`, 'Variant Cost per item': '4.5' };
        if (k === 0) Object.assign(c, { Title: `Tee ${n}`, 'Body (HTML)': `<p>Tee number ${n}</p>`, 'Product Category': 'Clothing', Subcategory: 'T-Shirts', Collections: 'Summer Sale', Tags: 'summer; cotton', Status: 'active', Vendor: 'Ecostar', Supplier: 'Acme Wholesale', 'SEO Title': `Tee ${n} | Ecostar`, 'SEO Description': `Soft tee ${n}`, 'Image Src': `https://example.com/t${n}-1.jpg; https://example.com/t${n}-2.jpg`, 'Image Alt Text': `Front of tee ${n} | Back of tee ${n}`, 'Spec 1 Name': 'Fabric', 'Spec 1 Value': 'Cotton' });
        out.push(H.map((h) => c[h] ?? ''));
      });
    }
    return out;
  };

  // ---- 1. big import: 1200 good rows + 10 bad ones (unknown category) ----
  const bad: string[][] = [];
  for (let n = 9000; n < 9010; n++) { const c: Record<string, string> = { Handle: `bad-${n}`, Title: `Bad ${n}`, 'Variant Price': '5', 'Product Category': 'No Such Category' }; bad.push(H.map((h) => c[h] ?? '')); }
  const csv1 = toCsv(H, [...rowsFor(0, PRODUCTS), ...bad]);
  const total = PRODUCTS * 3 + 10;
  let t = Date.now();
  const res1: any = await products.importProductsCsv(SELLER, S, csv1, upd, add, { canEditCost: true });
  const secs = Math.round((Date.now() - t) / 1000);
  console.log(`     import of ${total} rows took ${secs}s`);
  if (res1.data.failedCount > 10) console.log('     first errors:', [...new Set(res1.data.failed.map((x: any) => x.error))].slice(0, 5));
  ok(res1.data.total === total, `engine read ${total} rows (got ${res1.data.total})`);
  ok(res1.data.created === PRODUCTS * 3, `${PRODUCTS * 3} variant rows created (got ${res1.data.created})`);
  ok(res1.data.failedCount === 10 && /not found/i.test(res1.data.failed[0].error), '10 bad rows reported, rest saved');
  ok((await r.productModel.countDocuments({ storeId: S, isDelete: false })) === PRODUCTS, `${PRODUCTS} products in Mongo`);
  ok((await r.productVariantModel.countDocuments({ storeId: S, isDelete: false })) === PRODUCTS * 3, `${PRODUCTS * 3} variants in Mongo`);
  const p0: any = await r.productModel.findOne({ storeId: S, name: 'Tee 7' }).lean();
  const v0: any = await r.productVariantModel.findOne({ storeId: S, sku: 'T0007-M' }).lean();
  ok(String(p0.categoryId) === String(cat) && String(p0.subCategoryId) === String(sub), 'category + subcategory filed like the form');
  ok(p0.seo?.metaTitle === 'Tee 7 | Ecostar' && p0.seo?.metaDescription === 'Soft tee 7', 'SEO title/description saved');
  ok((p0.imageAlts ?? []).length === 2 && p0.imageAlts[1].alt === 'Back of tee 7', 'image alt texts saved');
  ok(v0.barcode === '970000007' + '1' && v0.costPrice === 4.5 && v0.price === 11, 'barcode, cost and price on the variant');
  ok(p0.vendor === 'Ecostar' && !!p0.supplierId, 'vendor + supplier');
  ok((await r.collectionModel.findById(col).lean()).productIds.length === PRODUCTS, 'every product joined the manual collection');
  ok((await r.productVariantModel.distinct('barcode', { storeId: S })).length === PRODUCTS * 3, 'all barcodes unique');

  // ---- 2. same file again: nothing new, nothing breaks ----
  t = Date.now();
  const res2: any = await products.importProductsCsv(SELLER, S, csv1, upd, add, { canEditCost: true });
  console.log(`     re-upload took ${Math.round((Date.now() - t) / 1000)}s`);
  ok(res2.data.created === 0 && res2.data.updated === 0 && res2.data.skipped === PRODUCTS * 3, `re-uploading the same file skips all ${PRODUCTS * 3} rows (created ${res2.data.created}, updated ${res2.data.updated}, skipped ${res2.data.skipped})`);
  ok((await r.productModel.countDocuments({ storeId: S, isDelete: false })) === PRODUCTS, 'no duplicate products after re-upload');

  // ---- 3. export, then import the export: must change nothing ----
  const exported = await products.exportProductsCsv(SELLER, S, { includeCost: true });
  const exRows = parseCsv(exported, ',');
  ok(exRows.length === PRODUCTS * 3, `export has one row per variant (${exRows.length})`);
  ok(Object.keys(exRows[0]).join('|') === H.join('|'), 'export header = import header');
  const res3: any = await products.importProductsCsv(SELLER, S, exported, upd, add, { canEditCost: true });
  console.log(`     export re-import: created ${res3.data.created}, updated ${res3.data.updated}, skipped ${res3.data.skipped}, failed ${res3.data.failedCount}`);
  ok(res3.data.failedCount === 0 && res3.data.created === 0, 'import of the untouched export: no failures, nothing created');
  ok(res3.data.updated === 0, `import of the untouched export updates nothing (updated ${res3.data.updated})`);

  // ---- 4. edit the exported file: 100 prices + 20 SEO titles ----
  const edited = exRows.map((row, i) => {
    const c: Record<string, string> = { ...row };
    if (i < 100) c['Variant Price'] = '99';
    if (i % 3 === 0 && i < 60) c['SEO Title'] = 'Edited title ' + i;
    return H.map((h) => c[h] ?? '');
  });
  const res4: any = await products.importProductsCsv(SELLER, S, toCsv(H, edited), upd, add, { canEditCost: true });
  ok(res4.data.failedCount === 0 && res4.data.created === 0, 'edited export: no failures');
  ok(res4.data.updated >= 100, `at least the 100 changed prices are updated (updated ${res4.data.updated})`);
  ok((await r.productVariantModel.countDocuments({ storeId: S, price: 99 })) === 100, 'exactly 100 variants now cost 99');
  const seoEdited = await r.productModel.countDocuments({ storeId: S, 'seo.metaTitle': /^Edited title/ });
  ok(seoEdited === 20, `20 products got the edited SEO title (${seoEdited})`);

  // ---- 5. background job path (what a file above 500 rows takes) ----
  const edited2 = exRows.map((row, i) => { const c: Record<string, string> = { ...row }; if (i >= 200 && i < 250) c['Variant Price'] = '77'; return H.map((h) => c[h] ?? ''); });
  const created: any = await jobs.createJob({ storeId: S, sellerId: SELLER, createdBy: SELLER, csvText: toCsv(H, edited2), fileName: 'big.csv', updateVariant: true, addVariant: true });
  ok(created.data.status === 'queued', 'job is queued');
  await jobs.processJob(created.data.jobId);
  const done: any = (await jobs.getJob(S, SELLER, created.data.jobId)).data;
  if (done.failedCount) console.log('     job errors:', [...new Set((done.failedRows ?? []).map((x: any) => x.error))].slice(0, 4));
  ok(done.status === 'done' && done.failedCount === 0, `job finished (${done.status}, failed ${done.failedCount})`);
  ok(done.updated >= 50, `job updated the 50 changed rows (updated ${done.updated})`);
  ok((await r.productVariantModel.countDocuments({ storeId: S, price: 77 })) === 50, 'exactly 50 variants now cost 77');
  ok(!(await r.importJobModel.findById(created.data.jobId).select('+csv').lean() as any).csv, 'the stored CSV is removed once the job is done');

  // ---- 6. permission: cost without the permission fails only that row ----
  const noCost: any = await products.importProductsCsv(SELLER, S, toCsv(H, rowsFor(PRODUCTS + 1, PRODUCTS + 2)), upd, add, { canEditCost: false });
  ok(noCost.data.failedCount === 3 && /cost/i.test(noCost.data.failed[0].error) && noCost.data.created === 0, 'cost without permission is refused, nothing saved');

  await conn.dropDatabase();
  await mod.close();
  console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nALL OK');
  process.exit(failed ? 1 : 0);
}
main().catch(async (e) => { console.error(e); process.exit(1); });
