/* eslint-disable */
/**
 * READ-ONLY report (P2). The new unique index `storeId_1_barcode_1_unique_live` (ProductVariant) cannot build while two LIVE variants of one store
 * carry the same barcode. This lists every such group so the owner can fix them (edit one barcode, or archive/delete one variant) BEFORE deploying.
 *
 *   MONGO_URI=<read-only connection string> npx ts-node --transpile-only scripts/report-duplicate-barcodes.ts
 *
 * It only runs one aggregation on `productvariants`; it accepts no arguments (anything else, in particular a write-looking flag, stops it), and it
 * changes nothing. Use a database user with the `read` role only. Output: one line per duplicate group: storeId, barcode, variant ids + SKUs.
 */

export interface VariantRow { _id: unknown; storeId?: string | null; barcode?: string | null; sku?: string | null; isDelete?: boolean }
export interface DuplicateGroup { storeId: string; barcode: string; variants: Array<{ id: string; sku: string | null }> }

/** Pure: the groups of live variants sharing (storeId, barcode). Rows without a storeId or a barcode are never indexed, so they never clash. */
export function findDuplicateGroups(rows: VariantRow[]): DuplicateGroup[] {
  const by = new Map<string, DuplicateGroup>();
  for (const v of rows) {
    if (v.isDelete || typeof v.storeId !== 'string' || !v.storeId || typeof v.barcode !== 'string' || !v.barcode) continue;
    const k = `${v.storeId}\u0000${v.barcode}`;
    const g = by.get(k) ?? { storeId: v.storeId, barcode: v.barcode, variants: [] };
    g.variants.push({ id: String(v._id), sku: v.sku ?? null });
    by.set(k, g);
  }
  return [...by.values()].filter((g) => g.variants.length > 1);
}

export function checkArgs(argv: string[]): void {
  if (argv.length) throw new Error(`Refusing to run: this report takes no arguments (got "${argv[0]}"). It is read-only.`);
}

async function main() {
  checkArgs(process.argv.slice(2));
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('Set MONGO_URI (a read-only user).');
  const { MongoClient } = await import('mongodb');
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const groups = await client.db().collection('productvariants').aggregate([
      { $match: { isDelete: false, storeId: { $type: 'string' }, barcode: { $gt: '' } } },
      { $group: { _id: { storeId: '$storeId', barcode: '$barcode' }, variants: { $push: { id: { $toString: '$_id' }, sku: '$sku' } }, n: { $sum: 1 } } },
      { $match: { n: { $gt: 1 } } },
    ]).toArray();
    console.log(`duplicate groups: ${groups.length}`);
    for (const g of groups) console.log(`${g._id.storeId}\t${g._id.barcode}\t${g.variants.map((v: any) => `${v.id}(${v.sku ?? '-'})`).join(', ')}`);
    if (groups.length) process.exitCode = 2;
  } finally {
    await client.close();
  }
}

if (require.main === module) main().catch((e) => { console.error(String(e?.message ?? e)); process.exit(1); });
