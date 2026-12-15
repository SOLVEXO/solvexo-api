/* eslint-disable prettier/prettier */
import 'reflect-metadata';
import * as jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import * as barcodeUtil from '../products/barcode.util';
import { PosService } from './pos.service';
import { PosAuthorizer } from './pos-authorizer.service';
import { PosCatalogAdminService } from './pos-catalog-admin.service';
import { PosCatalogService } from './pos-catalog.service';
import { MongoHarness, oidStr, seedStore, startMongoHarness } from './testing/mongo-harness';

/** P2 on the in-memory MongoDB harness: generate / bulk-generate / check barcodes, the store-unique index, and the validation on the till's catalog writes. */
jest.setTimeout(240_000);
let h: MongoHarness; let admin: PosCatalogAdminService; let cat: PosCatalogService; let r: any;
beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret';
  h = await startMongoHarness();
  r = h.repos;
  const dbs: any = { repositories: r };
  const svc = new PosService(dbs, { log: jest.fn().mockResolvedValue(undefined) } as any, {} as any, { recordSale: jest.fn(), recordRefund: jest.fn() } as any);
  admin = new PosCatalogAdminService(dbs, svc, new PosAuthorizer(dbs, svc), {} as any, {} as any, {} as any);
  cat = new PosCatalogService(dbs as any, svc, {} as any);
  await r.productVariantModel.init(); // build the production indexes (incl. the store-unique barcode index)
});
afterAll(async () => { await h?.stop(); });
afterEach(() => jest.restoreAllMocks());

type Seed = Awaited<ReturnType<typeof seedStore>>;
const tok = (s: Seed, who: 'manager' | 'cashier') => jwt.sign({ employeeId: who === 'manager' ? s.managerId : s.cashierId, storeId: s.storeId, role: who, type: 'pos_employee' }, 'test-secret', { expiresIn: '1h' });
const device = (s: Seed) => ({ user: { userId: s.sellerId, role: 'seller', posDevice: { deviceId: 'd1', storeId: s.storeId } } });
const M = (s: Seed) => ({ employee: tok(s, 'manager') });
const C = (s: Seed) => ({ employee: tok(s, 'cashier') });
const code = async (p: Promise<any>) => { try { await p; return null; } catch (e: any) { return e?.response?.code ?? e?.message ?? 'error'; } };
const variant = async (s: Seed, o: Record<string, any> = {}) => {
  const id = oidStr();
  await r.productVariantModel.collection.insertOne({ _id: new Types.ObjectId(id), productId: s.productId, storeId: s.storeId, sku: `SKU-${id.slice(-6)}`, price: 5, stock: 5, committedStock: 0, isDelete: false, status: 'active', options: [], ...o });
  return id;
};
const barcodeOf = async (id: string) => (await r.productVariantModel.collection.findOne({ _id: new Types.ObjectId(id) }))?.barcode ?? null;
const audits = (s: Seed, action: string) => r.posAuditLogModel.find({ storeId: s.storeId, action }).lean();

