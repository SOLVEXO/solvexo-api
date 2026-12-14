/* eslint-disable prettier/prettier */
import mongoose from 'mongoose';
import { OrderSchema } from '../orders/schemas/order.schema';
import { isWooSystemPage, mapWooCoupon, mapWooCustomer, mapWooOrder, mapWooProduct, parseWooPrice, wooOrderStatus, wooPath, wpEntryFromRest } from './woo-mappers';
import { wooRedirectPairs } from './woo-switchover';
import { wooOrder, wooSimple, wooVariable } from './woo-fixtures.testspec';

describe('WooCommerce move: prices', () => {
  it('reads WooCommerce price strings carefully', () => {
    expect(parseWooPrice('19.99')).toBe(19.99);
    expect(parseWooPrice('1,250.50')).toBe(1250.5);
    expect(parseWooPrice('1.250,50')).toBe(1250.5);
    expect(parseWooPrice('12,5')).toBe(12.5);
    expect(parseWooPrice('1,250')).toBe(1250);
    expect(parseWooPrice('0,99')).toBe(0.99);
    expect(parseWooPrice('Rs 2,000')).toBe(2000);
    expect(parseWooPrice('')).toBeNull();
    expect(parseWooPrice(null)).toBeNull();
    expect(parseWooPrice('abc')).toBeNull();
    expect(parseWooPrice('-5')).toBeNull();
    expect(parseWooPrice('1.005')).toBe(1.01); // rounded to the currency's decimals, half away from zero
    expect(parseWooPrice('12.3456', 3)).toBe(12.346); // a 3-decimal currency keeps 3
    expect(parseWooPrice('1500.4', 0)).toBe(1500);
  });
});

describe('WooCommerce move: products', () => {
  const ctx = { currency: 'PKR', units: { weight: 'g', dimension: 'mm' } };

  it('maps a simple product: sale price, compare-at, stock, units, SEO, old link', () => {
    const m = mapWooProduct(wooSimple(), new Set(), ctx);
    expect(m.skip).toBeNull();
    expect(m).toMatchObject({ wooId: '101', path: '/product/blue-pen', categoryKeys: ['15'], categoryNames: ['Pens'] });
    expect(m.product).toEqual({ name: 'Blue Pen', description: '<p>Smooth ink</p>', shortDescription: 'A blue pen', tags: ['writing'], status: 'active' });
    expect(m.seo).toEqual({ metaTitle: 'Blue pen | Pens & Co' }); // the "%%excerpt%%" template is not a description
    expect(m.variants).toHaveLength(1);
    expect(m.variants[0]).toMatchObject({ wooId: '101', input: { price: 1.5, compareAtPrice: 2, sku: 'PEN-B', options: [], stock: 7, unlimitedStock: false, allowBackorder: false, taxable: true, shippingWeight: '20 g', length: 1.4, width: 0.1, height: 0.1, isDefault: true } });
  });

  it('keeps an untracked in-stock product sellable, and drafts/private products unpublished', () => {
    const m = mapWooProduct(wooSimple({ manage_stock: false, stock_quantity: null, status: 'private', sale_price: '', price: '2.00' }), new Set(), ctx);
    expect(m.variants[0].input).toMatchObject({ unlimitedStock: true, stock: 0, price: 2, compareAtPrice: null });
    expect(m.product.status).toBe('draft');
    expect(mapWooProduct(wooSimple({ manage_stock: false, stock_status: 'outofstock' }), new Set(), ctx).variants[0].input).toMatchObject({ unlimitedStock: false, stock: 0 });
  });

  it('maps a variable product: one variant per variation, options, shared stock and turned-off variations reported', () => {
    const m = mapWooProduct(wooVariable(), new Set(), ctx);
    expect(m.variants.map((v) => v.wooId)).toEqual(['201', '202']);
    expect(m.variants[0]).toMatchObject({ imageUrl: 'https://shop.example.com/hoodie-blue.jpg', input: { price: 30, compareAtPrice: 35, sku: 'HD-BLU', options: [{ name: 'Colour', value: 'Blue' }], stock: 4, isDefault: true } });
    expect(m.variants[1].input).toMatchObject({ options: [{ name: 'Colour', value: 'Red' }], stock: 12, allowBackorder: true });
    expect(m.variants[1].input.isDefault).toBeUndefined();
    expect(m.problems).toEqual(expect.arrayContaining([expect.stringMatching(/HD-OFF is turned off/), expect.stringMatching(/share one stock count/)]));
  });

  it('reports what cannot come over: grouped, external, no price, a clashing SKU', () => {
    expect(mapWooProduct(wooSimple({ type: 'grouped' }), new Set(), ctx).skip).toMatch(/Grouped/);
    expect(mapWooProduct(wooSimple({ type: 'external' }), new Set(), ctx).skip).toMatch(/External/);
    expect(mapWooProduct(wooSimple({ price: '', regular_price: '', sale_price: '' }), new Set(), ctx).skip).toMatch(/no price/);
    expect(mapWooProduct(wooVariable({ _variations: [] }), new Set(), ctx).skip).toMatch(/no variations/);
    const clash = mapWooProduct(wooSimple(), new Set(['pen-b']), ctx);
    expect(clash.variants[0].input.sku).toBeUndefined();
    expect(clash.problems[0]).toMatch(/PEN-B/);
    const spaced = mapWooProduct(wooSimple({ sku: 'PEN B 2' }), new Set(), ctx);
    expect(spaced.variants[0].input.sku).toBe('PEN-B-2');
    expect(spaced.problems[0]).toMatch(/has spaces; saved as PEN-B-2/);
  });
});

