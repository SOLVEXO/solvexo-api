/* eslint-disable prettier/prettier */
import { parseWooProductsCsv } from './woo-files';
import { WooImporterDeps, importWooCategories, secureSiteLink, importWooCoupons, importWooCustomers, importWooOrders, importWooPages, importWooProducts } from './woo-importer';
import { WooCategory, categoryNameKey } from './woo-files';
import { WOO_CSV, wooOrder, wooSimple, wooVariable } from './woo-fixtures.testspec';

async function* each<T>(xs: T[]) { for (const x of xs) yield x; }

/** In-memory deps: records what the importer writes (the same fake the Shopify move's tests use, plus categories). */
function fakeDeps(data: Partial<Record<string, any[]>>) {
  const links = new Map<string, { localId: string; handle?: string | null; categoryKeys?: string[] }>();
  const products: any[] = [], variants: any[] = [], orders = new Map<string, any>(), users: any[] = [], problems: any[] = [], coupons: any[] = [], collections: any[] = [], pages: any[] = [];
  let seq = 0;
  const id = () => (++seq).toString(16).padStart(24, '0');
  const box: any = { products, variants, orders, users, problems, coupons, collections, pages, links, totals: null, data };
  const deps: WooImporterDeps = {
    storeId: 'a'.repeat(24), sellerId: 'seller1', storeCurrency: 'PKR', units: { weight: 'kg', dimension: 'cm' }, blogTitle: 'Blog',
    fetch: (step) => each(box.data[step] ?? []),
    links: {
      get: async (k, s) => links.get(`${k}:${s}`)?.localId ?? null,
      set: async (k, s, l, extra = {}) => { links.set(`${k}:${s}`, { ...(links.get(`${k}:${s}`) ?? {}), localId: l, ...extra }); },
      all: async (k) => new Map([...links].filter(([key]) => key.startsWith(`${k}:`)).map(([key, v]) => [key.slice(k.length + 1), v.localId])),
      productCategories: async () => [...links].filter(([key, v]) => key.startsWith('product:') && v.categoryKeys?.length).map(([, v]) => ({ localId: v.localId, categoryKeys: v.categoryKeys! })),
    },
    rehostImage: async (u) => u.replace('shop.example.com', 'res.cloudinary.com'),
    products: {
      skusInUse: async () => new Map(variants.filter((v) => v.sku).map((v) => [v.sku.toLowerCase(), v.productId])),
      create: async (body) => {
        const pid = id(); products.push({ _id: pid, ...body });
        const vids = body.variants.map((v: any) => { const vid = id(); variants.push({ _id: vid, productId: pid, ...v }); return vid; });
        return { productId: pid, variantIds: vids };
      },
      edit: async (pid, patch) => { Object.assign(products.find((p) => p._id === pid), patch); },
      variantsOf: async (pid) => variants.filter((v) => v.productId === pid).map((v) => ({ id: v._id, options: v.options })),
      addVariant: async (pid, input) => { const vid = id(); variants.push({ _id: vid, productId: pid, ...input }); return vid; },
      updateVariant: async (_pid, vid, patch) => { Object.assign(variants.find((v) => v._id === vid), patch); },
      setSeo: async () => undefined,
    },
    collections: {
      create: async (dto) => { const cid = id(); collections.push({ _id: cid, ...dto }); return cid; },
      setProducts: async (cid, productIds) => { collections.find((c) => c._id === cid).productIds = productIds; },
    },
    customers: {
      upsertWithEmail: async (c) => { let u = users.find((x) => x.email === c.email); if (!u) { u = { _id: id(), ...c }; users.push(u); } return u._id; },
      setDetails: async (uid, d) => { Object.assign(users.find((x) => x._id === uid), { details: d }); },
      upsertPhoneOnly: async (c) => { users.push({ _id: id(), phoneOnly: true, ...c }); },
      // As the real writer does: an e-mail already known to the store is the same customer.
      guestFor: async (email, name) => { let u = email ? users.find((x) => x.email === email) : null; if (!u) { u = { _id: id(), guest: true, email, name }; users.push(u); } return u._id; },
    },
    orders: { upsert: async (doc) => { const had = orders.has(doc.orderNumber); orders.set(doc.orderNumber, doc); return had ? 'updated' : 'created'; } },
    pages: { create: async (p) => { const pid = id(); pages.push({ _id: pid, ...p }); return pid; }, update: async (pid, p) => { Object.assign(pages.find((x) => x._id === pid), p); } },
    blog: { create: async () => id() },
    coupons: { exists: async (c) => coupons.some((x) => x.code === c), create: async (c) => { coupons.push(c); return id(); } },
    progress: async (step, patch) => { if (patch.note) box.notes = [...(box.notes ?? []), patch.note]; },
    problem: async (step, ref, message) => { problems.push({ step, ref, message }); },
    saveTotals: async (t) => { box.totals = t; },
  };
  box.deps = deps;
  return box;
}

