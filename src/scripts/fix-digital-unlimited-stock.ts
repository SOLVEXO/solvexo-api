/**
 * Digital products must not track quantity (Shopify: "Track quantity" off), otherwise a digital product saved
 * with stock 0 shows "Sold out" in the shop. New digital products already get `unlimitedStock: true`;
 * this sets the same flag on the variants of the digital products created before that.
 *
 * Safe by default: only REPORTS. Pass `--apply` to write. Idempotent. TAKE A BACKUP FIRST.
 *
 * Usage (dry run):  npx ts-node src/scripts/fix-digital-unlimited-stock.ts
 *       (write):    npx ts-node src/scripts/fix-digital-unlimited-stock.ts --apply
 */
import 'dotenv/config';

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error('MONGO_URI is not set');
    process.exit(1);
  }
  const apply = process.argv.includes('--apply');
  const mongoose = (await import('mongoose')).default;
  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  if (!db) throw new Error('Failed to obtain DB connection');

  // Key-stock products are limited by their loaded keys, not by variant stock: leave them alone.
  const products = await db
    .collection('products')
    .find({ type: 'digital', isDelete: { $ne: true }, 'digital.keyStock.enabled': { $ne: true } }, { projection: { _id: 1 } })
    .toArray();
  const ids = products.map((p) => String(p._id));
  const filter = { productId: { $in: ids }, isDelete: { $ne: true }, unlimitedStock: { $ne: true } };
  const n = ids.length ? await db.collection('productvariants').countDocuments(filter) : 0;
  console.log(`${apply ? 'APPLY' : 'DRY RUN'}: ${ids.length} digital product(s), ${n} variant(s) ${apply ? 'updated' : 'would be updated'}.`);
  if (apply && n > 0) await db.collection('productvariants').updateMany(filter, { $set: { unlimitedStock: true } });
  if (!apply) console.log('Dry run only. Re-run with --apply (after a backup) to write.');
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
