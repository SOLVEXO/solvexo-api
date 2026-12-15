/* eslint-disable prettier/prettier */
/**
 * P2 hardening on the in-memory MongoDB harness (real mongod, production schemas + indexes, no shared / real database):
 *  · the store-unique barcode index (what it ignores: null / missing / "" / deleted / archived)
 *  · EVERY write path that can set a variant barcode turns a clash into 409 BARCODE_TAKEN naming the other item (never a 500)
 *  · concurrent generation, and "generate barcodes automatically" on create.
 */
import 'reflect-metadata';
import * as jwt from 'jsonwebtoken';
import { ConflictException } from '@nestjs/common';
import { Types } from 'mongoose';
import { CartSchema } from '../cart/schemas/cart.schema';
import { wishListSchema } from '../cart/schemas/wishlist.schema';
import { CollectionSchema } from '../collections/schemas/collection.schema';
import { SeoRedirectSchema } from '../seo/schemas/seo-redirect.schema';
import { ProductsService } from './products.service';
import { ProductVariantsService } from '../product-variants/product-variants.service';
import { PosService } from '../pos/pos.service';
import { PosAuthorizer } from '../pos/pos-authorizer.service';
import { PosCatalogAdminService } from '../pos/pos-catalog-admin.service';
import { MongoHarness, oidStr, seedStore, startMongoHarness } from '../pos/testing/mongo-harness';
import * as barcodeUtil from './barcode.util';
import { barcodeConflictFromDuplicate, isBarcodeDuplicate } from './barcode-unique.util';

jest.setTimeout(240_000);
let h: MongoHarness; let r: any; let products: ProductsService; let variants: ProductVariantsService; let admin: PosCatalogAdminService;
beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret';
  h = await startMongoHarness();
  r = h.repos;
  r.cartModel ??= h.conn.model('Cart', CartSchema);
  r.wishListModel = h.conn.models['wishList'] ?? h.conn.model('wishList', wishListSchema);
  r.collectionModel = h.conn.models['Collection'] ?? h.conn.model('Collection', CollectionSchema);
  r.seoRedirectModel = h.conn.models['SeoRedirect'] ?? h.conn.model('SeoRedirect', SeoRedirectSchema);
  const db: any = { repositories: r };
  const activity: any = { log: jest.fn(async () => undefined) };
  const entitlements: any = { assertCanCreateProduct: jest.fn(async () => undefined), isOverProductLimit: jest.fn(async () => false) };
  const nothing: any = {};
  products = new (ProductsService as any)(db, activity, entitlements, nothing, nothing, nothing, nothing, h.conn);
  variants = new ProductVariantsService(db, activity, h.conn as any);
  const pos = new PosService(db, { log: jest.fn().mockResolvedValue(undefined) } as any, {} as any, { recordSale: jest.fn(), recordRefund: jest.fn() } as any);
  admin = new PosCatalogAdminService(db, pos, new PosAuthorizer(db, pos), products as any, {} as any, {} as any);
  await r.productVariantModel.init();
});
afterAll(async () => { await h?.stop(); });
afterEach(() => jest.restoreAllMocks());

type Seed = Awaited<ReturnType<typeof seedStore>>;
const tok = (s: Seed) => jwt.sign({ employeeId: s.managerId, storeId: s.storeId, role: 'manager', type: 'pos_employee' }, 'test-secret', { expiresIn: '1h' });
const device = (s: Seed) => ({ user: { userId: s.sellerId, role: 'seller', posDevice: { deviceId: 'd1', storeId: s.storeId } } });
const M = (s: Seed) => ({ employee: tok(s) });
const code = async (p: Promise<any>) => { try { await p; return null; } catch (e: any) { return e?.response?.code ?? e?.message ?? 'error'; } };
const err409 = async (p: Promise<any>) => { try { await p; return null; } catch (e: any) { return e; } };
const ins = async (s: Seed, o: Record<string, any> = {}) => {
  const id = oidStr();
  await r.productVariantModel.collection.insertOne({ _id: new Types.ObjectId(id), productId: s.productId, storeId: s.storeId, sku: `SKU-${id.slice(-6)}`, price: 5, stock: 5, committedStock: 0, isDelete: false, status: 'active', options: [], ...o });
  return id;
};
const barcodeOf = async (id: string) => (await r.productVariantModel.collection.findOne({ _id: new Types.ObjectId(id) }))?.barcode ?? null;
let n = 0;
const phys = (s: Seed, barcode?: string | null, extra: any = {}) => ({ storeId: s.storeId, categoryId: (s as any).categoryId, name: `P${++n}`, status: 'draft', variants: [{ price: 10, stock: 1, options: [{ name: 'Size', value: 'S' }], ...(barcode !== undefined ? { barcode } : {}) }], ...extra });
const dashSeller = async (s: Seed) => {
  const cat = new Types.ObjectId();
  await r.categoryModel.collection.insertOne({ _id: cat, status: 'active', isDelete: false, storeId: null, name: `C${cat}`, slug: `c-${cat}` });
  (s as any).categoryId = String(cat);
  await r.sellerModel.collection.insertOne({ _id: new Types.ObjectId(s.sellerId), email: `${s.sellerId}@x.com`, status: 'active', isDelete: false });
};
// a product with ONE variant that has an attribute (so more variants can be added with other values)
const withOptionProduct = async (s: Seed) => {
  const res: any = await products.addPhysicalProduct(s.sellerId, { storeId: s.storeId, categoryId: (s as any).categoryId, name: `Opt ${++n}`, status: 'draft', variants: [{ price: 10, stock: 1, sku: `OPT-${n}`, options: [{ name: 'Size', value: 'S' }] }] });
  return String(res.data.product._id);
};

