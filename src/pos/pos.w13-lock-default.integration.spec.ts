/* eslint-disable prettier/prettier */
import 'reflect-metadata';
import * as jwt from 'jsonwebtoken';
import * as schema from '@/database/schema';
import { PosService } from './pos.service';
import { PosAuthorizer } from './pos-authorizer.service';
import { ALERT_DEFAULTS, PosStoreSettingsService, RECEIPT_DEFAULTS } from './pos-store-settings.service';
import { MongoHarness, seedStore, startMongoHarness } from './testing/mongo-harness';
import { seedNewStorePosDefaults } from './pos-new-store-defaults';

/** W-FIX-13: lockOnBackground defaults to true for NEW stores only. */
jest.setTimeout(300_000);
let h: MongoHarness; let st: PosStoreSettingsService; let r: any;
beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret';
  h = await startMongoHarness();
  Object.assign(h.repos, { posAuditSealModel: h.conn.model(schema.PosAuditSeal.name, schema.PosAuditSealSchema) });
  r = h.repos;
  const dbs: any = { repositories: r };
  const pos = new PosService(dbs, { log: jest.fn() } as any, {} as any, { recordSale: jest.fn(), recordRefund: jest.fn() } as any);
  st = new PosStoreSettingsService(dbs, pos, new PosAuthorizer(dbs, pos));
});
afterAll(async () => { await h?.stop(); });
type Seed = Awaited<ReturnType<typeof seedStore>>;
const owner = (s: Seed) => ({ user: { userId: s.sellerId, role: 'seller' } });
const lock = async (s: Seed) => ((await st.get(owner(s), s.storeId, {})).data.security.lockOnBackground);

it('a new store (seeded at creation) → lockOnBackground true; the owner can still turn it off and it stays off', async () => {
  const s = await seedStore(h);
  await seedNewStorePosDefaults(r, s.storeId);
  expect(await lock(s)).toBe(true);
  await st.update(owner(s), s.storeId, { security: { lockOnBackground: false } }, {});
  expect(await lock(s)).toBe(false);
  await seedNewStorePosDefaults(r, s.storeId); // never overwrites a saved value
  expect(await lock(s)).toBe(false);
});

it('an existing store with no saved value / no settings row → still false (also after the lazy row creation on first read)', async () => {
  const s = await seedStore(h);
  expect(await r.posSettingsModel.countDocuments({ storeId: s.storeId })).toBe(0);
  expect(await lock(s)).toBe(false);
  expect(await lock(s)).toBe(false);
  expect(await r.posSettingsModel.countDocuments({ storeId: s.storeId })).toBe(1);
});

it('a saved value is never overwritten by the new-store seed (true stays true, false stays false)', async () => {
  const a = await seedStore(h); const b = await seedStore(h);
  await r.posSettingsModel.create({ storeId: a.storeId, securityPrefs: { lockOnBackground: false } });
  await r.posSettingsModel.create({ storeId: b.storeId, securityPrefs: { lockOnBackground: true } });
  await seedNewStorePosDefaults(r, a.storeId); await seedNewStorePosDefaults(r, b.storeId);
  expect([await lock(a), await lock(b)]).toEqual([false, true]);
});

it('the seed never throws (store creation must not fail)', async () => {
  await expect(seedNewStorePosDefaults({ posSettingsModel: { updateOne: () => { throw new Error('db down'); } } }, 'x')).resolves.toBeUndefined();
  await expect(seedNewStorePosDefaults(undefined, 'x')).resolves.toBeUndefined();
});
