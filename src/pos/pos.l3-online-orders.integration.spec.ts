/* eslint-disable prettier/prettier */
import * as jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import { PosService } from './pos.service';
import { PosAuthorizer } from './pos-authorizer.service';
import { PosOnlineOrdersService } from './pos-online-orders.service';
import { OrdersService } from '../orders/orders.service';
import { availableStock, isPurchasableOnline } from '../common/stock-availability.util';
import { MongoHarness, seedStore, startMongoHarness } from './testing/mongo-harness';

/** L3 — online orders at the till: stages, who-did-what, stock reservation / release, till-created orders, returns with the refund chain. */
jest.setTimeout(120_000);
let h: MongoHarness;
beforeAll(async () => { process.env.JWT_SECRET = 'test-secret'; h = await startMongoHarness(); });
afterAll(async () => { await h?.stop(); });
beforeEach(async () => { await h.reset(); });

const code = async (p: Promise<any>) => { try { await p; return null; } catch (e: any) { return e?.response?.code ?? e?.message ?? 'error'; } };
type Seed = Awaited<ReturnType<typeof seedStore>>;
const tok = (s: Seed, who: 'manager' | 'cashier') => jwt.sign({ employeeId: who === 'manager' ? s.managerId : s.cashierId, storeId: s.storeId, role: who, type: 'pos_employee' }, 'test-secret', { expiresIn: '1h' });
const req = (s: Seed) => ({ user: { userId: s.sellerId, role: 'seller', posDevice: { deviceId: 'till-1', storeId: s.storeId } } });

async function world() {
  const s = await seedStore(h, { stock: 10, price: 100 });
  const dbs: any = { repositories: h.repos };
  const pos = new PosService(dbs, { log: jest.fn().mockResolvedValue(undefined) } as any, {} as any, { recordSale: jest.fn(), recordRefund: jest.fn() } as any);
  const notify = jest.fn().mockResolvedValue(undefined);
  const orders = new OrdersService(
    dbs, {} as any, {} as any, {} as any,
    { recordRefund: jest.fn().mockResolvedValue({}), recordSale: jest.fn().mockResolvedValue({}) } as any, { captureOrderPayment: jest.fn() } as any, { convertWithSnapshots: (n: number) => n } as any, { log: jest.fn() } as any,
    {} as any, { notify, sendWhatsAppEvent: jest.fn().mockResolvedValue(undefined), sendCustomerEmail: jest.fn().mockResolvedValue(undefined) } as any, {} as any, {} as any, {} as any,
  );
  const svc = new PosOnlineOrdersService(dbs, orders, pos, new PosAuthorizer(dbs, pos));
  const r = h.repos as any;
  const loc1 = new Types.ObjectId(); const loc2 = new Types.ObjectId();
  await r.storeLocationModel.collection.insertMany([
    { _id: loc1, storeId: s.storeId, name: 'Main shop', isDefault: true, isDelete: false, address: 'Main St' },
    { _id: loc2, storeId: s.storeId, name: 'Warehouse', isDefault: false, isDelete: false },
  ]);
  await r.variantLocationStockModel.collection.insertMany([
    { variantId: s.variantId, storeId: s.storeId, locationId: String(loc1), binId: null, stock: 6, productId: s.productId },
    { variantId: s.variantId, storeId: s.storeId, locationId: String(loc2), binId: null, stock: 4, productId: s.productId },
  ]);
  const sess: any = await pos.openSession(s.sellerId, { storeId: s.storeId, registerId: s.registerId, employeeId: s.cashierId, openingCash: 0 } as any);
  const sessionId = String(sess.data._id);
  const T = { employee: tok(s, 'cashier') }; const M = { employee: tok(s, 'manager') };
  const create = (over: any = {}, t: any = T) => svc.createFromTill(req(s), s.storeId, { requestId: `c-${Math.random()}`, type: 'pickup', customer: { name: 'Zoya', phone: '0300111' }, items: [{ variantId: s.variantId, qty: 2 }], locationId: String(loc1), sessionId, ...over }, t);
  const variant = async () => r.productVariantModel.collection.findOne({ _id: new Types.ObjectId(s.variantId) });
  const stage = (id: string, st: string, requestId: string, extra: any = {}, t: any = T): Promise<any> => svc.setStage(req(s), s.storeId, id, { stage: st as any, requestId, ...extra }, t);
  return { s, svc, orders, r, loc1: String(loc1), loc2: String(loc2), sessionId, T, M, create, variant, stage, notify };
}

