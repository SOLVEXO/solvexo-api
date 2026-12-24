/* eslint-disable prettier/prettier */
import 'reflect-metadata';
import * as jwt from 'jsonwebtoken';
import * as schema from '@/database/schema';
import { PosService } from './pos.service';
import { PosStoreSettingsService } from './pos-store-settings.service';
import { MongoHarness, seedStore, startMongoHarness, stockOf } from './testing/mongo-harness';

/**
 * FIX round on the in-memory Mongo: returns / exchanges by weight (money + rounding, the unit marker, whole-kilogram lines), the kitchen-void audit,
 * and the promotion-below-cost flag (never a refusal).
 */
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

type Seed = Awaited<ReturnType<typeof seedStore>>;
const tok = (s: Seed, who: 'manager' | 'cashier') => jwt.sign({ employeeId: who === 'manager' ? s.managerId : s.cashierId, storeId: s.storeId, role: who, type: 'pos_employee' }, 'test-secret', { expiresIn: '1h' });
const code = async (p: Promise<any>) => { try { await p; return null; } catch (e: any) { return e?.response?.code ?? e?.message ?? 'error'; } };

async function setup(opts: { price?: number; taxRate?: number; weighed?: boolean; cost?: number } = {}) {
  await h.reset();
  const s = await seedStore(h, { stock: 50, price: opts.price ?? 100, taxRate: opts.taxRate });
  if (opts.weighed) await r.productVariantModel.updateOne({ _id: s.variantId }, { $set: { soldByWeight: true } });
  if (opts.cost !== undefined) await r.productVariantModel.updateOne({ _id: s.variantId }, { $set: { costPrice: opts.cost } });
  const sess: any = await svc.openSession(s.sellerId, { storeId: s.storeId, registerId: s.registerId, employeeId: s.cashierId, openingCash: 0 } as any);
  const base = { storeId: s.storeId, sessionId: String(sess.data._id), registerId: s.registerId, employeeId: s.cashierId, paymentMethod: 'cash' };
  const sell = async (qty: number, key: string, tender: number, extra: any = {}) => ((await svc.createSale(s.sellerId, { ...base, items: [{ productId: s.productId, variantId: s.variantId, qty }], amountTendered: tender, idempotencyKey: key, ...extra } as any, undefined)) as any).data;
  const ret = (saleId: string, itemId: string, qty: number, key: string) => svc.refundSale(s.sellerId, saleId, { items: [{ saleItemId: itemId, qty }], reasonCode: 'wrong_item', registerId: s.registerId } as any, tok(s, 'manager'), key) as Promise<any>;
  return { s, base, sell, ret };
}