describe('generate for one variant', () => {
  it('mints a valid in-store EAN-13 (prefix 2x), stores it, audits it', async () => {
    const s = await seedStore(h);
    const res = await admin.generateBarcode(device(s), s.storeId, s.variantId, M(s));
    expect(res.data.barcode).toMatch(/^2\d{12}$/);
    expect(barcodeUtil.isValidGs1(res.data.barcode)).toBe(true);
    expect(await barcodeOf(s.variantId)).toBe(res.data.barcode);
    const a = await audits(s, 'barcode_generated');
    expect(a).toHaveLength(1);
    expect(a[0].metadata).toMatchObject({ barcode: res.data.barcode, sku: 'TEA-1' });
  });

  it('NEVER overwrites an existing barcode (409 BARCODE_EXISTS, value untouched)', async () => {
    const s = await seedStore(h);
    await r.productVariantModel.collection.updateOne({ _id: new Types.ObjectId(s.variantId) }, { $set: { barcode: 'MY-OWN-CODE' } });
    expect(await code(admin.generateBarcode(device(s), s.storeId, s.variantId, M(s)))).toBe('BARCODE_EXISTS');
    expect(await barcodeOf(s.variantId)).toBe('MY-OWN-CODE');
    expect(await audits(s, 'barcode_generated')).toHaveLength(0);
  });

  it('two tills racing: exactly one wins, the other gets BARCODE_EXISTS, and the winner is not replaced', async () => {
    const s = await seedStore(h);
    const [a, b] = await Promise.allSettled([admin.generateBarcode(device(s), s.storeId, s.variantId, M(s)), admin.generateBarcode(device(s), s.storeId, s.variantId, M(s))]);
    const won = [a, b].filter((x) => x.status === 'fulfilled') as PromiseFulfilledResult<any>[];
    expect(won).toHaveLength(1);
    expect(await barcodeOf(s.variantId)).toBe(won[0].value.data.barcode);
  });

  it('a clash with another item of the store is retried with a new number (unique per store)', async () => {
    const s = await seedStore(h);
    const other = await variant(s, { barcode: '2000000000015' });
    const spy = jest.spyOn(barcodeUtil, 'generateInStoreEan13').mockReturnValueOnce('2000000000015').mockReturnValueOnce('2000000000022');
    const res = await admin.generateBarcode(device(s), s.storeId, s.variantId, M(s));
    expect(spy).toHaveBeenCalledTimes(2);
    expect(res.data.barcode).toBe('2000000000022');
    expect(await barcodeOf(other)).toBe('2000000000015');
  });

  it('gives up with a clear error when no free number is found, writing nothing', async () => {
    const s = await seedStore(h);
    await variant(s, { barcode: '2000000000015' });
    jest.spyOn(barcodeUtil, 'generateInStoreEan13').mockReturnValue('2000000000015');
    expect(await code(admin.generateBarcode(device(s), s.storeId, s.variantId, M(s)))).toBe('BARCODE_GENERATION_FAILED');
    expect(await barcodeOf(s.variantId)).toBeNull();
  });

  it('is a manager action, scoped to the store, and 404 for other stores / deleted variants', async () => {
    const s = await seedStore(h); const o = await seedStore(h);
    expect(await code(admin.generateBarcode(device(s), s.storeId, s.variantId, C(s)))).not.toBeNull(); // cashier
    expect(await code(admin.generateBarcode(device(s), s.storeId, o.variantId, M(s)))).toBe('VARIANT_NOT_FOUND'); // another store's variant
    const gone = await variant(s, { isDelete: true });
    expect(await code(admin.generateBarcode(device(s), s.storeId, gone, M(s)))).toBe('VARIANT_NOT_FOUND');
    expect(await barcodeOf(o.variantId)).toBeNull();
  });
});

describe('the store-unique index', () => {
  it('two live variants of one store cannot share a barcode; another store can; a deleted variant releases the code', async () => {
    const s = await seedStore(h); const o = await seedStore(h);
    await variant(s, { barcode: '5012345678900' });
    await expect(variant(s, { barcode: '5012345678900' })).rejects.toMatchObject({ code: 11000 });
    await expect(variant(o, { barcode: '5012345678900' })).resolves.toBeDefined();
    const dead = await variant(s, { barcode: 'CODE-X' });
    await r.productVariantModel.collection.updateOne({ _id: new Types.ObjectId(dead) }, { $set: { isDelete: true } });
    await expect(variant(s, { barcode: 'CODE-X' })).resolves.toBeDefined();
  });
  it('items without a barcode (null / missing / empty) never collide with each other', async () => {
    const s = await seedStore(h);
    await variant(s, { barcode: null }); await variant(s, {}); await variant(s, { barcode: '' }); await variant(s, { barcode: '' });
  });
});

