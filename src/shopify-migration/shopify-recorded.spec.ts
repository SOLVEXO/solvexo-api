/* eslint-disable prettier/prettier */
/**
 * The move against RECORDED Shopify bulk exports (fixtures/*.jsonl: Shopify's own line format, children after their parent
 * with __parentId, real-looking ids, prices as strings, nulls where Shopify sends them). Runs the real client (start, poll,
 * download), the real line assembly and the real importer steps; only the writes are recorded in memory.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import mongoose from 'mongoose';
import { OrderSchema } from '../orders/schemas/order.schema';
import { ShopifyClient, runBulkQuery } from './shopify-client';
import { customersBulkQuery, ordersBulkQuery, productsBulkQuery } from './shopify-queries';
import { ImporterDeps, importCustomers, importOrders, importProducts } from './shopify-importer';
import { MigrationStep } from './shopify-migration.schemas';

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', `${name}.jsonl`), 'utf8').split('\n');
async function* lines(xs: string[]) { for (const x of xs) yield x; }

/** A Shopify store that answers bulk exports from the recorded files, as the real API does: start → RUNNING → COMPLETED → url. */
function recordedShop() {
  const ops = new Map<string, string>();
  let n = 0;
  const fetch = jest.fn(async (_url: string, init: any) => {
    const { query, variables } = JSON.parse(init.body);
    const res = (body: any) => ({ status: 200, ok: true, json: async () => body, text: async () => JSON.stringify(body) });
    if (query.includes('bulkOperationRunQuery')) {
      const id = `gid://shopify/BulkOperation/${++n}`;
      const q: string = variables.q;
      ops.set(id, q.includes('products') ? 'products' : q.includes('customers') ? 'customers' : 'orders');
      return res({ data: { bulkOperationRunQuery: { bulkOperation: { id, status: 'CREATED' }, userErrors: [] } }, extensions: { cost: { throttleStatus: { currentlyAvailable: 1990, restoreRate: 100 } } } });
    }
    return res({ data: { node: { status: 'COMPLETED', objectCount: '7', url: `https://storage.googleapis.com/shopify-tiers/bulk/${ops.get(variables.id)}.jsonl` } } });
  });
  const client = new ShopifyClient('paper-mill.myshopify.com', { kind: 'token', accessToken: 'shpat_test' }, { fetch, sleep: async () => undefined });
  const queries: Record<string, (since: Date | null) => string> = { products: productsBulkQuery, customers: customersBulkQuery, orders: ordersBulkQuery };
  return {
    fetch,
    records: (step: MigrationStep, since: Date | null) => runBulkQuery(client, queries[step](since), {
      sleep: async () => undefined,
      download: async (url) => lines(fixture(url.split('/').pop()!.replace('.jsonl', ''))),
    }),
  };
}

function memoryStore(fetchStep: ImporterDeps['fetch']) {
  const links = new Map<string, string>();
  const db = { products: [] as any[], variants: [] as any[], users: [] as any[], shopCustomers: [] as any[], orders: new Map<string, any>(), problems: [] as any[], totals: null as any };
  let seq = 0;
  const id = () => (++seq).toString(16).padStart(24, '0');
  const deps: ImporterDeps = {
    storeId: 'a'.repeat(24), sellerId: 'seller1', storeCurrency: 'PKR', fetch: fetchStep,
    links: {
      get: async (k, s) => links.get(`${k}:${s}`) ?? null,
      set: async (k, s, l) => { links.set(`${k}:${s}`, l); },
      all: async (k) => new Map([...links].filter(([key]) => key.startsWith(`${k}:`)).map(([key, v]) => [key.slice(k.length + 1), v])),
    },
    rehostImage: async (u) => u.replace('https://cdn.shopify.com/s/files/1/0001/', 'https://res.cloudinary.com/solvexo/'),
    products: {
      skusInUse: async () => new Map(db.variants.filter((v) => v.sku).map((v) => [v.sku.toLowerCase(), v.productId])),
      create: async (body) => {
        const pid = id(); db.products.push({ _id: pid, ...body });
        return { productId: pid, variantIds: body.variants.map((v: any) => { const vid = id(); db.variants.push({ _id: vid, productId: pid, ...v }); return vid; }) };
      },
      edit: async (pid, patch) => { Object.assign(db.products.find((p) => p._id === pid), patch); },
      variantsOf: async (pid) => db.variants.filter((v) => v.productId === pid).map((v) => ({ id: v._id, options: v.options })),
      addVariant: async (pid, input) => { const vid = id(); db.variants.push({ _id: vid, productId: pid, ...input }); return vid; },
      updateVariant: async (_p, vid, patch) => { Object.assign(db.variants.find((v) => v._id === vid), patch); },
      setSeo: async (pid, seo) => { Object.assign(db.products.find((p) => p._id === pid), { seo }); },
    },
    categories: { resolve: async (names) => ({ categoryId: `cat:${names[0] ?? 'Products'}`, subCategoryId: null }) },
    collections: { create: async () => id(), setProducts: async () => undefined },
    customers: {
      upsertWithEmail: async (c) => { let u = db.users.find((x) => x.email === c.email); if (!u) { u = { _id: id(), ...c }; db.users.push(u); } return u._id; },
      setDetails: async (uid, d) => { Object.assign(db.users.find((x) => x._id === uid), d); },
      upsertPhoneOnly: async (c) => { db.shopCustomers.push(c); },
      guestFor: async (email, name) => { let u = db.users.find((x) => x.email === email); if (!u) { u = { _id: id(), email, name, guest: true }; db.users.push(u); } return u._id; },
    },
    orders: { upsert: async (doc) => { const had = db.orders.has(doc.orderNumber); db.orders.set(doc.orderNumber, doc); return had ? 'updated' : 'created'; } },
    pages: { create: async () => id(), update: async () => undefined },
    blog: { create: async () => id() },
    coupons: { exists: async () => false, create: async () => id() },
    shipping: { existingKeys: async () => new Set<string>(), create: async () => undefined },
    progress: async () => undefined,
    problem: async (step, ref, message) => { db.problems.push({ step, ref, message }); },
    giftCard: async () => undefined,
    saveTotals: async (t) => { db.totals = t; },
  };
  return { deps, db };
}

