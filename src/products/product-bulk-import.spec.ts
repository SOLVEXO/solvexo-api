/* eslint-disable prettier/prettier */
import { importProductsCsv, PRODUCT_IMPORT_COLUMNS } from './product-bulk-import';

const chain = (rows: any) => {
  const c: any = {};
  c.select = () => c;
  c.lean = async () => rows;
  c.then = (res: any, rej: any) => Promise.resolve(rows).then(res, rej);
  return c;
};

function setup(opts: { products?: any[]; variants?: any[]; categories?: any[]; storeCategoryId?: string | null } = {}) {
  const products = opts.products ?? [];
  const variants = opts.variants ?? [];
  const calls: any = { add: [] as any[], edit: [] as any[], updVariant: [] as any[], addVariant: [] as any[] };
  let seq = 0;
  const deps: any = {
    repos: {
      storeModel: { findOne: async (q: any) => (q._id === 'S1' && q.sellerId === 'SEL' ? { _id: 'S1', categoryId: opts.storeCategoryId ?? null } : null) },
      categoryModel: { find: () => chain(opts.categories ?? [{ _id: 'C1', name: 'Clothing' }]) },
      productModel: {
        find: () => chain(products),
        findOne: (q: any) => chain(products.find((p) => String(p._id) === q._id && q.storeId === 'S1') ?? null),
      },
      productVariantModel: {
        // A single-product query returns that product's variants; the store-wide one returns them all.
        find: (q: any) => chain(typeof q?.productId === 'string' ? variants.filter((v) => v.productId === q.productId) : variants),
        findOne: (q: any) => chain(variants.find((v) => String(v._id) === q._id) ?? null),
      },
    },
    addPhysicalProduct: async (s: string, body: any) => {
      calls.add.push(body);
      seq++;
      const product = { _id: 'NP' + seq, type: 'physical', name: body.name, description: body.description, status: body.status, tags: body.tags, images: body.images, categoryId: body.categoryId };
      const variant = { _id: 'NV' + seq, productId: product._id, ...body.variants[0] };
      products.push(product);
      variants.push(variant);
      return { data: { product, defaultVariant: variant } };
    },
    addVariant: async (s: string, productId: string, dto: any) => {
      calls.addVariant.push({ productId, dto });
      const variant = { _id: 'AV' + calls.addVariant.length, productId, ...dto };
      variants.push(variant);
      return { success: true, data: variant };
    },
    editProduct: async (s: string, body: any) => { calls.edit.push(body); return {}; },
    updateVariant: async (s: string, p: string, v: string, dto: any) => { calls.updVariant.push({ p, v, dto }); return {}; },
  };
  return { deps, calls };
}

const HEADER = 'Name,Price,Description,SKU,Compare-at Price,Stock,Weight,Tags,Status,Category';
const run = (deps: any, rows: string[], storeId = 'S1') =>
  importProductsCsv(deps, 'SEL', storeId, [HEADER, ...rows].join('\n'));