describe('L3 online orders at the till', () => {
  it('a till-created pickup order is priced by the server, reserves stock once (idempotent), refuses what is not available and rolls back', async () => {
    const w = await world();
    const a: any = await w.create({ requestId: 'rq-1', paid: null });
    expect(a.data).toMatchObject({ type: 'pickup', stage: 'new', isPaid: false, subtotal: 200, total: 200, qr: `SVXO:${a.data.orderNumber}`, locationId: w.loc1, createdBy: w.s.cashierId });
    expect(a.data.pickupLocation).toMatchObject({ name: 'Main shop' });
    expect((await w.variant()).committedStock).toBe(2);
    const again: any = await w.create({ requestId: 'rq-1' });
    expect(again.data.replay).toBe(true);
    expect(again.data.id).toBe(a.data.id);
    expect((await w.variant()).committedStock).toBe(2); // not reserved twice
    expect(await h.repos.orderModel.countDocuments({})).toBe(1);
    expect(await code(w.create({ items: [{ variantId: w.s.variantId, qty: 9 }] }))).toBe('INSUFFICIENT_STOCK'); // 10 − 2 reserved = 8
    expect((await w.variant()).committedStock).toBe(2);
    expect(await code(w.create({ type: 'local_delivery', address: {} }))).toBe('ADDRESS_REQUIRED');
    expect(await code(w.create({ customer: { name: '' } }))).toBe('CUSTOMER_REQUIRED');
  });

  it('pickup flow new → preparing → ready → handed over: underlying statuses, customer message, attribution, one audit entry per change, replay and backwards refused', async () => {
    const w = await world();
    const o: any = (await w.create({ requestId: 'p-1', paid: { method: 'cash' } })).data;
    expect(o.isPaid).toBe(true);
    const so = async () => (await h.repos.orderModel.findById(o.id).lean() as any).sellerOrders[0].status;
    expect((await w.stage(o.id, 'preparing', 's1')).data.stage).toBe('preparing');
    expect(await so()).toBe('processing');
    const ready: any = await w.stage(o.id, 'ready', 's2');
    expect([ready.data.stage, await so()]).toEqual(['ready', 'shipped']); // "shipped" = ready for pickup → the existing ready-for-pickup message
    const readyMsg = w.notify.mock.calls.map((c: any) => c[0]).find((n: any) => /ready for pickup/i.test(n.title));
    expect(readyMsg).toBeTruthy();
    expect((await w.stage(o.id, 'ready', 's3')).data.unchanged).toBe(true); // same stage again = success, nothing done
    expect((await w.stage(o.id, 'ready', 's2')).data.unchanged).toBe(true); // same requestId = no-op
    expect(await code(w.stage(o.id, 'preparing', 's4'))).toBe('STAGE_BACKWARDS');
    expect(await code(w.stage(o.id, 'out_for_delivery', 's5'))).toBe('STAGE_NOT_FOR_TYPE');
    const done: any = await w.stage(o.id, 'handed_over', 's6', {}, { employee: tok(w.s, 'manager') });
    expect([done.data.stage, await so()]).toEqual(['handed_over', 'delivered']);
    expect(done.data.log.map((l: any) => [l.stage, l.employeeId])).toEqual([['new', w.s.cashierId], ['preparing', w.s.cashierId], ['ready', w.s.cashierId], ['handed_over', w.s.managerId]]);
    const audits: any[] = await h.repos.posAuditLogModel.find({ storeId: w.s.storeId, action: 'online_order_status' }).sort({ createdAt: 1 }).lean();
    expect(audits.map((a) => a.metadata.to)).toEqual(['preparing', 'ready', 'handed_over']);
    expect(audits[2]).toMatchObject({ employeeId: w.s.managerId, deviceId: 'till-1' });
    // stock really left the shelf when it was handed over, and the reservation is gone
    const v = await w.variant();
    expect([v.stock, v.committedStock]).toEqual([8, 0]);
  });

  it('unpaid orders need the payment collected before handover; local delivery goes ready → out for delivery → delivered', async () => {
    const w = await world();
    const o: any = (await w.create({ requestId: 'd-1', type: 'local_delivery', address: { line1: '12 Garden Rd', city: 'Lahore' }, deliveryFee: 5, paid: null })).data;
    expect(o).toMatchObject({ type: 'local_delivery', shippingFee: 5, total: 205, address: '12 Garden Rd, Lahore' });
    await w.stage(o.id, 'preparing', 'a');
    expect((await w.stage(o.id, 'ready', 'b')).data.stage).toBe('ready');
    const out: any = await w.stage(o.id, 'out_for_delivery', 'c');
    expect(out.data.stage).toBe('out_for_delivery');
    expect(await code(w.stage(o.id, 'delivered', 'd'))).toBe('PAYMENT_NOT_COLLECTED');
    jest.spyOn(w.orders, 'markPaid').mockImplementation((async () => { await h.repos.orderModel.updateOne({ _id: o.id }, { $set: { isPaid: true, paymentStatus: 'paid' } }); }) as any);
    const fin: any = await w.stage(o.id, 'delivered', 'e', { collect: { method: 'cash' } });
    expect([fin.data.stage, fin.data.isPaid]).toEqual(['delivered', true]);
  });

  it('cancelling releases the reservation (manager needed; a cashier must bring an approver) and a cancelled order stays cancelled', async () => {
    const w = await world();
    const o: any = (await w.create({ requestId: 'x-1' })).data;
    expect((await w.variant()).committedStock).toBe(2);
    expect(await code(w.stage(o.id, 'cancelled', 'x1', { reason: 'customer changed mind' }))).toBe('POS_APPROVAL_REQUIRED');
    expect(await code(w.svc.setStage(req(w.s), w.s.storeId, o.id, { stage: 'cancelled', requestId: 'x2' }, w.M))).toBe('REASON_REQUIRED');
    const c: any = await w.svc.setStage(req(w.s), w.s.storeId, o.id, { stage: 'cancelled', requestId: 'x3', reason: 'customer changed mind' }, { employee: w.T.employee, approver: w.M.employee });
    expect(c.data.stage).toBe('cancelled');
    const v = await w.variant();
    expect([v.stock, v.committedStock]).toEqual([10, 0]);
    expect(await code(w.stage(o.id, 'preparing', 'x4'))).toBe('ORDER_CANCELLED');
  });

  it('cross-channel return of a till-paid order: stock goes to the till\'s location, cash comes out of the open shift, over-return refused, replay is one refund', async () => {
    const w = await world();
    const o: any = (await w.create({ requestId: 'r-1', paid: { method: 'cash' } })).data;
    await w.stage(o.id, 'ready', 'r-a'); await w.stage(o.id, 'handed_over', 'r-b');
    const before = await w.variant();
    const itemId = o.items[0].itemId;
    const ret = (over: any = {}, t: any = w.M) => w.svc.returnAtTill(req(w.s), w.s.storeId, o.id, { requestId: 'ret-1', items: [{ itemId, qty: 1 }], reasonCode: 'wrong_item', refundTo: 'cash', sessionId: w.sessionId, locationId: w.loc2, ...over }, t);
    expect(await code(ret({}, w.T))).toBe('POS_APPROVAL_REQUIRED');
    const res: any = await ret();
    expect(res.data).toMatchObject({ refundedMinor: 10000, refundTo: 'cash', restocked: true });
    expect(res.data.items[0].returnedQty).toBe(1);
    const v = await w.variant();
    expect(v.stock).toBe(before.stock + 1);
    const rows: any[] = await h.repos.variantLocationStockModel.collection.find({ variantId: w.s.variantId }).toArray();
    expect(rows.find((x) => x.locationId === w.loc2).stock).toBe(5); // 4 + 1 at the TILL's location
    const session: any = await h.repos.registerSessionModel.findById(w.sessionId).lean();
    expect(session.cashAdjustments.filter((a: any) => a.type === 'cash_out').map((a: any) => a.amount)).toEqual([100]);
    expect(((await ret()) as any).data.replay).toBe(true); // same requestId
    expect(session.cashAdjustments).toHaveLength((await h.repos.registerSessionModel.findById(w.sessionId).lean() as any).cashAdjustments.length);
    expect(await code(ret({ requestId: 'ret-2', items: [{ itemId, qty: 2 }] }))).toBe('RETURN_EXCEEDS'); // only 1 left
    const last: any = await ret({ requestId: 'ret-3' });
    expect(last.data.items[0].returnedQty).toBe(2);
    expect(await code(ret({ requestId: 'ret-4' }))).toBe('RETURN_EXCEEDS');
  });

  it('refund chain: an online-gateway order cannot be refunded in cash, a failed gateway refund changes nothing, store credit / gateway go through the order refund code', async () => {
    const w = await world();
    const o: any = (await w.create({ requestId: 'g-1', paid: { method: 'card' } })).data;
    await w.stage(o.id, 'ready', 'g-a'); await w.stage(o.id, 'handed_over', 'g-b');
    await h.repos.orderModel.updateOne({ _id: o.id }, { $set: { paymentType: 'stripe' } }); // paid online through the gateway
    const itemId = o.items[0].itemId;
    const ret = (over: any = {}) => w.svc.returnAtTill(req(w.s), w.s.storeId, o.id, { requestId: 'g-r1', items: [{ itemId, qty: 1 }], reasonCode: 'damaged', sessionId: w.sessionId, ...over }, w.M);
    expect(await code(ret({ refundTo: 'cash' }))).toBe('GATEWAY_REFUND_ONLINE_ONLY');
    const refundSpy = jest.spyOn(w.orders, 'refundOrderAsSeller').mockRejectedValueOnce(new Error('provider down'));
    expect(await code(ret({ refundTo: 'original' }))).toBe('GATEWAY_REFUND_FAILED');
    const after: any = await h.repos.orderModel.findById(o.id).lean();
    expect(after.sellerOrders[0].items[0].posReturnedQty || 0).toBe(0); // nothing claimed
    expect(after.posFulfillment.returns ?? []).toHaveLength(0);
    refundSpy.mockResolvedValueOnce({ success: true } as any);
    const ok: any = await ret({ refundTo: 'original' });
    expect(refundSpy).toHaveBeenLastCalledWith(w.s.sellerId, w.s.storeId, o.id, expect.objectContaining({ amount: 100, refundTo: 'original' }));
    expect(ok.data.refundedMinor).toBe(10000);
  });

  it('list is a delta feed (since / cursor), filters by stage and finds an order by number or by its QR', async () => {
    const w = await world();
    const a: any = (await w.create({ requestId: 'l-1' })).data;
    const b: any = (await w.create({ requestId: 'l-2', items: [{ variantId: w.s.variantId, qty: 1 }] })).data;
    // a storefront order (no posFulfillment) for pickup is listed too — it is the same store's order
    await h.repos.orderModel.collection.insertOne({ orderNumber: 'WEB-1', userId: 'u9', checkoutId: 'c9', currency: 'USD', isDelete: false, fulfillmentMethod: 'pickup', localDelivery: false, totalAmount: 50, isPaid: true, paymentType: 'stripe', shippingAddress: { recipientName: 'Web Buyer', phoneNumber: '1' }, sellerOrders: [{ storeId: w.s.storeId, sellerId: w.s.sellerId, status: 'pending', subtotal: 50, items: [{ _id: new Types.ObjectId(), name: 'Tea', quantity: 1, price: 50, totalPrice: 50, type: 'physical', productId: 'p', variantId: w.s.variantId }] }], createdAt: new Date(), updatedAt: new Date() });
    const all: any = await w.svc.list(req(w.s), w.s.storeId, {}, w.T);
    expect(all.data.items.map((x: any) => x.orderNumber).sort()).toEqual([a.orderNumber, b.orderNumber, 'WEB-1'].sort());
    expect(all.data.newCount).toBe(3);
    const web = all.data.items.find((x: any) => x.orderNumber === 'WEB-1');
    expect(web).toMatchObject({ channel: 'online', customerName: 'Web Buyer', stage: 'new' });
    const p1: any = await w.svc.list(req(w.s), w.s.storeId, { limit: '2' }, w.T);
    expect(p1.data.items).toHaveLength(2);
    const p2: any = await w.svc.list(req(w.s), w.s.storeId, { cursor: p1.data.nextCursor }, w.T);
    expect(p2.data.items).toHaveLength(1);
    await new Promise((res) => setTimeout(res, 15));
    await w.stage(a.id, 'preparing', 'l-s');
    const d: any = await w.svc.list(req(w.s), w.s.storeId, { since: all.data.serverTime }, w.T);
    expect(d.data.items.map((x: any) => [x.orderNumber, x.stage])).toEqual([[a.orderNumber, 'preparing']]);
    expect((await w.svc.list(req(w.s), w.s.storeId, { stage: 'preparing' }, w.T) as any).data.items).toHaveLength(1);
    expect(((await w.svc.lookup(req(w.s), w.s.storeId, a.qr, w.T)) as any).data.id).toBe(a.id);
    expect(((await w.svc.lookup(req(w.s), w.s.storeId, b.orderNumber.toLowerCase(), w.T)) as any).data.id).toBe(b.id);
    expect(await code(w.svc.lookup(req(w.s), w.s.storeId, 'SVXO:NOPE', w.T))).toBe('ORDER_NOT_FOUND');
    // another store's device sees nothing of this store
    const other = await seedStore(h, { stock: 1, price: 1 });
    expect(await code(w.svc.list(req(other), w.s.storeId, {}, { employee: tok(other, 'cashier') }))).toMatch(/STORE_NOT_FOUND|POS_/);
  });

  it('one inventory: a reserved pickup order and a POS sale both lower what the storefront can sell, at once', async () => {
    const w = await world();
    const pos = new PosService({ repositories: h.repos } as any, { log: jest.fn().mockResolvedValue(undefined) } as any, {} as any, { recordSale: jest.fn(), recordRefund: jest.fn() } as any);
    await w.create({ requestId: 'u-1' }); // 2 reserved
    expect(availableStock(await w.variant())).toBe(8);
    await pos.createSale(w.s.sellerId, { storeId: w.s.storeId, sessionId: w.sessionId, registerId: w.s.registerId, employeeId: w.s.cashierId, items: [{ productId: w.s.productId, variantId: w.s.variantId, qty: 3 }], paymentMethod: 'cash', amountTendered: 300, idempotencyKey: 'pos-1' } as any, undefined);
    const v = await w.variant();
    expect(availableStock(v)).toBe(5);
    expect(isPurchasableOnline(v, 5)).toBe(true);
    expect(isPurchasableOnline(v, 6)).toBe(false);
  });
});

