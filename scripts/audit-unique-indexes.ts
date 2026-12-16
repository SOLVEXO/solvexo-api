/* eslint-disable */
/**
 * READ-ONLY audit of every UNIQUE index in the database (lists indexes only; it never reads documents and never writes).
 *
 *   MONGO_URI=<read-only connection string> npx ts-node --transpile-only scripts/audit-unique-indexes.ts
 *
 * Why: a schema change from a single-field unique index (e.g. `slug`) to a per-store one (`{storeId, slug}`) creates the new
 * index but Mongoose never drops the old one, so on a database that is older than the change the old global index keeps
 * blocking other stores (found 2026-12-16: products `slug_1`). This lists, per collection, every unique index that does NOT
 * start with `storeId`, plus the ones known to have been replaced, so each can be judged: truly global (email, token, store slug)
 * or a leftover that must be dropped.
 *
 * Output: one block per suspicious index; then the full list of unique indexes. Exit code 2 when a KNOWN replaced index is present.
 */
import * as mongoose from 'mongoose';

/** collection -> index names that were once unique and have been replaced by a wider (per-store / per-scope) index. */
const KNOWN_REPLACED: Record<string, string[]> = {
  products: ['slug_1'],
  categories: ['slug_1', 'name_1'],
  users: ['email_1'],
  notificationpreferences: ['userId_1'],
  variantlocationstocks: ['variantId_1_locationId_1'],
  sellerbalances: ['storeId_1'],
  payoutschedules: ['storeId_1'],
  taxreports: ['storeId_1_year_1_period_1'],
  coupons: ['storeId_1_code_1'],
  sales: ['saleNumber_1'],
  carts: ['user_1'],
  recentsearches: ['userId_1_query_1'],
  recentlyvieweds: ['userId_1_productId_1'],
  wishlists: ['userId_1_productId_1_productVariantId_1'],
  storethemes: ['storeId_1', 'storeId_1_themeDefinitionId_1'],
  collectiontemplates: ['storeId_1', 'storeId_1_resourceType_1_templateKey_1'],
  newslettersubscribers: ['email_1'],
};

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('Set MONGO_URI (use a user with the read role only).');
  if (process.argv.length > 2) throw new Error('This script takes no arguments.');
  const conn = await mongoose.createConnection(uri).asPromise();
  const db = conn.db!;
  const cols = (await db.listCollections().toArray()).map((c) => c.name).sort();
  const all: string[] = [];
  const suspicious: string[] = [];
  let known = 0;
  for (const name of cols) {
    if (name.startsWith('system.')) continue;
    let idx: any[] = [];
    try { idx = await db.collection(name).indexes(); } catch { continue; }
    for (const i of idx) {
      if (!i.unique || i.name === '_id_') continue;
      const keys = Object.keys(i.key);
      const partial = i.partialFilterExpression ? ` partial=${JSON.stringify(i.partialFilterExpression)}` : '';
      const line = `${name}.${i.name}  key=${JSON.stringify(i.key)}${i.sparse ? ' sparse' : ''}${partial}`;
      all.push(line);
      const replaced = (KNOWN_REPLACED[name] ?? []).includes(i.name);
      if (replaced) { known++; suspicious.push(`!! KNOWN-REPLACED  ${line}`); continue; }
      if (keys[0] !== 'storeId') suspicious.push(`??  not store-scoped  ${line}`);
    }
  }
  console.log(`Collections: ${cols.length}. Unique indexes: ${all.length}.`);
  console.log('\n=== Suspicious (judge each: global on purpose, or a leftover?) ===');
  console.log(suspicious.length ? suspicious.join('\n') : '(none)');
  console.log('\n=== All unique indexes ===');
  console.log(all.join('\n'));
  await conn.close();
  if (known) process.exitCode = 2;
}
main().catch((e) => { console.error(e); process.exit(1); });
