/**
 * Repair for audit B1: some old products hold a category NAME (for example "Education & Learning") in `categoryId` instead of the
 * category's id. The pages themselves no longer break (the SEO code ignores a non-id value), this puts the real id back.
 *
 * DRY RUN by default: prints what it would change and writes nothing.  `--apply` writes.
 *   MONGO_URI=<uri> node node_modules/ts-node/dist/bin.js --transpile-only -r tsconfig-paths/register scripts/repair-product-category-names.ts [--apply]
 *
 * Rules (nothing is guessed):
 *  - only products whose `categoryId` is NOT a 24-character id are looked at;
 *  - the name must match exactly one live category (case-insensitive, trimmed): first among the product's own store categories,
 *    then among the platform's shared categories (storeId null). Two or more matches = "ambiguous", left alone and reported;
 *  - a match that is a sub-category sets `categoryId` = its parent and `subCategoryId` = the match (the shape the product form saves);
 *  - a product with no match is left alone and reported (a human decides).
 * Only `categoryId` / `subCategoryId` change. Re-running is safe (a repaired product no longer qualifies).
 */
import mongoose from 'mongoose';

const apply = process.argv.includes('--apply');
const uri = process.env.MONGO_URI ?? '';
if (!uri) { console.error('Set MONGO_URI.'); process.exit(1); }

const isId = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);
const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();

(async () => {
  await mongoose.connect(uri);
  const db = mongoose.connection.db!;
  const products = db.collection('products');
  const categories = db.collection('categories');

  const broken = await products.find({ isDelete: { $ne: true }, categoryId: { $type: 'string', $not: /^[a-f0-9]{24}$/i } }).project({ _id: 1, name: 1, storeId: 1, categoryId: 1 }).toArray();
  console.log(`${apply ? 'APPLY' : 'DRY RUN'}: ${broken.length} product(s) with a category name instead of an id`);

  const live = await categories.find({ isDelete: { $ne: true }, status: { $ne: 'inactive' } }).project({ _id: 1, name: 1, storeId: 1, parentId: 1 }).toArray();
  const byName = new Map<string, any[]>();
  for (const c of live) byName.set(norm(c.name), [...(byName.get(norm(c.name)) ?? []), c]);

  let fixed = 0, ambiguous = 0, missing = 0;
  for (const p of broken) {
    const candidates = byName.get(norm(p.categoryId)) ?? [];
    const own = candidates.filter((c) => String(c.storeId ?? '') === String(p.storeId));
    const shared = candidates.filter((c) => !c.storeId);
    const pool = own.length ? own : shared;
    if (pool.length === 0) { missing++; console.log(`  NO MATCH   ${p._id}  "${p.name}"  categoryId="${p.categoryId}"`); continue; }
    if (pool.length > 1) { ambiguous++; console.log(`  AMBIGUOUS  ${p._id}  "${p.name}"  categoryId="${p.categoryId}" -> ${pool.length} categories`); continue; }
    const target = pool[0];
    const set: Record<string, string> = target.parentId && isId(String(target.parentId))
      ? { categoryId: String(target.parentId), subCategoryId: String(target._id) }
      : { categoryId: String(target._id) };
    console.log(`  ${apply ? 'FIX  ' : 'WOULD'}      ${p._id}  "${p.name}"  "${p.categoryId}" -> ${JSON.stringify(set)}`);
    if (apply) await products.updateOne({ _id: p._id, categoryId: p.categoryId }, { $set: set });
    fixed++;
  }
  console.log(`\n${apply ? 'repaired' : 'would repair'}: ${fixed}, ambiguous (left alone): ${ambiguous}, no match (left alone): ${missing}`);
  if (!apply && fixed) console.log('Nothing was written. Run again with --apply to write.');
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(2); });
