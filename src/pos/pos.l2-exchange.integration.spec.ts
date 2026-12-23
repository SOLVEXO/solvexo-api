/* eslint-disable prettier/prettier */
import * as jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import { PosService } from './pos.service';
import { POS_CAPABILITIES } from './pos-capabilities.controller';
import { MongoHarness, seedStore, startMongoHarness, stockOf } from './testing/mongo-harness';

/**
 * L2 — exchanges. One call = the new sale + the return, linked by an exchange id, idempotent, resumable.
 * Tea (price 100, tax 10 %): returning 1 = 110 back; the new item "Coffee" costs 200 (+10 % = 220) or 50 (+10 % = 55).
 */
jest.setTimeout(120_000);
let h: MongoHarness;
beforeAll(async () => { process.env.JWT_SECRET = 'test-secret'; h = await startMongoHarness(); });
afterAll(async () => { await h?.stop(); });
beforeEach(async () => { await h.reset(); });

const svc = () => new PosService({ repositories: h.repos } as any, { log: jest.fn().mockResolvedValue(undefined) } as any, {} as any, { recordSale: jest.fn(), recordRefund: jest.fn() } as any);
type Seed = Awaited<ReturnType<typeof seedStore>>;
const tok = (s: Seed, who: 'manager' | 'cashier') => jwt.sign({ employeeId: who === 'manager' ? s.managerId : s.cashierId, storeId: s.storeId, role: who, type: 'pos_employee' }, 'test-secret', { expiresIn: '1h' });
const code = async (p: Promise<any>) => { try { await p; return null; } catch (e: any) { return e?.response?.code ?? e?.message ?? 'error'; } };

async function world() {
  const s = await seedStore(h, { stock: 10, price: 100, taxRate: 0.1 });
  const sv = svc();
  // a second product: Coffee, priced per test
  const coffeeProduct = new Types.ObjectId(); const coffee = new Types.ObjectId();
  await h.repos.productModel.collection.insertOne({ _id: coffeeProduct, storeId: s.storeId, sellerId: s.sellerId, name: 'Coffee', slug: 'coffee', type: 'physical', isDelete: false, status: 'active', gallery: [] });
  await h.repos.productVariantModel.collection.insertOne({ _id: coffee, productId: String(coffeeProduct), storeId: s.storeId, sku: 'COF-1', price: 200, stock: 10, committedStock: 0, damagedStock: 0, inTransitStock: 0, unlimitedStock: false, isDelete: false, status: 'active', options: [], isDefault: true });
  const sess: any = await sv.openSession(s.sellerId, { storeId: s.storeId, registerId: s.registerId, employeeId: s.cashierId, openingCash: 0 } as any);
  const sessionId = String(sess.data._id);
  const sellDto = (items: any[], over: any = {}) => ({ storeId: s.storeId, sessionId, registerId: s.registerId, employeeId: s.cashierId, items, paymentMethod: 'cash', ...over });
  const original: any = (await sv.createSale(s.sellerId, sellDto([{ productId: s.productId, variantId: s.variantId, qty: 2 }], { amountTendered: 220, idempotencyKey: 'orig-1' }) as any, undefined)).data;
  const returnItem = (qty = 1) => ({ items: [{ saleItemId: String(original.items[0]._id), qty }], reasonCode: 'wrong_item', registerId: s.registerId });
  const newCoffee = (over: any = {}) => sellDto([{ productId: String(coffeeProduct), variantId: String(coffee), qty: 1 }], { amountTendered: 1000, ...over });
  const ex = (dto: any, key: string, who: 'manager' | 'cashier' = 'manager') => sv.exchangeSale(s.sellerId, String(original._id), dto, tok(s, who), key);
  return { s, sv, original, coffee: String(coffee), sessionId, returnItem, newCoffee, ex, sellDto };
}

