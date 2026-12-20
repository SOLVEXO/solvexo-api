/* eslint-disable prettier/prettier */
import mongoose from 'mongoose';
import { OrderSchema } from '../orders/schemas/order.schema';
import { htmlToTextBlocks, mapDiscount, mapOrder, mapProduct, mapCustomer } from './shopify-mappers';
import { ImporterDeps, importCustomers, importOrders, importProducts, importDiscounts } from './shopify-importer';

const product = (over: any = {}) => ({
  id: 'gid://shopify/Product/1', handle: 'blue-pen', title: 'Blue Pen', descriptionHtml: '<p>Smooth</p>', status: 'ACTIVE', tags: ['pens'], vendor: 'Acme',
  seo: { title: 'Blue pen', description: null },
  MediaImages: [{ id: 'gid://shopify/MediaImage/9', image: { url: 'https://cdn.shopify.com/a.jpg' } }],
  ProductVariants: [
    { id: 'gid://shopify/ProductVariant/11', position: 1, price: '1.50', compareAtPrice: '2.00', sku: 'PEN-B', inventoryQuantity: 7, inventoryPolicy: 'DENY', taxable: true, selectedOptions: [{ name: 'Title', value: 'Default Title' }], inventoryItem: { measurement: { weight: { unit: 'GRAMS', value: 20 } } } },
  ],
  ...over,
});

const order = (over: any = {}) => ({
  id: 'gid://shopify/Order/555', name: '#1001', createdAt: '2025-03-01T10:00:00Z', processedAt: '2025-03-01T10:00:00Z', currencyCode: 'PKR',
  displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'FULFILLED', closedAt: '2025-03-05T10:00:00Z', email: 'ali@example.com', phone: null,
  customer: { id: 'gid://shopify/Customer/77' },
  subtotalPriceSet: { shopMoney: { amount: '3.00' } }, totalPriceSet: { shopMoney: { amount: '3.50' } }, totalTaxSet: { shopMoney: { amount: '0' } },
  totalShippingPriceSet: { shopMoney: { amount: '0.50' } }, totalDiscountsSet: { shopMoney: { amount: '0' } }, totalRefundedSet: { shopMoney: { amount: '0' } },
  discountCodes: [], paymentGatewayNames: ['cash_on_delivery'],
  shippingAddress: { firstName: 'Ali', lastName: 'Khan', address1: '1 Main St', city: 'Karachi', province: 'Sindh', zip: '74000', phone: '+92300', countryCodeV2: 'PK' },
  LineItems: [{ id: 'gid://shopify/LineItem/1', name: 'Blue Pen', quantity: 2, sku: 'PEN-B', product: { id: 'gid://shopify/Product/1' }, variant: { id: 'gid://shopify/ProductVariant/11' }, originalUnitPriceSet: { shopMoney: { amount: '1.50' } }, discountedUnitPriceAfterAllDiscountsSet: { shopMoney: { amount: '1.50' } } }],
  ...over,
});

async function* each<T>(xs: T[]) { for (const x of xs) yield x; }

/** In-memory deps: records what the importer writes. */
function fakeDeps(data: Partial<Record<string, any[]>>) {
  const links = new Map<string, string>();
  const products: any[] = [], variants: any[] = [], orders = new Map<string, any>(), users: any[] = [], problems: any[] = [], coupons: any[] = [];
  let seq = 0;
  const id = () => (++seq).toString(16).padStart(24, '0');
  const deps: ImporterDeps = {
    storeId: 'a'.repeat(24), sellerId: 'seller1', storeCurrency: 'PKR',
    fetch: (step) => each(data[step] ?? []),
    links: {
      get: async (k, s) => links.get(`${k}:${s}`) ?? null,
      set: async (k, s, l) => { links.set(`${k}:${s}`, l); },
      all: async (k) => new Map([...links].filter(([key]) => key.startsWith(`${k}:`)).map(([key, v]) => [key.slice(k.length + 1), v])),
    },
    rehostImage: async (u) => u.replace('cdn.shopify.com', 'res.cloudinary.com'),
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
    categories: { resolve: async (names) => ({ categoryId: `cat:${names[0] ?? 'Products'}`, subCategoryId: null }) },
    collections: { create: async () => id(), setProducts: async () => undefined },
    customers: {
      upsertWithEmail: async (c) => { let u = users.find((x) => x.email === c.email); if (!u) { u = { _id: id(), ...c }; users.push(u); } return u._id; },
      setDetails: async (uid, d) => { Object.assign(users.find((x) => x._id === uid), { details: d }); },
      upsertPhoneOnly: async (c) => { users.push({ _id: id(), phoneOnly: true, ...c }); },
      guestFor: async (email, name) => { const u = { _id: id(), guest: true, email, name }; users.push(u); return u._id; },
    },
    orders: { upsert: async (doc) => { const had = orders.has(doc.orderNumber); orders.set(doc.orderNumber, doc); return had ? 'updated' : 'created'; } },
    pages: { create: async () => id(), update: async () => undefined },
    blog: { create: async () => id() },
    coupons: { exists: async (c) => coupons.some((x) => x.code === c), create: async (c) => { coupons.push(c); return id(); } },
    shipping: { existingKeys: async () => new Set<string>(), create: async () => undefined },
    progress: async () => undefined,
    problem: async (step, ref, message) => { problems.push({ step, ref, message }); },
    giftCard: async () => undefined,
    saveTotals: async (t) => { box.totals = t; },
  };
  const box: any = { deps, products, variants, orders, users, problems, coupons, totals: null };
  return box;
}

