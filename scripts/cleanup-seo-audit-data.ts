/* eslint-disable */
/**
 * One-off cleanup of the leftovers of the 2026-12 SEO audit of one store. DRY RUN by default: it only reads and prints.
 *
 *   MONGO_URI=<connection string> npx ts-node --transpile-only scripts/cleanup-seo-audit-data.ts --store hello
 *   MONGO_URI=... CLOUDINARY_CLOUD_NAME=... CLOUDINARY_API_KEY=... CLOUDINARY_API_SECRET=... npx ts-node --transpile-only scripts/cleanup-seo-audit-data.ts --store hello --apply
 *
 * Three jobs, all limited to the ONE store given by --store (a slug or an id):
 *   1. Products whose `categoryId` holds a category NAME (e.g. "Education & Learning") instead of an id: when exactly ONE
 *      top-level category of the store (or of the platform tree) has that name, the id is written; otherwise the product is
 *      left alone and listed.
 *   2. The store logo when it is an embedded `data:image/...` text: uploaded to Cloudinary and replaced by its https link
 *      (needs the CLOUDINARY_* variables; skipped, with a message, when they are missing).
 *   3. The audit's two test records ("AUDIT TEST Renamed Product (delete me)" and customer "AUDIT TEST Customer"):
 *      soft-deleted (isDelete = true), never removed. Anything other than exactly one exact match is left alone.
 *
 * Safety: with --apply, every changed document's OLD values are first written to scripts/cleanup-seo-audit-backup-<time>.json
 * (restore by writing those values back). Nothing outside the named store is read for writing. Take an Atlas snapshot first.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as mongoose from 'mongoose';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const APPLY = flag('--apply');
const STORE = opt('--store');
const OID = /^[a-f0-9]{24}$/i;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const TEST_PRODUCT = 'AUDIT TEST Renamed Product (delete me)';
const TEST_CUSTOMER = 'AUDIT TEST Customer';

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI is not set.');
  if (!STORE) throw new Error('Give the store: --store <slug or id>.');
  await mongoose.connect(uri);
  const db = mongoose.connection.db!;
  const stores = db.collection('stores');
  const products = db.collection('products');
  const categories = db.collection('categories');
  const users = db.collection('users');

  const store: any = await stores.findOne(OID.test(STORE) ? { _id: new mongoose.Types.ObjectId(STORE) } : { slug: STORE });
  if (!store) throw new Error(`No store found for "${STORE}".`);
  const storeId = String(store._id);
  console.log(`\nStore: ${store.name} (${storeId}, slug ${store.slug})  mode: ${APPLY ? 'APPLY (writes)' : 'DRY RUN (reads only)'}\n`);

  const backup: Record<string, any[]> = { products: [], stores: [], users: [] };

  // 1. category names stored where an id belongs ----------------------------------------------------------------------
  console.log('1) Products with a category NAME in categoryId');
  const bad = await products.find({ storeId, isDelete: { $ne: true } }).project({ name: 1, categoryId: 1 }).toArray();
  const wrong = bad.filter((p: any) => p.categoryId && !OID.test(String(p.categoryId)));
  if (!wrong.length) console.log('   none found.');
  for (const p of wrong as any[]) {
    const matches = await categories.find({
      name: { $regex: `^${esc(String(p.categoryId).trim())}$`, $options: 'i' },
      parentId: null, isDelete: { $ne: true }, $or: [{ storeId }, { storeId: null }],
    }).project({ name: 1, storeId: 1 }).toArray();
    if (matches.length === 1) {
      console.log(`   FIX   "${p.name}": "${p.categoryId}" -> ${matches[0]._id} (${matches[0].storeId ? 'store' : 'platform'} category "${matches[0].name}")`);
      if (APPLY) {
        backup.products.push({ _id: p._id, categoryId: p.categoryId });
        await products.updateOne({ _id: p._id, storeId }, { $set: { categoryId: String(matches[0]._id) } });
      }
    } else {
      console.log(`   SKIP  "${p.name}": "${p.categoryId}" matches ${matches.length} categories, so it is left alone.`);
    }
  }

  // 2. embedded logo --------------------------------------------------------------------------------------------------
  console.log('\n2) Store logo');
  const logo: string | null = store.logo ?? null;
  if (!logo || !/^data:image\//i.test(logo)) {
    console.log('   the logo is not an embedded image, nothing to do.');
  } else if (!(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET)) {
    console.log(`   the logo is an embedded image (${Math.round(logo.length / 1024)} KB) but CLOUDINARY_CLOUD_NAME / _API_KEY / _API_SECRET are not set, so it is skipped.`);
  } else if (!APPLY) {
    console.log(`   would upload the embedded logo (${Math.round(logo.length / 1024)} KB) to Cloudinary and store its https link.`);
  } else {
    const { v2: cloudinary } = require('cloudinary');
    cloudinary.config({ cloud_name: process.env.CLOUDINARY_CLOUD_NAME, api_key: process.env.CLOUDINARY_API_KEY, api_secret: process.env.CLOUDINARY_API_SECRET });
    const folder = process.env.CLOUDINARY_FOLDER ? `${process.env.CLOUDINARY_FOLDER}/store-logos` : 'store-logos';
    const up = await cloudinary.uploader.upload(logo, { folder, public_id: storeId, overwrite: true, resource_type: 'image' });
    if (!/^https:\/\//.test(String(up?.secure_url))) throw new Error('Cloudinary did not return an https link; the logo was not changed.');
    backup.stores.push({ _id: store._id, logo });
    await stores.updateOne({ _id: store._id }, { $set: { logo: up.secure_url } });
    console.log(`   uploaded: ${up.secure_url}`);
  }

  // 3. audit test records ---------------------------------------------------------------------------------------------
  console.log('\n3) Audit test records');
  const prod = await products.find({ storeId, name: TEST_PRODUCT, isDelete: { $ne: true } }).project({ name: 1 }).toArray();
  const cust = await users.find({ storeId, name: TEST_CUSTOMER, isDelete: { $ne: true } }).project({ name: 1, email: 1 }).toArray();
  for (const [label, rows, coll] of [['product', prod, products], ['customer', cust, users]] as const) {
    if (rows.length !== 1) { console.log(`   ${label}: ${rows.length} exact matches (need exactly 1), left alone.`); continue; }
    console.log(`   ${label}: "${(rows[0] as any).name}" (${rows[0]._id}) -> soft delete`);
    if (APPLY) {
      (backup as any)[coll === products ? 'products' : 'users'].push({ _id: rows[0]._id, isDelete: false });
      await coll.updateOne({ _id: rows[0]._id, storeId }, { $set: { isDelete: true } });
    }
  }

  if (APPLY) {
    const file = path.join(__dirname, `cleanup-seo-audit-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, JSON.stringify({ storeId, backup }, null, 2));
    console.log(`\nOld values saved to ${file}`);
  } else {
    console.log('\nDRY RUN: nothing was changed. Run again with --apply to write.');
  }
  await mongoose.disconnect();
}

main().catch(async (e) => { console.error(e?.message ?? e); try { await mongoose.disconnect(); } catch {} process.exit(1); });