describe('product bulk import', () => {
  it('creates valid rows and reports invalid ones with the column in the message', async () => {
    const { deps, calls } = setup();
    const res = await run(deps, ['Tee,10,,TEE-1,,5,,a;b,active,clothing', 'Bad,abc,,,,,,,,', ',5,,,,,,,,', 'Mug,5,,,,,,,,Nope']);
    expect(res.data.created).toBe(1);
    expect(res.data.failedCount).toBe(3);
    expect(calls.add[0]).toMatchObject({ storeId: 'S1', name: 'Tee', categoryId: 'C1', status: 'active', tags: ['a', 'b'] });
    expect(calls.add[0].variants[0]).toMatchObject({ price: 10, sku: 'TEE-1', stock: 5 });
    const errors = res.data.failed.map((f: any) => f.error).join(' | ');
    expect(errors).toContain('Price');
    expect(errors).toContain('Title is required');
    expect(errors).toContain('Category "Nope" not found');
  });

  it('Image URL becomes the product photo and the variant photo; a bad link fails only that row', async () => {
    const { deps, calls } = setup();
    const res = await importProductsCsv(deps, 'SEL', 'S1', [
      'Name,Price,SKU,Category,Image URL',
      'Tee,10,TEE-1,clothing,https://cdn.example.com/tee.jpg',
      'Mug,5,MUG-1,clothing,not-a-link',
    ].join('\n'));
    expect(res.data.created).toBe(1);
    expect(res.data.failedCount).toBe(1);
    expect(calls.add[0].images).toEqual(['https://cdn.example.com/tee.jpg']);
    expect(calls.add[0].variants[0].images).toEqual(['https://cdn.example.com/tee.jpg']);
    expect(res.data.failed[0].error).toContain('Image Src');
  });

  it('More Video URLs (separated by |) become the extra gallery videos; a bad link fails only that row; more than 5 is refused', async () => {
    const { deps, calls } = setup();
    const res = await importProductsCsv(deps, 'SEL', 'S1', [
      'Name,Price,SKU,Category,Video URL,More Video URLs',
      'Tee,10,TEE-1,clothing,https://youtu.be/aaaaaaaaaaa,https://youtu.be/bbbbbbbbbbb | https://cdn.example.com/c.mp4',
      'Mug,5,MUG-1,clothing,,http://insecure.example.com/a.mp4',
      'Cap,5,CAP-1,clothing,,https://c.example.com/1.mp4 | https://c.example.com/2.mp4 | https://c.example.com/3.mp4 | https://c.example.com/4.mp4 | https://c.example.com/5.mp4 | https://c.example.com/6.mp4',
    ].join('\n'));
    expect(res.data.created).toBe(1);
    expect(res.data.failedCount).toBe(2);
    expect(calls.add[0].moreVideos).toEqual(['https://youtu.be/bbbbbbbbbbb', 'https://cdn.example.com/c.mp4']);
    expect(res.data.failed.map((f: any) => f.error).join(' | ')).toContain('More Video URLs');
  });

  it('Image URL on an existing SKU puts it first in the product photos and sets the variant photo', async () => {
    const { deps, calls } = setup({
      products: [{ _id: 'P1', type: 'physical', name: 'Tee', description: 'x', status: 'draft', tags: [], categoryId: 'C1', images: ['https://a/1.jpg'] }],
      variants: [{ _id: 'V1', productId: 'P1', sku: 'TEE-1', price: 10, compareAtPrice: null, images: [] }],
    });
    const res = await importProductsCsv(deps, 'SEL', 'S1', ['Name,Price,SKU,Image URL', 'Tee,10,TEE-1,https://a/2.jpg'].join('\n'));
    expect(res.data.updated).toBe(1);
    expect(calls.edit[0].images).toEqual(['https://a/2.jpg', 'https://a/1.jpg']);
    expect(calls.updVariant[0].dto.images).toEqual(['https://a/2.jpg']);
  });

  it('existing SKU (case-insensitive) updates non-blank cells only and never creates', async () => {
    const { deps, calls } = setup({
      products: [{ _id: 'P1', type: 'physical', name: 'Tee', description: 'old', status: 'draft', tags: [], categoryId: 'C1' }],
      variants: [{ _id: 'V1', productId: 'P1', sku: 'TEE-1', price: 10, compareAtPrice: null }],
    });
    const res = await run(deps, ['Tee,12,,tee-1,,999,,,active,']);
    expect(res.data).toMatchObject({ created: 0, updated: 1, failedCount: 0 });
    expect(calls.add.length).toBe(0);
    expect(calls.edit[0]).toEqual({ productId: 'P1', status: 'active' });
    expect(calls.updVariant[0]).toMatchObject({ p: 'P1', v: 'V1', dto: { price: 12 } });
  });

  it('existing SKU with nothing different is skipped', async () => {
    const { deps, calls } = setup({
      products: [{ _id: 'P1', type: 'physical', name: 'Tee', description: 'd', status: 'draft', tags: [], categoryId: 'C1' }],
      variants: [{ _id: 'V1', productId: 'P1', sku: 'TEE-1', price: 10, compareAtPrice: null }],
    });
    const res = await run(deps, ['Tee,10,,TEE-1,,,,,,']);
    expect(res.data).toMatchObject({ created: 0, updated: 0, skipped: 1 });
    expect(calls.edit.length + calls.updVariant.length).toBe(0);
  });

  it('a repeated SKU or repeated Name with blank SKU inside the file fails the later row', async () => {
    const { deps, calls } = setup();
    const res = await run(deps, ['A,1,,X-1,,,,,,', 'B,2,,x-1,,,,,,', 'Same,1,,,,,,,,', 'same,2,,,,,,,,']);
    expect(res.data.created).toBe(2);
    expect(res.data.failedCount).toBe(2);
    expect(res.data.failed[0].error).toContain('Duplicate of row 2');
    expect(calls.add.length).toBe(2);
  });

  it('a SKU belonging to ANOTHER store is not visible (store scoping) so the row creates a new product', async () => {
    // product list is store-scoped by the query; other-store variants never appear here
    const { deps, calls } = setup({ products: [], variants: [] });
    const res = await run(deps, ['Tee,10,,OTHER-STORE-SKU,,,,,,']);
    expect(res.data.created).toBe(1);
    expect(calls.updVariant.length).toBe(0);
  });

  it('rejects a store the seller does not own', async () => {
    const { deps } = setup();
    await expect(run(deps, ['Tee,10,,,,,,,,'], 'OTHER')).rejects.toThrow();
  });

  it('requires the Title and Variant Price columns (or the older Name and Price) in the header', async () => {
    const { deps } = setup();
    await expect(importProductsCsv(deps, 'SEL', 'S1', 'SKU,Stock\nA,1')).rejects.toThrow(/missing required column/);
    await expect(importProductsCsv(deps, 'SEL', 'S1', 'Handle,Variant SKU\ntee,A')).rejects.toThrow(/missing required column/);
    expect(PRODUCT_IMPORT_COLUMNS.filter((c) => c.required).map((c) => c.key)).toEqual(['Title', 'Variant Price']);
  });

  it('surfaces plan-limit errors thrown by addPhysicalProduct per row', async () => {
    const { deps } = setup();
    deps.addPhysicalProduct = async () => { throw new Error('Product limit reached (1) for your current plan'); };
    const res = await run(deps, ['A,1,,,,,,,,']);
    expect(res.data.failedCount).toBe(1);
    expect(res.data.failed[0].error).toContain('Product limit reached');
  });

});

