/* eslint-disable prettier/prettier */
import 'reflect-metadata';
import { createHmac } from 'crypto';
import { Types } from 'mongoose';
import { PosService } from './pos.service';
import { MongoHarness, seedStore, startMongoHarness } from './testing/mongo-harness';

/** FIX-10: employee PIN sign-in on a till with no internet. `offlogin.*` proofs are judged by the server when the sales sync. */
jest.setTimeout(300_000);
let h: MongoHarness; let svc: PosService; let r: any;
beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret';
  h = await startMongoHarness();
  r = h.repos;
  svc = new PosService({ repositories: r } as any, { log: jest.fn().mockResolvedValue(undefined) } as any, {} as any, { recordSale: jest.fn(), recordRefund: jest.fn() } as any);
});
afterAll(async () => { await h?.stop(); });

const b64 = (o: any) => Buffer.from(JSON.stringify(o)).toString('base64url');
/** Mints a token the way the till does (payload + HMAC with the per-device key; no device scope in tests → the 'owner' key). */
function mint(storeId: string, employeeId: string, pin: string | undefined | null, over: { t?: number; k?: string | undefined; n?: string; store?: string; badMac?: boolean; prefix?: string } = {}) {
  const payload = b64({ e: employeeId, s: over.store ?? storeId, t: over.t ?? Date.now(), n: over.n ?? `n${Math.random()}`, p: PosService.pinVersion(pin), ...(over.k === undefined && 'k' in over ? {} : { k: over.k ?? 'login' }) });
  const mac = createHmac('sha256', svc.offlineApprovalKey(storeId, undefined)).update(over.badMac ? payload + 'x' : payload).digest().toString('base64url');
  return `${over.prefix ?? 'offlogin'}.${payload}.${mac}`;
}
const pinOf = async (id: string) => {
  const e: any = await r.employeeModel.findById(id).select('+pin').lean();
  if (e?.pin) return e.pin as string;
  await r.employeeModel.updateOne({ _id: id }, { $set: { pin: `hash-of-${id}` } }); // the seed has no PIN hash: give it one
  return `hash-of-${id}`;
};

describe('offlogin tokens', () => {
  it('a cashier who signed in offline is recognised — but only ever as a cashier; one audit row per sign-in', async () => {
    const s = await seedStore(h, { stock: 10, price: 5 });
    const pin = await pinOf(s.cashierId);
    const tok = mint(s.storeId, s.cashierId, pin, { n: 'once' });
    const a = await svc.verifyEmployeeToken(tok, s.storeId);
    expect(a).toMatchObject({ employeeId: s.cashierId, role: 'cashier', offline: true });
    await svc.verifyEmployeeToken(tok, s.storeId, new Date());
    expect(await r.posAuditLogModel.countDocuments({ storeId: s.storeId, action: 'offline_login_used', 'metadata.nonce': 'once' })).toBe(1);
  });

  it('a manager who signed in offline is capped to cashier: it can never approve a discount, refund or void', async () => {
    const s = await seedStore(h, { stock: 10, price: 5 });
    const tok = mint(s.storeId, s.managerId, await pinOf(s.managerId));
    expect((await svc.verifyEmployeeToken(tok, s.storeId))?.role).toBe('cashier');
    await expect(svc.requireManagerEmployee(tok, s.storeId, 'apply a discount')).rejects.toThrow(/Only managers/);
  });

  it('refused: wrong MAC, another store, an approval token renamed to a login, a login token renamed to an approval, a changed PIN, a deactivated or deleted employee, too old, signed after the sale', async () => {
    const s = await seedStore(h, { stock: 10, price: 5 });
    const pin = await pinOf(s.cashierId);
    expect(await svc.verifyEmployeeToken(mint(s.storeId, s.cashierId, pin, { badMac: true }), s.storeId)).toBeNull();
    expect(await svc.verifyEmployeeToken(mint(s.storeId, s.cashierId, pin), String(new Types.ObjectId()))).toBeNull();
    expect(await svc.verifyEmployeeToken(mint(s.storeId, s.cashierId, pin, { k: undefined }), s.storeId)).toBeNull(); // no k: an approval payload under a login prefix
    const asApproval = mint(s.storeId, s.managerId, await pinOf(s.managerId), { prefix: 'offapp' });
    expect(await svc.verifyEmployeeToken(asApproval, s.storeId)).toBeNull(); // k:'login' payload under an approval prefix
    expect(await svc.verifyEmployeeToken(mint(s.storeId, s.cashierId, pin, { t: Date.now() - 37 * 3600 * 1000 }), s.storeId)).toBeNull();
    expect(await svc.verifyEmployeeToken(mint(s.storeId, s.cashierId, pin, { t: Date.now() + 3600 * 1000 }), s.storeId)).toBeNull();
    const ok = mint(s.storeId, s.cashierId, pin);
    expect(await svc.verifyEmployeeToken(ok, s.storeId)).not.toBeNull();
    await r.employeeModel.updateOne({ _id: s.cashierId }, { $set: { pin: 'a-different-hash' } });
    expect(await svc.verifyEmployeeToken(ok, s.storeId)).toBeNull(); // PIN changed since
    await r.employeeModel.updateOne({ _id: s.cashierId }, { $set: { pin } });
    expect(await svc.verifyEmployeeToken(ok, s.storeId)).not.toBeNull();
    await r.employeeModel.updateOne({ _id: s.cashierId }, { $set: { status: 'inactive' } });
    expect(await svc.verifyEmployeeToken(ok, s.storeId)).toBeNull();
    await r.employeeModel.updateOne({ _id: s.cashierId }, { $set: { status: 'active', isDelete: true } });
    expect(await svc.verifyEmployeeToken(ok, s.storeId)).toBeNull();
  });
});