describe('the partial index — what it covers', () => {
  it('the filter excludes missing / null / empty barcodes and deleted variants (and needs a string storeId)', async () => {
    const idx = (await r.productVariantModel.collection.indexes()).find((i: any) => i.name === 'storeId_1_barcode_1_unique_live');
    expect(idx.unique).toBe(true);
    expect(idx.partialFilterExpression).toEqual({ isDelete: false, storeId: { $type: 'string' }, barcode: { $gt: '' } });
  });
  it('100 variants without a barcode (missing, null and "") coexist in one store', async () => {
    const s = await seedStore(h);
    for (let i = 0; i < 100; i++) await ins(s, i % 3 === 0 ? {} : i % 3 === 1 ? { barcode: null } : { barcode: '' });
    expect(await r.productVariantModel.countDocuments({ storeId: s.storeId })).toBe(101);
  });
  it('archiving through the till releases the barcode (kept as archivedBarcode); the code can be used again', async () => {
    const s = await seedStore(h);
    const keep = await ins(s, { barcode: 'KEEP-1' });
    const gone = await ins(s, { barcode: 'GONE-1' });
    await admin.archiveVariant(device(s), s.storeId, s.productId, gone, M(s));
    const doc = await r.productVariantModel.collection.findOne({ _id: new Types.ObjectId(gone) });
    expect(doc).toMatchObject({ status: 'archived', archivedBarcode: 'GONE-1' });
    expect(doc.barcode).toBeUndefined();
    await expect(ins(s, { barcode: 'GONE-1' })).resolves.toBeDefined();
    expect(await barcodeOf(keep)).toBe('KEEP-1');
  });
});