describe('WooCommerce move: orders', () => {
  it('maps every WooCommerce status', () => {
    const s = (status: string, over: any = {}) => wooOrderStatus({ status, total: '10', ...over });
    expect(s('pending')).toMatchObject({ orderStatus: 'pending', payment: 'unpaid' });
    expect(s('on-hold')).toMatchObject({ orderStatus: 'pending', payment: 'unpaid' });
    expect(s('processing')).toMatchObject({ orderStatus: 'processing', payment: 'paid' });
    expect(s('completed')).toMatchObject({ orderStatus: 'completed', payment: 'paid' });
    expect(s('completed', { refunds: [{ total: '-4.00' }] })).toMatchObject({ orderStatus: 'partially_refunded', payment: 'paid' });
    expect(s('cancelled')).toMatchObject({ orderStatus: 'cancelled', payment: 'unpaid' });
    expect(s('refunded')).toMatchObject({ orderStatus: 'refunded', payment: 'refunded' });
    expect(s('failed')).toMatchObject({ orderStatus: 'cancelled', payment: 'failed' });
    expect(s('shipped-by-plugin', { date_paid: '2025-01-01' })).toMatchObject({ orderStatus: 'processing', payment: 'paid', custom: true });
  });

  it('maps an order as history that validates against the real order schema', () => {
    const storeId = 'a'.repeat(24);
    const doc = mapWooOrder(wooOrder(), { storeId, sellerId: 'seller1', userId: 'b'.repeat(24), productOf: () => 'c'.repeat(24), variantOf: () => 'd'.repeat(24) });
    expect(doc).toMatchObject({
      orderNumber: 'WOO-AAAAAA-555', orderStatus: 'completed', paymentStatus: 'paid', isPaid: true, totalAmount: 3, shippingFee: 0.5, couponDiscountTotal: 0.5, couponCode: 'EID10',
      currency: 'PKR', paymentType: 'manual', customerNote: 'Ring the bell', subtotal: 3,
      importedFrom: { source: 'woocommerce', id: '555', name: '#1001', financialStatus: 'completed', gateways: ['Cash on delivery'] },
    });
    expect(doc.createdAt.toISOString()).toBe('2025-03-01T10:00:00.000Z'); // the GMT date, not the shop's local one
    expect(doc.sellerOrders[0]).toMatchObject({ status: 'completed', stockAlreadyDeducted: true, settlementAmount: 3, refundedTotal: 0 });
    expect(doc.sellerOrders[0].items[0]).toMatchObject({ productId: 'c'.repeat(24), variantId: 'd'.repeat(24), quantity: 2, price: 1.5, totalPrice: 2.5 });
    expect(doc.shippingAddress).toMatchObject({ recipientName: 'Ali Khan', phoneNumber: '+92300', city: 'Karachi', zipCode: '74000', country: 'PK' });
    const M = mongoose.models.WooOrderProbe || mongoose.model('WooOrderProbe', OrderSchema);
    expect(new M(doc).validateSync()).toBeUndefined();
  });

  it('keeps a line whose product was deleted, and adds fees as their own line', () => {
    const doc = mapWooOrder(wooOrder({ status: 'refunded', refunds: [{ total: '-3.00' }], line_items: [{ name: 'Old thing', product_id: 0, variation_id: 0, quantity: 1, subtotal: '2', total: '2' }], fee_lines: [{ name: 'Gift wrap', total: '1.00' }] }),
      { storeId: 'a'.repeat(24), sellerId: 'x', userId: 'u', productOf: () => null, variantOf: () => null });
    expect(doc.orderStatus).toBe('refunded');
    expect(doc.sellerOrders[0].refundedTotal).toBe(3);
    expect(doc.sellerOrders[0].items).toEqual([
      expect.objectContaining({ productId: 'woocommerce:deleted', variantId: null, name: 'Old thing' }),
      expect.objectContaining({ productId: 'woocommerce:fee', name: 'Fee: Gift wrap', price: 1 }),
    ]);
  });

  it('reads a registered customer with the address they ship to', () => {
    const c = mapWooCustomer({ id: 9, email: 'ALI@example.com', first_name: 'Ali', last_name: 'Khan', billing: { phone: '+92300', address_1: 'Billing St', city: 'Lahore', state: 'PB', postcode: '54000' }, shipping: { first_name: 'Ali', last_name: 'Khan', address_1: '1 Main St', city: 'Karachi', state: 'SD', postcode: '74000', country: 'PK' } });
    expect(c).toMatchObject({ wooId: '9', email: 'ali@example.com', name: 'Ali Khan', phone: '+92300' });
    expect(c.address).toMatchObject({ addressLine1: '1 Main St', city: 'Karachi', phoneNumber: '+92300' });
  });
});