describe('Shopify move on recorded Shopify exports', () => {
  it('brings a real-shaped store over: products with variants and images, customers, and linked order history', async () => {
    const shop = recordedShop();
    const { deps, db } = memoryStore(shop.records);
    await importProducts(deps, null);
    await importCustomers(deps, null);
    await importOrders(deps, null);

    // Products: the notebook keeps both colours, the pen is a single product with no "Default Title" option.
    expect(db.products.map((p) => p.name)).toEqual(['A4 Notebook – Ruled (200 pages)', 'Gel Pen']);
    const notebook = db.products[0];
    expect(notebook).toMatchObject({ status: 'active', vendor: 'Paper Mill Co', tags: ['notebook', 'school'], seo: { metaTitle: 'A4 Ruled Notebook' } });
    expect(notebook.images).toEqual(['https://res.cloudinary.com/solvexo/notebook-front.jpg?v=1', 'https://res.cloudinary.com/solvexo/notebook-back.jpg?v=1']);
    const [blue, red, pen] = db.variants;
    expect(blue).toMatchObject({ sku: 'NB-A4-BLU', barcode: '8964000123456', price: 350, compareAtPrice: 400, stock: 42, shippingWeight: '450 g', options: [{ name: 'Colour', value: 'Blue' }] });
    expect(red).toMatchObject({ sku: 'NB-A4-RED', stock: 0, allowBackorder: true, compareAtPrice: null }); // Shopify's oversold -2 becomes 0
    expect(pen).toMatchObject({ options: [], price: 60, taxable: false, shippingWeight: null });
    expect(db.products[1].status).toBe('draft');

    // Customers: email customer with consent, tags, note and the default address; phone-only one kept as a shop customer.
    expect(db.users[0]).toMatchObject({ email: 'ayesha.khan@example.com', name: 'Ayesha Khan', marketingConsent: true, tags: ['wholesale', 'vip'], notes: 'Prefers evening delivery', smsConsent: false });
    expect(db.users[0].address).toMatchObject({ addressLine1: 'House 12, Street 4', city: 'Karachi', zipCode: '75500', phoneNumber: '+923001234567' });
    expect(db.shopCustomers).toEqual([expect.objectContaining({ phone: '+923339998877' })]);

    // Orders: the test order is left out; lines point at the imported products; a deleted product keeps its line.
    expect([...db.orders.keys()]).toEqual(['SHOPIFY-5550001', 'SHOPIFY-5550002']);
    const o1 = db.orders.get('SHOPIFY-5550001');
    expect(o1).toMatchObject({ userId: db.users[0]._id, orderStatus: 'completed', paymentStatus: 'paid', totalAmount: 760, shippingFee: 150, couponCode: 'EID10', couponDiscountTotal: 150, importedFrom: expect.objectContaining({ name: '#1001' }) });
    expect(o1.sellerOrders[0].items).toEqual([
      expect.objectContaining({ productId: notebook._id, variantId: blue._id, quantity: 2, price: 350, totalPrice: 610 }),
      expect.objectContaining({ productId: 'shopify:deleted', variantId: null, name: 'Old Calendar 2023' }),
    ]);
    const o2 = db.orders.get('SHOPIFY-5550002');
    expect(o2).toMatchObject({ orderStatus: 'partially_refunded', paymentStatus: 'paid', customerNote: 'Gift wrap please', shippingAddress: null });
    expect(o2.sellerOrders[0].refundedTotal).toBe(50);
    expect(db.users.find((u) => u._id === o2.userId)).toMatchObject({ email: 'walkin@example.com', guest: true });
    const M = mongoose.models.ShopifyRecordedOrder || mongoose.model('ShopifyRecordedOrder', OrderSchema);
    for (const o of db.orders.values()) expect(new M(o).validateSync()).toBeUndefined();

    // What Shopify sent, for the check report; and nothing went wrong.
    expect(db.totals).toEqual({ orders: 2, sales: { PKR: 1110 } });
    expect(db.problems).toEqual([]);
    // Each step was ONE bulk export (start + one poll), never page-by-page reads.
    expect(shop.fetch).toHaveBeenCalledTimes(6);
  });

  it('running it again over the same exports changes nothing and copies nothing', async () => {
    const shop = recordedShop();
    const { deps, db } = memoryStore(shop.records);
    for (let i = 0; i < 2; i++) { await importProducts(deps, null); await importCustomers(deps, null); await importOrders(deps, null); }
    expect(db.products).toHaveLength(2);
    expect(db.variants).toHaveLength(3);
    expect(db.users.filter((u) => !u.guest)).toHaveLength(1);
    expect(db.orders.size).toBe(2);
    expect(db.problems).toEqual([]);
  });
});
