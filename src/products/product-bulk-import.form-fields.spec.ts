/* eslint-disable prettier/prettier */
import { importProductsCsv } from './product-bulk-import';

/**
 * The bulk import must carry what the single-product form carries: several photos per variant (linked to the
 * product gallery), collections, subcategory, vendor, supplier and shipping profile — all matched by NAME
 * against the store's own lists (the same lists the form's dropdowns show).
 */

const chain = (rows: any) => {
  const c: any = {};
  c.select = () => c;
  c.lean = async () => rows;
  c.then = (res: any, rej: any) => Promise.resolve(rows).then(res, rej);
  return c;
};

function setup() {
  const products: any[] = [];
  const variants: any[] = [];
  const calls: any = { add: [] as any[], edit: [] as any[], addVariant: [] as any[], collections: [] as any[] };
  let seq = 0;
  const deps: any = {
    repos: {
      storeModel: { findOne: async (q: any) => (q._id === 'S1' && q.sellerId === 'SEL' ? { _id: 'S1', categoryId: null } : null) },
      categoryModel: {
        find: () => chain([
          { _id: 'C1', name: 'Clothing', parentId: null },
          { _id: 'C2', name: 'T-Shirts', parentId: 'C1' },
          { _id: 'C3', name: 'Shoes', parentId: null },
        ]),
      },
      productModel: {
        find: () => chain(products),
        findOne: (q: any) => chain(products.find((p) => String(p._id) === q._id) ?? null),
      },
      productVariantModel: {
        find: (q: any) => chain(typeof q?.productId === 'string' ? variants.filter((v) => v.productId === q.productId) : variants),
        findOne: (q: any) => chain(variants.find((v) => String(v._id) === q._id) ?? null),
      },
      collectionModel: {
        find: () => chain([
          { _id: 'COL1', title: 'Summer Sale', type: 'manual' },
          { _id: 'COL2', title: 'New Arrivals', type: 'manual' },
          { _id: 'COL3', title: 'Under 20', type: 'automatic' },
        ]),
        updateMany: async (filter: any, update: any) => { calls.collections.push({ filter, update }); return {}; },
      },
      supplierModel: { find: () => chain([{ _id: 'SUP1', name: 'Acme Wholesale' }]) },
      shippingProfileModel: { find: () => chain([{ _id: 'SP1', name: 'Heavy items' }]) },
    },
    addPhysicalProduct: async (_s: string, body: any) => {
      calls.add.push(body);
      seq++;
      const product = { _id: 'NP' + seq, type: 'physical', name: body.name, images: body.images, status: body.status };
      const variant = { _id: 'NV' + seq, productId: product._id, ...body.variants[0] };
      products.push(product);
      variants.push(variant);
      return { data: { product, defaultVariant: variant } };
    },
    addVariant: async (_s: string, productId: string, dto: any) => {
      calls.addVariant.push({ productId, dto });
      const variant = { _id: 'AV' + calls.addVariant.length, productId, ...dto };
      variants.push(variant);
      return { success: true, data: variant };
    },
    editProduct: async (_s: string, body: any) => {
      calls.edit.push(body);
      const p = products.find((x) => x._id === body.productId);
      if (p && body.images) p.images = body.images;
      return {};
    },
    updateVariant: async () => ({}),
  };
  return { deps, calls };
}

const H = 'Handle,Title,Variant Price,Variant SKU,Option1 Name,Option1 Value,Image Src,Variant Image,Product Category,Subcategory,Collections,Vendor,Supplier,Shipping Profile';
const run = (deps: any, rows: string[]) => importProductsCsv(deps, 'SEL', 'S1', [H, ...rows].join('\n'));

