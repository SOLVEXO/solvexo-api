/* eslint-disable prettier/prettier */
import { importProductsCsv } from './product-bulk-import';

/** Barcode, cost per item, SEO title/description and image alt text columns. */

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
  const calls: any = { add: [] as any[], edit: [] as any[], addVariant: [] as any[], upd: [] as any[], seo: [] as any[], seoCache: [] as string[] };
  let seq = 0;
  const deps: any = {
    repos: {
      storeModel: { findOne: async () => ({ _id: 'S1', categoryId: null }) },
      categoryModel: { find: () => chain([{ _id: 'C1', name: 'Clothing', parentId: null }]) },
      productModel: {
        find: () => chain(products),
        findOne: (q: any) => chain(products.find((p) => String(p._id) === q._id) ?? null),
        updateOne: async (filter: any, update: any) => { calls.seo.push({ filter, update }); return {}; },
      },
      productVariantModel: {
        find: (q: any) => chain(typeof q?.productId === 'string' ? variants.filter((v) => v.productId === q.productId) : variants),
        findOne: (q: any) => chain(variants.find((v) => String(v._id) === q._id) ?? null),
      },
    },
    afterSeoWrite: (id: string) => calls.seoCache.push(id),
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
    editProduct: async (_s: string, body: any) => { calls.edit.push(body); return {}; },
    updateVariant: async (_s: string, productId: string, id: string, dto: any) => { calls.upd.push({ productId, id, dto }); return {}; },
  };
  return { deps, calls, products, variants };
}

const H = 'Handle,Title,Variant Price,Variant SKU,Variant Barcode,Variant Cost per item,SEO Title,SEO Description,Image Src,Image Alt Text,Product Category';
const run = (deps: any, rows: string[], opts: any = {}) => importProductsCsv(deps, 'SEL', 'S1', [H, ...rows].join('\n'), opts);

describe('product bulk import, barcode / cost / SEO / alt text', () => {
  it('a new product gets barcode, cost, SEO text and image descriptions', async () => {
    const { deps, calls } = setup();
    const res: any = await run(deps, ['tee,Tee,10,TEE-1,9780201379624,6.5,Tee | Ecostar,Soft tee for summer,https://a/1.jpg; https://a/2.jpg,Red tee | Back view,Clothing']);
    expect(res.data.failedCount).toBe(0);
    expect(calls.add[0].variants[0].barcode).toBe('9780201379624');
    expect(calls.add[0].imageAlts).toEqual([{ url: 'https://a/1.jpg', alt: 'Red tee' }, { url: 'https://a/2.jpg', alt: 'Back view' }]);
    expect(calls.upd[0]).toMatchObject({ productId: 'NP1', id: 'NV1', dto: { costPrice: 6.5 } });
    expect(calls.seo[0].update.$set['seo.metaTitle']).toBe('Tee | Ecostar');
    expect(calls.seo[0].update.$set['seo.metaDescription']).toBe('Soft tee for summer');
    expect(calls.seoCache).toEqual(['NP1']);
  });

  it('cost needs permission: without it that row fails and nothing is saved', async () => {
    const { deps, calls } = setup();
    const res: any = await run(deps, ['tee,Tee,10,TEE-1,,6.5,,,,,Clothing'], { canEditCost: false });
    expect(res.data.failedCount).toBe(1);
    expect(res.data.failed[0].error).toContain('cost');
    expect(calls.add).toHaveLength(0);
  });

  it('an Excel-mangled barcode (9.79E+12) is refused with a clear message', async () => {
    const { deps } = setup();
    const res: any = await run(deps, ['tee,Tee,10,TEE-1,9.79E+12,,,,,,Clothing']);
    expect(res.data.failedCount).toBe(1);
    expect(res.data.failed[0].error).toContain('scientific notation');
  });

  it('too long SEO text and too many alt texts fail only that row', async () => {
    const { deps } = setup();
    const res: any = await run(deps, [
      `a,A,5,A1,,,${'x'.repeat(71)},,,,Clothing`,
      'b,B,5,B1,,,,,https://a/1.jpg,one | two,Clothing',
      'c,C,5,C1,,,,,https://a/1.jpg,one,Clothing',
    ]);
    expect(res.data.created).toBe(1);
    expect(res.data.failedCount).toBe(2);
    const errors = res.data.failed.map((f: any) => f.error).join(' | ');
    expect(errors).toContain('SEO Title');
    expect(errors).toContain('Image Alt Text');
  });

  it('an existing SKU: changed barcode, cost and SEO are applied; identical values are skipped', async () => {
    const { deps, calls, products, variants } = setup();
    products.push({ _id: 'P1', type: 'physical', slug: 'tee', name: 'Tee', description: 'd', status: 'draft', images: ['https://a/1.jpg'], imageAlts: [], seo: { metaTitle: 'Old' } });
    variants.push({ _id: 'V1', productId: 'P1', sku: 'TEE-1', price: 10, barcode: '111', costPrice: 5, images: ['https://a/1.jpg'], options: [] });
    const res: any = await run(deps, ['tee,,,TEE-1,222,6,New title,,,,']);
    expect(res.data.updated).toBe(1);
    expect(calls.upd[0].dto).toMatchObject({ barcode: '222', costPrice: 6 });
    expect(calls.seo[0].update.$set['seo.metaTitle']).toBe('New title');

    const again = setup();
    again.products.push({ _id: 'P1', type: 'physical', slug: 'tee', name: 'Tee', description: 'd', status: 'draft', images: ['https://a/1.jpg'], imageAlts: [{ url: 'https://a/1.jpg', alt: 'Tee photo' }], seo: { metaTitle: 'Same' } });
    again.variants.push({ _id: 'V1', productId: 'P1', sku: 'TEE-1', price: 10, barcode: '111', costPrice: 5, images: ['https://a/1.jpg'], options: [] });
    const res2: any = await run(again.deps, ['tee,,,TEE-1,111,5,Same,,https://a/1.jpg,Tee photo,']);
    expect(res2.data.skipped).toBe(1);
    expect(again.calls.seo).toHaveLength(0);
    expect(again.calls.upd).toHaveLength(0);
  });
});
