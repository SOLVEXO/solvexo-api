/**
 * Photos live in ONE place (Shopify rule): a variant photo is always a product photo, and a simple product's hidden default
 * variant (no options) keeps none. Old data (for example products moved from WooCommerce) can break that, which makes the
 * storefront gallery start with a photo that the seller cannot see or remove in the dashboard.
 *
 * DRY RUN by default: prints what it would change and writes nothing.  `--apply` writes.
 *   MONGO_URI=<uri> node node_modules/ts-node/dist/bin.js --transpile-only -r tsconfig-paths/register scripts/repair-variant-images.ts [--store=<storeId>] [--apply]
 *
 * Rules (nothing is guessed):
 *  - a live variant with NO options and some photos: its photos are cleared (its photos are NOT added to the product gallery:
 *    the product's own gallery is what the seller arranged);
 *  - a live variant WITH options whose photo is missing from the product gallery: the photo is appended to the gallery
 *    (the seller picked it on purpose, nothing is removed);
 *  - on `--apply` a JSON backup of every variant's old photo list is written next to where you run the script.
 * Re-running is safe: a repaired product no longer qualifies.
 */
import fs from 'fs';
import mongoose from 'mongoose';

const apply = process.argv.includes('--apply');
const onlyStore = (process.argv.find((a) => a.startsWith('--store=')) ?? '').slice('--store='.length);
const uri = process.env.MONGO_URI ?? '';
if (!uri) { console.error('Set MONGO_URI.'); process.exit(1); }

(async () => {
  await mongoose.connect(uri);
  const db = mongoose.connection.db!;
  const products = db.collection('products');
  const variants = db.collection('productvariants');

  const filter: Record<string, unknown> = { isDelete: { $ne: true }, 'images.0': { $exists: true } };
  if (onlyStore) filter.storeId = onlyStore;
  const withPhotos = await variants.find(filter).project({ _id: 1, productId: 1, storeId: 1, options: 1, images: 1 }).toArray();
  console.log(`${apply ? 'APPLY' : 'DRY RUN'}: ${withPhotos.length} live variant(s) carry photos${onlyStore ? ` (store ${onlyStore})` : ''}`);

  const productIds = [...new Set(withPhotos.map((v) => String(v.productId)))];
  const gallery = new Map<string, string[]>();
  for (let i = 0; i < productIds.length; i += 500) {
    const chunk = productIds.slice(i, i + 500).filter((id) => /^[a-f0-9]{24}$/i.test(id)).map((id) => new mongoose.Types.ObjectId(id));
    for (const p of await products.find({ _id: { $in: chunk }, isDelete: { $ne: true } }).project({ images: 1 }).toArray()) gallery.set(String(p._id), p.images ?? []);
  }

  const backup: { variantId: string; productId: string; images: string[] }[] = [];
  const toGallery = new Map<string, string[]>();
  let cleared = 0, linked = 0;
  for (const v of withPhotos) {
    const pid = String(v.productId);
    if (!gallery.has(pid)) continue; // product deleted
    const own: string[] = (v.images ?? []).filter(Boolean);
    if (!Array.isArray(v.options) || v.options.length === 0) {
      cleared++;
      console.log(`  ${apply ? 'CLEAR ' : 'WOULD '} variant ${v._id} of product ${pid} (store ${v.storeId}): ${own.length} stray photo(s)`);
      backup.push({ variantId: String(v._id), productId: pid, images: own });
      if (apply) await variants.updateOne({ _id: v._id }, { $set: { images: [] } });
    } else {
      const have = new Set([...(gallery.get(pid) ?? []), ...(toGallery.get(pid) ?? [])]);
      const missing = own.filter((u) => !have.has(u));
      if (missing.length) {
        linked += missing.length;
        toGallery.set(pid, [...(toGallery.get(pid) ?? []), ...missing]);
        console.log(`  ${apply ? 'LINK  ' : 'WOULD '} product ${pid}: add ${missing.length} variant photo(s) to the gallery`);
      }
    }
  }
  if (apply) {
    for (const [pid, urls] of toGallery) await products.updateOne({ _id: new mongoose.Types.ObjectId(pid) }, { $push: { images: { $each: urls } } } as any);
    if (backup.length) {
      const file = `variant-images-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
      fs.writeFileSync(file, JSON.stringify(backup, null, 2));
      console.log(`backup written: ${file}`);
    }
  }
  console.log(`\n${apply ? 'cleared' : 'would clear'} ${cleared} default-variant photo list(s); ${apply ? 'added' : 'would add'} ${linked} variant photo(s) to galleries`);
  if (!apply && (cleared || linked)) console.log('Nothing was written. Run again with --apply to write.');
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(2); });
