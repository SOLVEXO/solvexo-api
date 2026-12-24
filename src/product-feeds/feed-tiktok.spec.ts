/* eslint-disable prettier/prettier */
import { mapVariant, renderTiktokCsv } from './feed-mapping.util';

const P = { _id: 'p1', name: 'Blue Shirt', slug: 'blue-shirt', description: '<p>Soft cotton</p>', images: ['https://img/1.jpg', 'https://img/2.jpg', 'https://img/3.jpg'], vendor: 'Acme', type: 'physical' };
const V = { _id: 'v1', sku: 'SH-1', barcode: '4006381333931', price: 100, compareAtPrice: null, stock: 5, committedStock: 0, options: [{ name: 'Size', value: 'M' }, { name: 'Color', value: 'Blue' }] };
const ctx = { baseUrl: 'https://shop.solvexo.store', currency: 'USD', price: (n: number) => n };

/** Tiny CSV reader for tests: handles quoted cells with commas and doubled quotes. */
function parse(csv: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cell = ''; let q = false;
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i];
    if (q) { if (c === '"' && csv[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\r') { /* skip */ }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  row.push(cell); rows.push(row);
  return rows;
}

const REQUIRED = ['sku_id', 'title', 'description', 'availability', 'condition', 'price', 'link', 'image_link', 'brand'];

describe('TikTok catalog CSV', () => {
  it('starts with the 9 columns TikTok requires, in TikTok\'s own names', () => {
    const [head] = parse(renderTiktokCsv([mapVariant(P, V, ctx).item!], 'Shop'));
    expect(head.slice(0, 9)).toEqual(REQUIRED);
  });

  it('fills every required column for a normal product', () => {
    const rows = parse(renderTiktokCsv([mapVariant(P, V, ctx).item!], 'Shop'));
    const r = Object.fromEntries(rows[0].map((h, i) => [h, rows[1][i]]));
    for (const k of REQUIRED) expect(r[k] === '').toBe(false);
    expect(r.sku_id).toBe('v1');
    expect(r.price).toBe('100.00 USD');
    expect(r.availability).toBe('in stock');
    expect(r.condition).toBe('new');
    expect(r.link).toBe('https://shop.solvexo.store/product/blue-shirt?variant=v1');
    expect(r.item_group_id).toBe('p1');
  });

  it('a product with no vendor gets the store name as brand (TikTok requires one)', () => {
    const { item } = mapVariant({ ...P, vendor: '' }, V, ctx); // has a gtin, so it is allowed without a brand
    const rows = parse(renderTiktokCsv([item!], 'My  Shop'));
    expect(rows[1][rows[0].indexOf('brand')]).toBe('My Shop');
  });

  it('backorder uses TikTok\'s "available for order", preorder is kept', () => {
    const back = mapVariant(P, { ...V, stock: 0, allowBackorder: true }, ctx).item!;
    const pre = mapVariant(P, { ...V, stock: 0, preorder: { enabled: true } }, ctx).item!;
    const rows = parse(renderTiktokCsv([back, pre], 'Shop'));
    const col = rows[0].indexOf('availability');
    expect(rows[1][col]).toBe('available for order');
    expect(rows[2][col]).toBe('preorder');
  });

  it('removes emoji from the title and keeps the sale price and extra images', () => {
    const { item } = mapVariant({ ...P, name: 'Blue Shirt \u{1F525}\u{1F525} SALE' }, { ...V, compareAtPrice: 150 }, ctx);
    const rows = parse(renderTiktokCsv([item!], 'Shop'));
    const g = (k: string) => rows[1][rows[0].indexOf(k)];
    expect(g('title')).toBe('Blue Shirt SALE');
    expect(g('price')).toBe('150.00 USD');
    expect(g('sale_price')).toBe('100.00 USD');
    expect(g('additional_image_link')).toBe('https://img/2.jpg,https://img/3.jpg');
  });

  it('quotes cells with commas and guards against spreadsheet formulas', () => {
    const { item } = mapVariant({ ...P, name: '=Shirt, blue' }, V, ctx);
    const csv = renderTiktokCsv([item!], 'Shop');
    expect(csv.includes('"\'=Shirt, blue"')).toBe(true);
  });

  it('an empty catalog still returns just the header row', () => {
    expect(parse(renderTiktokCsv([], 'Shop')).length).toBe(1);
  });
});
