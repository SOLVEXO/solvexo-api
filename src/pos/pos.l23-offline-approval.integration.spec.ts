/* eslint-disable prettier/prettier */
import * as bcrypt from 'bcryptjs';
import { createHmac } from 'crypto';
import { PosService } from './pos.service';
import { runInDeviceScope } from './pos-device-scope';
import { MongoHarness, seedStore, startMongoHarness } from './testing/mongo-harness';

/** L2.3 — offline manager approval: signed approval token judged at sync, recorded, audited, listed for the owner; returned-quantity delta. */
jest.setTimeout(120_000);
let h: MongoHarness;
beforeAll(async () => { process.env.JWT_SECRET = 'test-secret'; h = await startMongoHarness(); });
afterAll(async () => { await h?.stop(); });
beforeEach(async () => { await h.reset(); });

const svc = () => new PosService({ repositories: h.repos } as any, { log: jest.fn().mockResolvedValue(undefined) } as any, {} as any, { recordSale: jest.fn(), recordRefund: jest.fn() } as any);
const code = async (p: Promise<any>) => { try { await p; return null; } catch (e: any) { return e?.response?.code ?? e?.message ?? 'error'; } };

async function world() {
  const s = await seedStore(h, { stock: 10, price: 100 });
  const sv = svc();
  const pin = await bcrypt.hash('4321', 4);
  await h.repos.employeeModel.collection.updateOne({ _id: new (require('mongoose').Types.ObjectId)(s.managerId) }, { $set: { pin, status: 'active' } });
  const sess: any = await sv.openSession(s.sellerId, { storeId: s.storeId, registerId: s.registerId, employeeId: s.cashierId, openingCash: 0 } as any);
  const sessionId = String(sess.data._id);
  const device = { storeId: s.storeId, deviceId: 'till-1' };
  const sync: any = await runInDeviceScope(device, () => sv.offlineApproverSync(s.storeId));
  const mgr = sync.data.approvers.find((a: any) => a.employeeId === s.managerId);
  // exactly what the till does after a correct PIN offline
  const mint = (over: any = {}, key = Buffer.from(sync.data.deviceKey, 'base64')) => {
    const payload = Buffer.from(JSON.stringify({ e: s.managerId, s: s.storeId, t: Date.now() - 60_000, n: `n-${Math.random()}`, p: mgr.pinVersion, ...over })).toString('base64url');
    return `offapp.${payload}.${createHmac('sha256', key).update(payload).digest('base64url')}`;
  };
  const sale = (token: string, key: string) => runInDeviceScope(device, () => sv.createSale(s.sellerId, {
    storeId: s.storeId, sessionId, registerId: s.registerId, employeeId: s.cashierId, paymentMethod: 'cash', amountTendered: 200, discount: 10,
    items: [{ productId: s.productId, variantId: s.variantId, qty: 1 }], idempotencyKey: key, offline: true, clientCreatedAt: new Date(Date.now() - 30_000).toISOString(),
  } as any, token));
  return { s, sv, sync, mgr, mint, sale, device };
}