describe('WooCommerce move: running it', () => {
  it('brings products, customers and orders over, linked together; a second run updates instead of copying', async () => {
    const f = fakeDeps({
      products: [wooSimple(), wooVariable()],
      customers: [{ id: 9, email: 'ali@example.com', first_name: 'Ali', last_name: 'Khan', billing: { phone: '+92300' } }, { id: 10, email: '', billing: {} }],
      orders: [
        wooOrder(),
        wooOrder({ id: 556, number: '1002', status: 'checkout-draft' }),
        // A guest checkout: no customer account, known only by the billing e-mail.
        wooOrder({ id: 557, number: '1003', customer_id: 0, billing: { first_name: 'Walk', last_name: 'In', email: 'walkin@example.com', phone: '+92311' }, line_items: [{ name: 'Hoodie - Red', product_id: 200, variation_id: 202, quantity: 1, subtotal: '30', total: '30' }], total: '30.00', coupon_lines: [], discount_total: '0' }),
        // Another guest order from a registered customer's e-mail: linked to that customer, not a second one.
        wooOrder({ id: 558, number: '1004', customer_id: 0, billing: { first_name: 'Ali', email: 'ALI@example.com' } }),
      ],
    });
    await importWooProducts(f.deps, null);
    await importWooCustomers(f.deps, null);
    await importWooOrders(f.deps, null);

    expect(f.products).toHaveLength(2);
    expect(f.products[0].images).toEqual(['https://res.cloudinary.com/wp-content/uploads/pen.jpg']);
    expect(f.variants).toHaveLength(3);
    expect(f.links.get('product:101')).toMatchObject({ handle: '/product/blue-pen', categoryKeys: ['15'] });
    expect(f.orders.size).toBe(3); // the unfinished checkout is not an order
    const ali = f.users.find((u: any) => u.email === 'ali@example.com');
    expect(f.orders.get('WOO-AAAAAA-555').userId).toBe(ali._id);
    expect(f.orders.get('WOO-AAAAAA-558').userId).toBe(ali._id);
    const guest = f.orders.get('WOO-AAAAAA-557');
    expect(f.users.find((u: any) => u._id === guest.userId)).toMatchObject({ guest: true, email: 'walkin@example.com', name: 'Walk In' });
    expect(guest.sellerOrders[0].items[0]).toMatchObject({ productId: f.products[1]._id, variantId: f.variants[2]._id });
    expect(f.problems.filter((p: any) => p.step === 'customers')).toEqual([expect.objectContaining({ message: expect.stringMatching(/no email or phone/) })]);
    expect(f.totals).toEqual({ orders: 3, sales: { PKR: 36 } });

    // Again, with a changed price and stock: same records, price updated, stock left as it is here.
    f.data.products = [wooSimple({ price: '1.75', sale_price: '1.75', stock_quantity: 1 }), wooVariable()];
    f.data.orders = [wooOrder()];
    await importWooProducts(f.deps, null);
    await importWooOrders(f.deps, new Date());
    expect(f.products).toHaveLength(2);
    expect(f.variants).toHaveLength(3);
    expect(f.variants[0]).toMatchObject({ price: 1.75, stock: 7 });
    expect(f.orders.size).toBe(3);
    expect(f.totals).toEqual({ orders: 3, sales: { PKR: 36 } }); // a catch-up keeps the full run's totals
  });

  it('a product CSV upload and a later API sync are the same products, not copies; categories follow', async () => {
    const csv = parseWooProductsCsv(WOO_CSV, new Date('2026-01-01'));
    const f = fakeDeps({ products: csv.products, collections: csv.categories });
    await importWooProducts(f.deps, null);
    await importWooCategories(f.deps);
    expect(f.products.map((p: any) => p.name)).toEqual(['Blue Pen', 'Hoodie', 'Pen Guide']);
    const pens = f.collections.find((c: any) => c.name === 'Pens');
    expect(pens.productIds).toEqual([f.products[0]._id]);
    expect(f.problems).toEqual(expect.arrayContaining([expect.objectContaining({ ref: 'Pen Guide', message: expect.stringMatching(/downloadable/) })]));

    // Now over the API: the same ids, categories with real ids whose name path matches the CSV's.
    const apiCats: WooCategory[] = [
      { key: '14', name: 'Stationery', slug: 'stationery', parentKey: null, description: '', imageUrl: null, path: '/product-category/stationery' },
      { key: '15', name: 'Pens', slug: 'pens', parentKey: '14', description: '', imageUrl: null, path: '/product-category/stationery/pens' },
    ];
    f.data.products = [wooSimple()];
    f.data.collections = apiCats;
    await importWooProducts(f.deps, null);
    await importWooCategories(f.deps);
    expect(f.products).toHaveLength(3);
    expect(f.collections).toHaveLength(4); // no new collections: the CSV ones were adopted
    expect(f.links.get('collection:15')).toMatchObject({ localId: pens._id, handle: '/product-category/stationery/pens' });
    expect(f.links.get(`collection:${categoryNameKey('Stationery > Pens')}`).localId).toBe(pens._id);
    expect(pens.productIds).toEqual([f.products[0]._id]);
  });

  it('adds coupon codes once, and reports what could not come over', async () => {
    const c = { id: 7, code: 'spring10', status: 'publish', discount_type: 'percent', amount: '10', product_ids: [], product_categories: [], email_restrictions: ['vip@example.com'] };
    const f = fakeDeps({ discounts: [c, c, { ...c, id: 8, code: 'perpen', discount_type: 'fixed_product' }, { ...c, id: 9, code: 'old', date_expires_gmt: '2020-01-01T00:00:00' }] });
    await importWooCoupons(f.deps, null);
    expect(f.coupons.map((x: any) => x.code)).toEqual(['SPRING10']);
    expect(f.problems).toEqual([
      expect.objectContaining({ ref: 'SPRING10', message: 'Brought over without its allowed e-mails.' }),
      expect.objectContaining({ ref: 'PERPEN', message: expect.stringMatching(/^Not brought over: takes an amount off each product/) }),
    ]); // the expired one is left out quietly
  });

  it('brings pages, but not WooCommerce’s own Cart / Checkout pages', async () => {
    const page = (id: string, slug: string, html: string) => ({ id, type: 'page', slug, path: `/${slug}`, status: 'publish', title: slug, html, excerptHtml: '', author: null, categories: [], tags: [], coverUrl: null });
    const f = fakeDeps({ pages: [page('10', 'about-us', '<p>Hello</p>'), page('11', 'cart', '<!-- wp:woocommerce/cart --><div class="wp-block-woocommerce-cart"></div><!-- /wp:woocommerce/cart -->')] });
    await importWooPages(f.deps);
    await importWooPages(f.deps);
    expect(f.pages).toHaveLength(1);
    expect(f.pages[0]).toMatchObject({ title: 'about-us', handle: 'about-us', publish: true, blocks: [{ type: 'paragraph', text: 'Hello' }] });
  });

  it('an http:// image on the shop’s own https site is fetched over https, and kept as https if the copy fails', async () => {
    const f = fakeDeps({ products: [{ ...wooSimple(), images: [{ src: 'http://www.shop.example.com/wp-content/uploads/a.jpg' }, { src: 'http://cdn.other.com/b.jpg' }] }] });
    f.deps.siteUrl = 'https://shop.example.com';
    const asked: string[] = [];
    f.deps.rehostImage = async (u: string) => { asked.push(u); throw new Error('copy failed'); };
    await importWooProducts(f.deps, null);
    expect(asked).toEqual(['https://www.shop.example.com/wp-content/uploads/a.jpg', 'http://cdn.other.com/b.jpg']);
    expect(f.products[0].images).toEqual(['https://www.shop.example.com/wp-content/uploads/a.jpg']);
  });

  it('leaves image links alone for a site without https, or links to another host', () => {
    expect(secureSiteLink('http://shop.example.com/a.jpg', 'http://shop.example.com')).toBe('http://shop.example.com/a.jpg');
    expect(secureSiteLink('http://shop.example.com/a.jpg', null)).toBe('http://shop.example.com/a.jpg');
    expect(secureSiteLink('http://evil.example.net/a.jpg', 'https://shop.example.com')).toBe('http://evil.example.net/a.jpg');
    expect(secureSiteLink('https://shop.example.com/a.jpg', 'https://shop.example.com')).toBe('https://shop.example.com/a.jpg');
  });
});