describe('product bulk import, Shopify format (Handle + options)', () => {
  const SHOPIFY = 'Handle,Title,Option1 Name,Option1 Value,Option2 Name,Option2 Value,Variant SKU,Variant Price,Variant Inventory Qty,Status,Published,Image Src';
  const runS = (deps: any, rows: string[]) => importProductsCsv(deps, 'SEL', 'S1', [SHOPIFY, ...rows].join('\n'));

  it('makes one product per handle: the first row creates it, later rows add their variants', async () => {
    const { deps, calls } = setup();
    const res = await runS(deps, [
      'tee,Classic Tee,Size,S,Color,Red,TEE-S-R,24.99,10,active,,https://cdn.x/tee.jpg',
      'tee,,Size,M,Color,Red,TEE-M-R,24.99,5,,,',
      'tee,,Size,L,Color,Red,,26,0,,,',
      'mug,Mug,,,,,MUG-1,5,,,TRUE,',
    ]);
    expect(res.data).toMatchObject({ created: 4, failedCount: 0 });
    expect(calls.add).toHaveLength(2);
    expect(calls.add[0]).toMatchObject({ name: 'Classic Tee', status: 'active', images: ['https://cdn.x/tee.jpg'] });
    expect(calls.add[0].variants[0]).toMatchObject({ sku: 'TEE-S-R', price: 24.99, stock: 10, options: [{ name: 'Size', value: 'S' }, { name: 'Color', value: 'Red' }], images: ['https://cdn.x/tee.jpg'] });
    expect(calls.addVariant.map((a: any) => a.productId)).toEqual(['NP1', 'NP1']);
    expect(calls.addVariant[0].dto).toMatchObject({ sku: 'TEE-M-R', stock: 5, options: [{ name: 'Size', value: 'M' }, { name: 'Color', value: 'Red' }] });
    expect(calls.addVariant[1].dto.sku).toBeUndefined();
    expect(calls.add[1]).toMatchObject({ name: 'Mug', status: 'active' });
  });

  it('fails only the bad row; the rest of the handle still imports', async () => {
    const { deps, calls } = setup();
    const res = await runS(deps, [
      'tee,Classic Tee,Size,S,,,,10,,,,',
      'tee,,Size,M,,,,abc,,,,',
      'tee,,Size,L,,,,12,,,,',
      'tee,,Size,,,,,12,,,,',
    ]);
    expect(res.data).toMatchObject({ created: 2, failedCount: 2 });
    expect(res.data.failed.map((f: any) => f.row)).toEqual([3, 5]);
    expect(res.data.failed[0].error).toContain('Variant Price');
    expect(res.data.failed[1].error).toContain('Option 1 needs both');
    expect(calls.addVariant).toHaveLength(1);
  });

  it('a repeated option combination of a handle fails the later row', async () => {
    const { deps } = setup();
    const res = await runS(deps, ['tee,Tee,Size,S,,,,10,,,,', 'tee,,size,s,,,,11,,,,']);
    expect(res.data.created).toBe(1);
    expect(res.data.failed[0].error).toContain('Duplicate of row 2');
  });

  it('a handle that matches an existing product updates its variants by options and adds new ones', async () => {
    const { deps, calls } = setup({
      products: [{ _id: 'P1', type: 'physical', slug: 'tee', name: 'Tee', description: 'd', status: 'active', tags: [], categoryId: 'C1', images: [] }],
      variants: [{ _id: 'V1', productId: 'P1', sku: 'TEE-S', price: 10, compareAtPrice: null, options: [{ name: 'Size', value: 'S' }], images: [] }],
    });
    const res = await runS(deps, ['tee,,Size,S,,,,12,,,,', 'tee,,Size,M,,,,12,3,,,']);
    expect(res.data).toMatchObject({ updated: 1, created: 1, failedCount: 0 });
    expect(calls.add).toHaveLength(0);
    expect(calls.updVariant[0]).toMatchObject({ p: 'P1', v: 'V1', dto: { price: 12 } });
    expect(calls.addVariant[0]).toMatchObject({ productId: 'P1', dto: { price: 12, stock: 3, options: [{ name: 'Size', value: 'M' }] } });
  });

  it('refuses a SKU that belongs to a different product than its handle', async () => {
    const { deps } = setup({
      products: [
        { _id: 'P1', type: 'physical', slug: 'tee', name: 'Tee', status: 'active', tags: [] },
        { _id: 'P2', type: 'physical', slug: 'mug', name: 'Mug', status: 'active', tags: [] },
      ],
      variants: [{ _id: 'V2', productId: 'P2', sku: 'MUG-1', price: 5, options: [] }],
    });
    const res = await runS(deps, ['tee,,,,,,MUG-1,6,,,,']);
    expect(res.data.failed[0].error).toContain('belongs to a different product');
  });

  it('reads Published when Status is blank, and stores Archived as inactive', async () => {
    const { deps, calls } = setup();
    await runS(deps, ['a,A,,,,,,1,,,FALSE,', 'b,B,,,,,,1,,archived,,']);
    expect(calls.add.map((b: any) => b.status)).toEqual(['draft', 'inactive']);
  });
});

