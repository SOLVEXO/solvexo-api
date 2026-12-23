/* eslint-disable prettier/prettier */
import { ForbiddenException } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import { PosService } from './pos.service';
import { PosController } from './pos.controller';
import { PosEntitlementGuard } from './guards/pos-entitlement.guard';
import { buildPriceDifference, resolvePriceDifferenceSettings, thresholdMinor } from './pos-price-difference.util';
import { MongoHarness, seedStore, startMongoHarness } from './testing/mongo-harness';

/**
 * L1: local-first sales (the till priced and recorded the sale BEFORE syncing; sent with offline + localFirst).
 * Price guardrails: a legit old price is accepted quietly, a tampered price is accepted but flagged + alerted, a discount without a
 * manager is refused as always. Every difference is a structured price-difference record; the report lists them. Batch + delta sync.
 */
jest.setTimeout(120_000);
let h: MongoHarness;
const HOUR = 3_600_000;
beforeAll(async () => { process.env.JWT_SECRET = 'test-secret'; h = await startMongoHarness(); });
afterAll(async () => { await h?.stop(); });
beforeEach(async () => { await h.reset(); });

const activityLog = { log: jest.fn().mockResolvedValue(undefined) };
beforeEach(() => activityLog.log.mockClear());
const makeService = () => new PosService({ repositories: h.repos } as any, activityLog as any, {} as any, { recordSale: jest.fn(), recordRefund: jest.fn() } as any);
type Seed = Awaited<ReturnType<typeof seedStore>>;
const cashierToken = (s: Seed) => jwt.sign({ employeeId: s.cashierId, storeId: s.storeId, role: 'cashier', type: 'pos_employee' }, 'test-secret', { expiresIn: '1h' });

async function open(svc: PosService, s: Seed) {
  const res: any = await svc.openSession(s.sellerId, { storeId: s.storeId, registerId: s.registerId, employeeId: s.cashierId, openingCash: 0 } as any);
  return String(res.data._id);
}
const lf = (s: Seed, sessionId: string, over: any = {}) => ({
  storeId: s.storeId, sessionId, registerId: s.registerId, employeeId: s.cashierId,
  items: [{ productId: s.productId, variantId: s.variantId, qty: 1 }], paymentMethod: 'cash',
  offline: true, localFirst: true, clientCreatedAt: new Date(Date.now() - 5000).toISOString(), ...over,
});
const setPrice = (s: Seed, price: number) => h.repos.productVariantModel.findOneAndUpdate({ _id: s.variantId }, { $set: { price } });
const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms));

describe('price-difference util', () => {
  it('threshold = max(percent of the server subtotal, fixed amount)', () => {
    expect(thresholdMinor(10_000, { percent: 5, fixedMinor: 0 })).toBe(500);
    expect(thresholdMinor(10_000, { percent: 5, fixedMinor: 800 })).toBe(800);
    expect(thresholdMinor(0, { percent: 5, fixedMinor: 0 })).toBe(0);
  });
  it('settings fall back to 5 % / 0 on junk', () => {
    expect(resolvePriceDifferenceSettings({ percent: 'x', fixedMinor: -3 })).toEqual({ percent: 5, fixedMinor: 0 });
    expect(resolvePriceDifferenceSettings({ percent: 2.5, fixedMinor: 100 })).toEqual({ percent: 2.5, fixedMinor: 100 });
  });
  it('no record when nothing differs; an alert only for an unverified difference above the threshold', () => {
    const st = { percent: 5, fixedMinor: 0 };
    expect(buildPriceDifference([{ variantId: 'v', qty: 1, soldMinor: 100, serverMinor: 100, verified: true }], { soldSubtotalMinor: 100, serverTotalMinor: 100, deviceTotalMinor: 100, settings: st })).toBeNull();
    const verified = buildPriceDifference([{ variantId: 'v', qty: 1, soldMinor: 50, serverMinor: 100, verified: true }], { soldSubtotalMinor: 50, serverTotalMinor: 50, deviceTotalMinor: 50, settings: st })!;
    expect(verified).toMatchObject({ differenceMinor: -50, hasUnverified: false, alert: false });
    const bad = buildPriceDifference([{ variantId: 'v', qty: 2, soldMinor: 50, serverMinor: 100, verified: false }], { soldSubtotalMinor: 100, serverTotalMinor: 100, deviceTotalMinor: 100, settings: st })!;
    expect(bad).toMatchObject({ differenceMinor: -100, hasUnverified: true, alert: true });
    const small = buildPriceDifference([{ variantId: 'v', qty: 1, soldMinor: 99, serverMinor: 100, verified: false }], { soldSubtotalMinor: 99, serverTotalMinor: 99, deviceTotalMinor: 99, settings: st })!;
    expect(small).toMatchObject({ hasUnverified: true, alert: false }); // 1 < 5 % of 100
  });
});

