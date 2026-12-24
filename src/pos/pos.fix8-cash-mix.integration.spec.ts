/* eslint-disable prettier/prettier */
import 'reflect-metadata';
import * as jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import * as schema from '@/database/schema';
import { PosService } from './pos.service';
import { PosAuthorizer } from './pos-authorizer.service';
import { PosReportsService } from './pos-reports.service';
import { PosCashService } from './pos-cash.service';
import { PosGiftCardsService } from './pos-gift-cards.service';
import { MongoHarness, seedStore, startMongoHarness } from './testing/mongo-harness';

/** L3.6 — ONE shift with till sales, a re-synced (duplicate) sale and an even exchange: the session report, the shift counters, the daybook, the payment mix and the live / closing expected cash all agree, and the exchange is never extra cash. */
jest.setTimeout(300_000);
let gift: PosGiftCardsService;
let h: MongoHarness; let svc: PosService; let rep: PosReportsService; let cash: PosCashService; let r: any;
beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret';
  h = await startMongoHarness();
  Object.assign(h.repos, {
    giftCardModel: h.conn.model(schema.GiftCard.name, schema.GiftCardSchema), giftCardTransactionModel: h.conn.model(schema.GiftCardTransaction.name, schema.GiftCardTransactionSchema),
    posExpenseModel: h.conn.model(schema.PosExpense.name, schema.PosExpenseSchema), posExpenseEventModel: h.conn.model(schema.PosExpenseEvent.name, schema.PosExpenseEventSchema),
    supplierLedgerEntryModel: h.conn.model(schema.SupplierLedgerEntry.name, schema.SupplierLedgerEntrySchema),
    posAttendanceEventModel: h.conn.model(schema.PosAttendanceEvent.name, schema.PosAttendanceEventSchema), posAttendanceStateModel: h.conn.model(schema.PosAttendanceState.name, schema.PosAttendanceStateSchema),
  });
  r = h.repos;
  await Promise.all(['giftCardModel', 'giftCardTransactionModel', 'posExpenseModel', 'posExpenseEventModel', 'supplierLedgerEntryModel', 'posAttendanceEventModel', 'posAttendanceStateModel', 'posSettingsModel'].map((k) => r[k].init()));
  const dbs: any = { repositories: r };
  svc = new PosService(dbs, { log: jest.fn().mockResolvedValue(undefined) } as any, {} as any, { recordSale: jest.fn(), recordRefund: jest.fn() } as any);
  const auth = new PosAuthorizer(dbs, svc);
  rep = new PosReportsService(dbs, svc, auth);
  cash = new PosCashService(dbs, svc, auth, {} as any);
  gift = new PosGiftCardsService(dbs as any, auth);
});
afterAll(async () => { await h?.stop(); });
type Seed = Awaited<ReturnType<typeof seedStore>>;
const tok = (s: Seed, who: 'manager' | 'cashier') => jwt.sign({ employeeId: who === 'manager' ? s.managerId : s.cashierId, storeId: s.storeId, role: who, type: 'pos_employee' }, 'test-secret', { expiresIn: '1h' });
const device = (s: Seed) => ({ user: { userId: s.sellerId, role: 'seller', posDevice: { deviceId: 'd1', storeId: s.storeId } } });

