/* eslint-disable prettier/prettier */
import { importProductsCsv } from './product-bulk-import';
import { splitWeight } from './product-bulk-export';
import { ShippingRatesService } from '../shipping-rates/shipping-rates.service';

const chain = (rows: any) => {
  const c: any = {};
  c.select = () => c;
  c.lean = async () => rows;
  c.then = (res: any, rej: any) => Promise.resolve(rows).then(res, rej);
  return c;
};

function setup(variants: any[] = [], products: any[] = []) {
  const calls: any = { add: [] as any[], upd: [] as any[] };
  const deps: any = {
    repos: {
      storeModel: { findOne: async () => ({ _id: 'S1', categoryId: null }) },
      categoryModel: { find: () => chain([{ _id: 'C1', name: 'Clothing', parentId: null }]) },
      productModel: { find: () => chain(products), findOne: (q: any) => chain(products.find((p) => p._id === q._id) ?? null) },
      productVariantModel: {
        find: (q: any) => chain(typeof q?.productId === 'string' ? variants.filter((v) => v.productId === q.productId) : variants),
        findOne: (q: any) => chain(variants.find((v) => v._id === q._id) ?? null),
      },
    },
    addPhysicalProduct: async (_s: string, body: any) => { calls.add.push(body); return { data: { product: { _id: 'NP1' }, defaultVariant: { _id: 'NV1' } } }; },
    addVariant: async () => ({}),
    editProduct: async () => ({}),
    updateVariant: async (_s: string, _p: string, id: string, dto: any) => { calls.upd.push({ id, dto }); return {}; },
  };
  return { deps, calls };
}
const H = 'Handle,Title,Variant Price,Variant SKU,Variant Weight,Variant Weight Unit,Product Category';
const run = (deps: any, rows: string[]) => importProductsCsv(deps, 'SEL', 'S1', [H, ...rows].join('\n'));

describe('weight unit column', () => {
  it('joins a plain number with its unit, accepts a unit written in the weight, refuses the unclear cases', async () => {
    const { deps, calls } = setup();
    const res: any = await run(deps, [
      'a,A,5,A1,500,g,Clothing',
      'b,B,5,B1,0.5 kg,,Clothing',
      'c,C,5,C1,2,,Clothing',
      'd,D,5,D1,heavy,,Clothing',
      'e,E,5,E1,1 kg,lb,Clothing',
      'f,F,5,F1,,kg,Clothing',
    ]);
    expect(res.data.created).toBe(3);
    expect(res.data.failedCount).toBe(3);
    expect(calls.add.map((b: any) => b.variants[0].shippingWeight)).toEqual(['500 g', '0.5 kg', '2']);
    const errors = res.data.failed.map((f: any) => f.error).join(' | ');
    expect(errors).toContain('Variant Weight must look like');
    expect(errors).toContain('one place');
    expect(errors).toContain('needs a Variant Weight');
  });

  it('the same weight written another way is not a change', async () => {
    const { deps, calls } = setup(
      [{ _id: 'V1', productId: 'P1', sku: 'A1', price: 5, shippingWeight: '0.5kg', options: [] }],
      [{ _id: 'P1', type: 'physical', slug: 'a', name: 'A', status: 'draft', images: [] }],
    );
    const res: any = await run(deps, ['a,,,A1,0.5,kg,']);
    expect(res.data.skipped).toBe(1);
    expect(calls.upd).toEqual([]);
  });
});

describe('export weight split', () => {
  it('splits number and unit, keeps anything else as typed', () => {
    expect(splitWeight('0.5 kg')).toEqual({ weight: '0.5', unit: 'kg' });
    expect(splitWeight('500g')).toEqual({ weight: '500', unit: 'g' });
    expect(splitWeight('2 pounds')).toEqual({ weight: '2', unit: 'lb' });
    expect(splitWeight('0.5')).toEqual({ weight: '0.5', unit: '' });
    expect(splitWeight('about 2 kg')).toEqual({ weight: 'about 2 kg', unit: '' });
    expect(splitWeight(null)).toEqual({ weight: '', unit: '' });
  });
});

describe('checkout weight understands grams and ounces', () => {
  const svc: any = Object.create(ShippingRatesService.prototype);
  const kg = (w: string) => svc.computeTotalWeightKg([{ shippingWeight: w, quantity: 1 }]);
  it('converts instead of falling back to 0.5 kg', () => {
    expect(Math.abs(kg('500 g') - 0.5) < 1e-5).toBe(true);
    expect(Math.abs(kg('250g') - 0.25) < 1e-5).toBe(true);
    expect(Math.abs(kg('16 oz') - 0.453592) < 1e-4).toBe(true);
    expect(Math.abs(kg('2 kg') - 2) < 1e-5).toBe(true);
    expect(Math.abs(kg('1 lb') - 0.453592) < 1e-5).toBe(true);
    expect(Math.abs(kg('nonsense') - 0.5) < 1e-5).toBe(true);
  });
});