describe('L3.1 stock leaves the order\'s own location', () => {
  const locRows = async (w: Awaited<ReturnType<typeof world>>) => {
    const rows: any[] = await h.repos.variantLocationStockModel.collection.find({ variantId: w.s.variantId }).toArray();
    return { a: rows.find((x) => x.locationId === w.loc1).stock as number, b: rows.find((x) => x.locationId === w.loc2).stock as number };
  };

  it('two locations, pickup at B: when it is ready B is decremented, A is untouched, the reservation is released in the same update', async () => {
    const w = await world();
    const o: any = (await w.create({ requestId: 'b-1', locationId: w.loc2, paid: { method: 'cash' } })).data;
    expect(o.locationId).toBe(w.loc2);
    expect(await locRows(w)).toEqual({ a: 6, b: 4 }); // reserved only: no location moved yet
    expect((await w.variant()).committedStock).toBe(2);
    await w.stage(o.id, 'ready', 'b-r');
    expect(await locRows(w)).toEqual({ a: 6, b: 2 });
    const v = await w.variant();
    expect(v.stock).toBe(8);
    expect(v.committedStock).toBe(0);
  });

  it('B holds fewer units than the order needs: B goes to 0 and A is still never touched', async () => {
    const w = await world();
    await h.repos.variantLocationStockModel.collection.updateOne({ variantId: w.s.variantId, locationId: w.loc2 }, { $set: { stock: 1 } });
    const o: any = (await w.create({ requestId: 'b-2', locationId: w.loc2, items: [{ variantId: w.s.variantId, qty: 3 }], paid: { method: 'cash' } })).data;
    await w.stage(o.id, 'ready', 'b-r2');
    expect(await locRows(w)).toEqual({ a: 6, b: 0 });
  });

  it('cancelling releases the reservation and moves no location stock (A and B unchanged)', async () => {
    const w = await world();
    const o: any = (await w.create({ requestId: 'b-3', locationId: w.loc2 })).data;
    expect((await w.variant()).committedStock).toBe(2);
    await w.stage(o.id, 'cancelled', 'b-c', { reason: 'customer changed mind' }, w.M);
    expect((await w.variant()).committedStock).toBe(0);
    expect(await locRows(w)).toEqual({ a: 6, b: 4 });
    expect((await w.variant()).stock).toBe(10);
  });

  it('a till-created order uses the till\'s location (the default one when none is named) and records it', async () => {
    const w = await world();
    const o: any = (await w.create({ requestId: 'b-4', locationId: undefined, paid: { method: 'cash' } })).data;
    expect(o.locationId).toBe(w.loc1); // default = Main shop
    await w.stage(o.id, 'ready', 'b-r4');
    expect(await locRows(w)).toEqual({ a: 4, b: 4 });
  });

  it('an order with only a pickup location NAME (storefront style) is matched to that store location', async () => {
    const w = await world();
    const o: any = (await w.create({ requestId: 'b-5', locationId: w.loc1, paid: { method: 'cash' } })).data;
    await h.repos.orderModel.collection.updateOne({ _id: new Types.ObjectId(o.id) }, { $set: { 'posFulfillment.locationId': null, fulfilmentLocationId: null, 'pickupLocation.name': 'Warehouse' } });
    await w.stage(o.id, 'ready', 'b-r5');
    expect(await locRows(w)).toEqual({ a: 6, b: 2 });
  });
});