describe('local-first sale: price guardrails', () => {
  it('a LEGIT old price (superseded inside the window) is accepted quietly: no flag, no alert, the difference is still recorded', async () => {
    const svc = makeService();
    const s = await seedStore(h, { stock: 10, price: 10 });
    const sid = await open(svc, s);
    await setPrice(s, 12); // the catalogue price rose after the device cached 10
    await settle();
    const res: any = await svc.createSale(s.sellerId, lf(s, sid, { items: [{ productId: s.productId, variantId: s.variantId, qty: 1, unitPrice: 10 }], clientTotal: 10, amountTendered: 10 }) as any, undefined);
    expect(res.data.total).toBe(10);
    expect(res.data.localFirst).toBe(true);
    expect(res.data.flags).toEqual([]);
    expect(res.data.needsReview).toBe(false);
    expect(res.data.priceDifference).toMatchObject({ differenceMinor: -200, hasUnverified: false, alert: false });
    expect(res.data.priceDifference.lines[0]).toMatchObject({ soldMinor: 1000, serverMinor: 1200, verified: true });
    await settle(100);
    expect(activityLog.log.mock.calls.filter((c) => c[0].action === 'pos_price_difference_alert')).toHaveLength(0);
  });

  it('a TAMPERED price is accepted (money was taken) but flagged unverified, alerted, audited and listed in the report', async () => {
    const svc = makeService();
    const s = await seedStore(h, { stock: 10, price: 100 });
    const sid = await open(svc, s);
    const res: any = await svc.createSale(s.sellerId, lf(s, sid, { items: [{ productId: s.productId, variantId: s.variantId, qty: 1, unitPrice: 1 }], clientTotal: 1, amountTendered: 1 }) as any, undefined);
    expect(res.data.total).toBe(1);
    expect(res.data.needsReview).toBe(true);
    expect(res.data.flags.map((f: any) => f.type).sort()).toEqual(['price_difference_alert', 'unverified_price']);
    expect(res.data.priceDifference).toMatchObject({ hasUnverified: true, alert: true, differenceMinor: -9900 });
    await settle(150);
    expect(activityLog.log.mock.calls.filter((c) => c[0].action === 'pos_price_difference_alert')).toHaveLength(1);
    expect(await h.repos.posAuditLogModel.countDocuments({ action: 'sale_flag_price_difference_alert' })).toBe(1);
    const rep: any = await svc.getPriceDifferences(s.sellerId, s.storeId, { alertOnly: 'true' });
    expect(rep.data.sales).toHaveLength(1);
    expect(rep.data.sales[0].priceDifference.alert).toBe(true);
  });

  it('the owner can raise the threshold: a small unverified difference then stays below the alert (still flagged unverified)', async () => {
    const svc = makeService();
    const s = await seedStore(h, { stock: 10, price: 100 });
    await h.repos.posSettingsModel.collection.updateOne({ storeId: s.storeId }, { $set: { priceDifferenceSettings: { percent: 50, fixedMinor: 0 } } }, { upsert: true });
    const sid = await open(svc, s);
    const res: any = await svc.createSale(s.sellerId, lf(s, sid, { items: [{ productId: s.productId, variantId: s.variantId, qty: 1, unitPrice: 80 }], amountTendered: 80 }) as any, undefined);
    expect(res.data.priceDifference).toMatchObject({ hasUnverified: true, alert: false, thresholdMinor: 5000 });
    expect(res.data.flags.map((f: any) => f.type)).toEqual(['unverified_price']);
  });

  it('a DISCOUNT without a manager is refused exactly as before', async () => {
    const svc = makeService();
    const s = await seedStore(h, { stock: 10, price: 100 });
    const sid = await open(svc, s);
    await expect(svc.createSale(s.sellerId, lf(s, sid, { discountType: 'percent', discountValue: 10 }) as any, cashierToken(s))).rejects.toBeInstanceOf(ForbiddenException);
    expect(await h.repos.saleModel.countDocuments({ storeId: s.storeId })).toBe(0);
  });

  it('a sale at the current price leaves no price-difference record', async () => {
    const svc = makeService();
    const s = await seedStore(h, { stock: 10, price: 10 });
    const sid = await open(svc, s);
    const res: any = await svc.createSale(s.sellerId, lf(s, sid, { items: [{ productId: s.productId, variantId: s.variantId, qty: 1, unitPrice: 10 }], clientTotal: 10, amountTendered: 10 }) as any, undefined);
    expect(res.data.priceDifference ?? null).toBeNull();
    expect(res.data.flags).toEqual([]);
  });

  it('replaying the same idempotencyKey returns the first sale (no duplicate, stock taken once)', async () => {
    const svc = makeService();
    const s = await seedStore(h, { stock: 10, price: 10 });
    const sid = await open(svc, s);
    const dto: any = lf(s, sid, { idempotencyKey: 'lf-1', amountTendered: 10 });
    const a: any = await svc.createSale(s.sellerId, dto, undefined);
    const b: any = await svc.createSale(s.sellerId, dto, undefined);
    expect(String(b.data._id)).toBe(String(a.data._id));
    expect(await h.repos.saleModel.countDocuments({ storeId: s.storeId })).toBe(1);
    const v: any = await h.repos.productVariantModel.collection.findOne({ _id: new Types.ObjectId(s.variantId) });
    expect(v.stock).toBe(9);
  });

  it('genuine offline replays are unchanged: a coupon is still refused offline, but a local-first sale reaches the live coupon check', async () => {
    const svc = makeService();
    const s = await seedStore(h, { stock: 10, price: 10 });
    const sid = await open(svc, s);
    const off = async (extra: any) => { try { await svc.createSale(s.sellerId, lf(s, sid, { couponCode: 'NOPE', ...extra }) as any, undefined); return 'OK'; } catch (e: any) { return e.getResponse?.().code ?? e.message; } };
    expect(await off({ localFirst: false })).toBe('COUPON_ONLINE_ONLY');
    expect(await off({ localFirst: true })).not.toBe('COUPON_ONLINE_ONLY'); // it now goes through resolveCoupon (unknown code → its own error)
  });
});