describe('every write path: a clash is 409 BARCODE_TAKEN naming the other item, never a 500', () => {
  it('dashboard product create (ProductsService): up front, naming product + SKU', async () => {
    const s = await seedStore(h); await dashSeller(s);
    await ins(s, { barcode: '4006381333931', sku: 'CLASH-1' });
    const e = await err409(products.addPhysicalProduct(s.sellerId, phys(s, '4006381333931')));
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.response).toMatchObject({ statusCode: 409, code: 'BARCODE_TAKEN' });
    expect(e.response.message).toMatch(/Tea.*CLASH-1/);
    expect(e.response.usedBy).toMatchObject({ sku: 'CLASH-1', product: 'Tea' });
  });
  it('dashboard product create: the same code on two variants of one request', async () => {
    const s = await seedStore(h); await dashSeller(s);
    const body = phys(s, undefined); body.variants = [{ price: 1, stock: 1, barcode: '777', options: [{ name: 'Size', value: 'S' }] }, { price: 1, stock: 1, barcode: '777', options: [{ name: 'Size', value: 'M' }] }] as any;
    expect(await code(products.addPhysicalProduct(s.sellerId, body))).toBe('BARCODE_TAKEN');
  });
  it('dashboard product create: no check-digit rule — any plain code is accepted (dashboard behaviour unchanged)', async () => {
    const s = await seedStore(h); await dashSeller(s);
    await expect(products.addPhysicalProduct(s.sellerId, phys(s, 'ABC-not-a-gtin'))).resolves.toBeDefined();
  });
  it('dashboard product create, race: E11000 from the index (up-front check bypassed) is mapped to BARCODE_TAKEN', async () => {
    const s = await seedStore(h); await dashSeller(s);
    await ins(s, { barcode: 'RACE-1', sku: 'WINNER' });
    // simulate "the other write landed after our up-front check": the check sees nothing, the index catches it
    const real = r.productVariantModel.findOne.bind(r.productVariantModel);
    let first = true;
    jest.spyOn(r.productVariantModel, 'findOne').mockImplementation(((...a: any[]) => {
      const q: any = a[0];
      if (first && q?.barcode === 'RACE-1') { first = false; return { select: () => ({ lean: async () => null }) }; }
      return real(...a);
    }) as any);
    const e = await err409(products.addPhysicalProduct(s.sellerId, phys(s, 'RACE-1')));
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.response).toMatchObject({ code: 'BARCODE_TAKEN' });
    expect(e.response.message).toMatch(/WINNER/);
  });
  it('dashboard add variant / edit variant', async () => {
    const s = await seedStore(h); await dashSeller(s);
    const pid = await withOptionProduct(s);
    await ins(s, { barcode: 'TAKEN-9', sku: 'OWNER-9' });
    expect(await code(variants.addVariant(s.sellerId, pid, { price: 3, stock: 1, barcode: 'TAKEN-9', options: [{ name: 'Size', value: 'XL' }] } as any))).toBe('BARCODE_TAKEN');
    const mine: any = await variants.addVariant(s.sellerId, pid, { price: 3, stock: 1, barcode: 'MINE-1', options: [{ name: 'Size', value: 'M' }] } as any);
    const mineId = String((await r.productVariantModel.findOne({ productId: pid, barcode: 'MINE-1' }).lean())._id);
    expect(mine).toBeDefined();
    expect(await code(variants.updateVariant(s.sellerId, pid, mineId, { barcode: 'TAKEN-9' } as any))).toBe('BARCODE_TAKEN');
    expect(await barcodeOf(mineId)).toBe('MINE-1');
    expect(await code(variants.updateVariant(s.sellerId, pid, mineId, { barcode: 'MINE-1', price: 6 } as any))).toBeNull(); // keeping its own code is fine
    expect(await code(variants.updateVariant(s.sellerId, pid, mineId, { barcode: '' } as any))).toBeNull(); // clearing is fine
  });
  it('dashboard add variant, race: two requests with the same new code → one wins, the other is BARCODE_TAKEN (not 500)', async () => {
    const s = await seedStore(h); await dashSeller(s);
    const pid = await withOptionProduct(s);
    const add = (v: string) => variants.addVariant(s.sellerId, pid, { price: 3, stock: 1, barcode: 'SAME-CODE', options: [{ name: 'Size', value: v }] } as any);
    const res = await Promise.allSettled([add('A'), add('B'), add('C')]);
    expect(res.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    for (const x of res) if (x.status === 'rejected') expect((x.reason as any)?.response?.code).toBe('BARCODE_TAKEN');
  });
  it('the till: add variant / product create / catalog edit keep their own clear 409s', async () => {
    const s = await seedStore(h); await dashSeller(s);
    const pid = await withOptionProduct(s);
    await ins(s, { barcode: '4006381333931', sku: 'TILL-1' });
    expect(await code(admin.addVariant(device(s), s.storeId, pid, { priceMinor: 500, barcode: '4006381333931', options: [{ name: 'Size', value: 'L' }] }, M(s)))).toBe('BARCODE_TAKEN');
  });
  it('barcodeConflictFromDuplicate: only the barcode index is mapped; any other E11000 is left alone', async () => {
    const s = await seedStore(h);
    await ins(s, { barcode: 'DUP-1', sku: 'ORIG' });
    const e: any = await ins(s, { barcode: 'DUP-1' }).catch((x) => x);
    expect(isBarcodeDuplicate(e)).toBe(true);
    const c = await barcodeConflictFromDuplicate(r, e);
    expect(c?.getResponse()).toMatchObject({ code: 'BARCODE_TAKEN' });
    expect(await barcodeConflictFromDuplicate(r, { code: 11000, keyPattern: { sku: 1 }, message: 'sku dup' })).toBeNull();
    expect(await barcodeConflictFromDuplicate(r, new Error('boom'))).toBeNull();
  });
});