describe('L3.1 variant stock + reservation + location row move in ONE transaction', () => {
  it('the three writes share one session; a failing location write rolls the variant update back (nothing half-moved)', async () => {
    const w = await world();
    const o: any = (await w.create({ requestId: 'tx-1', locationId: w.loc2, paid: { method: 'cash' } })).data;
    const r: any = h.repos;
    // (1) both writes carry the same session
    const sessions: any[] = [];
    const vSpy: any = jest.spyOn(r.productVariantModel, 'updateOne');
    const lSpy: any = jest.spyOn(r.variantLocationStockModel, 'updateOne');
    lSpy.mockRejectedValueOnce(new Error('boom: location write failed'));
    // (2) the location write fails inside the transaction → the order is not moved on and the variant is untouched
    await expect(w.stage(o.id, 'ready', 'tx-r')).rejects.toThrow(/boom/);
    const failedVariantCall = vSpy.mock.calls.find((c: any[]) => c[2]?.session) as any[];
    expect(failedVariantCall).toBeTruthy(); // the variant update ran inside a session (a real transaction on the replica-set harness)
    sessions.push(failedVariantCall![2].session);
    const v1 = await w.variant();
    expect(v1.stock).toBe(10);
    expect(v1.committedStock).toBe(2);
    const rows: any[] = await h.repos.variantLocationStockModel.collection.find({ variantId: w.s.variantId }).toArray();
    expect(rows.find((x) => x.locationId === w.loc2).stock).toBe(4);
    // (3) a second order: the variant update and the location update share ONE session, and all three numbers move together
    //     (note: the order's own status is claimed before the stock moves — existing behaviour; the transaction makes the STOCK side all-or-nothing)
    vSpy.mockClear(); lSpy.mockClear();
    const o2: any = (await w.create({ requestId: 'tx-2', locationId: w.loc2, paid: { method: 'cash' } })).data;
    vSpy.mockClear(); lSpy.mockClear();
    await w.stage(o2.id, 'ready', 'tx-r2');
    const vCall = vSpy.mock.calls.find((c: any[]) => c[2]?.session) as any[];
    const lCall = lSpy.mock.calls.find((c: any[]) => c[2]?.session) as any[];
    expect(vCall[2].session).toBe(lCall[2].session);
    const v2 = await w.variant();
    expect(v2.stock).toBe(8);
    expect(v2.committedStock).toBe(2); // the first order's reservation is still held (its stock move rolled back)
    const rows2: any[] = await h.repos.variantLocationStockModel.collection.find({ variantId: w.s.variantId }).toArray();
    expect(rows2.find((x) => x.locationId === w.loc2).stock).toBe(2);
    expect(rows2.find((x) => x.locationId === w.loc1).stock).toBe(6);
    vSpy.mockRestore(); lSpy.mockRestore();
  });
});

