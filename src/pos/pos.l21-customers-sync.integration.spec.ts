/* eslint-disable prettier/prettier */
import 'reflect-metadata';
import * as jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import * as schema from '@/database/schema';
import { PosService } from './pos.service';
import { PosAuthorizer } from './pos-authorizer.service';
import { PosCustomerCore } from './pos-customer-core.service';
import { PosCustomersService } from './pos-customers.service';
import { MongoHarness, seedStore, startMongoHarness } from './testing/mongo-harness';
import { StoreCreditService } from '../store-credit/store-credit.service';
import { StoreCreditTransactionSchema } from '../store-credit/schemas/store-credit-transaction.schema';
import { moneyContractViolations } from './testing/money-contract';

/** L2.1 — the customers delta-sync feed of the till's offline customer cache. */
jest.setTimeout(300_000);
let h: MongoHarness; let svc: PosService; let r: any; let cust: PosCustomersService; let credit: StoreCreditService;
beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret';
  h = await startMongoHarness();
  Object.assign(h.repos, {
    loyaltyProgramModel: h.conn.model(schema.LoyaltyProgram.name, schema.LoyaltyProgramSchema), loyaltyMemberModel: h.conn.model(schema.LoyaltyMember.name, schema.LoyaltyMemberSchema), loyaltyTransactionModel: h.conn.model(schema.LoyaltyTransaction.name, schema.LoyaltyTransactionSchema),
    storeCreditTransactionModel: h.conn.model('StoreCreditTransaction', StoreCreditTransactionSchema),
  });
  r = h.repos;
  const dbs: any = { repositories: r };
  credit = new StoreCreditService(dbs, { log: jest.fn() } as any, { notify: jest.fn().mockResolvedValue(undefined) } as any);
  const core = new PosCustomerCore(dbs, credit);
  svc = new PosService(dbs, { log: jest.fn().mockResolvedValue(undefined) } as any, {} as any, { recordSale: jest.fn(), recordRefund: jest.fn() } as any, undefined, undefined, core);
  cust = new PosCustomersService(dbs, svc, new PosAuthorizer(dbs, svc), core);
});
afterAll(async () => { delete process.env.STORE_CREDIT_LEDGER; await h?.stop(); });
beforeEach(() => { process.env.STORE_CREDIT_LEDGER = 'new'; });

type Seed = Awaited<ReturnType<typeof seedStore>>;
const tok = (s: Seed, who: 'manager' | 'cashier') => jwt.sign({ employeeId: who === 'manager' ? s.managerId : s.cashierId, storeId: s.storeId, role: who, type: 'pos_employee' }, 'test-secret', { expiresIn: '1h' });
const dev = (s: Seed) => ({ user: { userId: s.sellerId, role: 'seller', posDevice: { deviceId: 'd1', storeId: s.storeId } } });
const code = async (p: Promise<any>) => { try { await p; return null; } catch (e: any) { return e?.response?.code ?? e?.message ?? 'error'; } };

describe('L2.1 customers delta sync', () => {
  it('pages by keyset without skipping or repeating, carries last-known balances + price book, tombstones deletions, and the same phone dedupes', async () => {
    const s = await seedStore(h, { stock: 5, price: 10 });
    const t = { employee: tok(s, 'cashier') };
    const make = async (name: string, phone: string) => (await cust.create(dev(s), s.storeId, { name, phone }, t)).data;
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await make(`Cust ${i}`, `0300111000${i}`)).id);
    // an offline-created customer arriving twice (a retry / another till) is the SAME person
    const again = await cust.create(dev(s), s.storeId, { name: 'Cust 0 again', phone: '03001110000' }, t);
    expect(again.data.id).toBe(ids[0]);
    await r.posCustomerModel.updateOne({ _id: ids[1] }, { $set: { priceBookId: 'book-9' } });

    const p1: any = await cust.syncDelta(dev(s), s.storeId, { limit: 2 }, t);
    expect(p1.data.items).toHaveLength(2);
    expect(p1.data.hasMore).toBe(true);
    const p2: any = await cust.syncDelta(dev(s), s.storeId, { limit: 2, cursor: p1.data.nextCursor }, t);
    const p3: any = await cust.syncDelta(dev(s), s.storeId, { limit: 2, cursor: p2.data.nextCursor }, t);
    const all = [...p1.data.items, ...p2.data.items, ...p3.data.items];
    expect(all.map((c: any) => c.id).sort()).toEqual([...ids].sort());
    expect(p3.data.hasMore).toBe(false);
    expect(all.find((c: any) => c.id === ids[1])).toMatchObject({ priceBookId: 'book-9', name: 'Cust 1', phone: '03001110001', deleted: false });
    expect(all[0]).toHaveProperty('loyaltyPoints');
    expect(all[0]).toHaveProperty('creditBalanceMinor');

    // later changes only: an edit and a deletion come back, nothing else
    const cursor = p3.data.nextCursor;
    await new Promise((res) => setTimeout(res, 15));
    await r.posCustomerModel.updateOne({ _id: ids[2] }, { $set: { name: 'Renamed' } });
    await r.posCustomerModel.updateOne({ _id: ids[3] }, { $set: { isDelete: true } });
    const d: any = await cust.syncDelta(dev(s), s.storeId, { cursor }, t);
    expect(d.data.items.map((c: any) => [c.id, c.deleted, c.name])).toEqual([[ids[2], false, 'Renamed'], [ids[3], true, undefined]]);
    expect(await code(cust.syncDelta(dev(s), s.storeId, { cursor: 'junk' }, t))).toBe('CURSOR_INVALID');
    // `since` (ISO) starts from a saved time
    const s2: any = await cust.syncDelta(dev(s), s.storeId, { since: new Date(Date.now() + 60_000).toISOString() }, t);
    expect(s2.data.items).toHaveLength(0);
  });
});