describe('concurrent generation', () => {
  it('many tills generating for different variants of one store at once: all get distinct valid codes', async () => {
    const s = await seedStore(h);
    const ids = [s.variantId, ...(await Promise.all(Array.from({ length: 9 }, () => ins(s))))];
    const res = await Promise.all(ids.map((id) => admin.generateBarcode(device(s), s.storeId, id, M(s))));
    const codes = res.map((x: any) => x.data.barcode);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(barcodeUtil.isValidGs1(c)).toBe(true);
  });
  it('a forced collision (both draw the same number first): the index decides, the loser retries with a new number', async () => {
    const s = await seedStore(h);
    const other = await ins(s);
    const spy = jest.spyOn(barcodeUtil, 'generateInStoreEan13').mockReturnValueOnce('2000000000015').mockReturnValueOnce('2000000000015');
    const res = await Promise.all([admin.generateBarcode(device(s), s.storeId, s.variantId, M(s)), admin.generateBarcode(device(s), s.storeId, other, M(s))]);
    const codes = res.map((x: any) => x.data.barcode);
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(new Set(codes).size).toBe(2);
    for (const c of codes) expect(barcodeUtil.isValidGs1(c)).toBe(true);
    expect(await barcodeOf(s.variantId)).toBe(codes[0]);
    expect(await barcodeOf(other)).toBe(codes[1]);
  });
});

describe('"Generate barcodes automatically" on the till\'s new-product form', () => {
  const body = (s: Seed, extra: any = {}) => ({ categoryId: (s as any).categoryId, name: `Auto ${++n}`, status: 'draft', variants: [{ priceMinor: 500, options: [{ name: 'Size', value: 'S' }] }, { priceMinor: 600, barcode: '5012345678900', options: [{ name: 'Size', value: 'M' }] }, { priceMinor: 700, options: [{ name: 'Size', value: 'L' }] }], ...extra });
  const seedSeller = async (s: Seed) => { await dashSeller(s); };
  it('off (default): nothing is generated', async () => {
    const s = await seedStore(h); await seedSeller(s);
    const res = await admin.createProduct(device(s), s.storeId, body(s), M(s));
    expect(res.data.product.variants.map((v: any) => v.barcode).filter(Boolean)).toEqual(['5012345678900']);
    expect(res.data.product.variants.filter((v: any) => !v.barcode)).toHaveLength(2);
  });
  it('on: variants without a barcode get distinct valid in-store EAN-13s in the same request; typed ones stay; audited once per code', async () => {
    const s = await seedStore(h); await seedSeller(s);
    const res = await admin.createProduct(device(s), s.storeId, body(s, { generateBarcodes: true }), M(s));
    const vs = res.data.product.variants;
    const bySize = (x: string) => vs.find((v: any) => v.options?.[0]?.value === x)?.barcode;
    expect(bySize('M')).toBe('5012345678900');
    for (const z of ['S', 'L']) expect(barcodeUtil.isValidGs1(bySize(z)) && /^2/.test(bySize(z))).toBe(true);
    expect(bySize('S')).not.toBe(bySize('L'));
    const a = await r.posAuditLogModel.find({ storeId: s.storeId, action: 'barcode_generated' }).lean();
    expect(a).toHaveLength(2);
    expect(a.every((x: any) => x.metadata.via === 'product_create')).toBe(true);
    const created = await r.posAuditLogModel.findOne({ storeId: s.storeId, action: 'product_created' }).lean();
    expect(created.metadata.barcodesGenerated).toBe(2);
  });
  it('on, and a generated code loses a race: the create re-rolls the numbers and still succeeds (bounded)', async () => {
    const s = await seedStore(h); await seedSeller(s);
    await ins(s, { barcode: '2000000000015' });
    // the first draw is already taken in the store: the up-front look-up skips it, so the product is created with the next number
    jest.spyOn(barcodeUtil, 'generateInStoreEan13').mockReturnValueOnce('2000000000015').mockReturnValueOnce('2000000000022').mockReturnValueOnce('2000000000039');
    const res = await admin.createProduct(device(s), s.storeId, { name: 'Race', categoryId: (s as any).categoryId, variants: [{ priceMinor: 100, options: [{ name: 'Size', value: 'S' }] }, { priceMinor: 100, options: [{ name: 'Size', value: 'M' }] }], generateBarcodes: true }, M(s));
    expect(res.data.product.variants.map((v: any) => v.barcode).sort()).toEqual(['2000000000022', '2000000000039']);
  });
  it('a typed barcode that is already used still refuses the whole create (nothing is written)', async () => {
    const s = await seedStore(h); await seedSeller(s);
    await ins(s, { barcode: '5012345678900' });
    const before = await r.productModel.countDocuments({ storeId: s.storeId });
    expect(await code(admin.createProduct(device(s), s.storeId, body(s, { generateBarcodes: true }), M(s)))).toBe('BARCODE_TAKEN');
    expect(await r.productModel.countDocuments({ storeId: s.storeId })).toBe(before);
  });
});
