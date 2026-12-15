/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { parseCsv } from '../analytics/utils/csv.util';
import { verifyStoreOwnershipOrForbidden } from '../common/store-ownership.util';

export const KEYS_IMPORT_MAX_ROWS = 20000;
const MAX_KEYS_PER_CALL = 5000;

export const KEYS_IMPORT_COLUMNS = [
  { key: 'Product', required: true, description: 'Name or Handle of your digital product that has Key Stock switched on.', example: 'Game Key — Starter' },
  { key: 'Key', required: true, description: 'One key / voucher code per row. Keys are stored encrypted and are never shown again in full.', example: 'ABCD-EFGH-IJKL' },
];

export interface KeysImportDeps {
  repos: { storeModel: any; productModel: any };
  addStock: (storeId: string, productId: string, keys: string[]) => Promise<{ added: number; duplicates: number; invalid: number; servedWaitingOrders: number }>;
  assertFeature: (storeId: string, feature: string, label: string) => Promise<void>;
}

/** The mask shown in reports: only the last 4 characters. Keys are secrets and never appear in full in any response. */
export const maskKey = (k: string) => (k.length <= 4 ? '••••' : `••••${k.slice(-4)}`);

/**
 * Bulk key stock upload (CSV: Product, Key). Deliberately NOT built on the shared row engine: that engine echoes failed
 * rows back (and offers them as a download), which would hand the keys out again. Responses contain counts and masked hints only.
 */
export async function importKeyStockCsv(deps: KeysImportDeps, sellerId: string, storeId: string, text: string, opts: { dryRun?: boolean } = {}) {
  await verifyStoreOwnershipOrForbidden(deps.repos.storeModel, storeId, sellerId);
  await deps.assertFeature(storeId, 'digitalLicensesAllowed', 'License keys');
  const rows = parseCsv(text.replace(/^﻿/, ''), text.indexOf(';') > -1 && text.indexOf(',') === -1 ? ';' : ',');
  if (!rows.length) throw new BadRequestException('The file has no data rows.');
  if (rows.length > KEYS_IMPORT_MAX_ROWS) throw new BadRequestException(`At most ${KEYS_IMPORT_MAX_ROWS} keys per file — split it.`);
  const headers = Object.keys(rows[0]);
  const find = (name: string) => headers.find((h) => h.trim().toLowerCase() === name);
  const pCol = find('product');
  const kCol = find('key') ?? find('code');
  if (!pCol || !kCol) throw new BadRequestException('The file needs two columns: Product and Key. Download the template.');

  const products: any[] = await deps.repos.productModel
    .find({ storeId, isDelete: false, type: 'digital', 'digital.keyStock.enabled': true })
    .select('_id name slug').lean();
  const byName = new Map<string, any>();
  for (const p of products) { byName.set(String(p.name).trim().toLowerCase(), p); if (p.slug) byName.set(String(p.slug).trim().toLowerCase(), p); }

  const groups = new Map<string, { name: string; keys: string[] }>();
  const unknown = new Map<string, number>();
  let blank = 0;
  rows.forEach((r) => {
    const pn = String(r[pCol] ?? '').trim();
    const key = String(r[kCol] ?? '').trim();
    if (!pn && !key) return;
    if (!key) { blank++; return; }
    const p = byName.get(pn.toLowerCase());
    if (!p) { unknown.set(pn || '(blank)', (unknown.get(pn || '(blank)') ?? 0) + 1); return; }
    const g: { name: string; keys: string[] } = groups.get(String(p._id)) ?? { name: p.name, keys: [] as string[] };
    g.keys.push(key);
    groups.set(String(p._id), g);
  });

  const perProduct: { product: string; keys: number; added: number; duplicates: number; invalid: number }[] = [];
  let added = 0, duplicates = 0, invalid = 0, served = 0;
  for (const [productId, g] of groups) {
    let a = 0, d = 0, inv = 0;
    if (opts.dryRun) {
      const seen = new Set<string>();
      for (const k of g.keys) { const n = k.replace(/[\s-]/g, ''); if (n.length < 4 || k.length > 200) inv++; else if (seen.has(n.toLowerCase())) d++; else { seen.add(n.toLowerCase()); a++; } }
    } else {
      for (let i = 0; i < g.keys.length; i += MAX_KEYS_PER_CALL) {
        const res = await deps.addStock(storeId, productId, g.keys.slice(i, i + MAX_KEYS_PER_CALL));
        a += res.added; d += res.duplicates; inv += res.invalid; served += res.servedWaitingOrders;
      }
    }
    perProduct.push({ product: g.name, keys: g.keys.length, added: a, duplicates: d, invalid: inv });
    added += a; duplicates += d; invalid += inv;
  }

  const unknownProducts = [...unknown.entries()].slice(0, 50).map(([product, count]) => ({ product, keys: count }));
  const keysWithUnknownProduct = [...unknown.values()].reduce((s, n) => s + n, 0);
  return {
    success: true,
    data: {
      dryRun: !!opts.dryRun,
      total: rows.length,
      added, duplicates, invalid: invalid + blank, servedWaitingOrders: served,
      perProduct, unknownProducts, keysWithUnknownProduct,
      notice: unknownProducts.length ? 'Some Product names were not found, or those products do not have Key Stock switched on. Their keys were NOT saved.' : undefined,
    },
  };
}
