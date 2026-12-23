/* eslint-disable prettier/prettier */
import 'reflect-metadata';
import { PosService } from './pos.service';
import { PosStoreSettingsService } from './pos-store-settings.service';
import { MongoHarness, seedStore, startMongoHarness } from './testing/mongo-harness';

/** L7 — fractional quantity only for a variant sold by weight; scale rules validated; collisions reported. */
jest.setTimeout(300_000);
let h: MongoHarness; let svc: PosService; let r: any;
beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret';
  h = await startMongoHarness(); r = h.repos;
  svc = new PosService({ repositories: r } as any, { log: jest.fn().mockResolvedValue(undefined) } as any, {} as any, { recordSale: jest.fn(), recordRefund: jest.fn() } as any);
});
afterAll(async () => { await h?.stop(); });

async function setup() {
  await h.reset();
  const s = await seedStore(h, { stock: 50, price: 100 });
  const sess: any = await svc.openSession(s.sellerId, { storeId: s.storeId, registerId: s.registerId, employeeId: s.cashierId, openingCash: 0 } as any);
  const base = { storeId: s.storeId, sessionId: String(sess.data._id), registerId: s.registerId, employeeId: s.cashierId, paymentMethod: 'cash' };
  return { s, base };
}

it('an ordinary item refuses a fractional quantity', async () => {
  const { s, base } = await setup();
  await expect(svc.createSale(s.sellerId, { ...base, items: [{ productId: s.productId, variantId: s.variantId, qty: 0.35 }], amountTendered: 100, idempotencyKey: 'w1' } as any, undefined)).rejects.toMatchObject({ response: { code: 'FRACTIONAL_QTY_NOT_ALLOWED' } });
});

it('a variant sold by weight takes 0.350 kg: priced by weight, stock reduced by that amount', async () => {
  const { s, base } = await setup();
  await r.productVariantModel.updateOne({ _id: s.variantId }, { $set: { soldByWeight: true } });
  const res: any = await svc.createSale(s.sellerId, { ...base, items: [{ productId: s.productId, variantId: s.variantId, qty: 0.35 }], amountTendered: 35, idempotencyKey: 'w2' } as any, undefined);
  const sale: any = await r.saleModel.findById(res.data._id).lean();
  expect(sale.total).toBe(35); // 100 per kg × 0.35
  expect(sale.items[0].qty).toBe(0.35);
  const v: any = await r.productVariantModel.findById(s.variantId).lean();
  expect(v.stock).toBeCloseTo(49.65, 5);
});

it('more than three decimals is refused even for a weighed item', async () => {
  const { s, base } = await setup();
  await r.productVariantModel.updateOne({ _id: s.variantId }, { $set: { soldByWeight: true } });
  await expect(svc.createSale(s.sellerId, { ...base, items: [{ productId: s.productId, variantId: s.variantId, qty: 0.3501 }], amountTendered: 40, idempotencyKey: 'w3' } as any, undefined)).rejects.toMatchObject({ response: { code: 'FRACTIONAL_QTY_NOT_ALLOWED' } });
});

describe('scale rules', () => {
  const settings = () => new PosStoreSettingsService({ repositories: r } as any, { verifyStoreOwnership: jest.fn().mockResolvedValue(true) } as any, { authorize: jest.fn().mockResolvedValue({ employeeId: null }) } as any);
  it('defaults, validation, saving, and the collision report', async () => {
    const { s } = await setup();
    const svc2: any = settings();
    const req: any = { user: { userId: s.sellerId } };
    let out: any = await svc2.getScale(req, s.storeId);
    expect(out.data.isDefault).toBe(true);
    expect(out.data.rules.map((x: any) => x.prefix)).toEqual(['21', '22']);
    await expect(svc2.putScale(req, s.storeId, { rules: [{ prefix: '2', mode: 'weight' }] }, {})).rejects.toBeDefined();
    await expect(svc2.putScale(req, s.storeId, { rules: [{ prefix: '22', mode: 'weight', itemDigits: 6, valueDigits: 6 }] }, {})).rejects.toBeDefined(); // digits do not add up
    out = await svc2.putScale(req, s.storeId, { rules: [{ prefix: '23', mode: 'weight', weightUnitGrams: 10 }] }, {});
    expect(out.data.isDefault).toBe(false);
    expect(out.data.rules[0]).toMatchObject({ prefix: '23', weightUnitGrams: 10 });
    await r.productVariantModel.updateOne({ _id: s.variantId }, { $set: { barcode: '2301234500000' } });
    out = await svc2.getScale(req, s.storeId);
    expect(out.data.collisions.map((c: any) => c.barcode)).toEqual(['2301234500000']);
  });
});