describe('FIX-2 weighed returns', () => {
  it('a weighed sale line carries the explicit unit marker (kg, grams, price per kg); an ordinary one is "unit"', async () => {
    const w = await setup({ weighed: true });
    const sale = await w.sell(2, 'm1', 200);
    const it: any = (await r.saleModel.findById(sale._id).lean()).items[0];
    expect(it).toMatchObject({ soldBy: 'weight', weightGrams: 2000, pricePerKgMinor: 10000, qty: 2 });
    const u = await setup();
    const sale2 = await u.sell(2, 'm2', 200);
    expect((await r.saleModel.findById(sale2._id).lean()).items[0]).toMatchObject({ soldBy: 'unit' });
    expect((await r.saleModel.findById(sale2._id).lean()).items[0].weightGrams).toBeUndefined();
  });

  it('EXACTLY 2.000 kg: part returns by weight add up to the line to the minor unit (tax prorated the same way), stock follows', async () => {
    const w = await setup({ weighed: true, taxRate: 0.1 });
    const sale = await w.sell(2, 'k1', 220); // 200 + 10% tax
    const id = String(sale.items[0]._id);
    const a = await w.ret(String(sale._id), id, 0.5, 'k-r1');
    expect(a.data.refundedAmount).toBe(55); // 0.5 kg of 2 kg of 220
    const b = await w.ret(String(sale._id), id, 0.333, 'k-r2');
    expect(b.data.refundedAmount).toBe(36.63); // 0.833/2 × 220 = 91.63 cumulative − 55
    const c = await w.ret(String(sale._id), id, 1.167, 'k-r3'); // the rest
    expect(c.data.refundedAmount).toBe(128.37);
    expect(55 + 36.63 + 128.37).toBe(220);
    const after: any = await r.saleModel.findById(sale._id).lean();
    expect(after.status).toBe('refunded');
    expect(after.items[0].refundedQty).toBeCloseTo(2, 6);
    expect(await stockOf(h, w.s.variantId)).toBeCloseTo(50, 6); // 48 after the sale, all 2 kg back
    expect(await code(w.ret(String(sale._id), id, 0.001, 'k-r4'))).not.toBeNull(); // nothing left
  });

  it('a whole number of kilograms is a WEIGHT, not pieces: returning 1 of a 2 kg line is 1 kg (half the money)', async () => {
    const w = await setup({ weighed: true });
    const sale = await w.sell(2, 'k2', 200);
    const a = await w.ret(String(sale._id), String(sale.items[0]._id), 1, 'k2-r1');
    expect(a.data.refundedAmount).toBe(100);
    expect(await code(w.ret(String(sale._id), String(sale.items[0]._id), 1.5, 'k2-r2'))).not.toBeNull(); // only 1 kg left
  });

  it('a fraction on an ordinary (unit) line is refused; an OLD weighed line without the marker keeps today\'s behaviour', async () => {
    const u = await setup();
    const sale = await u.sell(2, 'k3', 200);
    expect(await code(u.ret(String(sale._id), String(sale.items[0]._id), 0.5, 'k3-r'))).toBe('FRACTIONAL_QTY_NOT_ALLOWED');
    const w = await setup({ weighed: true });
    const s2 = await w.sell(1.234, 'k4', 123.4);
    await r.saleModel.updateOne({ _id: s2._id }, { $unset: { 'items.0.soldBy': 1, 'items.0.weightGrams': 1, 'items.0.pricePerKgMinor': 1 } });
    const old: any = await r.saleModel.findById(s2._id).lean();
    expect(old.items[0].soldBy).toBeUndefined();
    const a = await w.ret(String(s2._id), String(old.items[0]._id), 0.5, 'k4-r');
    expect(a.data.refundedAmount).toBe(50.0); // 123.4 × 500/1234
  });

  it('an exchange can take back part of a weighed line', async () => {
    const w = await setup({ weighed: true });
    const sale = await w.sell(2, 'k5', 200);
    const res: any = await svc.exchangeSale(w.s.sellerId, String(sale._id),
      { return: { items: [{ saleItemId: String(sale.items[0]._id), qty: 0.5 }], reasonCode: 'wrong_item', registerId: w.s.registerId }, sale: { ...w.base, items: [{ productId: w.s.productId, variantId: w.s.variantId, qty: 0.25 }], amountTendered: 0 } } as any, tok(w.s, 'manager'), 'k5-x');
    expect(res.data.returnedMinor).toBe(5000);
    expect(res.data.newMinor).toBe(2500);
  });

  it('OFFLINE return by key + lineIndex: fractional kg, credit must match expectedCreditMinor, a wrong credit writes nothing', async () => {
    const w = await setup({ weighed: true });
    await w.sell(2, 'orig-w', 200);
    const go = (extra: any, key: string) => svc.refundSale(w.s.sellerId, 'key:orig-w', { storeId: w.s.storeId, items: [{ lineIndex: 0, qty: 0.35 }], reasonCode: 'wrong_item', registerId: w.s.registerId, offline: true, clientCreatedAt: new Date(Date.now() - 3600_000).toISOString(), ...extra } as any, tok(w.s, 'manager'), key) as Promise<any>;
    expect(await code(go({ expectedCreditMinor: 1234 }, 'off-1'))).not.toBeNull();
    expect(await r.posCreditNoteModel.countDocuments({})).toBe(0);
    const ok = await go({ expectedCreditMinor: 3500 }, 'off-2'); // 0.35 kg × 100
    expect(ok.data.refundedAmount).toBe(35);
    const again = await go({ expectedCreditMinor: 3500 }, 'off-2');
    expect(await r.posCreditNoteModel.countDocuments({})).toBe(1);
    expect(again.data.refundedAmount).toBe(35);
  });
});