describe('delta catalogue sync', () => {
  it('a full snapshot, then only what changed; a price/stock change re-sends the variant; a deleted variant is listed as deleted', async () => {
    const svc = makeService();
    const s = await seedStore(h, { stock: 10, price: 10 });
    const full: any = await svc.getCatalogDelta(s.sellerId, s.storeId, {});
    expect(full.data.variants.map((v: any) => v.variantId)).toContain(s.variantId);
    expect(full.data.products.map((p: any) => p.productId)).toContain(s.productId);
    const since = full.data.serverTime;
    await settle(50);
    const none: any = await svc.getCatalogDelta(s.sellerId, s.storeId, { updatedSince: new Date(Date.now() + 1000).toISOString() });
    expect(none.data.variants).toHaveLength(0);
    await setPrice(s, 15);
    await h.repos.productVariantModel.findOneAndUpdate({ _id: s.variantId }, { $inc: { stock: -2 } });
    const d: any = await svc.getCatalogDelta(s.sellerId, s.storeId, { updatedSince: new Date(new Date(since).getTime() - 60_000).toISOString() });
    expect(d.data.variants[0]).toMatchObject({ variantId: s.variantId, price: 15, stock: 8 });
    await h.repos.productVariantModel.findOneAndUpdate({ _id: s.variantId }, { $set: { isDelete: true } });
    const del: any = await svc.getCatalogDelta(s.sellerId, s.storeId, { updatedSince: new Date(Date.now() - 60_000).toISOString() });
    expect(del.data.deleted.variantIds).toContain(s.variantId);
  });

  it('pages with a cursor and never repeats or skips a row', async () => {
    const svc = makeService();
    const s = await seedStore(h, { stock: 10, price: 10 });
    const base: any = await h.repos.productVariantModel.collection.findOne({ _id: new Types.ObjectId(s.variantId) });
    for (let i = 0; i < 5; i++) {
      const { _id, ...rest } = base;
      await h.repos.productVariantModel.collection.insertOne({ ...rest, _id: new Types.ObjectId(), sku: `X-${i}`, barcode: undefined, updatedAt: new Date(Date.now() - 1000 + i) });
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const r: any = await svc.getCatalogDelta(s.sellerId, s.storeId, { limit: 2, cursor });
      seen.push(...r.data.variants.map((v: any) => v.variantId));
      if (!r.data.more) break;
      cursor = r.data.nextCursor;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toHaveLength(6);
  });
});

describe('POST sales/batch', () => {
  // the controller method only orchestrates PosService.createSale, so it is exercised with the real service and a bare controller
  const controllerOver = (svc: PosService) => { const c: any = Object.create(PosController.prototype); c.posService = svc; c.fiscal = undefined; return c as PosController; };

  it('processes each sale in order and independently: a refusal does not stop the rest; a replay is reported as a duplicate', async () => {
    const svc = makeService();
    const s = await seedStore(h, { stock: 10, price: 100 });
    const sid = await open(svc, s);
    const ctl = controllerOver(svc);
    const good: any = lf(s, sid, { idempotencyKey: 'b-1', amountTendered: 100 });
    const refused: any = lf(s, sid, { idempotencyKey: 'b-2', discountType: 'percent', discountValue: 10 });
    const body: any = { sales: [{ sale: good }, { sale: refused, employeeToken: cashierToken(s) }, { sale: good }] };
    const res: any = await ctl.createSalesBatch({ user: { userId: s.sellerId } }, body);
    const r = res.data.results;
    expect(r.map((x: any) => x.ok)).toEqual([true, false, true]);
    expect(r[0].duplicate).toBe(false);
    expect(r[1]).toMatchObject({ status: 403, retryable: false });
    expect(r[2].duplicate).toBe(true);
    expect(String(r[2].data._id)).toBe(String(r[0].data._id));
    expect(await h.repos.saleModel.countDocuments({ storeId: s.storeId })).toBe(1);
  });

  it('a sale naming another store than the first one is refused (the entitlement guard judged only the first store) and nothing is written for it', async () => {
    const svc = makeService();
    const s = await seedStore(h, { stock: 10, price: 100 });
    const sid = await open(svc, s);
    const ctl = controllerOver(svc);
    const mine: any = lf(s, sid, { idempotencyKey: 'm-1', amountTendered: 100 });
    const other: any = { ...lf(s, sid, { idempotencyKey: 'm-2', amountTendered: 100 }), storeId: '0'.repeat(24) };
    const res: any = await ctl.createSalesBatch({ user: { userId: s.sellerId } }, { sales: [{ sale: mine }, { sale: other }] } as any);
    expect(res.data.results.map((x: any) => x.ok)).toEqual([true, false]);
    expect(res.data.results[1]).toMatchObject({ code: 'BATCH_STORE_MISMATCH', retryable: false });
    expect(await h.repos.saleModel.countDocuments({ storeId: s.storeId })).toBe(1);
  });

  it('through the REAL entitlement guard (the route\'s first guard): a batch body names its store inside the sales — it is not refused with 400 "storeId is required", it succeeds for that store, and a sale for another store is refused', async () => {
    const svc = makeService();
    const s = await seedStore(h, { stock: 10, price: 100 });
    const sid = await open(svc, s);
    const guard = new PosEntitlementGuard({ repositories: h.repos } as any);
    const mine: any = lf(s, sid, { idempotencyKey: 'g-1', amountTendered: 100 });
    const other: any = { ...lf(s, sid, { idempotencyKey: 'g-2', amountTendered: 100 }), storeId: new Types.ObjectId().toHexString() };
    const body: any = { sales: [{ sale: mine, employeeToken: cashierToken(s) }, { sale: other }] };
    const request: any = { method: 'POST', params: {}, query: {}, body, user: { userId: s.sellerId, role: 'seller' } };
    await expect(guard.canActivate({ switchToHttp: () => ({ getRequest: () => request }) } as any)).resolves.toBe(true);
    const res: any = await controllerOver(svc).createSalesBatch(request, body);
    expect(res.data.results.map((x: any) => x.ok)).toEqual([true, false]);
    expect(res.data.results[1].code).toBe('BATCH_STORE_MISMATCH');
    expect(await h.repos.saleModel.countDocuments({ storeId: s.storeId })).toBe(1);
  });

  it('rejects an empty batch and one over 25', async () => {
    const ctl = controllerOver(makeService());
    await expect(ctl.createSalesBatch({ user: { userId: 'x' } }, { sales: [] } as any)).rejects.toThrow(/1 to 25/);
    await expect(ctl.createSalesBatch({ user: { userId: 'x' } }, { sales: new Array(26).fill({}) } as any)).rejects.toThrow(/1 to 25/);
  });
});