describe('L2 exchange', () => {
  it('OFFLINE original by key: `key:<idempotencyKey>` + lineIndex works, is idempotent, and an unsynced original is a retryable 409', async () => {
    const w = await world();
    const byKey = (dto: any, key: string) => w.sv.exchangeSale(w.s.sellerId, 'key:orig-1', dto, tok(w.s, 'manager'), key);
    const ret = { items: [{ lineIndex: 0, qty: 1 }], reasonCode: 'wrong_item', registerId: w.s.registerId };
    const res: any = await byKey({ return: ret, sale: w.newCoffee({ amountTendered: 120 }) }, 'ex-k1');
    expect(res.data).toMatchObject({ direction: 'customer_pays', returnedMinor: 11000, newMinor: 22000, paidMinor: 11000 });
    const again: any = await byKey({ return: ret, sale: w.newCoffee({ amountTendered: 120 }) }, 'ex-k1');
    expect(String(again.data.exchangeId)).toBe(String(res.data.exchangeId));
    expect(await stockOf(h, w.coffee)).toBe(9);
    expect(await h.repos.posCreditNoteModel.countDocuments({ exchangeId: String(res.data.exchangeId) })).toBe(1);
    const missing = await code(w.sv.exchangeSale(w.s.sellerId, 'key:not-yet', { return: ret, sale: w.newCoffee() } as any, tok(w.s, 'manager'), 'ex-k2'));
    expect(missing).toBe('ORIGINAL_NOT_SYNCED');
    const badLine = await code(byKey({ return: { ...ret, items: [{ lineIndex: 9, qty: 1 }] }, sale: w.newCoffee() }, 'ex-k3'));
    expect(badLine).toBe('EXCHANGE_BAD_LINE');
  });

  it('L2.2 OFFLINE RETURN by key + lineIndex: expectedCreditMinor must match, a mismatch writes nothing, over-return is refused, a replay is one refund', async () => {
    const w = await world();
    const ret = (extra: any = {}) => ({ storeId: w.s.storeId, items: [{ lineIndex: 0, qty: 1 }], reasonCode: 'wrong_item', registerId: w.s.registerId, offline: true, clientCreatedAt: new Date(Date.now() - 3600_000).toISOString(), ...extra });
    const go = (dto: any, key: string) => w.sv.refundSale(w.s.sellerId, 'key:orig-1', dto, tok(w.s, 'manager'), key);
    expect(await code(go(ret({ expectedCreditMinor: 9999 }), 'r-bad'))).toBe('CREDIT_MISMATCH');
    expect(await h.repos.posRefundModel.countDocuments({})).toBe(0);
    expect(await stockOf(h, w.s.variantId)).toBe(8);
    const ok: any = await go(ret({ expectedCreditMinor: 11000 }), 'r-1');
    expect(ok.data.refundedAmount).toBe(110);
    const again: any = await go(ret({ expectedCreditMinor: 11000 }), 'r-1');
    expect(again.data.refundId).toBe(ok.data.refundId);
    expect(await h.repos.posRefundModel.countDocuments({})).toBe(1);
    // the same line returned again from a second device's ledger: 2 sold, 1 back already → 2 more is an over-return (final, never paid)
    expect(await code(go(ret({ items: [{ lineIndex: 0, qty: 2 }], expectedCreditMinor: 22000 }), 'r-2'))).toBeTruthy();
    expect(await h.repos.posRefundModel.countDocuments({})).toBe(1);
    expect(await code(w.sv.refundSale(w.s.sellerId, 'key:nope', ret() as any, tok(w.s, 'manager'), 'r-3'))).toBe('ORIGINAL_NOT_SYNCED');
  });

  it('L2.2 exchange: expectedCreditMinor mismatch → 409 CREDIT_MISMATCH before anything is written; a right one goes through', async () => {
    const w = await world();
    const ret = (n: number) => ({ items: [{ lineIndex: 0, qty: 1 }], reasonCode: 'wrong_item', registerId: w.s.registerId, expectedCreditMinor: n });
    const byKey = (n: number, key: string) => w.sv.exchangeSale(w.s.sellerId, 'key:orig-1', { return: ret(n), sale: w.newCoffee({ amountTendered: 120 }) } as any, tok(w.s, 'manager'), key);
    expect(await code(byKey(10000, 'x-1'))).toBe('CREDIT_MISMATCH');
    expect(await stockOf(h, w.coffee)).toBe(10);
    expect(await h.repos.saleModel.countDocuments({ idempotencyKey: 'x-1:sale' })).toBe(0);
    const res: any = await byKey(11000, 'x-2');
    expect(res.data.returnedMinor).toBe(11000);
  });

  it('capabilities advertise exchanges', () => { expect(POS_CAPABILITIES.features).toContain('exchanges'); });

  it('CUSTOMER PAYS: returns 1 Tea (110), buys Coffee (220) → net 110, linked documents, stock moves both ways', async () => {
    const w = await world();
    const res: any = await w.ex({ return: w.returnItem(1), sale: w.newCoffee({ amountTendered: 120 }) }, 'ex-1');
    expect(res.success).toBe(true);
    // the returned 110 pays for the coffee first; the customer pays only the 110 difference in cash and gets change on THAT (120 − 110)
    expect(res.data.sale.payments.map((p: any) => [p.method, p.amount])).toEqual([['exchange_credit', 110], ['cash', 110]]);
    expect(res.data.sale.payments[1].tendered).toBe(120);
    expect(res.data.sale.changeGivenMinor).toBe(1000);
    expect(res.data).toMatchObject({ exchangeCreditMinor: 11000, paidMinor: 11000, refundedMinor: 0 });
    expect(res.data.returned.tenders.map((t: any) => [t.method, t.amount])).toEqual([['exchange_credit', 110]]); // applied to the exchange: no money out
    expect(res.data).toMatchObject({ direction: 'customer_pays', returnedMinor: 11000, newMinor: 22000, netMinor: 11000, customerPaysMinor: 11000, storeRefundsMinor: 0 });
    const id = String(res.data.sale._id);
    expect(res.data.exchangeId).toBe(id);
    const newSale: any = await h.repos.saleModel.findById(id).lean();
    expect(newSale.exchange).toMatchObject({ id, returnedSaleId: String(w.original._id), netMinor: 11000, direction: 'customer_pays' });
    const cn: any = await h.repos.posCreditNoteModel.findOne({ exchangeId: id }).lean();
    expect(cn.totalMinor).toBe(11000);
    expect(newSale.exchange.creditNoteNumber).toBe(cn.number);
    const refund: any = await h.repos.posRefundModel.findOne({ exchangeId: id }).lean();
    expect(refund.amountMinor).toBe(11000);
    expect(await stockOf(h, w.s.variantId)).toBe(9);          // 10 − 2 sold + 1 back
    expect(await stockOf(h, w.coffee)).toBe(9);               // 1 coffee out
    const orig: any = await h.repos.saleModel.findById(w.original._id).lean();
    expect(orig.status).toBe('partially_refunded');
    expect((await h.repos.posAuditLogModel.find({ storeId: w.s.storeId, action: 'sale_exchanged' }).lean()).length).toBe(1);
  });

  it('STORE REFUNDS: returns 2 Tea (220), buys Coffee at 55 → net −165 goes back through the return (original method)', async () => {
    const w = await world();
    await h.repos.productVariantModel.collection.updateOne({ _id: new Types.ObjectId(w.coffee) }, { $set: { price: 50 } });
    const res: any = await w.ex({ return: w.returnItem(2), sale: w.newCoffee({ amountTendered: 55 }) }, 'ex-2');
    expect(res.data).toMatchObject({ direction: 'store_refunds', returnedMinor: 22000, newMinor: 5500, netMinor: -16500, storeRefundsMinor: 16500 });
    // 55 of the 220 returned pays for the coffee (exchange credit); only the 165 left is paid back, to the original method (cash)
    expect(res.data.sale.payments.map((p: any) => [p.method, p.amount])).toEqual([['exchange_credit', 55]]);
    expect(res.data.returned.tenders.map((t: any) => [t.method, t.amount])).toEqual([['exchange_credit', 55], ['cash', 165]]);
    expect(res.data).toMatchObject({ exchangeCreditMinor: 5500, paidMinor: 0, refundedMinor: 16500 });
  });

  it('EVEN: 1 Tea back (110) for a 110 item → net 0', async () => {
    const w = await world();
    await h.repos.productVariantModel.collection.updateOne({ _id: new Types.ObjectId(w.coffee) }, { $set: { price: 100 } });
    const res: any = await w.ex({ return: w.returnItem(1), sale: w.newCoffee({ amountTendered: 110 }) }, 'ex-3');
    expect(res.data).toMatchObject({ direction: 'even', netMinor: 0, paidMinor: 0, refundedMinor: 0 });
    expect(res.data.sale.payments.map((p: any) => p.method)).toEqual(['exchange_credit']);
    expect(res.data.sale.paymentMethod).toBe('exchange_credit');
  });

  it('DUPLICATE KEY: the same request twice → the first result, one sale, one credit note, stock moved once', async () => {
    const w = await world();
    const dto = { return: w.returnItem(1), sale: w.newCoffee({ amountTendered: 220 }) };
    const a: any = await w.ex(dto, 'ex-dup');
    const b: any = await w.ex(dto, 'ex-dup');
    expect(b.message).toMatch(/already processed/);
    expect(b.data.exchangeId).toBe(a.data.exchangeId);
    expect(b.data.returned.creditNote.number).toBe(a.data.returned.creditNote.number);
    expect(await h.repos.saleModel.countDocuments({ storeId: w.s.storeId })).toBe(2);
    expect(await h.repos.posCreditNoteModel.countDocuments({ storeId: w.s.storeId })).toBe(1);
    expect(await stockOf(h, w.coffee)).toBe(9);
    expect(await stockOf(h, w.s.variantId)).toBe(9);
  });

  it('APPROVAL: a cashier is refused by default (nothing written); allowed when the store allows cashier returns', async () => {
    const w = await world();
    const dto = { return: w.returnItem(1), sale: w.newCoffee({ amountTendered: 220 }) };
    expect(await code(w.ex(dto, 'ex-a', 'cashier'))).toBe('RETURN_NEEDS_MANAGER');
    expect(await h.repos.saleModel.countDocuments({ storeId: w.s.storeId })).toBe(1);   // no new sale, no stock change
    expect(await stockOf(h, w.coffee)).toBe(10);
    await w.sv.updatePosSettings(w.s.sellerId, w.s.storeId, { cashierReturnsEnabled: true } as any);
    const ok: any = await w.ex(dto, 'ex-a2', 'cashier');
    expect(ok.success).toBe(true);
  });

  it('RETURN WINDOW: past the store window a cashier needs a manager — checked BEFORE the new sale is made', async () => {
    const w = await world();
    await w.sv.updatePosSettings(w.s.sellerId, w.s.storeId, { cashierReturnsEnabled: true, returnApprovalAfterDays: 7 } as any);
    await h.repos.saleModel.collection.updateOne({ _id: new Types.ObjectId(String(w.original._id)) }, { $set: { createdAt: new Date(Date.now() - 30 * 86_400_000) } });
    const dto = { return: w.returnItem(1), sale: w.newCoffee({ amountTendered: 220 }) };
    expect(await code(w.ex(dto, 'ex-w', 'cashier'))).toBe('RETURN_NEEDS_MANAGER');
    expect(await h.repos.saleModel.countDocuments({ storeId: w.s.storeId })).toBe(1);
    expect((await w.ex(dto, 'ex-w2', 'manager') as any).success).toBe(true);
  });

  it('RETURN QUANTITY too high / bad request shapes are refused before anything is written', async () => {
    const w = await world();
    expect(await code(w.ex({ return: w.returnItem(5), sale: w.newCoffee() }, 'ex-q'))).toMatch(/only 2 unreturned/);
    expect(await code(w.ex({ return: { items: [] }, sale: w.newCoffee() } as any, 'ex-e'))).toBe('EXCHANGE_NEEDS_ITEMS');
    expect(await code(w.sv.exchangeSale(w.s.sellerId, String(w.original._id), { return: w.returnItem(1), sale: w.newCoffee() } as any, tok(w.s, 'manager'), undefined))).toBe('EXCHANGE_KEY_REQUIRED');
    expect(await h.repos.saleModel.countDocuments({ storeId: w.s.storeId })).toBe(1);
    expect(await stockOf(h, w.coffee)).toBe(10);
  });

  it('RESUMABLE: if the return fails after the new sale was made, the same request finishes it (no second sale)', async () => {
    const w = await world();
    const dto = { return: w.returnItem(1), sale: w.newCoffee({ amountTendered: 220 }) };
    const real = (w.sv as any).refundSale.bind(w.sv);
    let calls = 0;
    jest.spyOn(w.sv as any, 'refundSale').mockImplementation(async (...a: any[]) => { calls++; if (a[5]?.exchangeId && !a[5]?.preflight) throw new Error('boom'); return real(...a); });
    expect(await code(w.ex(dto, 'ex-r'))).toBe('EXCHANGE_INCOMPLETE');
    expect(await h.repos.saleModel.countDocuments({ storeId: w.s.storeId })).toBe(2);
    expect(await h.repos.posCreditNoteModel.countDocuments({ storeId: w.s.storeId })).toBe(0);
    jest.restoreAllMocks();
    const done: any = await w.ex(dto, 'ex-r');
    expect(done.success).toBe(true);
    expect(await h.repos.saleModel.countDocuments({ storeId: w.s.storeId })).toBe(2);
    expect(await h.repos.posCreditNoteModel.countDocuments({ storeId: w.s.storeId })).toBe(1);
    expect(await stockOf(h, w.coffee)).toBe(9);
    expect(calls).toBeGreaterThan(0);
  });

  it('OFFLINE replay: a cash exchange made offline (sale leg carries its offline timestamp + number) syncs and is idempotent', async () => {
    const w = await world();
    const at = new Date(Date.now() - 1000).toISOString();
    const sale = w.newCoffee({ amountTendered: 220, offline: true, clientCreatedAt: at, provisionalNumber: 'OFF-R1A-000007' });
    const dto = { return: w.returnItem(1), sale, clientCreatedAt: at };
    const a: any = await w.ex(dto, 'ex-off');
    expect(a.data.sale.provisionalNumber).toBe('OFF-R1A-000007');
    expect(a.data.direction).toBe('customer_pays');
    const b: any = await w.ex(dto, 'ex-off');
    expect(b.data.exchangeId).toBe(a.data.exchangeId);
    expect(await h.repos.posCreditNoteModel.countDocuments({ storeId: w.s.storeId })).toBe(1);
  });

  it('REPORTS: the shift counts the new sale and the return once each (net sales = new − returned), tax = invoice − credit note', async () => {
    const w = await world();
    await w.ex({ return: w.returnItem(1), sale: w.newCoffee({ amountTendered: 220 }) }, 'ex-rep');
    const sess: any = await h.repos.registerSessionModel.findById(w.sessionId).lean();
    // original 220 + coffee 220 − refund 110
    expect(sess.totalSales).toBe(330);
    expect(sess.totalRefunds).toBe(110);
    const sales: any[] = await h.repos.saleModel.find({ storeId: w.s.storeId }).lean();
    const taxIn = sales.reduce((t, x) => t + (x.invoice ? (x.tax ?? 0) : 0), 0);
    const cn: any[] = await h.repos.posCreditNoteModel.find({ storeId: w.s.storeId }).lean();
    expect(Math.round((taxIn - cn.reduce((t, c) => t + c.taxMinor / 100, 0)) * 100) / 100).toBe(30); // 20 + 20 − 10
  });

  it('FORGERY: exchange_credit cannot be sent in an ordinary sale', async () => {
    const w = await world();
    expect(await code(w.sv.createSale(w.s.sellerId, w.sellDto([{ productId: w.s.productId, variantId: w.s.variantId, qty: 1 }], { payments: [{ method: 'exchange_credit', amount: 110 }] }) as any, undefined))).toBe('INVALID_PAYMENT_METHOD');
  });

  it('CARD ORIGINAL → exchange → return of the NEW item goes back to CARD (not cash); bank stays bank; only the real-money part follows the new sale\'s tenders', async () => {
    const w = await world();
    // a second original, paid by card (approval code on the slip)
    const cardSale: any = (await w.sv.createSale(w.s.sellerId, w.sellDto([{ productId: w.s.productId, variantId: w.s.variantId, qty: 2 }], { paymentMethod: undefined, payments: [{ method: 'card', amount: 220, approvalCode: 'AP123', last4: '4242' }], idempotencyKey: 'orig-card' }) as any, undefined)).data;
    const card = (qty: number) => ({ items: [{ saleItemId: String(cardSale.items[0]._id), qty }], reasonCode: 'wrong_item', registerId: w.s.registerId });
    // exchange 1 Tea (110, paid by card) for a 220 coffee; the customer pays the 110 difference in cash
    const res: any = await w.sv.exchangeSale(w.s.sellerId, String(cardSale._id), { return: card(1), sale: w.newCoffee({ amountTendered: 110 }) } as any, tok(w.s, 'manager'), 'ex-card');
    expect(res.data.sale.payments.map((p: any) => [p.method, p.amount])).toEqual([['exchange_credit', 110], ['cash', 110]]);
    expect(res.data.sale.payments[0].source).toMatchObject([{ method: 'card', amount: 110 }]);
    expect(res.data.returned.tenders.map((t: any) => [t.method, t.amount])).toEqual([['exchange_credit', 110]]);
    // now the customer brings the COFFEE back: 220 = 110 exchange credit (→ the original CARD) + 110 cash they paid (→ cash)
    const coffeeSale: any = res.data.sale;
    const back: any = await w.sv.refundSale(w.s.sellerId, String(coffeeSale._id), { items: [{ saleItemId: String(coffeeSale.items[0]._id), qty: 1 }], reasonCode: 'wrong_item', registerId: w.s.registerId } as any, tok(w.s, 'manager'), 'back-1');
    const byMethod = Object.fromEntries(back.data.tenders.map((t: any) => [t.method, t.amount]));
    expect(byMethod).toEqual({ card: 110, cash: 110 });
    expect(back.data.tenders.find((t: any) => t.method === 'card').approvalCodeRef).toBe('AP123');
  });

  it('REFUND TO CASH is an exchange-only choice; in an exchange it pays the real part from the drawer', async () => {
    const w = await world();
    await h.repos.productVariantModel.collection.updateOne({ _id: new Types.ObjectId(w.coffee) }, { $set: { price: 50 } });
    expect(await code(w.sv.refundSale(w.s.sellerId, String(w.original._id), { items: w.returnItem(1).items, refundTo: 'cash' } as any, tok(w.s, 'manager'), 'rc-1'))).toBe('REFUND_TO_CASH_ONLY_IN_EXCHANGE');
    const res: any = await w.ex({ return: { ...w.returnItem(2), refundTo: 'cash' }, sale: w.newCoffee({ amountTendered: 55 }) }, 'ex-cash');
    expect(res.data.returned.tenders.map((t: any) => [t.method, t.amount])).toEqual([['exchange_credit', 55], ['cash', 165]]);
  });

  it('VOID of an exchange sale is refused (use a return)', async () => {
    const w = await world();
    const res: any = await w.ex({ return: w.returnItem(1), sale: w.newCoffee({ amountTendered: 110 }) }, 'ex-v');
    expect(await code(w.sv.voidSale(w.s.sellerId, String(res.data.sale._id), {} as any, tok(w.s, 'manager')))).toBe('VOID_EXCHANGE_SALE_USE_RETURN');
  });

  it('PAYMENT MIX and the DAYBOOK: no fake cash — exchange credit is its own line that nets to zero; cash moves only by the difference', async () => {
    const w = await world();
    // original cash sale 220 (cash +220). Exchange: 1 Tea back (110) for coffee 220 → customer pays 110 cash. Net cash in the drawer: 220 + 110.
    await w.ex({ return: w.returnItem(1), sale: w.newCoffee({ amountTendered: 110 }) }, 'ex-mix');
    const sess: any = await h.repos.registerSessionModel.findById(w.sessionId).lean();
    expect(sess.cashSales).toBe(330);                       // 220 + 110 — NOT 440 (no cash-in of the 110 value) and no cash refund
    const report: any = await w.sv.getSessionReport(w.s.sellerId, w.sessionId);
    const mix = report.data.summary.byPaymentMethod;
    expect((mix as any).exchange_credit).toBeUndefined();     // not a tender in the mix: the money is counted under the original tenders
    expect((mix as any).cash.total).toBe(330);                // = the drawer (220 + the 110 difference)
    expect(report.data.summary.exchangeCredit).toEqual({ count: 1, totalMinor: 11000 });
    // refunds table: the credit note's only tender is exchange_credit — no cash refund row
    const refund: any = await h.repos.posRefundModel.findOne({ storeId: w.s.storeId }).lean();
    expect(refund.tenders.map((t: any) => t.method)).toEqual(['exchange_credit']);
    // payment records: the exchange-credit row is confirmed and separate from the cash row
    const rows: any[] = await h.repos.posPaymentModel.find({ storeId: w.s.storeId }).lean();
    expect(rows.filter((r) => r.tender === 'cash').reduce((n, r) => n + r.amountMinor, 0)).toBe(33000);
    expect(rows.find((r) => r.tender === 'exchange_credit')).toMatchObject({ amountMinor: 11000, status: 'confirmed' });
  });
});
