/* eslint-disable prettier/prettier */
import { WooFileError, categoryNameKey, parseWooProductsCsv, parseWxr } from './woo-files';
import { mapWooProduct } from './woo-mappers';
import { WOO_CSV, WXR } from './woo-fixtures.testspec';

describe('WooCommerce product CSV export', () => {
  it('turns rows into products in the REST shape, with variations under their parent (by id:… or by SKU)', () => {
    const r = parseWooProductsCsv(WOO_CSV, new Date('2026-01-01'));
    expect(r.counts).toEqual({ products: 3, variations: 2, categories: 4 });
    expect(r.units).toEqual({ weight: 'kg', dimension: 'cm' });
    expect(r.warnings).toEqual([expect.stringMatching(/Row 6: a variation whose parent product is not in the file/)]);
    const [pen, hoodie, guide] = r.products;
    expect(pen).toMatchObject({
      id: 101, type: 'simple', sku: 'PEN-B', name: 'Blue Pen', status: 'publish', description: 'Smooth ink.\nWrites well.', short_description: 'A blue pen',
      regular_price: '2.00', sale_price: '1.50', price: '1.50', manage_stock: true, stock_quantity: 7, stock_status: 'instock', backorders: 'no', weight: '0.02',
      tags: [{ name: 'writing' }, { name: 'office' }], images: [{ src: 'https://shop.example.com/pen.jpg' }],
      categories: [{ _key: categoryNameKey('Stationery > Pens'), name: 'Pens' }],
    });
    expect(hoodie.categories.map((c: any) => c.name)).toEqual(['Clothing', 'Sale , Clearance']);
    expect(hoodie.images).toHaveLength(2);
    expect(hoodie.attributes).toEqual([
      { name: 'Colour', options: ['Blue', 'Red'], variation: true, position: 1 },
      { name: 'Material', options: ['Cotton'], variation: false, position: 2 },
    ]);
    expect(hoodie._variations.map((v: any) => [v.id, v.sku, v.attributes, v.stock_status])).toEqual([
      [201, 'HD-BLU', [{ name: 'Colour', option: 'Blue' }], 'instock'],
      [202, 'HD-RED', [{ name: 'Colour', option: 'Red' }], 'outofstock'],
    ]);
    expect(guide).toMatchObject({ id: 300, type: 'simple', status: 'draft', downloadable: true, virtual: true, tax_status: 'none', manage_stock: false });
    const cats = r.categories.map((c) => [c.key, c.name, c.parentKey]);
    expect(cats).toEqual([
      ['name:stationery', 'Stationery', null],
      ['name:stationery > pens', 'Pens', 'name:stationery'],
      ['name:clothing', 'Clothing', null],
      ['name:sale , clearance', 'Sale , Clearance', null],
    ]);
  });

  it('maps an uploaded variable product exactly like one from the API', () => {
    const { products, units } = parseWooProductsCsv(WOO_CSV, new Date('2026-01-01'));
    const m = mapWooProduct(products[1], new Set(), { currency: 'USD', units });
    expect(m.variants.map((v) => [v.wooId, v.input.price, v.input.compareAtPrice, v.input.options, v.input.stock, v.input.unlimitedStock])).toEqual([
      ['201', 30, 35, [{ name: 'Colour', value: 'Blue' }], 4, false],
      ['202', 30, null, [{ name: 'Colour', value: 'Red' }], 0, false],
    ]);
    expect(m.variants[0].input.shippingWeight).toBe('0.5 kg'); // the parent's weight
    expect(m.categoryKeys).toEqual(['name:clothing', 'name:sale , clearance']);
  });

  it('a sale that has ended is not the price', () => {
    const csv = 'ID,Type,Name,"Sale price","Regular price","Date sale price ends"\n5,simple,X,1.00,2.00,2025-01-01';
    expect(parseWooProductsCsv(csv, new Date('2026-01-01')).products[0]).toMatchObject({ price: '2.00', sale_price: '' });
  });

  it('refuses a file that is not a WooCommerce product export', () => {
    expect(() => parseWooProductsCsv('Handle,Title,Variant Price\nx,X,1')).toThrow(WooFileError);
    expect(() => parseWooProductsCsv('')).toThrow(/no products/);
  });
});

describe('WordPress export file (WXR)', () => {
  it('reads pages and posts with their categories, tags, cover and old links; leaves out the bin and products', () => {
    const r = parseWxr(WXR);
    expect(r.siteUrl).toBe('https://shop.example.com');
    expect(r.counts).toEqual({ pages: 1, posts: 1, categories: 1 });
    expect(r.warnings).toEqual([expect.stringMatching(/1 product\(s\)/)]);
    expect(r.entries[0]).toMatchObject({ id: '10', type: 'page', slug: 'about-us', path: '/about-us', status: 'publish', title: 'About us', author: 'admin' });
    expect(r.entries[0].html).toContain('<p>We make pens &amp; ink.</p>');
    expect(r.entries[1]).toMatchObject({
      id: '12', type: 'post', slug: 'eid-sale', path: '/2024/04/eid-sale', status: 'draft', title: 'Eid sale & more', excerptHtml: 'Half price',
      categories: ['News'], tags: ['eid'], coverUrl: 'https://shop.example.com/wp-content/uploads/cover.jpg',
    });
    expect(r.entries[1].html).toBe('<h2>Big sale</h2><p>Everything ]]> half price.</p>'); // a split CDATA section is joined back
  });

  it('refuses a file that is not a WordPress export', () => {
    expect(() => parseWxr('<rss><channel></channel></rss>')).toThrow(/not a WordPress export/);
    expect(() => parseWxr('{"not":"xml"}')).toThrow(WooFileError);
  });
});
