/* eslint-disable prettier/prettier */
import { Types } from 'mongoose';
import { PosService } from './pos.service';
import { POS_CAPABILITIES } from './pos-capabilities.controller';
import { MongoHarness, seedStore, startMongoHarness } from './testing/mongo-harness';

/**
 * Backward compatibility with the app already on Play closed testing (release/1.0.4-111, built against the G5.1/G6 backend that production runs):
 * its request shapes must behave on the L1/L1.1 backend exactly as before. The app never sends `localFirst`, never calls /sales/batch, never reads the new routes.
 */
jest.setTimeout(120_000);
let h: MongoHarness;
beforeAll(async () => { process.env.JWT_SECRET = 'test-secret'; h = await startMongoHarness(); });
afterAll(async () => { await h?.stop(); });
beforeEach(async () => { await h.reset(); });
const svc = () => new PosService({ repositories: h.repos } as any, { log: jest.fn().mockResolvedValue(undefined) } as any, {} as any, { recordSale: jest.fn(), recordRefund: jest.fn() } as any);
async function world(price = 100, stock = 10) {
  const s = await seedStore(h, { stock, price, taxRate: 0.1 });
  const sv = svc();
  const sess: any = await sv.openSession(s.sellerId, { storeId: s.storeId, registerId: s.registerId, employeeId: s.cashierId, openingCash: 0 } as any);
  const base = { storeId: s.storeId, sessionId: String(sess.data._id), registerId: s.registerId, employeeId: s.cashierId, items: [{ productId: s.productId, variantId: s.variantId, qty: 2 }], paymentMethod: 'cash', customerName: 'Walk-in' };
  return { s, sv, base };
}

describe('release/1.0.4-111 request shapes on the new backend', () => {
  it('ONLINE sale: quote, then POST /pos/sales with the quoted total + settingsVersion → accepted, no flags, no price-difference record', async () => {
    const { s, sv, base } = await world();
    const q: any = (await sv.quoteSale(s.sellerId, { storeId: s.storeId, items: base.items } as any)).data;
    const total = q.total ?? q.totals?.total;
    const res: any = await sv.createSale(s.sellerId, { ...base, clientTotal: total, settingsVersion: q.settingsVersion, amountTendered: total, idempotencyKey: 'old-1' } as any, undefined);
    expect(res.success).toBe(true);
    expect(res.data.total).toBe(total);
    expect(res.data.flags).toEqual([]);
    expect(res.data.priceDifference ?? null).toBeNull();
    expect(res.data.localFirst ?? false).toBe(false);
    expect(res.data.offline ?? false).toBeFalsy();
  });

  it('ONLINE sale with a MISMATCHED total → refused as before (400 total mismatch), nothing stored', async () => {
    const { s, sv, base } = await world();
    let err: any = null;
    try { await sv.createSale(s.sellerId, { ...base, clientTotal: 1, amountTendered: 500, idempotencyKey: 'old-2' } as any, undefined); } catch (e) { err = e; }
    expect(err).not.toBeNull();
    expect(JSON.stringify(err?.response ?? err?.message)).toMatch(/TOTAL_MISMATCH|does not match/i);
    expect(await h.repos.saleModel.countDocuments({ idempotencyKey: 'old-2' })).toBe(0);
  });

  it('ONLINE insufficient stock → refused as before', async () => {
    const { s, sv, base } = await world(100, 1);
    await expect(sv.createSale(s.sellerId, { ...base, clientTotal: 220, amountTendered: 220 } as any, undefined)).rejects.toThrow(/Insufficient stock/);
  });

  it('OFFLINE replay at a price that differs from the server: accepted at the sold price, flagged unverified_price + needs review (no new alert flag, same as production)', async () => {
    const { s, sv, base } = await world(100);
    const res: any = await sv.createSale(s.sellerId, { ...base, items: [{ ...base.items[0], unitPrice: 60 }], clientTotal: 132, amountTendered: 132, offline: true, clientCreatedAt: new Date(Date.now() - 5000).toISOString(), idempotencyKey: 'old-3', provisionalNumber: 'OFF-3FA9C1-0007' } as any, undefined);
    expect(res.data.items[0].price).toBe(60);
    expect(res.data.flags.map((f: any) => f.type)).toEqual(['unverified_price']);
    expect(res.data.needsReview).toBe(true);
    expect(res.data.provisionalNumber).toBe('OFF-3FA9C1-0007');
    expect(res.data.priceDifference?.alert ?? false).toBe(false); // genuine offline replays never raise the L1 threshold alert
  });

  it('OFFLINE replay at the CURRENT price: accepted quietly; a duplicate key returns the original sale', async () => {
    const { s, sv, base } = await world(100);
    const body: any = { ...base, items: [{ ...base.items[0], unitPrice: 100 }], clientTotal: 220, amountTendered: 220, offline: true, clientCreatedAt: new Date(Date.now() - 5000).toISOString(), idempotencyKey: 'old-4' };
    const a: any = await sv.createSale(s.sellerId, body, undefined);
    expect(a.data.flags).toEqual([]);
    const b: any = await sv.createSale(s.sellerId, body, undefined);
    expect(b.message).toMatch(/Duplicate/);
    expect(String(b.data._id)).toBe(String(a.data._id));
  });

  it('OFFLINE replay still refuses a coupon and a sale from the future (unchanged rules)', async () => {
    const { s, sv, base } = await world(100);
    await expect(sv.createSale(s.sellerId, { ...base, offline: true, couponCode: 'SAVE', clientCreatedAt: new Date(Date.now() - 5000).toISOString(), clientTotal: 220 } as any, undefined)).rejects.toBeDefined();
    await expect(sv.createSale(s.sellerId, { ...base, offline: true, clientCreatedAt: new Date(Date.now() + 3_600_000).toISOString(), clientTotal: 220 } as any, undefined)).rejects.toBeDefined();
  });
});

describe('capabilities only ADD', () => {
  // the production answer at 1363fab9 (+ labelSizes from main a1f7397c)
  const PROD_FEATURES = ['productPage', 'receiptDelivery', 'connectors', 'cardExternalTerminal', 'fiscal', 'receiptLogo', 'rolePresets', 'integrations', 'apiKeys', 'fiscalContract', 'fiscalIssues', 'connectorUi', 'labelTemplates', 'labelSizes', 'barcodeGenerate', 'owner-reauth-google'];
  it('every production feature is still there, contract and release unchanged, new ones are additions', () => {
    expect(POS_CAPABILITIES.contract).toBe(1);
    expect(POS_CAPABILITIES.release).toBe(2);
    const now = [...POS_CAPABILITIES.features] as string[];
    for (const f of PROD_FEATURES) expect(now).toContain(f);
    expect(now.filter((f) => !PROD_FEATURES.includes(f)).sort()).toEqual(['courierOrders', 'customerDisplay', 'customersSync', 'deltaSync', 'exchanges', 'fleet', 'giftCards', 'homeGrid', 'insights', 'insightsEmail', 'localFirstSales', 'offlineApproval', 'offlineLogin', 'onlineOrders', 'priceDifferences', 'pricingSync', 'promotions', 'restaurant', 'restaurantVoid', 'returnedSync', 'salesBatch', 'scale', 'tillPush', 'variantWeightEdit']);
  });
});

void Types;