describe('FIX-4 kitchen void audit', () => {
  const settings = () => new PosStoreSettingsService({ repositories: r } as any, new PosService({ repositories: r } as any, { log: jest.fn() } as any, {} as any, {} as any) as any, {} as any);
  it('a manager-approved void is audited with who/what/why; a cashier token or none is refused and writes nothing', async () => {
    const w = await setup();
    const sv: any = settings();
    // verifyStoreOwnership needs the seller of the store
    const req: any = { user: { userId: w.s.sellerId } };
    const body = { ticketId: 'T9', item: 'Biryani', qty: 2, reasonCode: 'customer_cancelled', reason: 'left', table: 'T4', station: 'Grill' };
    const res = await sv.kitchenVoid(req, w.s.storeId, body, { employee: tok(w.s, 'cashier'), approver: tok(w.s, 'manager') });
    expect(res.data.recorded).toBe(true);
    const row: any = await r.posAuditLogModel.findOne({ storeId: w.s.storeId, action: 'restaurant_kitchen_void' }).lean();
    expect(row.employeeId).toBe(w.s.managerId);
    expect(row.metadata).toMatchObject({ item: 'Biryani', qty: 2, reasonCode: 'customer_cancelled', approvedBy: w.s.managerId, requestedBy: w.s.cashierId, table: 'T4', station: 'Grill' });
    expect(await code(sv.kitchenVoid(req, w.s.storeId, body, { employee: tok(w.s, 'cashier'), approver: tok(w.s, 'cashier') }))).toBe('APPROVAL_REQUIRED');
    expect(await code(sv.kitchenVoid(req, w.s.storeId, body, { employee: tok(w.s, 'cashier') }))).toBe('APPROVAL_REQUIRED');
    expect(await r.posAuditLogModel.countDocuments({ storeId: w.s.storeId, action: 'restaurant_kitchen_void' })).toBe(1);
  });
});

describe('FIX-6 promotion below cost', () => {
  const promo = (storeId: string, over: any = {}) => r.automaticDiscountModel.create({ storeId, name: '50% off', discountType: 'percentage', discountValue: 50, target: 'store', isActive: true, ...over });
  it('a promotion that takes the item under its cost is FLAGGED and listed — the sale still goes through', async () => {
    const w = await setup({ price: 100, cost: 80 });
    const p: any = await promo(w.s.storeId); // 2 × 100 = 200, 50% = 100 → net 100 < cost 160
    const sale = await w.sell(2, 'bc1', 100, { discountType: 'amount', discountValue: 100, promotions: [{ promotionId: String(p._id), name: '50% off', amountMinor: 10000 }] });
    const row: any = await r.saleModel.findById(sale._id).lean();
    expect(row.total).toBe(100);
    expect(row.flags.map((f: any) => f.type)).toContain('promotion_below_cost');
    expect(row.needsReview).toBe(true);
    expect(row.promotionBelowCost).toMatchObject({ totalBelowByMinor: 6000 });
    const list: any = await svc.getPriceDifferences(w.s.sellerId, w.s.storeId, {});
    expect(list.data.sales.map((x: any) => String(x._id))).toContain(String(sale._id));
  });
  it('cost unknown, or a promotion that stays above cost: no flag', async () => {
    const w = await setup({ price: 100 }); // no cost known
    const p: any = await promo(w.s.storeId);
    const sale = await w.sell(2, 'bc2', 100, { discountType: 'amount', discountValue: 100, promotions: [{ promotionId: String(p._id), name: '50% off', amountMinor: 10000 }] });
    expect((await r.saleModel.findById(sale._id).lean()).promotionBelowCost).toBeNull();
    const v = await setup({ price: 100, cost: 40 });
    const p2: any = await promo(v.s.storeId);
    const sale2 = await v.sell(2, 'bc3', 100, { discountType: 'amount', discountValue: 100, promotions: [{ promotionId: String(p2._id), name: '50% off', amountMinor: 10000 }] }); // net 100 ≥ cost 80
    const row: any = await r.saleModel.findById(sale2._id).lean();
    expect(row.promotionBelowCost).toBeNull();
    expect((row.flags ?? []).map((f: any) => f.type)).not.toContain('promotion_below_cost');
  });
});