describe('L3.1 tax on till-created orders follows the POS-sale / storefront rule (one rounding for the whole order)', () => {
  /** three lines of 0.10 at 5%: per line 0.005 → 0.01 each = 0.03; per order 0.015 → 0.02 (what a POS sale charges). */
  async function threeLines() {
    const w = await world();
    const r: any = h.repos;
    await r.posSettingsModel.updateOne({ storeId: w.s.storeId }, { $set: { taxRate: 0.05 } }, { upsert: true });
    await r.productVariantModel.collection.updateOne({ _id: new Types.ObjectId(w.s.variantId) }, { $set: { price: 0.1 } });
    const base: any = await r.productVariantModel.collection.findOne({ _id: new Types.ObjectId(w.s.variantId) });
    const ids = [w.s.variantId];
    for (const n of [2, 3]) {
      const id = new Types.ObjectId();
      const { _id, barcode, sku, ...rest } = base;
      await r.productVariantModel.collection.insertOne({ ...rest, _id: id, sku: `${sku}-${n}` });
      ids.push(String(id));
    }
    return { w, ids };
  }

  it('three 0.10 lines at 5%: the order tax is 0.02 (one rounding), not 0.03; the lines add up to it; total = subtotal + tax', async () => {
    const { w, ids } = await threeLines();
    const o: any = (await w.create({ requestId: 't-1', items: ids.map((variantId) => ({ variantId, qty: 1 })) })).data;
    expect(o).toMatchObject({ subtotal: 0.3, tax: 0.02, total: 0.32 });
    const doc: any = await h.repos.orderModel.findById(o.id).lean();
    expect(doc.taxAmount).toBe(0.02);
    const lineTax = (doc.sellerOrders[0].items as any[]).reduce((s, i) => Math.round((s + (i.taxUSD || 0)) * 100) / 100, 0);
    expect(lineTax).toBe(0.02);
  });

  it('the same cart rung up as a POS sale gets the same tax (the two channels agree to the minor unit)', async () => {
    const { w, ids } = await threeLines();
    const totals = (await import('./pos-money.util')).computeTotals(ids.map(() => ({ price: 0.1, qty: 1 })), { exp: 2, taxRate: 0.05 });
    const o: any = (await w.create({ requestId: 't-2', items: ids.map((variantId) => ({ variantId, qty: 1 })) })).data;
    expect(o.tax).toBe(totals.tax);
    expect(o.total).toBe(totals.total);
  });

  it('allocateTax splits by largest remainder and always sums to the order tax', async () => {
    const { allocateTax } = await import('./pos-online-orders.service');
    const items = [{ lineM: 10, taxM: 0 }, { lineM: 10, taxM: 0 }, { lineM: 10, taxM: 0 }];
    allocateTax(items, 2, 30);
    expect(items.map((i) => i.taxM).reduce((a, b) => a + b, 0)).toBe(2);
    const odd = [{ lineM: 333, taxM: 0 }, { lineM: 333, taxM: 0 }, { lineM: 334, taxM: 0 }];
    allocateTax(odd, 100, 1000);
    expect(odd.map((i) => i.taxM).reduce((a, b) => a + b, 0)).toBe(100);
    const none = [{ lineM: 10, taxM: 5 }];
    allocateTax(none, 0, 10);
    expect(none[0].taxM).toBe(0);
  });
});

