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

/** L3.6 — ONE shift with till sales, a re-synced (duplicate) sale and an even exchange: the session report, the shift counters, the daybook, the payment mix and the live / closing expected cash all agree, and the exchange is never extra cash. */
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

it('one shift: 3 cash sales (one synced twice) + an even exchange of the first → every figure says 300 of real cash, expected 800 with the 500 float, live while open and the same at close', async () => {
  await h.reset();
  const s = await seedStore(h, { stock: 10, price: 100 });
  const sess: any = await svc.openSession(s.sellerId, { storeId: s.storeId, registerId: s.registerId, employeeId: s.cashierId, openingCash: 500 } as any);
  const sessionId = String(sess.data._id);
  const base = { storeId: s.storeId, sessionId, registerId: s.registerId, employeeId: s.cashierId, paymentMethod: 'cash' };
  const sale = (key: string) => svc.createSale(s.sellerId, { ...base, items: [{ productId: s.productId, variantId: s.variantId, qty: 1 }], amountTendered: 100, idempotencyKey: key } as any, undefined);
  const first: any = (await sale('m1')).data;
  await sale('m2');
  await sale('m3');
  await sale('m2'); // the same sale arrives again (offline queue + retry): must not count twice
  expect(await r.saleModel.countDocuments({ sessionId })).toBe(3);
  await svc.exchangeSale(s.sellerId, String(first._id), {
    return: { items: [{ saleItemId: String(first.items[0]._id), qty: 1 }], reasonCode: 'wrong_item', registerId: s.registerId },
    sale: { ...base, items: [{ productId: s.productId, variantId: s.variantId, qty: 1 }], amountTendered: 0 },
  } as any, tok(s, 'manager'), 'ex-mix-1');

  // the shift's rows: 2 cash sales + the original (refunded into credit) + the exchange sale paid by credit
  expect(await r.saleModel.countDocuments({ sessionId })).toBe(4);
  const rep1: any = (await svc.getSessionReport(s.sellerId, sessionId)).data;
  const cashLine = rep1.summary.byPaymentMethod.cash;
  expect([cashLine.count, cashLine.totalMinor]).toEqual([3, 30000]); // 2 plain + the exchange sale standing for the first customer's cash
  expect(rep1.summary.cashFlow.cashSalesMinor).toBe(30000);          // the shift counter agrees
  expect(rep1.summary.cashFlow.cashOut).toBe(0);                     // no fake cash-out for the exchange
  // live expected cash while OPEN: 500 float + 300 cash taken, flagged live; never the stored 0
  expect(rep1.summary.cashFlow.expectedCashLive).toBe(true);
  expect(rep1.summary.cashFlow.expectedCashMinor).toBe(80000);
  expect(rep1.summary.cashFlow.expectedCash).toBe(800);

  const day = { from: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10), to: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10) };
  const M = { employee: tok(s, 'manager') };
  const pay = (await rep.payments(device(s), s.storeId, day, M)).data;
  const byM: Record<string, any> = Object.fromEntries(pay.methods.map((m: any) => [m.method, m]));
  expect(byM.cash.netMinor).toBe(30000);                              // payment mix
  const book = (await cash.daybook(device(s), s.storeId, day, M)).data;
  expect(book.totals.cashSalesMinor).toBe(30000);                     // daybook
  expect(book.totals.cashRefundsMinor).toBe(0);
  expect(book.shifts[0].expectedCashMinor).toBe(80000);               // its running total agrees with the live figure

  // close: counted 800 → expected 800, difference 0, and the saved figure is the one that was shown live
  const closed: any = await svc.closeSession(s.sellerId, { sessionId, closingCash: 800 } as any, tok(s, 'manager'));
  const done: any = await r.registerSessionModel.findById(sessionId).lean();
  expect([done.expectedCash, done.cashDifference]).toEqual([800, 0]);
  const rep2: any = (await svc.getSessionReport(s.sellerId, sessionId)).data;
  expect(rep2.summary.cashFlow.expectedCashLive).toBe(false);
  expect(rep2.summary.cashFlow.expectedCashMinor).toBe(80000);
  expect(closed).toBeTruthy();
});