describe('sales carrying the offline sign-in proof', () => {
  async function world() {
    const s = await seedStore(h, { stock: 100, price: 5, baseCurrency: 'USD' });
    const sid = String(new Types.ObjectId());
    await r.registerSessionModel.collection.insertOne({ _id: new Types.ObjectId(sid), storeId: s.storeId, registerId: s.registerId, employeeId: s.cashierId, status: 'open', openedAt: new Date(Date.now() - 3600_000), openingCash: 10, totalSales: 0, totalTransactions: 0 });
    const sell = async (over: any) => ((await svc.createSale(s.sellerId, { storeId: s.storeId, sessionId: sid, registerId: s.registerId, employeeId: s.cashierId, items: [{ productId: s.productId, variantId: s.variantId, qty: 1 }], paymentMethod: 'cash', amountTendered: 5, offline: true, localFirst: true, clientCreatedAt: new Date().toISOString(), idempotencyKey: `k${Math.random()}`, ...over } as any, undefined)) as any).data;
    return { s, sell };
  }
  it('a valid proof leaves the sale alone; a sale without any proof is as before', async () => {
    const { s, sell } = await world();
    const pin = await pinOf(s.cashierId);
    const a = await sell({ offlineLogin: mint(s.storeId, s.cashierId, pin, { t: Date.now() - 600_000 }) });
    expect((a.flags ?? []).map((f: any) => f.type)).not.toContain('offline_login_invalid');
    const b = await sell({});
    expect((b.flags ?? []).map((f: any) => f.type)).not.toContain('offline_login_invalid');
  });
  it('a proof that no longer holds (PIN changed / employee gone) or belongs to someone else parks the sale for review — the sale is still recorded', async () => {
    const { s, sell } = await world();
    const pin = await pinOf(s.cashierId);
    const t = mint(s.storeId, s.cashierId, pin, { t: Date.now() - 600_000 });
    const someoneElse = await sell({ offlineLogin: mint(s.storeId, s.managerId, await pinOf(s.managerId), { t: Date.now() - 600_000 }) });
    expect(someoneElse.flags.map((f: any) => f.type)).toContain('offline_login_invalid');
    expect(someoneElse.needsReview).toBe(true);
    await r.employeeModel.updateOne({ _id: s.cashierId }, { $set: { pin: 'changed-hash' } });
    const stale = await sell({ offlineLogin: t });
    expect(stale.flags.map((f: any) => f.type)).toContain('offline_login_invalid');
    expect(stale.needsReview).toBe(true);
    expect(stale.total).toBeGreaterThan(0);
  });
});