describe('L3.4 courier (ship) orders at the till', () => {
  /** a storefront-style courier order: no till record, shipping address, reserved stock */
  async function courier(w: Awaited<ReturnType<typeof world>>, over: any = {}) {
    const o: any = (await w.create({ requestId: `ship-${Math.random()}`, type: 'ship', address: { line1: '5 Main', city: 'Lahore' }, paid: { method: 'other' }, ...over })).data;
    await h.repos.orderModel.updateOne({ _id: o.id }, { $set: { posFulfillment: null, channel: 'online' } });
    return o;
  }
  const loc = async (w: any) => ({ a: (await h.repos.variantLocationStockModel.collection.findOne({ variantId: w.s.variantId, locationId: w.loc1 }) as any).stock, b: (await h.repos.variantLocationStockModel.collection.findOne({ variantId: w.s.variantId, locationId: w.loc2 }) as any).stock });

  it('scope=all lists every storefront order (courier included, filterable by type); the old selection is unchanged without it', async () => {
    const w = await world();
    const pick: any = (await w.create({ requestId: 'k-1' })).data;
    const ship: any = await courier(w);
    const old: any = await w.svc.list(req(w.s), w.s.storeId, {}, w.T);
    expect(old.data.items.map((x: any) => x.orderNumber)).toEqual([pick.orderNumber]);
    const all: any = await w.svc.list(req(w.s), w.s.storeId, { scope: 'all' }, w.T);
    expect(all.data.items.map((x: any) => [x.orderNumber, x.type]).sort()).toEqual([[pick.orderNumber, 'pickup'], [ship.orderNumber, 'ship']].sort());
    expect(all.data.newCount).toBe(2);
    const onlyShip: any = await w.svc.list(req(w.s), w.s.storeId, { scope: 'all', type: 'ship' }, w.T);
    expect(onlyShip.data.items.map((x: any) => x.type)).toEqual(['ship']);
    const onlyPick: any = await w.svc.list(req(w.s), w.s.storeId, { scope: 'all', type: 'pickup' }, w.T);
    expect(onlyPick.data.items.map((x: any) => x.type)).toEqual(['pickup']);
  });

  it('new → packing → ready to ship → shipped (courier + tracking) → delivered: underlying statuses, location pinned, stock leaves ONE location at "shipped"', async () => {
    const w = await world();
    const o = await courier(w);
    const so = async () => (await h.repos.orderModel.findById(o.id).lean() as any);
    expect((await w.stage(o.id, 'preparing', 'c1')).data.stage).toBe('preparing');
    expect((await so()).sellerOrders[0].status).toBe('processing');
    expect((await so()).posFulfillment.locationId).toBe(w.loc1); // the store's default location, pinned
    const ready: any = await w.stage(o.id, 'ready', 'c2');
    expect(ready.data.stage).toBe('ready');
    expect((await so()).sellerOrders[0].status).toBe('processing'); // nothing left the shelf yet
    expect(await loc(w)).toEqual({ a: 6, b: 4 });
    const shipped: any = await w.stage(o.id, 'out_for_delivery', 'c3', { tracking: { carrier: ' TCS ', trackingNumber: 'TRK-77' } });
    expect(shipped.data.stage).toBe('out_for_delivery');
    const d = await so();
    expect(d.sellerOrders[0].status).toBe('shipped');
    expect(JSON.stringify(d.sellerOrders[0])).toContain('TRK-77');
    expect(JSON.stringify(d.sellerOrders[0])).toContain('TCS');
    expect(await loc(w)).toEqual({ a: 4, b: 4 }); // only the pinned location moved
    expect((await w.variant()).committedStock).toBe(0);
    const done: any = await w.stage(o.id, 'delivered', 'c4');
    expect(done.data.stage).toBe('delivered');
    expect((await so()).sellerOrders[0].status).toBe('delivered');
  });

  it('tracking is optional (courier / number default), a chosen location is used, an unknown one refused, cancelling a courier order releases the reservation', async () => {
    const w = await world();
    const a = await courier(w);
    const s1: any = await w.stage(a.id, 'out_for_delivery', 'd1', { locationId: w.loc2 });
    expect(s1.data.stage).toBe('out_for_delivery');
    expect(await loc(w)).toEqual({ a: 6, b: 2 }); // the till chose the warehouse
    const b = await courier(w, { paid: null });
    expect(await code(w.stage(b.id, 'preparing', 'd2', { locationId: String(new Types.ObjectId()) }))).toBe('LOCATION_INVALID');
    const reserved = (await w.variant()).committedStock;
    await w.stage(b.id, 'cancelled', 'd3', { reason: 'customer asked' }, w.M);
    expect((await w.variant()).committedStock).toBe(reserved - 2);
  });

  it('an old order that already has a till record keeps working; stage order is enforced for courier (no packing after shipped)', async () => {
    const w = await world();
    const o: any = (await w.create({ requestId: 'e-1', type: 'ship', address: { line1: 'x', city: 'y' }, paid: { method: 'cash' } })).data;
    await w.stage(o.id, 'out_for_delivery', 'e2');
    expect(await code(w.stage(o.id, 'preparing', 'e3'))).toBe('STAGE_BACKWARDS');
    expect((await w.stage(o.id, 'delivered', 'e4')).data.stage).toBe('delivered');
  });
});