describe('bulk generate (dry run first, then apply)', () => {
  it('dry run counts only live, active, physical variants without a barcode — and writes nothing', async () => {
    const s = await seedStore(h); // 1 variant, no barcode
    await variant(s, { barcode: 'HAS-ONE' });
    await variant(s, { status: 'archived' });
    await variant(s, { isDelete: true });
    const digital = oidStr();
    await r.productModel.collection.insertOne({ _id: new Types.ObjectId(digital), storeId: s.storeId, sellerId: s.sellerId, name: 'E-book', slug: 'e-book', type: 'digital', isDelete: false, status: 'active' });
    await variant(s, { productId: digital });
    const res = await admin.bulkGenerateBarcodes(device(s), s.storeId, { dryRun: true }, M(s));
    expect(res.data).toMatchObject({ dryRun: true, count: 1, willProcess: 1 });
    expect(await barcodeOf(s.variantId)).toBeNull();
    expect(await audits(s, 'barcodes_bulk_generated')).toHaveLength(0);
    expect((await admin.bulkGenerateBarcodes(device(s), s.storeId, {}, M(s))).data.dryRun).toBe(true); // dry run is the default
  });

  it('apply needs the dry-run count; a stale count is refused with the new one; nothing is written on refusal', async () => {
    const s = await seedStore(h);
    await variant(s); await variant(s);
    expect(await code(admin.bulkGenerateBarcodes(device(s), s.storeId, { dryRun: false }, M(s)))).toBe('EXPECTED_COUNT_REQUIRED');
    const e: any = await admin.bulkGenerateBarcodes(device(s), s.storeId, { dryRun: false, expectedCount: 2 }, M(s)).catch((x) => x);
    expect(e.response).toMatchObject({ code: 'COUNT_CHANGED', count: 3 });
    expect(await barcodeOf(s.variantId)).toBeNull();
  });

  it('apply gives every item its own valid in-store EAN-13, leaves existing barcodes and excluded variants alone, audits once', async () => {
    const s = await seedStore(h);
    const a = await variant(s); const b = await variant(s);
    const keep = await variant(s, { barcode: 'KEEP-ME' });
    const arch = await variant(s, { status: 'archived' });
    const dry = await admin.bulkGenerateBarcodes(device(s), s.storeId, { dryRun: true }, M(s));
    expect(dry.data.count).toBe(3);
    const res = await admin.bulkGenerateBarcodes(device(s), s.storeId, { dryRun: false, expectedCount: dry.data.count }, M(s));
    expect(res.data).toMatchObject({ generated: 3, skipped: 0, remaining: 0 });
    const codes = await Promise.all([s.variantId, a, b].map(barcodeOf));
    expect(new Set(codes).size).toBe(3);
    for (const c of codes) { expect(c).toMatch(/^2\d{12}$/); expect(barcodeUtil.isValidGs1(c!)).toBe(true); }
    expect(await barcodeOf(keep)).toBe('KEEP-ME');
    expect(await barcodeOf(arch)).toBeNull();
    const log = await audits(s, 'barcodes_bulk_generated');
    expect(log).toHaveLength(1);
    expect(log[0].metadata).toMatchObject({ generated: 3, requested: 3 });
    expect((await admin.bulkGenerateBarcodes(device(s), s.storeId, { dryRun: true }, M(s))).data.count).toBe(0); // idempotent: a second run has nothing to do
  });

  it('a clash during the batch is retried per item (every item still gets a unique code)', async () => {
    const s = await seedStore(h);
    const a = await variant(s);
    await variant(s, { barcode: '2000000000015' });
    jest.spyOn(barcodeUtil, 'generateInStoreEan13').mockReturnValueOnce('2000000000015').mockReturnValueOnce('2000000000022').mockReturnValueOnce('2000000000039');
    await admin.bulkGenerateBarcodes(device(s), s.storeId, { dryRun: false, expectedCount: 2 }, M(s));
    expect(new Set([await barcodeOf(s.variantId), await barcodeOf(a)])).toEqual(new Set(['2000000000022', '2000000000039']));
  });

  it('manager only, and only for the caller\'s own store', async () => {
    const s = await seedStore(h); const o = await seedStore(h);
    expect(await code(admin.bulkGenerateBarcodes(device(s), s.storeId, { dryRun: true }, C(s)))).not.toBeNull();
    expect(await code(admin.bulkGenerateBarcodes(device(o), s.storeId, { dryRun: true }, M(s)))).not.toBeNull(); // someone else's seller session
  });
});

