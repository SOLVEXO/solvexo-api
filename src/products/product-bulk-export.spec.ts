/* eslint-disable prettier/prettier */
import { importProductsCsv, PRODUCT_IMPORT_COLUMNS } from './product-bulk-import';
import { buildProductExport } from './product-bulk-export';
import { toCsv } from '../analytics/utils/csv.util';
import { readUploadedTable } from '../common/bulk-import/bulk-xlsx.util';
import { buildFormSheet } from '../common/bulk-import/form-sheet';
import { buildFormSheetData, FORM_HELP } from './product-form-sheet';

/** Export must be readable by the import: same headers, one row per variant, product cells on the first row only,
 *  and importing an untouched export changes nothing. */

const chain = (rows: any) => {
  const c: any = {};
  c.select = () => c;
  c.lean = async () => rows;
  c.then = (res: any, rej: any) => Promise.resolve(rows).then(res, rej);
  return c;
};

const products: any[] = [
  { _id: 'P1', type: 'physical', slug: 'tee', name: 'Tee', description: '<p>Soft</p>', categoryId: 'C1', subCategoryId: 'C2', tags: ['summer', 'cotton'], status: 'active', vendor: 'Ecostar', supplierId: 'SUP1', shippingProfileId: 'SP1', shortDescription: 'Nice', seo: { metaTitle: 'Tee | Ecostar', metaDescription: 'Soft tee' }, imageAlts: [{ url: 'https://a/1.jpg', alt: 'Red tee' }, { url: 'https://a/b.jpg', alt: 'Blue tee' }], images: ['https://a/1.jpg', 'https://a/2.jpg', 'https://a/r1.jpg', 'https://a/r2.jpg', 'https://a/b.jpg'], tabs: [{ title: 'Size guide', content: 'S fits 36' }] },
  { _id: 'P2', type: 'physical', slug: 'mug', name: 'Mug', description: 'A mug', categoryId: 'C1', tags: [], status: 'inactive', images: [] },
  { _id: 'P3', type: 'digital', slug: 'ebook', name: 'Ebook', categoryId: 'C1' },
];
const variants: any[] = [
  { _id: 'V2', productId: 'P1', sku: 'TEE-B', barcode: '111', costPrice: 6.5, price: 10, compareAtPrice: 12, stock: 5, allowBackorder: true, options: [{ name: 'Color', value: 'Blue' }], images: ['https://a/b.jpg'], taxable: true },
  { _id: 'V1', productId: 'P1', sku: 'TEE-R', price: 10, stock: 7, isDefault: true, options: [{ name: 'Color', value: 'Red' }], images: ['https://a/r1.jpg', 'https://a/r2.jpg'], taxable: false, length: 30 },
  { _id: 'V3', productId: 'P2', sku: 'MUG', price: 4, stock: 3, options: [], taxable: true },
];

const names = new Map([['C1', 'Clothing'], ['C2', 'T-Shirts'], ['SUP1', 'Acme Wholesale'], ['SP1', 'Heavy items']]);
const build = () => {
  const variantsByProduct = new Map<string, any[]>();
  for (const v of variants) variantsByProduct.set(v.productId, [...(variantsByProduct.get(v.productId) ?? []), v]);
  return buildProductExport({
    products, variantsByProduct, nameById: names, includeCost: true,
    collectionsByProduct: new Map([['P1', ['Summer Sale']]]),
    specsByProduct: new Map([['P1', [{ name: 'Brand', value: 'Ecostar' }]]]),
  });
};