describe('Shopify move: mapping', () => {
  it('maps a single-variant product without the "Default Title" option', () => {
    const m = mapProduct(product(), new Set());
    expect(m.product).toEqual(expect.objectContaining({ name: 'Blue Pen', status: 'active', vendor: 'Acme', tags: ['pens'] }));
    expect(m.variants[0].input).toEqual(expect.objectContaining({ price: 1.5, compareAtPrice: 2, sku: 'PEN-B', options: [], stock: 7, shippingWeight: '20 g', isDefault: true }));
    expect(m.seo).toEqual({ metaTitle: 'Blue pen' });
  });

  it('drops a SKU another product already uses, and says so', () => {
    const m = mapProduct(product(), new Set(['pen-b']));
    expect(m.variants[0].input.sku).toBeUndefined();
    expect(m.problems[0]).toMatch(/PEN-B/);
  });

  it('maps an order as history that validates against the real order schema', () => {
    const doc = mapOrder(order(), { storeId: 'a'.repeat(24), sellerId: 'seller1', userId: 'b'.repeat(24), productOf: () => 'c'.repeat(24), variantOf: () => 'd'.repeat(24) });
    expect(doc).toEqual(expect.objectContaining({
      orderNumber: 'SHOPIFY-555', orderStatus: 'completed', paymentStatus: 'paid', isPaid: true, totalAmount: 3.5, shippingFee: 0.5, currency: 'PKR', paymentType: 'manual',
      importedFrom: expect.objectContaining({ source: 'shopify', id: '555', name: '#1001' }),
    }));
    expect(doc.sellerOrders[0]).toEqual(expect.objectContaining({ status: 'completed', stockAlreadyDeducted: true, settlementAmount: 3.5 }));
    expect(doc.sellerOrders[0].items[0]).toEqual(expect.objectContaining({ productId: 'c'.repeat(24), quantity: 2, price: 1.5, totalPrice: 3 }));
    const M = mongoose.models.ShopifyOrderProbe || mongoose.model('ShopifyOrderProbe', OrderSchema);
    expect(new M(doc).validateSync()).toBeUndefined();
  });

  it('keeps a line whose product was deleted in Shopify', () => {
    const doc = mapOrder(order({ cancelledAt: '2025-03-02T00:00:00Z', LineItems: [{ name: 'Old thing', quantity: 1, product: null, variant: null, originalUnitPriceSet: { shopMoney: { amount: '5' } } }] }),
      { storeId: 's', sellerId: 'x', userId: 'u', productOf: () => null, variantOf: () => null });
    expect(doc.orderStatus).toBe('cancelled');
    expect(doc.sellerOrders[0].items[0]).toEqual(expect.objectContaining({ productId: 'shopify:deleted', variantId: null, name: 'Old thing' }));
  });

  it('turns code discounts into coupons, and explains what cannot come over', () => {
    const pct = mapDiscount({ id: 'gid://shopify/DiscountCodeNode/1', codeDiscount: { __typename: 'DiscountCodeBasic', title: 'Spring', status: 'ACTIVE', codes: { nodes: [{ code: 'SPRING10' }] }, customerGets: { value: { __typename: 'DiscountPercentage', percentage: 0.1 }, items: { __typename: 'AllDiscountItems', allItems: true } }, minimumRequirement: { __typename: 'DiscountMinimumSubtotal', greaterThanOrEqualToSubtotal: { amount: '20.0' } } } });
    expect(pct.coupons).toEqual([expect.objectContaining({ code: 'SPRING10', discountType: 'percentage', discountValue: 10, minOrderAmount: 20 })]);
    expect(mapDiscount({ codeDiscount: { __typename: 'DiscountCodeFreeShipping', title: 'Ship' } }).skip).toMatch(/free-shipping/);
    expect(mapDiscount({ codeDiscount: { __typename: 'DiscountCodeBasic', title: 'X', customerGets: { value: { __typename: 'DiscountPercentage', percentage: 0.2 }, items: { __typename: 'DiscountProducts' } } } }).skip).toMatch(/specific products/);
  });

  it('turns page HTML into headings and paragraphs', () => {
    expect(htmlToTextBlocks('<h2>About us</h2><p>We make <b>pens</b> &amp; ink.</p><ul><li>One</li><li>Two</li></ul>')).toEqual([
      { type: 'heading', text: 'About us' },
      { type: 'paragraph', text: 'We make pens & ink.' },
      { type: 'paragraph', text: '• One\n• Two' },
    ]);
  });

  it('reads a customer with consent and default address', () => {
    const c = mapCustomer({ id: 'gid://shopify/Customer/77', firstName: 'Ali', lastName: 'Khan', tags: ['vip'], defaultEmailAddress: { emailAddress: 'ALI@example.com', marketingState: 'SUBSCRIBED' }, defaultPhoneNumber: null, defaultAddress: { id: 'a1' }, MailingAddresss: [{ id: 'a1', address1: '1 Main', city: 'Karachi', province: 'Sindh', zip: '74000', phone: '+92300' }] });
    expect(c).toEqual(expect.objectContaining({ email: 'ali@example.com', name: 'Ali Khan', emailMarketing: true, tags: ['vip'] }));
    expect(c.address).toEqual(expect.objectContaining({ recipientName: 'Ali Khan', city: 'Karachi', zipCode: '74000' }));
  });
});

