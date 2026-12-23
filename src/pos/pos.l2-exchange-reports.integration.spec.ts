/* eslint-disable prettier/prettier */
import 'reflect-metadata';
import * as jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import * as schema from '@/database/schema';
import { PosService } from './pos.service';
import { PosAuthorizer } from './pos-authorizer.service';
import { PosReportsService } from './pos-reports.service';
import { PosCashService } from './pos-cash.service';
import { MongoHarness, seedStore, startMongoHarness } from './testing/mongo-harness';

/** L2.1 — an exchange in the reports: the payment mix and the daybook must not show fake cash (no cash-in of the returned value, no cash refund). */
jest.setTimeout(300_000);
let h: MongoHarness; let svc: PosService; let rep: PosReportsService; let cash: PosCashService; let r: any;
beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret';
  h = await startMongoHarness();
  Object.assign(h.repos, {
    posExpenseModel: h.conn.model(schema.PosExpense.name, schema.PosExpenseSchema), posExpenseEventModel: h.conn.model(schema.PosExpenseEvent.name, schema.PosExpenseEventSchema),
    supplierLedgerEntryModel: h.conn.model(schema.SupplierLedgerEntry.name, schema.SupplierLedgerEntrySchema),
    posAttendanceEventModel: h.conn.model(schema.PosAttendanceEvent.name, schema.PosAttendanceEventSchema), posAttendanceStateModel: h.conn.model(schema.PosAttendanceState.name, schema.PosAttendanceStateSchema),
  });
  r = h.repos;
  await Promise.all(['posExpenseModel', 'posExpenseEventModel', 'supplierLedgerEntryModel', 'posAttendanceEventModel', 'posAttendanceStateModel', 'posSettingsModel'].map((k) => r[k].init()));
  const dbs: any = { repositories: r };
  svc = new PosService(dbs, { log: jest.fn().mockResolvedValue(undefined) } as any, {} as any, { recordSale: jest.fn(), recordRefund: jest.fn() } as any);
  const auth = new PosAuthorizer(dbs, svc);
  rep = new PosReportsService(dbs, svc, auth);
  cash = new PosCashService(dbs, svc, auth, {} as any);
});
afterAll(async () => { await h?.stop(); });
type Seed = Awaited<ReturnType<typeof seedStore>>;
const tok = (s: Seed, who: 'manager' | 'cashier') => jwt.sign({ employeeId: who === 'manager' ? s.managerId : s.cashierId, storeId: s.storeId, role: who, type: 'pos_employee' }, 'test-secret', { expiresIn: '1h' });
const device = (s: Seed) => ({ user: { userId: s.sellerId, role: 'seller', posDevice: { deviceId: 'd1', storeId: s.storeId } } });

it('payment mix + daybook: cash 220 sale, then an exchange (1 Tea back = 110, coffee 220, customer pays 110 cash) — cash 330, a separate exchange-credit line that nets to zero, no cash refund, no double counting', async () => {
  await h.reset();
  const s = await seedStore(h, { stock: 10, price: 100, taxRate: 0.1 });
  const coffeeProduct = new Types.ObjectId(); const coffee = new Types.ObjectId();
  await r.productModel.collection.insertOne({ _id: coffeeProduct, storeId: s.storeId, sellerId: s.sellerId, name: 'Coffee', slug: 'coffee', type: 'physical', isDelete: false, status: 'active', gallery: [] });
  await r.productVariantModel.collection.insertOne({ _id: coffee, productId: String(coffeeProduct), storeId: s.storeId, sku: 'COF-1', price: 200, stock: 10, committedStock: 0, damagedStock: 0, inTransitStock: 0, unlimitedStock: false, isDelete: false, status: 'active', options: [], isDefault: true });
  const sess: any = await svc.openSession(s.sellerId, { storeId: s.storeId, registerId: s.registerId, employeeId: s.cashierId, openingCash: 0 } as any);
  const sessionId = String(sess.data._id);
  const base = { storeId: s.storeId, sessionId, registerId: s.registerId, employeeId: s.cashierId, paymentMethod: 'cash' };
  const orig: any = (await svc.createSale(s.sellerId, { ...base, items: [{ productId: s.productId, variantId: s.variantId, qty: 2 }], amountTendered: 220, idempotencyKey: 'o1' } as any, undefined)).data;
  await svc.exchangeSale(s.sellerId, String(orig._id), {
    return: { items: [{ saleItemId: String(orig.items[0]._id), qty: 1 }], reasonCode: 'wrong_item', registerId: s.registerId },
    sale: { ...base, items: [{ productId: String(coffeeProduct), variantId: String(coffee), qty: 1 }], amountTendered: 110 },
  } as any, tok(s, 'manager'), 'ex-rep-1');

  const day = { from: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10), to: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10) };
  const M = { employee: tok(s, 'manager') };
  const pay = (await rep.payments(device(s), s.storeId, day, M)).data;
  const byM: Record<string, any> = Object.fromEntries(pay.methods.map((m: any) => [m.method, m]));
  // cash: paid 220 + 110, refunded 0 — the returned value never became a cash refund and never a cash sale
  expect([byM.cash.paidMinor, byM.cash.refundedMinor, byM.cash.netMinor]).toEqual([33000, 0, 33000]);
  // its own line: +110 on the new sale, −110 on the credit note → nets to zero
  expect([byM.exchange_credit.paidMinor, byM.exchange_credit.refundedMinor, byM.exchange_credit.netMinor]).toEqual([11000, 11000, 0]);
  expect(pay.netMinor).toBe(33000); // 330 of real money in the shop = net sales 220 + 220 − 110

  const book = (await cash.daybook(device(s), s.storeId, day, M)).data;
  const cashSales = book.totals.cashSalesMinor;
  const cashRefunds = book.totals.cashRefundsMinor;
  expect(cashSales).toBe(33000);  // 220 + the 110 difference
  expect(cashRefunds).toBe(0);    // no fake cash refund
  // the shift closes on the same number the daybook shows
  const sh: any = await r.registerSessionModel.findById(sessionId).lean();
  expect(sh.cashSalesMinor ?? Math.round(sh.cashSales * 100)).toBe(33000);
});
