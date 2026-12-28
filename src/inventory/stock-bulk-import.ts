/* eslint-disable prettier/prettier */
import {
  BulkColumn,
  BulkRowError,
  parseNumberCell,
  runBulkImport,
} from '../common/bulk-import/bulk-import.util';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';

/** Stock reconciliation import (absolute counts, matched by variant SKU). */

export const STOCK_IMPORT_MAX_ROWS = 1000;

export const STOCK_IMPORT_COLUMNS: BulkColumn[] = [
  { key: 'SKU', required: true, description: "Variant SKU of one of your store's products (case-insensitive).", example: 'TSHIRT-001' },
  { key: 'Location', description: 'Optional. Name of one of your locations: Quantity is then the count AT that location. Blank = the variant total.', example: 'Main warehouse' },
  { key: 'Quantity', required: true, description: 'The counted on-hand quantity (absolute, whole number, 0 or more) — NOT a +/- change.', example: '40' },
];

export interface StockImportDeps {
  repos: { storeModel: any; productModel: any; productVariantModel: any; storeLocationModel?: any };
  /** Applies a signed stock delta through the real adjustment path (audit row, committed-stock floor, lots). */
  adjust: (variantId: string, delta: number, reason: 'correction', note: string, locationId?: string) => Promise<any>;
  /** What a location holds of a variant right now (a location that never held it counts 0). */
  locationStock?: (variantId: string, locationId: string, variant: any) => Promise<number>;
}

const applied = (result: any) => (result?.data?.pending
  ? { outcome: 'skipped' as const, note: 'Sent for approval' }
  : { outcome: 'updated' as const });

export async function importStockCsv(deps: StockImportDeps, sellerId: string, storeId: string, text: string) {
  const { storeModel, productModel, productVariantModel, storeLocationModel } = deps.repos;
  await verifyStoreOwnershipOrForbidden(storeModel, storeId, sellerId);

  const products: any[] = await productModel.find({ storeId, sellerId, isDelete: false }).select('_id').lean();
  const productIds = products.map((p) => String(p._id));
  const variants: any[] = productIds.length
    ? await productVariantModel.find({ productId: { $in: productIds }, isDelete: false }).lean()
    : [];
  const variantsBySku = new Map<string, any[]>();
  for (const v of variants) {
    if (!v.sku) continue;
    const k = String(v.sku).toLowerCase();
    variantsBySku.set(k, [...(variantsBySku.get(k) ?? []), v]);
  }

  const locationIdByName = new Map<string, string>();
  if (storeLocationModel) {
    const locs: any[] = await storeLocationModel.find({ storeId, isDelete: false }).select('_id name').lean();
    for (const l of locs) locationIdByName.set(String(l.name).trim().toLowerCase(), String(l._id));
  }

  const handler = async (r: Record<string, string>) => {
    const sku = r['SKU'].trim();
    if (!sku) throw new BulkRowError('SKU is required');
    const qty = parseNumberCell(r['Quantity'], 'Quantity', { required: true, min: 0, integer: true }) as number;

    const locationName = (r['Location'] ?? '').trim();
    const locationId = locationName ? locationIdByName.get(locationName.toLowerCase()) : undefined;
    if (locationName && !locationId) throw new BulkRowError(`Location "${locationName}" not found — use one of your locations`);

    const matches = variantsBySku.get(sku.toLowerCase()) ?? [];
    if (matches.length === 0) throw new BulkRowError('No SKU matches this in your store');
    if (matches.length > 1) throw new BulkRowError(`SKU ${sku} matches more than one variant — make SKUs unique first`);
    const variant = matches[0];
    if (variant.unlimitedStock) throw new BulkRowError('This SKU has unlimited stock — skipped');
    if (locationId) {
      if (!deps.locationStock) throw new BulkRowError('Counting by location is not available here');
      const atLocation = await deps.locationStock(String(variant._id), locationId, variant);
      if (qty === atLocation) return { outcome: 'skipped' as const, note: 'No change' };
      return applied(await deps.adjust(String(variant._id), qty - atLocation, 'correction', `Bulk CSV reconciliation (${locationName})`, locationId));
    }
    if (qty === variant.stock) return { outcome: 'skipped' as const, note: 'No change' };

    return applied(await deps.adjust(String(variant._id), qty - variant.stock, 'correction', 'Bulk CSV reconciliation'));
  };

  return runBulkImport({
    text,
    columns: STOCK_IMPORT_COLUMNS,
    maxRows: STOCK_IMPORT_MAX_ROWS,
    label: 'SKU',
    fileDedupeKey: (r) => (r['SKU'] ? `SKU ${r['SKU'].toLowerCase()}${(r['Location'] ?? '').trim() ? ` at ${r['Location'].trim().toLowerCase()}` : ''}` : null),
    handler,
  });
}