describe('typed barcodes: validate + duplicates, on every till write path', () => {
  it('check: shape, check digit, free text, and who already has it (a variant is exempt from itself)', async () => {
    const s = await seedStore(h);
    await r.productVariantModel.collection.updateOne({ _id: new Types.ObjectId(s.variantId) }, { $set: { barcode: '4006381333931' } });
    const chk = async (barcode: any, variantId?: string) => (await admin.checkBarcode(device(s), s.storeId, { barcode, variantId }, M(s))).data;
    expect(await chk('4006381333932')).toMatchObject({ valid: false, code: 'BARCODE_BAD_CHECK_DIGIT', expectedCheckDigit: 1 });
    expect(await chk('SHELF-7')).toMatchObject({ valid: true, kind: 'code128' });
    expect(await chk('چائے')).toMatchObject({ valid: false, code: 'BARCODE_BAD_CHARACTERS' });
    const dup = await chk('4006381333931');
    expect(dup).toMatchObject({ valid: false, code: 'BARCODE_TAKEN', usedBy: { sku: 'TEA-1', product: 'Tea' } });
    expect(dup.message).toContain('Tea');
    expect(await chk('4006381333931', s.variantId)).toMatchObject({ valid: true, kind: 'ean13' });
    expect(await chk('')).toMatchObject({ valid: false, code: 'BARCODE_EMPTY' });
  });

  it('the till\'s catalog edit refuses a wrong check digit and a duplicate, and accepts a valid code', async () => {
    const s = await seedStore(h);
    const other = await variant(s, { barcode: '4006381333931' });
    const upd = (barcode: any) => cat.updateVariant(s.sellerId, s.storeId, s.variantId, { barcode } as any, tok(s, 'manager'));
    await expect(upd('4006381333932')).rejects.toMatchObject({ response: { code: 'BARCODE_BAD_CHECK_DIGIT' } });
    await expect(upd('4006381333931')).rejects.toMatchObject({ response: { code: 'BARCODE_IN_USE' } });
    await expect(upd('5012345678900')).resolves.toBeDefined();
    expect(await barcodeOf(s.variantId)).toBe('5012345678900');
    expect(await barcodeOf(other)).toBe('4006381333931');
    await expect(upd(null)).resolves.toBeDefined(); // clearing is allowed
    expect(await barcodeOf(s.variantId)).toBeNull();
  });

  it('adding a variant: bad check digit → 400, duplicate → 409 naming the item that has it', async () => {
    const s = await seedStore(h);
    await variant(s, { barcode: '4006381333931', sku: 'HAS-IT', options: [{ name: 'Size', value: 'S' }] });
    const add = (barcode: string) => admin.addVariant(device(s), s.storeId, s.productId, { priceMinor: 500, barcode, options: [{ name: 'Size', value: 'L' }] }, M(s));
    // the seeded product's first variant has no options → OPTIONS_MISMATCH would hide the barcode check, so give it the same attribute
    await r.productVariantModel.collection.updateOne({ _id: new Types.ObjectId(s.variantId) }, { $set: { options: [{ name: 'Size', value: 'M' }] } });
    expect(await code(add('4006381333932'))).toBe('BARCODE_BAD_CHECK_DIGIT');
    const e: any = await add('4006381333931').catch((x) => x);
    expect(e.response.code).toBe('BARCODE_TAKEN');
    expect(e.response.message).toContain('Tea');
    expect(e.response.message).toContain('HAS-IT');
  });
});