describe('L2.3 offline manager approval (server side)', () => {
  it('sync lists managers + a device key but never a PIN or hash', async () => {
    const w = await world();
    const json = JSON.stringify(w.sync);
    expect(json).not.toContain('$2');
    expect(w.mgr).toMatchObject({ role: 'manager', active: true, email: 'm@x.com' });
    expect(w.mgr.pinVersion).toHaveLength(16);
  });

  it('a signed approval authorises the discount, is recorded on the sale (approvedOffline) and audited once; the owner review lists it', async () => {
    const w = await world();
    const t = w.mint();
    const res: any = await w.sale(t, 'k-1');
    const sale: any = await h.repos.saleModel.findOne({ idempotencyKey: 'k-1' }).lean();
    expect(res.data).toBeTruthy();
    expect(sale).toMatchObject({ approvedBy: w.s.managerId, approvedOffline: true });
    await w.sale(t, 'k-1'); // replay
    const audits = await h.repos.posAuditLogModel.find({ storeId: w.s.storeId, action: 'offline_approval_used' }).lean();
    expect(audits).toHaveLength(1);
    expect((audits[0] as any).employeeId).toBe(w.s.managerId);
    const review: any = await w.sv.offlineApprovalsReview(w.s.sellerId, w.s.storeId, {});
    expect(review.data.pagination.total).toBe(1);
  });

  it('forged, other-device, tampered and wrong-store approvals are refused', async () => {
    const w = await world();
    expect(await code(w.sale(w.mint({}, Buffer.from('not-the-key')), 'k-2'))).toMatch(/PIN session|manager/i);
    const t = w.mint();
    const [a, b, c] = t.split('.');
    const tampered = `${a}.${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(b, 'base64url').toString()), e: w.s.cashierId })).toString('base64url')}.${c}`;
    expect(await code(w.sale(tampered, 'k-3'))).toMatch(/PIN session|manager/i);
    const other: any = await runInDeviceScope({ storeId: w.s.storeId, deviceId: 'till-2' }, () => w.sv.offlineApproverSync(w.s.storeId));
    const fromOther = w.mint({}, Buffer.from(other.data.deviceKey, 'base64'));
    expect(await code(w.sale(fromOther, 'k-4'))).toMatch(/PIN session|manager/i); // key of another till
  });

  it('a deactivated approver, a changed PIN or a removed manager is refused at sync (the row is parked), and a cashier cannot approve', async () => {
    const w = await world();
    const oid = new (require('mongoose').Types.ObjectId)(w.s.managerId);
    const t = w.mint();
    await h.repos.employeeModel.collection.updateOne({ _id: oid }, { $set: { status: 'inactive' } });
    expect(await code(w.sale(t, 'k-5'))).toMatch(/PIN session|manager/i);
    expect(await h.repos.saleModel.countDocuments({ idempotencyKey: 'k-5' })).toBe(0);
    await h.repos.employeeModel.collection.updateOne({ _id: oid }, { $set: { status: 'active', pin: await bcrypt.hash('9999', 4) } });
    expect(await code(w.sale(t, 'k-6'))).toMatch(/PIN session|manager/i); // PIN changed since it was approved
    await h.repos.employeeModel.collection.updateOne({ _id: oid }, { $set: { pin: await bcrypt.hash('4321', 4), role: 'cashier' } });
    expect(await code(w.sale(t, 'k-7'))).toMatch(/PIN session|manager/i);
  });

  it('an approval made after the sale or more than a day and a half before it is refused', async () => {
    const w = await world();
    expect(await code(w.sale(w.mint({ t: Date.now() + 3600_000 }), 'k-8'))).toMatch(/PIN session|manager/i);
    expect(await code(w.sale(w.mint({ t: Date.now() - 40 * 3600_000 }), 'k-9'))).toMatch(/PIN session|manager/i);
  });

  it('returnedSince lists sales that got a return, per line, within 30 days, keyed by idempotency key', async () => {
    const w = await world();
    const sale: any = (await w.sale(w.mint(), 'k-10') as any).data;
    const r: any = await w.sv.returnedSince(w.s.sellerId, w.s.storeId, {});
    expect(r.data.sales).toHaveLength(0);
    await w.sv.refundSale(w.s.sellerId, String(sale._id), { items: [{ saleItemId: String(sale.items[0]._id), qty: 1 }], reasonCode: 'wrong_item', registerId: w.s.registerId } as any, require('jsonwebtoken').sign({ employeeId: w.s.managerId, storeId: w.s.storeId, role: 'manager', type: 'pos_employee' }, 'test-secret', { expiresIn: '1h' }), 'rf-1');
    const r2: any = await w.sv.returnedSince(w.s.sellerId, w.s.storeId, {});
    expect(r2.data.sales).toEqual([{ saleId: String(sale._id), idempotencyKey: 'k-10', returned: [1] }]);
    const r3: any = await w.sv.returnedSince(w.s.sellerId, w.s.storeId, { since: r2.data.cursor });
    expect(r3.data.sales).toHaveLength(0);
  });

  it('a reprint approval with no queue row is reported later: valid → audited; forged or deactivated → recorded as rejected', async () => {
    const w = await world();
    const ok: any = await runInDeviceScope(w.device, () => w.sv.reportOfflineApproval(w.s.sellerId, w.s.storeId, { token: w.mint(), at: new Date().toISOString(), purpose: 'reprint', documentType: 'sale', documentId: 'abc' }));
    expect(ok.data.accepted).toBe(true);
    expect(await h.repos.posAuditLogModel.countDocuments({ storeId: w.s.storeId, action: 'offline_approval_reported' })).toBe(1);
    const bad: any = await runInDeviceScope(w.device, () => w.sv.reportOfflineApproval(w.s.sellerId, w.s.storeId, { token: w.mint({}, Buffer.from('x')), purpose: 'reprint' }));
    expect(bad.data.accepted).toBe(false);
    expect(await h.repos.posAuditLogModel.countDocuments({ storeId: w.s.storeId, action: 'offline_approval_rejected' })).toBe(1);
  });
});
