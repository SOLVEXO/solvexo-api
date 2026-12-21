/* eslint-disable prettier/prettier */
/**
 * Real-Mongo check of the uploaded-file records of a WordPress move: a file uploaded again REPLACES the earlier records
 * (before, five uploads left five copies of every page, found in production), a page / post is read once, in file order,
 * across the 200-row pages the reader takes. Skipped unless WOO_IT_MONGO points at a throw-away MongoDB, e.g.
 *   WOO_IT_MONGO=mongodb://127.0.0.1:27411/woo_it npx jest woo-upload-records.integration
 * (it drops that database first).
 */
import mongoose, { Types } from 'mongoose';
import { WooIdLinkSchema, WooMigrationSchema, WooUploadRecordSchema } from './woo-migration.schemas';
import { WooMigrationService } from './woo-migration.service';
import { WXR } from './woo-fixtures.testspec';

const URI = process.env.WOO_IT_MONGO;
const d = URI ? describe : describe.skip;
const lean = (v: any) => ({ lean: async () => v, select: () => ({ lean: async () => v }) });
const seller = { kind: 'seller' as const, sellerId: 'seller1' };

d('uploaded WordPress file records (real Mongo)', () => {
  let svc: WooMigrationService; let uploads: any; let migrations: any; let storeId: string;
  beforeAll(async () => {
    const conn = await mongoose.createConnection(URI as string).asPromise();
    await conn.dropDatabase();
    migrations = conn.model('WooMigration', WooMigrationSchema);
    uploads = conn.model('WooUploadRecord', WooUploadRecordSchema);
    const links = conn.model('WooIdLink', WooIdLinkSchema);
    storeId = new Types.ObjectId().toString();
    const db: any = { repositories: { storeModel: { findOne: () => lean({ _id: storeId, sellerId: 'seller1', status: 'active', baseCurrency: 'PKR' }) } } };
    svc = new WooMigrationService(migrations, links as any, uploads, db, {} as any, undefined);
  });
  afterAll(async () => { await mongoose.disconnect().catch(() => undefined); });

  const read = async (kind: string) => { const out: any[] = []; for await (const e of (svc as any).uploadedRecords(storeId, kind)) out.push(e); return out; };

  it('uploading the same file again replaces its records instead of stacking copies', async () => {
    const file = { originalname: 'site.xml', buffer: Buffer.from(WXR), size: WXR.length };
    await svc.upload(storeId, seller, file, 'wordpress_xml');
    const first = await uploads.countDocuments({ storeId: new Types.ObjectId(storeId), file: 'wordpress_xml' });
    expect(first).toBeGreaterThan(0);
    await svc.upload(storeId, seller, file, 'wordpress_xml');
    await svc.upload(storeId, seller, file, 'wordpress_xml');
    expect(await uploads.countDocuments({ storeId: new Types.ObjectId(storeId), file: 'wordpress_xml' })).toBe(first);
  });

  it('reads each page once, in file order, even when old copies are already there and share a position', async () => {
    const sid = new Types.ObjectId(storeId);
    await uploads.deleteMany({ storeId: sid });
    // 230 pages, each stored 5 times with the SAME position (what five uploads left behind), plus a few posts.
    const rows: any[] = [];
    for (let copy = 0; copy < 5; copy++) {
      for (let i = 0; i < 230; i++) rows.push({ storeId: sid, file: 'wordpress_xml', kind: 'page', seq: i, data: { id: String(1000 + i), title: `Page ${i}`, slug: `p-${i}`, status: 'publish', html: `<p>${i}</p>` } });
    }
    for (let i = 0; i < 3; i++) rows.push({ storeId: sid, file: 'wordpress_xml', kind: 'post', seq: i, data: { id: String(5000 + i), title: `Post ${i}`, slug: `post-${i}`, status: 'publish', html: '<p>x</p>' } });
    await uploads.collection.insertMany(rows);
    const pages = await read('page');
    expect(pages).toHaveLength(230);
    expect(new Set(pages.map((p) => p.id)).size).toBe(230);
    expect(pages.map((p) => p.title).slice(0, 3)).toEqual(['Page 0', 'Page 1', 'Page 2']);
    expect(await read('post')).toHaveLength(3);
  });

  it('products (no repeated id to go by) are read in file order across the page boundary', async () => {
    const sid = new Types.ObjectId(storeId);
    await uploads.deleteMany({ storeId: sid });
    await uploads.collection.insertMany(Array.from({ length: 450 }, (_, i) => ({ storeId: sid, file: 'products_csv', kind: 'product', seq: i, data: { key: `k${i}` } })));
    const out = await read('product');
    expect(out).toHaveLength(450);
    expect(out.map((p) => p.key)).toEqual(Array.from({ length: 450 }, (_, i) => `k${i}`));
  });

  it('disconnecting removes every record of that store and only that store', async () => {
    const sid = new Types.ObjectId(storeId);
    const other = new Types.ObjectId();
    await svc.upload(storeId, seller, { originalname: 's.xml', buffer: Buffer.from(WXR), size: WXR.length }, 'wordpress_xml');
    await uploads.collection.insertOne({ storeId: other, file: 'wordpress_xml', kind: 'page', seq: 0, data: { id: '1' } });
    await svc.disconnect(storeId, seller);
    expect(await uploads.countDocuments({ storeId: sid })).toBe(0);
    expect(await uploads.countDocuments({ storeId: other })).toBe(1);
  });
});