describe('Shopify move: running it', () => {
  it('brings products, customers and orders over, linked together, and a second run updates instead of copying', async () => {
    const customer = { id: 'gid://shopify/Customer/77', firstName: 'Ali', defaultEmailAddress: { emailAddress: 'ali@example.com', marketingState: 'NOT_SUBSCRIBED' } };
    const f = fakeDeps({
      products: [product()],
      customers: [customer, { id: 'gid://shopify/Customer/78', firstName: 'No contact' }],
      orders: [order(), order({ id: 'gid://shopify/Order/556', name: '#1002', test: true }), order({ id: 'gid://shopify/Order/557', name: '#1003', customer: null, email: 'guest@example.com' })],
    });
    await importProducts(f.deps, null);
    await importCustomers(f.deps, null);
    await importOrders(f.deps, null);

    expect(f.products).toHaveLength(1);
    expect(f.products[0].images).toEqual(['https://res.cloudinary.com/a.jpg']);
    expect(f.orders.size).toBe(2); // the test order is not a sale
    const o = f.orders.get('SHOPIFY-555');
    expect(o.userId).toBe(f.users.find((u) => u.email === 'ali@example.com')._id);
    expect(o.sellerOrders[0].items[0]).toEqual(expect.objectContaining({ productId: f.products[0]._id, variantId: f.variants[0]._id }));
    expect(f.orders.get('SHOPIFY-557').userId).toBe(f.users.find((u) => u.guest)._id);
    expect(f.problems).toEqual([expect.objectContaining({ step: 'customers', message: expect.stringMatching(/no email or phone/) })]);
    expect(f.totals).toEqual({ orders: 2, sales: { PKR: 7 } }); // the test order is not counted

    // Again, with a changed price: same records, updated.
    const again = { ...f.deps, fetch: (step: any) => each(step === 'products' ? [product({ ProductVariants: [{ ...product().ProductVariants[0], price: '1.75' }] })] : step === 'orders' ? [order()] : []) } as ImporterDeps;
    await importProducts(again, null);
    await importOrders(again, null);
    expect(f.products).toHaveLength(1);
    expect(f.variants).toHaveLength(1);
    expect(f.variants[0].price).toBe(1.75);
    expect(f.variants[0].stock).toBe(7); // stock is not overwritten by a re-run
    expect(f.orders.size).toBe(2);
  });

  it('adds discount codes once', async () => {
    const node = { id: 'gid://shopify/DiscountCodeNode/1', codeDiscount: { __typename: 'DiscountCodeBasic', title: 'Spring', status: 'ACTIVE', codes: { nodes: [{ code: 'SPRING10' }] }, customerGets: { value: { __typename: 'DiscountPercentage', percentage: 0.1 }, items: { __typename: 'AllDiscountItems' } } } };
    const f = fakeDeps({ discounts: [node, node] });
    await importDiscounts(f.deps);
    expect(f.coupons).toHaveLength(1);
  });
});