describe('WooCommerce move: coupons', () => {
  const coupon = (over: any = {}) => ({ id: 7, code: 'spring10', status: 'publish', discount_type: 'percent', amount: '10.00', usage_count: 2, usage_limit: 100, usage_limit_per_user: 1, minimum_amount: '20.00', maximum_amount: '', date_expires_gmt: '2099-01-01T00:00:00', product_ids: [], product_categories: [], excluded_product_ids: [], email_restrictions: [], ...over });

  it('maps percent and fixed cart codes with their limits', () => {
    expect(mapWooCoupon(coupon(), 'PKR')).toMatchObject({ skip: null, notes: [], coupon: { code: 'SPRING10', discountType: 'percentage', discountValue: 10, minOrderAmount: 20, usageLimit: 98, oncePerCustomer: true, expiresAt: '2099-01-01T00:00:00.000Z' } });
    expect(mapWooCoupon(coupon({ discount_type: 'fixed_cart', amount: '500', usage_limit: null, usage_limit_per_user: 0, minimum_amount: '0' }), 'PKR').coupon).toEqual({ code: 'SPRING10', discountType: 'fixed', discountValue: 500, expiresAt: '2099-01-01T00:00:00.000Z' });
  });

  it('explains what cannot come over, and notes restrictions left behind', () => {
    expect(mapWooCoupon(coupon({ discount_type: 'fixed_product' }), 'PKR').skip).toMatch(/each product/);
    expect(mapWooCoupon(coupon({ product_ids: [101] }), 'PKR').skip).toMatch(/specific products or categories/);
    expect(mapWooCoupon(coupon({ date_expires_gmt: '2020-01-01T00:00:00' }), 'PKR')).toMatchObject({ skip: 'expired', silent: true });
    expect(mapWooCoupon(coupon({ usage_count: 100 }), 'PKR')).toMatchObject({ skip: expect.stringMatching(/used up/), silent: true });
    expect(mapWooCoupon(coupon({ amount: '0', free_shipping: true }), 'PKR').skip).toMatch(/free-shipping/);
    expect(mapWooCoupon(coupon({ email_restrictions: ['a@b.co'], exclude_sale_items: true, usage_limit_per_user: 3 }), 'PKR').notes).toEqual(['allowed e-mails', '"exclude sale items"', 'a limit of 3 uses per customer']);
  });
});

