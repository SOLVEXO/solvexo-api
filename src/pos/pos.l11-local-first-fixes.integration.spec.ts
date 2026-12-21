/* eslint-disable prettier/prettier */
import 'reflect-metadata';
import * as jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import * as schema from '@/database/schema';
import { PosService } from './pos.service';
import { PosAuthorizer } from './pos-authorizer.service';
import { PosCatalogAdminService } from './pos-catalog-admin.service';
import { SECURITY_DEFAULTS } from './pos-store-settings.service';
import { MongoHarness, seedStore, startMongoHarness } from './testing/mongo-harness';

/**
 * L1.1: (1) a customer-bound price book — the till prices the sale at the book price locally; the server's expected price already includes the customer's
 * book, so a correct sale leaves NO price-difference record; the delta feed carries books + customer assignments. (2) an oversell of a local-first sale is
 * recorded, never refused, flagged oversold_on_sync and listed for review.
 */
jest.setTimeout(300_000);
let h: MongoHarness; let svc: PosService; let admin: PosCatalogAdminService; let r: any;
beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret';
  h = await startMongoHarness();
  Object.assign(h.repos, { posModifierGroupModel: h.conn.model(schema.PosModifierGroup.name, schema.PosModifierGroupSchema), posPriceBookModel: h.conn.model(schema.PosPriceBook.name, schema.PosPriceBookSchema) });
  r = h.repos;
  const dbs: any = { repositories: r };
  svc = new PosService(dbs, { log: jest.fn().mockResolvedValue(undefined) } as any, {} as any, { recordSale: jest.fn(), recordRefund: jest.fn() } as any);
  admin = new PosCatalogAdminService(dbs, svc, new PosAuthorizer(dbs, svc), {} as any, {} as any, {} as any);
});
afterAll(async () => { await h?.stop(); });
type Seed = Awaited<ReturnType<typeof seedStore>>;
const tok = (s: Seed, who: 'manager' | 'cashier') => jwt.sign({ employeeId: who === 'manager' ? s.managerId : s.cashierId, storeId: s.storeId, role: who, type: 'pos_employee' }, 'test-secret', { expiresIn: '1h' });
const device = (s: Seed) => ({ user: { userId: s.sellerId, role: 'seller', posDevice: { deviceId: 'd1', storeId: s.storeId } } });

async function world(stock = 100) {
  const s = await seedStore(h, { stock, price: 10, baseCurrency: 'USD' });
  const sid = String(new Types.ObjectId());
  await r.registerSessionModel.collection.insertOne({ _id: new Types.ObjectId(sid), storeId: s.storeId, registerId: s.registerId, employeeId: s.cashierId, status: 'open', openedAt: new Date(), openingCash: 10, totalSales: 0, totalTransactions: 0 });
  const M = { employee: tok(s, 'manager') }; const C = { employee: tok(s, 'cashier') };
  return { s, sid, M, C };
}
const localSale = (w: Awaited<ReturnType<typeof world>>, unitPrice: number, qty = 1, over: any = {}) =>
  svc.createSale(w.s.sellerId, { storeId: w.s.storeId, sessionId: w.sid, registerId: w.s.registerId, employeeId: w.s.cashierId, items: [{ productId: w.s.productId, variantId: w.s.variantId, qty, unitPrice }], paymentMethod: 'cash', amountTendered: unitPrice * qty, clientTotal: unitPrice * qty, offline: true, localFirst: true, clientCreatedAt: new Date(Date.now() - 5000).toISOString(), ...over } as any, undefined) as Promise<any>;