describe('L3.5 cancelling PAID orders from the till', () => {
  const session = async (w: any) => (await h.repos.registerSessionModel.findById(w.sessionId).lean() as any);
  const cashOuts = async (w: any) => ((await session(w)).cashAdjustments ?? []).filter((c: any) => c.type === 'cash_out');
  const cancel = (w: any, id: string, rid: string, extra: any = {}) => w.stage(id, 'cancelled', rid, { reason: 'customer asked', ...extra }, w.M);

  it('the exact failing case: a PAID courier order (online, no till record) is cancelled — no "modified by someone else", stock released', async () => {
    const w = await world();
    const o: any = (await w.create({ requestId: 'f-1', type: 'ship', address: { line1: '5 Main', city: 'Lahore' }, paid: { method: 'cash' } })).data;
    await h.repos.orderModel.updateOne({ _id: o.id }, { $set: { posFulfillment: null, channel: 'online', 'sellerOrders.0.items.0.refundedAmount': 0 } });
    const reserved = (await w.variant()).committedStock;
    const r: any = await cancel(w, o.id, 'f-2');
    expect(r.data.stage).toBe('cancelled');
    expect((await w.variant()).committedStock).toBe(reserved - 2);
  });

  it('paid in CASH at the till → the refund is paid out of the open shift (cash-out), approval needed, reservation released', async () => {
    const w = await world();
    const o: any = (await w.create({ requestId: 'g-1', paid: { method: 'cash' } })).data;
    expect(await code(w.stage(o.id, 'cancelled', 'g-0', { reason: 'x' }))).toBe('POS_APPROVAL_REQUIRED'); // a cashier needs a manager
    const r: any = await cancel(w, o.id, 'g-2');
    expect(r.data.stage).toBe('cancelled');
    expect(r.data.refund).toMatchObject({ mode: 'cash', amount: 200 });
    const out = await cashOuts(w);
    expect(out).toHaveLength(1);
    expect(out[0].amount).toBe(200);
    expect((await w.variant()).committedStock).toBe(0);
    expect((await cancel(w, o.id, 'g-2')).data.unchanged).toBe(true); // a retry does not pay twice
    expect(await cashOuts(w)).toHaveLength(1);
  });

  it('paid in cash but no open shift → refused before anything changes', async () => {
    const w = await world();
    const o: any = (await w.create({ requestId: 'h-1', paid: { method: 'cash' } })).data;
    await h.repos.registerSessionModel.updateOne({ _id: w.sessionId }, { $set: { status: 'closed' } });
    expect(await code(cancel(w, o.id, 'h-2'))).toBe('NO_OPEN_SHIFT');
    const d: any = await h.repos.orderModel.findById(o.id).lean();
    expect([d.sellerOrders[0].status, (await w.variant()).committedStock]).toEqual(['pending', 2]);
  });

  it('paid online (gateway) → refund goes to the original payment with a clear note, NO cash out', async () => {
    const w = await world();
    const o: any = (await w.create({ requestId: 'i-1', type: 'ship', address: { line1: '1', city: 'x' }, paid: { method: 'other' } })).data;
    await h.repos.orderModel.updateOne({ _id: o.id }, { $set: { posFulfillment: null, channel: 'online', paymentType: 'stripe' } });
    (h.repos as any).paymentTransactionModel = { findOne: async () => null, collection: { deleteMany: async () => undefined } }; // no real Stripe in the harness: the gateway call is skipped, the till's answer is what is under test
    const r: any = await cancel(w, o.id, 'i-2');
    expect(r.data.stage).toBe('cancelled');
    expect(r.data.refund.mode).toBe('gateway');
    expect(r.data.refund.note).toMatch(/original payment/i);
    expect(await cashOuts(w)).toHaveLength(0);
    expect((await w.variant()).committedStock).toBe(0);
    delete (h.repos as any).paymentTransactionModel;
  });

  it('card paid at the till → manual refund note, nothing from the drawer; unpaid (COD) → plain cancel', async () => {
    const w = await world();
    const c: any = (await w.create({ requestId: 'j-1', paid: { method: 'card' } })).data;
    const rc: any = await cancel(w, c.id, 'j-2');
    expect(rc.data.refund.mode).toBe('manual');
    const u: any = (await w.create({ requestId: 'j-3', paid: null })).data;
    const ru: any = await cancel(w, u.id, 'j-4');
    expect(ru.data.refund.mode).toBe('none');
    expect(await cashOuts(w)).toHaveLength(0);
    expect((await w.variant()).committedStock).toBe(0);
  });

  it('shipping details: courier, number, shipped time and who shipped are on the row', async () => {
    const w = await world();
    const o: any = (await w.create({ requestId: 'k-1', type: 'ship', address: { line1: '5 Main', city: 'Lahore' }, paid: { method: 'other' } })).data;
    expect(o.shipping).toBeNull();
    const s: any = await w.stage(o.id, 'out_for_delivery', 'k-2', { tracking: { carrier: 'TCS', trackingNumber: 'T-9' } });
    expect(s.data.shipping).toMatchObject({ carrier: 'TCS', trackingNumber: 'T-9', shippedById: w.s.cashierId });
    expect(s.data.shipping.shippedAt).toBeTruthy();
    const list: any = await w.svc.list(req(w.s), w.s.storeId, { scope: 'all' }, w.T);
    expect(list.data.items[0].shipping.trackingNumber).toBe('T-9');
  });
});
