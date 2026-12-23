/* eslint-disable prettier/prettier */
import 'reflect-metadata';
import * as schema from '@/database/schema';
import { PosService } from './pos.service';
import { MongoHarness, seedStore, startMongoHarness } from './testing/mongo-harness';

/** L5 — a sale that carries automatic promotions: no manager needed when the discount is exactly their sum, the server re-checks, a live sale with a promotion the server does not know is refused, an offline / local-first one is kept and the difference recorded. */
jest.setTimeout(300_000);
let h: MongoHarness; let svc: PosService; let r: any;
beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret';
  h = await startMongoHarness();
  h.repos.automaticDiscountModel = h.conn.model(schema.AutomaticDiscount.name, schema.AutomaticDiscountSchema);
  r = h.repos;
  await r.automaticDiscountModel.init();
  svc = new PosService({ repositories: r } as any, { log: jest.fn().mockResolvedValue(undefined) } as any, {} as any, { recordSale: jest.fn(), recordRefund: jest.fn() } as any);
});
afterAll(async () => { await h?.stop(); });

async function setup() {
  await h.reset();
  const s = await seedStore(h, { stock: 50, price: 100 });
  const sess: any = await svc.openSession(s.sellerId, { storeId: s.storeId, registerId: s.registerId, employeeId: s.cashierId, openingCash: 0 } as any);
  const sessionId = String(sess.data._id);
  const base = { storeId: s.storeId, sessionId, registerId: s.registerId, employeeId: s.cashierId, paymentMethod: 'cash' };
  return { s, base };
}
const promo = (storeId: string, over: any = {}) => r.automaticDiscountModel.create({ storeId, name: '10% off', discountType: 'percentage', discountValue: 10, target: 'store', isActive: true, ...over });

it('cashier sale with a verified promotion: no manager token, discount = the promotion, lines stored', async () => {
  const { s, base } = await setup();
  const p: any = await promo(s.storeId);
  // 2 × 100 = 200, 10% = 20
  const res: any = await svc.createSale(s.sellerId, { ...base, items: [{ productId: s.productId, variantId: s.variantId, qty: 2 }], discountType: 'amount', discountValue: 20, promotions: [{ promotionId: String(p._id), name: '10% off', amountMinor: 2000 }], amountTendered: 180, idempotencyKey: 'pr1' } as any, undefined);
  const sale: any = await r.saleModel.findById(res.data._id).lean();
  expect(sale.total).toBe(180);
  expect(sale.promotions).toHaveLength(1);
  expect(sale.promotionDifference).toBeNull();
  expect(sale.approvedBy).toBeNull();
});

it('a live sale claiming a promotion the server does not have is refused (PROMOTION_NOT_VALID); a manual discount still needs a manager', async () => {
  const { s, base } = await setup(); // no promotion exists
  await expect(svc.createSale(s.sellerId, { ...base, items: [{ productId: s.productId, variantId: s.variantId, qty: 2 }], discountType: 'amount', discountValue: 20, promotions: [{ promotionId: 'zzz', name: 'Made up', amountMinor: 2000 }], amountTendered: 180, idempotencyKey: 'pr2' } as any, undefined))
    .rejects.toMatchObject({ response: { code: 'PROMOTION_NOT_VALID' } });
  expect(await r.saleModel.countDocuments({})).toBe(0);
  // same discount without the promotion claim = manual → needs a manager
  await expect(svc.createSale(s.sellerId, { ...base, items: [{ productId: s.productId, variantId: s.variantId, qty: 2 }], discountType: 'amount', discountValue: 20, amountTendered: 180, idempotencyKey: 'pr3' } as any, undefined)).rejects.toBeDefined();
});

it('a discount that does not equal the claimed promotions is treated as manual (no free pass)', async () => {
  const { s, base } = await setup();
  const p: any = await promo(s.storeId);
  await expect(svc.createSale(s.sellerId, { ...base, items: [{ productId: s.productId, variantId: s.variantId, qty: 2 }], discountType: 'amount', discountValue: 50, promotions: [{ promotionId: String(p._id), name: '10% off', amountMinor: 2000 }], amountTendered: 150, idempotencyKey: 'pr4' } as any, undefined)).rejects.toBeDefined();
});