describe('L1.1 customer-bound price book, sold locally → synced → zero difference', () => {
  it('a customer on a 8.00 book: sold at 8.00 with only customerId (no priceBookId) leaves NO difference record, flag or alert', async () => {
    const w = await world();
    const book = (await admin.priceBookCreate(device(w.s), w.s.storeId, { name: 'Wholesale', entries: [{ variantId: w.s.variantId, priceMinor: 800 }] }, w.M)).data.book;
    const cust = await r.posCustomerModel.create({ storeId: w.s.storeId, name: 'Ali Traders', priceBookId: book.id });
    const res = await localSale(w, 8, 1, { customerId: String(cust._id) });
    expect(res.data.total).toBe(8);
    expect(res.data.priceDifference ?? null).toBeNull();
    expect(res.data.flags).toEqual([]);
    expect(res.data.needsReview).toBe(false);
    const rep: any = await svc.getPriceDifferences(w.s.sellerId, w.s.storeId, {});
    expect(rep.data.sales).toHaveLength(0);
  });

  it('control: the same customer sold at the LIST price (10.00) IS a difference (the book says 8.00) — so the zero above is real', async () => {
    const w = await world();
    const book = (await admin.priceBookCreate(device(w.s), w.s.storeId, { name: 'Wholesale', entries: [{ variantId: w.s.variantId, priceMinor: 800 }] }, w.M)).data.book;
    const cust = await r.posCustomerModel.create({ storeId: w.s.storeId, name: 'Ali Traders', priceBookId: book.id });
    const res = await localSale(w, 10, 1, { customerId: String(cust._id) });
    expect(res.data.priceDifference).toMatchObject({ differenceMinor: 200 });
  });

  it('delta feed: books with entries + only the customers that HAVE a book on a full snapshot; an unassign comes back as null; paging by cursor', async () => {
    const w = await world();
    const b1 = (await admin.priceBookCreate(device(w.s), w.s.storeId, { name: 'Wholesale', entries: [{ variantId: w.s.variantId, priceMinor: 800 }] }, w.M)).data.book;
    const c1 = await r.posCustomerModel.create({ storeId: w.s.storeId, name: 'A', priceBookId: b1.id });
    await r.posCustomerModel.create({ storeId: w.s.storeId, name: 'B', priceBookId: null });
    const c3 = await r.posCustomerModel.create({ storeId: w.s.storeId, name: 'C', priceBookId: b1.id });
    const full: any = (await admin.priceBooksDelta(device(w.s), w.s.storeId, {}, w.C)).data;
    expect(full.currency).toBe('USD');
    expect(full.books).toHaveLength(1);
    expect(full.books[0]).toMatchObject({ id: b1.id, name: 'Wholesale', inForce: true, entries: [{ variantId: w.s.variantId, priceMinor: 800 }] });
    expect(full.customers.map((c: any) => c.id).sort()).toEqual([String(c1._id), String(c3._id)].sort());
    // paging
    const p1: any = (await admin.priceBooksDelta(device(w.s), w.s.storeId, { limit: 1 }, w.C)).data;
    expect([p1.customers.length, p1.more]).toEqual([1, true]);
    const p2: any = (await admin.priceBooksDelta(device(w.s), w.s.storeId, { limit: 1, cursor: p1.nextCursor }, w.C)).data;
    expect([p2.customers.length, p2.more, p2.books.length]).toEqual([1, false, 0]); // books ride on the first page only
    // an assignment change after the first pass
    await new Promise((x) => setTimeout(x, 30));
    const since = new Date().toISOString();
    await new Promise((x) => setTimeout(x, 30));
    await admin.assignBook(device(w.s), w.s.storeId, String(c1._id), { priceBookId: null }, w.M);
    const d: any = (await admin.priceBooksDelta(device(w.s), w.s.storeId, { updatedSince: since }, w.C)).data;
    expect(d.customers).toEqual([{ id: String(c1._id), priceBookId: null }]);
    expect(d.books).toHaveLength(0);
  });
});

describe('L1.1 oversell of a local-first sale', () => {
  it('stock 2, the till (cache said 5) sells 4: recorded, never refused, oversold_on_sync flagged, needs review, stock goes negative, listed for review', async () => {
    const w = await world(2);
    const res = await localSale(w, 10, 4);
    expect(res.data.needsReview).toBe(true);
    const f = res.data.flags.find((x: any) => x.type === 'oversold_on_sync');
    expect(f.detail).toMatchObject({ requested: 4, available: 2 });
    const v: any = await r.productVariantModel.findById(w.s.variantId).lean();
    expect(v.stock).toBe(-2);
    const list: any = await svc.getSalesNeedingReview(w.s.sellerId, w.s.storeId);
    expect(list.data.map((x: any) => String(x._id))).toContain(String(res.data._id));
    expect(await r.posAuditLogModel.countDocuments({ action: 'sale_oversold_offline' })).toBe(1);
  });
});

describe('L1.1 register receipt numbers', () => {
  it('R1-000123 travels as OFF-R1-000123 (valid for the DTO and an older backend) and is found by either form', async () => {
    const w = await world();
    expect(/^OFF-[A-Za-z0-9]{1,12}-\d{1,8}$/.test('OFF-R1-000123')).toBe(true); // the DTO's own rule
    const res = await localSale(w, 10, 1, { provisionalNumber: 'OFF-R1-000123' });
    expect(res.data.provisionalNumber).toBe('OFF-R1-000123');
    for (const q of ['R1-000123', 'r1-000123', 'OFF-R1-000123']) {
      const f: any = await svc.lookupSales(w.s.sellerId, w.s.storeId, q);
      expect(f.data.map((x: any) => String(x._id))).toEqual([String(res.data._id)]);
    }
    // the old format still resolves
    const old = await localSale(w, 10, 1, { provisionalNumber: 'OFF-3FA9C1-0007' });
    expect(((await svc.lookupSales(w.s.sellerId, w.s.storeId, 'OFF-3FA9C1-0007')) as any).data.map((x: any) => String(x._id))).toEqual([String(old.data._id)]);
  });
});

describe('L1.1 store setting', () => {
  it('"Block sales when stock is 0" is a security preference and defaults OFF', () => {
    expect(SECURITY_DEFAULTS.blockSalesAtZeroStock).toBe(false);
  });
});
