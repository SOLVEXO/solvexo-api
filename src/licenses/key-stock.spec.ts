process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY = process.env.INTEGRATIONS_CREDENTIALS_ENCRYPTION_KEY || 'spec-only-key';
import { LicensesService } from './licenses.service';
import { FakeModel, FakeRedis, digitalProduct, makeDb, paidOrder } from '../digital-access/testing/fake-db.kit-spec';

/** The kit's FakeModel plus the two calls key stock needs. Unique {storeId,keyHash} like the real index. */
class FakeStock extends FakeModel {
  async insertMany(docs: any[]) {
    const out: any[] = [];
    const errors: any[] = [];
    for (const d of docs) {
      if (this.rows.some((r) => r.storeId === d.storeId && r.keyHash === d.keyHash)) { errors.push({ code: 11000 }); continue; }
      out.push(await this.create(d));
    }
    if (errors.length) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000, writeErrors: errors, insertedDocs: out });
    return out;
  }
  async deleteOne(f: any) {
    const i = this.rows.findIndex((r) => Object.entries(f).every(([k, v]) => r[k] === v));
    if (i < 0) return { deletedCount: 0 };
    this.rows.splice(i, 1);
    return { deletedCount: 1 };
  }
}

function setup(opts: { items?: number } = {}) {
  const k = makeDb();
  const keys = new FakeModel({ status: 'active', activations: [] });
  const stock = new FakeStock({ status: 'available', orderItemId: null });
  const redis = new FakeRedis();
  k.productModel.rows.push(digitalProduct({ digital: { ...digitalProduct().digital, keyStock: { enabled: true }, licenseKeys: { enabled: false, activationLimit: 1 } } }));
  (k.orderModel as any).aggregate = async () => [{ n: k.orderModel.rows.filter((o: any) => o.isPaid).length }];
  const mailed: any[] = [];
  const mailer = { licenseKeyIssued: async (...a: any[]) => { mailed.push(a); } };
  const svc = new LicensesService(k.db, redis as any, keys as any, mailer as any, stock as any);
  return { ...k, keys, stock, svc, mailed };
}
const buy = (s: ReturnType<typeof setup>, orderId = 'o1', itemId = 'i1', userId = 'c1') =>
  s.orderModel.rows.push(paidOrder({ _id: orderId, userId, sellerOrders: [{ storeId: 's1', items: [{ _id: itemId, type: 'digital', productId: 'p1', status: 'pending' }] }] }));

describe('key stock (pre-loaded game keys / voucher codes)', () => {
  it('adds keys, skips duplicates and bad rows, counts available', async () => {
    const s = setup();
    const r = await s.svc.addStock('s1', 'p1', ['AAAA-1111', 'BBBB-2222', ' aaaa 1111 ', 'x', '', 'CCCC-3333']);
    expect(r.added).toBe(3);
    expect(r.duplicates).toBe(1);
    expect(r.invalid).toBe(2);
    expect(r.available).toBe(3);
    // already in the store -> duplicate again
    const r2 = await s.svc.addStock('s1', 'p1', ['BBBB-2222', 'DDDD-4444']);
    expect(r2.added).toBe(1);
    expect(r2.duplicates).toBe(1);
  });

  it('never stores keys in plain text', async () => {
    const s = setup();
    await s.svc.addStock('s1', 'p1', ['SECRET-KEY-9999']);
    expect(JSON.stringify(s.stock.rows)).not.toContain('SECRET-KEY-9999');
  });

  it('a paid order gets the oldest key; two orders never get the same key', async () => {
    const s = setup();
    await s.svc.addStock('s1', 'p1', ['KEY-ONE-1111', 'KEY-TWO-2222']);
    buy(s, 'o1', 'i1', 'c1');
    buy(s, 'o2', 'i2', 'c2');
    await s.svc.issueForOrder('o1');
    await s.svc.issueForOrder('o2');
    const a = (await s.svc.listMine('s1', 'c1'))[0];
    const b = (await s.svc.listMine('s1', 'c2'))[0];
    expect(a.key).toBe('KEY-ONE-1111');
    expect(b.key).toBe('KEY-TWO-2222');
    expect(await s.svc.availableKeys('s1', 'p1')).toBe(0);
  });

  it('is idempotent: the same item always returns the same key and uses one stock row', async () => {
    const s = setup();
    await s.svc.addStock('s1', 'p1', ['KEY-ONE-1111', 'KEY-TWO-2222']);
    buy(s);
    await s.svc.issueForOrder('o1');
    await s.svc.issueForOrder('o1');
    await s.svc.listMine('s1', 'c1');
    expect(s.keys.rows.length).toBe(1);
    expect(await s.svc.availableKeys('s1', 'p1')).toBe(1);
    // a retry after a crash (stock row sold, license row missing) returns the SAME key
    expect(await s.svc.claimStockKey('s1', 'p1', 'i1', 'o1', 'c1')).toBe('KEY-ONE-1111');
  });

  it('out of keys: nothing is issued, the order waits, and a restock serves it and mails the buyer', async () => {
    const s = setup();
    buy(s);
    await s.svc.issueForOrder('o1');
    expect(s.keys.rows.length).toBe(0);
    expect((await s.svc.stockStats('s1', 'p1')).waitingForKey).toBe(1);
    const r = await s.svc.addStock('s1', 'p1', ['LATE-KEY-0001']);
    expect(r.servedWaitingOrders).toBe(1);
    expect(s.keys.rows.length).toBe(1);
    expect(s.mailed.length).toBe(1);
    expect((await s.svc.listMine('s1', 'c1'))[0].key).toBe('LATE-KEY-0001');
  });

  it('a product without key stock and without license keys issues nothing', async () => {
    const s = setup();
    s.productModel.rows[0].digital.keyStock = { enabled: false };
    await s.svc.addStock('s1', 'p1', ['KEY-ONE-1111']);
    buy(s);
    await s.svc.issueForOrder('o1');
    expect(s.keys.rows.length).toBe(0);
  });

  it('a sold key can never be removed, an unsold one can', async () => {
    const s = setup();
    await s.svc.addStock('s1', 'p1', ['KEY-ONE-1111', 'KEY-TWO-2222']);
    buy(s);
    await s.svc.issueForOrder('o1');
    const sold = s.stock.rows.find((r: any) => r.status === 'sold');
    const free = s.stock.rows.find((r: any) => r.status === 'available');
    await expect(s.svc.removeStockKey('s1', 'p1', sold._id)).rejects.toThrow();
    expect(await s.svc.removeStockKey('s1', 'p1', free._id)).toEqual({ success: true });
  });

  it('only digital products of the same store can be stocked', async () => {
    const s = setup();
    await expect(s.svc.addStock('s2', 'p1', ['KEY-ONE-1111'])).rejects.toThrow();
    await expect(s.svc.addStock('s1', 'nope', ['KEY-ONE-1111'])).rejects.toThrow();
    await expect(s.svc.addStock('s1', 'p1', 'not an array' as any)).rejects.toThrow();
  });

  it('caps one upload at 5000 keys', async () => {
    const s = setup();
    await expect(s.svc.addStock('s1', 'p1', Array.from({ length: 5001 }, (_, i) => `KEY-${i}-ABCD`))).rejects.toThrow('At most 5000');
  });
});