describe('WooCommerce move: pages, posts and old links', () => {
  it('reads paths from WordPress links (none for plain ?p= links)', () => {
    expect(wooPath('https://shop.example.com/2024/01/hello-world/')).toBe('/2024/01/hello-world');
    expect(wooPath('https://shop.example.com/?p=12')).toBeNull();
    expect(wooPath('https://shop.example.com/')).toBeNull();
  });

  it('reads a REST post with its terms, author and cover, and spots WooCommerce system pages', () => {
    const e = wpEntryFromRest({ id: 12, slug: 'hello', link: 'https://shop.example.com/news/hello/', status: 'publish', title: { rendered: 'Hello &amp; welcome' }, content: { rendered: '<p>Hi</p>' }, excerpt: { rendered: '<p>Hi</p>' },
      _embedded: { author: [{ name: 'Sara' }], 'wp:featuredmedia': [{ source_url: 'https://shop.example.com/cover.jpg' }], 'wp:term': [[{ taxonomy: 'category', name: 'News' }, { taxonomy: 'category', name: 'Uncategorized' }], [{ taxonomy: 'post_tag', name: 'eid' }]] } }, 'post');
    expect(e).toMatchObject({ id: '12', title: 'Hello & welcome', path: '/news/hello', author: 'Sara', categories: ['News'], tags: ['eid'], coverUrl: 'https://shop.example.com/cover.jpg' });
    expect(isWooSystemPage({ ...e, slug: 'cart', html: '<!-- wp:shortcode -->[woocommerce_cart]<!-- /wp:shortcode -->' })).toBe(true);
    expect(isWooSystemPage({ ...e, slug: 'about', html: '<p>About us</p>' })).toBe(false);
  });

  it('builds redirects from old WordPress paths, never to the same path', () => {
    expect(wooRedirectPairs([
      { kind: 'product', handle: '/product/blue-pen', slug: 'blue-pen', blogSlug: null }, // same path here: nothing to do
      { kind: 'product', handle: '/shop/pens/blue-pen', slug: 'blue-pen', blogSlug: null },
      { kind: 'collection', handle: '/product-category/pens', slug: 'pens', blogSlug: null },
      { kind: 'page', handle: '/about-us', slug: 'about-us', blogSlug: null },
      { kind: 'blogPost', handle: '/2024/01/hello', slug: 'hello', blogSlug: 'blog' },
      { kind: 'page', handle: '/About-Us/', slug: 'about', blogSlug: null },
      { kind: 'page', handle: null, slug: 'x', blogSlug: null },
    ])).toEqual([
      { source: '/shop/pens/blue-pen', destination: '/product/blue-pen' },
      { source: '/product-category/pens', destination: '/collections/pens' },
      { source: '/2024/01/hello', destination: '/blogs/blog/hello' },
      { source: '/About-Us', destination: '/about' },
    ]);
  });
});