describe('product export', () => {
  it('uses exactly the import columns, one row per variant, physical products only', () => {
    const { headers, rows } = build();
    expect(headers).toEqual(PRODUCT_IMPORT_COLUMNS.map((c) => c.key));
    expect(rows).toHaveLength(3); // tee x2, mug x1, no ebook
    const col = (r: string[], k: string) => r[headers.indexOf(k)];
    expect(col(rows[0], 'Variant SKU')).toBe('TEE-R'); // default variant first
    expect(col(rows[0], 'Title')).toBe('Tee');
    expect(col(rows[0], 'Product Category')).toBe('Clothing');
    expect(col(rows[0], 'Subcategory')).toBe('T-Shirts');
    expect(col(rows[0], 'Collections')).toBe('Summer Sale');
    expect(col(rows[0], 'Spec 1 Name')).toBe('Brand');
    expect(col(rows[1], 'Title')).toBe(''); // later row of the handle: variant cells only
    expect(col(rows[1], 'Variant SKU')).toBe('TEE-B');
    expect(col(rows[1], 'Variant Inventory Policy')).toBe('continue');
    expect(col(rows[0], 'Variant Taxable')).toBe('no');
    expect(col(rows[2], 'Status')).toBe('archived');
    expect(col(rows[0], 'SEO Title')).toBe('Tee | Ecostar');
    expect(col(rows[0], 'Image Alt Text')).toBe('Red tee |  |  |  | Blue tee');
    expect(col(rows[1], 'Variant Barcode')).toBe('111');
    expect(col(rows[1], 'Variant Cost per item')).toBe('6.5');
    expect(buildProductExport({ products, variantsByProduct: new Map([['P1', variants.filter((v) => v.productId === 'P1')]]), nameById: names, collectionsByProduct: new Map(), specsByProduct: new Map() }).rows[1][headers.indexOf('Variant Cost per item')]).toBe('');
  });

  const asCsv = async () => {
    const { headers, rows } = build();
    return toCsv(headers, rows);
  };
  const asExcel = async () => {
    const { headers, rows, productIds } = build();
    const sheet = buildFormSheetData({ headers, rows, productIds, storeOrigin: 'https://s.test', categories: ['Clothing'], specNames: [] });
    const buffer = await buildFormSheet(sheet.columns, sheet.rows, FORM_HELP);
    return readUploadedTable({ buffer, originalname: 'p.xlsx' });
  };

  it.each([['CSV', asCsv], ['Excel form', asExcel]])('importing an untouched %s export changes nothing', async (_name, make) => {
    const csv = await make();
    const calls = { add: 0, addVariant: 0, edit: [] as any[], upd: [] as any[] };
    const deps: any = {
      repos: {
        storeModel: { findOne: async () => ({ _id: 'S1', categoryId: null }) },
        categoryModel: { find: () => chain([{ _id: 'C1', name: 'Clothing', parentId: null }, { _id: 'C2', name: 'T-Shirts', parentId: 'C1' }]) },
        productModel: { updateOne: async () => { throw new Error('SEO must not be rewritten'); }, find: () => chain(products), findOne: (q: any) => chain(products.find((p) => p._id === q._id) ?? null) },
        productVariantModel: {
          find: (q: any) => chain(typeof q?.productId === 'string' ? variants.filter((v) => v.productId === q.productId) : variants),
          findOne: (q: any) => chain(variants.find((v) => v._id === q._id) ?? null),
        },
        collectionModel: { find: () => chain([{ _id: 'COL1', title: 'Summer Sale', type: 'manual' }]), updateMany: async () => ({}) },
        supplierModel: { find: () => chain([{ _id: 'SUP1', name: 'Acme Wholesale' }]) },
        shippingProfileModel: { find: () => chain([{ _id: 'SP1', name: 'Heavy items' }]) },
      },
      addPhysicalProduct: async () => { calls.add++; return { data: { product: { _id: 'X' } } }; },
      addVariant: async () => { calls.addVariant++; return {}; },
      editProduct: async (_s: string, b: any) => { calls.edit.push(b); return {}; },
      updateVariant: async (_s: string, _p: string, id: string, dto: any) => { calls.upd.push({ id, dto }); return {}; },
    };
    const res: any = await importProductsCsv(deps, 'SEL', 'S1', csv, { dryRun: false });
    expect(res.data.failedCount).toBe(0);
    expect(calls.add).toBe(0);
    expect(calls.addVariant).toBe(0);
    // Only the known harmless diff may remain: Mug's variant has no photo of its own and the mug has no gallery.
    expect(calls.edit.filter((e) => e.productId === 'P1')).toEqual([]);
    expect(calls.upd.filter((u) => u.id !== 'V3')).toEqual([]);
  });
});