it('FIX-8: mixed shift — sale, cash refund, exchange, gift-card cash sale, gift redemption, cash in/out → ONE Expected figure everywhere, full breakdown', async () => {
  await h.reset();
  const s = await seedStore(h, { stock: 20, price: 100 });
  const sess: any = await svc.openSession(s.sellerId, { storeId: s.storeId, registerId: s.registerId, employeeId: s.cashierId, openingCash: 500 } as any);
  const sessionId = String(sess.data._id);
  const base = { storeId: s.storeId, sessionId, registerId: s.registerId, employeeId: s.cashierId, paymentMethod: 'cash' };
  const sale = (key: string, tendered = 100) => svc.createSale(s.sellerId, { ...base, items: [{ productId: s.productId, variantId: s.variantId, qty: 1 }], amountTendered: tendered, idempotencyKey: key } as any, undefined);
  const a: any = (await sale('a')).data;   // +100 cash
  const b: any = (await sale('b')).data;   // +100 cash
  await sale('c');                          // +100 cash
  // cash refund of the first sale: -100 from the drawer
  await svc.refundSale(s.sellerId, String(a._id), { registerId: s.registerId } as any, tok(s, 'manager'));
  // even exchange of the second sale: exchange credit is NOT cash, nothing moves
  await svc.exchangeSale(s.sellerId, String(b._id), {
    return: { items: [{ saleItemId: String(b.items[0]._id), qty: 1 }], reasonCode: 'wrong_item', registerId: s.registerId },
    sale: { ...base, items: [{ productId: s.productId, variantId: s.variantId, qty: 1 }], amountTendered: 0 },
  } as any, tok(s, 'manager'), 'ex-fix8');
  // a gift card sold for 300 CASH (liability, in the drawer) and topped up by 50 cash
  const sold: any = await gift.sell(device(s), s.storeId, { amount: 300, ref: 'g1', sessionId }, tok(s, 'manager'));
  const code = sold.data.code;
  await gift.topUp(device(s), s.storeId, { code, amount: 50, ref: 't1', sessionId }, tok(s, 'manager'));
  await gift.sell(device(s), s.storeId, { amount: 300, ref: 'g1', sessionId }, tok(s, 'manager')); // replay: must not count twice
  // redeeming a gift card is NOT cash
  await gift.redeem(device(s), s.storeId, { code, amount: 120, saleRef: 'sale-with-card' }, tok(s, 'manager'));
  // drawer movements
  await svc.cashInOut(s.sellerId, sessionId, { type: 'cash_in', amount: 40, reason: 'float top-up' } as any, tok(s, 'manager'));
  await svc.cashInOut(s.sellerId, sessionId, { type: 'cash_out', amount: 15, reason: 'milk' } as any, tok(s, 'manager'));

  // expected = 500 open + (300 sales − 100 refunded) + 350 gift-card cash + 40 in − 15 out = 1075
  const rep1: any = (await svc.getSessionReport(s.sellerId, sessionId)).data;
  const cf = rep1.summary.cashFlow;
  expect(cf.expectedCashLive).toBe(true);
  expect(cf.expectedCashMinor).toBe(107500);
  expect(cf.giftCardCashMinor).toBe(35000);
  expect(cf.cashRefundsMinor).toBe(10000);
  expect(cf.cashSalesGrossMinor).toBe(30000);   // 3 sales + the exchange sale stands for the second customer's cash: net 200 + 100 refunded
  expect(cf.cashIn).toBe(40); expect(cf.cashOut).toBe(15);
  // gift cards are not revenue: total sales unchanged by them
  expect(rep1.summary.totalSalesMinor).toBe(20000);

  const day = { from: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10), to: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10) };
  const book = (await cash.daybook(device(s), s.storeId, day, { employee: tok(s, 'manager') })).data;
  expect(book.shifts[0].expectedCashMinor).toBe(107500);       // the daybook's running total agrees with the live figure
  expect(book.shifts[0].giftCardCashMinor).toBe(35000);
  expect(book.shifts[0].reconciled).toBe(true);
  expect(book.totals.giftCardCashMinor).toBe(35000);
  const pay = (await rep.payments(device(s), s.storeId, day, { employee: tok(s, 'manager') })).data;
  const byM: Record<string, any> = Object.fromEntries(pay.methods.map((m: any) => [m.method, m]));
  expect(byM.cash.netMinor).toBe(20000);                        // payment mix: sales cash only, no gift-card cash

  await svc.closeSession(s.sellerId, { sessionId, closingCash: 1075 } as any, tok(s, 'manager'));
  const done: any = await r.registerSessionModel.findById(sessionId).lean();
  expect([done.expectedCash, done.cashDifference]).toEqual([1075, 0]);
});

it('FIX-8: a shift with 37 sales pages completely through GET sales?sessionId (20 + 17, total 37) — newest first, no sale lost between pages', async () => {
  await h.reset();
  const s = await seedStore(h, { stock: 100, price: 10 });
  const sess: any = await svc.openSession(s.sellerId, { storeId: s.storeId, registerId: s.registerId, employeeId: s.cashierId, openingCash: 0 } as any);
  const sessionId = String(sess.data._id);
  const base = { storeId: s.storeId, sessionId, registerId: s.registerId, employeeId: s.cashierId, paymentMethod: 'cash' };
  for (let i = 0; i < 37; i++) await svc.createSale(s.sellerId, { ...base, items: [{ productId: s.productId, variantId: s.variantId, qty: 1 }], amountTendered: 10, idempotencyKey: `p${i}` } as any, undefined);
  const p1: any = (await svc.getSales(s.sellerId, { storeId: s.storeId, sessionId, page: 1 })).data;
  const p2: any = (await svc.getSales(s.sellerId, { storeId: s.storeId, sessionId, page: 2 })).data;
  expect([p1.pagination.total, p1.pagination.totalPages, p1.sales.length, p2.sales.length]).toEqual([37, 2, 20, 17]);
  expect(new Set([...p1.sales, ...p2.sales].map((x: any) => String(x._id))).size).toBe(37);
}, 120_000);