describe('product bulk import, dry-run preview', () => {
  const SHOPIFY = 'Handle,Title,Option1 Name,Option1 Value,Variant SKU,Variant Price,Variant Inventory Qty,Status,Image Src';
  const runD = (deps: any, rows: string[]) => importProductsCsv(deps, 'SEL', 'S1', [SHOPIFY, ...rows].join('\n'), { dryRun: true });

  it('counts created/updated/failed but writes nothing', async () => {
    const { deps, calls } = setup();
    const res = await runD(deps, [
      'tee,Classic Tee,Size,S,TEE-S,24.99,10,active,https://cdn.x/tee.jpg',
      'tee,,Size,M,TEE-M,24.99,5,,',
      'mug,Mug,,,MUG-1,5,,,',
      'bad,Bad,,,BAD-1,abc,,,',
    ]);
    expect(res.data).toMatchObject({ created: 3, failedCount: 1 });
    expect(calls.add.length).toBe(0);
    expect(calls.addVariant.length).toBe(0);
    expect(calls.edit.length).toBe(0);
    expect(calls.updVariant.length).toBe(0);
  });

  it('a handle with several variants is counted as one product with its variants, without a DB write', async () => {
    const { deps, calls } = setup();
    const res = await runD(deps, [
      'tee,Tee,Size,S,,10,10,,',
      'tee,,Size,M,,11,11,,',
      'tee,,Size,L,,12,12,,',
    ]);
    // 1 product + 2 extra variants = 3 "created" rows, but no add/addVariant calls.
    expect(res.data.created).toBe(3);
    expect(calls.add.length + calls.addVariant.length).toBe(0);
  });
});