describe('product bulk import, form parity', () => {
  it('a variant keeps ALL its photos and they are added to the product gallery', async () => {
    const { deps, calls } = setup();
    const res = await run(deps, [
      'tee,Tee,10,TEE-R,Color,Red,https://a/shared.jpg,https://a/r1.jpg; https://a/r2.jpg,Clothing,,,,,',
      'tee,,10,TEE-B,Color,Blue,,https://a/b1.jpg; https://a/b2.jpg,,,,,,',
    ]);
    expect(res.data.failedCount).toBe(0);
    expect(calls.add[0].variants[0].images).toEqual(['https://a/r1.jpg', 'https://a/r2.jpg']);
    expect(calls.add[0].images).toEqual(['https://a/shared.jpg', 'https://a/r1.jpg', 'https://a/r2.jpg']);
    expect(calls.addVariant[0].dto.images).toEqual(['https://a/b1.jpg', 'https://a/b2.jpg']);
    // the 2nd variant's photos were appended to the gallery
    const last = calls.edit[calls.edit.length - 1];
    expect(last.images).toEqual(['https://a/shared.jpg', 'https://a/r1.jpg', 'https://a/r2.jpg', 'https://a/b1.jpg', 'https://a/b2.jpg']);
  });

  it('a Variant Image that is not an https link fails only that row', async () => {
    const { deps } = setup();
    const res = await run(deps, ['a,A,5,A1,,,,not-a-link,Clothing,,,,,', 'b,B,5,B1,,,,https://a/b.jpg,Clothing,,,,,']);
    expect(res.data.created).toBe(1);
    expect(res.data.failedCount).toBe(1);
    expect(res.data.failed[0].error).toContain('Variant Image');
  });

  it('puts the product in the chosen manual collections; an automatic or unknown collection fails that row', async () => {
    const { deps, calls } = setup();
    const res = await run(deps, [
      'a,A,5,A1,,,,,Clothing,,summer sale; New Arrivals,,,',
      'b,B,5,B1,,,,,Clothing,,Under 20,,,',
      'c,C,5,C1,,,,,Clothing,,Nope,,,',
    ]);
    expect(res.data.created).toBe(1);
    expect(res.data.failedCount).toBe(2);
    expect(calls.collections).toHaveLength(1);
    expect(calls.collections[0].filter._id.$in).toEqual(['COL1', 'COL2']);
    expect(calls.collections[0].update.$addToSet.productIds).toBe('NP1');
    const errors = res.data.failed.map((f: any) => f.error).join(' | ');
    expect(errors).toContain('is automatic');
    expect(errors).toContain('Collection "Nope" not found');
  });

  it('files the product like the form: category = parent, subcategory = child', async () => {
    const { deps, calls } = setup();
    const res = await run(deps, [
      'a,A,5,A1,,,,,Clothing,T-Shirts,,,,',
      'b,B,5,B1,,,,,T-Shirts,,,,,',
      'c,C,5,C1,,,,,Shoes,T-Shirts,,,,',
    ]);
    expect(res.data.created).toBe(2);
    expect(res.data.failedCount).toBe(1);
    expect(calls.add[0]).toMatchObject({ categoryId: 'C1', subCategoryId: 'C2' });
    expect(calls.add[1]).toMatchObject({ categoryId: 'C1', subCategoryId: 'C2' });
    expect(res.data.failed[0].error).toContain('not inside category');
  });

  it('matches vendor, supplier and shipping profile against the store lists', async () => {
    const { deps, calls } = setup();
    const res = await run(deps, [
      'a,A,5,A1,,,,,Clothing,,,Ecostar,acme wholesale,Heavy items',
      'b,B,5,B1,,,,,Clothing,,,,Ghost Co,',
      'c,C,5,C1,,,,,Clothing,,,,,Express',
    ]);
    expect(res.data.created).toBe(1);
    expect(res.data.failedCount).toBe(2);
    expect(calls.add[0]).toMatchObject({ vendor: 'Ecostar', supplierId: 'SUP1', shippingProfileId: 'SP1' });
    const errors = res.data.failed.map((f: any) => f.error).join(' | ');
    expect(errors).toContain('Supplier "Ghost Co" not found');
    expect(errors).toContain('Shipping profile "Express" not found');
  });
});