it('an offline / local-first sale with more promotion than the server allows is kept, the difference recorded and flagged', async () => {
  const { s, base } = await setup();
  const p: any = await promo(s.storeId, { discountValue: 5 }); // server only knows 5%
  const res: any = await svc.createSale(s.sellerId, { ...base, items: [{ productId: s.productId, variantId: s.variantId, qty: 2 }], discountType: 'amount', discountValue: 40, promotions: [{ promotionId: String(p._id), name: '20% off', amountMinor: 4000 }], amountTendered: 160, idempotencyKey: 'pr5', offline: true, clientCreatedAt: new Date(Date.now() - 60_000).toISOString(), localFirst: true } as any, undefined);
  const sale: any = await r.saleModel.findById(res.data._id).lean();
  expect(sale.total).toBe(160); // the customer already paid this
  expect(sale.promotionDifference).toMatchObject({ clientMinor: 4000, serverMinor: 1000, differenceMinor: 3000 });
  expect(sale.needsReview).toBe(true);
  expect(sale.flags.map((f: any) => f.type)).toContain('promotion_difference');
});

it('a coupon stacks on the promotions: promotions first, the coupon on what is left, one discount stored', async () => {
  const { s, base } = await setup();
  const p: any = await promo(s.storeId); // 10% of 200 = 20
  await r.couponModel.create({ code: 'TENOFF', scope: 'seller', storeId: s.storeId, discountType: 'percentage', discountValue: 10, isActive: true, posEnabled: true, usageCount: 0, isDelete: false });
  // after the promotion 180 remains; 10% of 180 = 18 → total discount 38, pay 162
  const res: any = await svc.createSale(s.sellerId, { ...base, items: [{ productId: s.productId, variantId: s.variantId, qty: 2 }], discountType: 'amount', discountValue: 20, couponCode: 'TENOFF', promotions: [{ promotionId: String(p._id), name: '10% off', amountMinor: 2000 }], amountTendered: 162, idempotencyKey: 'pr6' } as any, undefined);
  const sale: any = await r.saleModel.findById(res.data._id).lean();
  expect(sale.total).toBe(162);
  expect(sale.couponDiscountMinor).toBe(1800);
  expect(sale.promotions).toHaveLength(1);
  expect((await r.couponModel.findOne({ code: 'TENOFF' }).lean()).usageCount).toBe(1);
});

it('an exclusive promotion refuses a coupon on a live sale', async () => {
  const { s, base } = await setup();
  const p: any = await promo(s.storeId, { discountValue: 30, pos: { kind: 'standard', exclusive: true } });
  await r.couponModel.create({ code: 'TENOFF', scope: 'seller', storeId: s.storeId, discountType: 'percentage', discountValue: 10, isActive: true, posEnabled: true, usageCount: 0, isDelete: false });
  await expect(svc.createSale(s.sellerId, { ...base, items: [{ productId: s.productId, variantId: s.variantId, qty: 2 }], discountType: 'amount', discountValue: 60, couponCode: 'TENOFF', promotions: [{ promotionId: String(p._id), name: '30% off', amountMinor: 6000 }], amountTendered: 100, idempotencyKey: 'pr7' } as any, undefined))
    .rejects.toMatchObject({ response: { code: 'COUPON_BLOCKED_BY_PROMOTION' } });
});

it('quote with applyPromotions prices the promotions in and says which; a manual discount switches them off', async () => {
  const { s } = await setup();
  await promo(s.storeId);
  const items = [{ productId: s.productId, variantId: s.variantId, qty: 2 }];
  const q: any = (await svc.quoteSale(s.sellerId, { storeId: s.storeId, items, applyPromotions: true } as any)).data;
  expect(q.total).toBe(180);
  expect(q.promotions).toHaveLength(1);
  expect(q.promotions[0].amountMinor).toBe(2000);
  const plain: any = (await svc.quoteSale(s.sellerId, { storeId: s.storeId, items } as any)).data;
  expect(plain.total).toBe(200);
  expect(plain.promotions).toBeNull();
  const manual: any = (await svc.quoteSale(s.sellerId, { storeId: s.storeId, items, applyPromotions: true, discountType: 'amount', discountValue: 5 } as any)).data;
  expect(manual.promotions).toBeNull();
  expect(manual.total).toBe(195);
});
