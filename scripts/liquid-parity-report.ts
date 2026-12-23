/**
 * Phase 3 (theme store parity): renders real Shopify themes through Solvexo's own Liquid engine with a richer, realistic data set
 * (several products with options and photos, a 24-product collection, blog, article, page, 404) and reports per page:
 * renders or not, HTML size, "Liquid error" text left in the page, and whether the markers a shopper needs are present
 * (product title, price, add-to-cart form, photos). It also lists the filters/tags the theme uses that the engine lacks.
 * Writes each page's HTML next to the report so it can be opened in a browser and compared with the original theme.
 *
 *   node node_modules/ts-node/dist/bin.js --transpile-only -r tsconfig-paths/register scripts/liquid-parity-report.ts --out=<dir> <theme.zip> [<theme.zip> ...]
 *
 * No database, no network: pure render. Writes only into --out.
 */
import fs from 'fs';
import path from 'path';
import { readThemeZip, renderThemePreview, validateThemePackage } from '../src/themes/liquid/theme-package.service';
import { findUnsupportedLiquid } from '../src/themes/liquid/theme-compat.util';

const args = process.argv.slice(2);
const outDir = (args.find((a) => a.startsWith('--out=')) ?? '').slice(6) || 'liquid-parity-out';
const zips = args.filter((a) => !a.startsWith('--'));
if (!zips.length) { console.error('Give at least one theme ZIP.'); process.exit(1); }
fs.mkdirSync(outDir, { recursive: true });

const img = (n: number, w = 1200, h = 1500) => ({ src: `https://images.pexels.com/photos/${1056250 + n}/p.jpeg?w=${w}`, url: `https://images.pexels.com/photos/${1056250 + n}/p.jpeg?w=${w}`, alt: `Photo ${n}`, width: w, height: h, aspect_ratio: w / h });

function variant(id: number, size: string, colour: string, price: number, available = true) {
  return { id, title: `${size} / ${colour}`, price, compare_at_price: price + 1000, available, sku: `SKU-${id}`, option1: size, option2: colour, options: [size, colour], featured_image: img(id % 5), inventory_quantity: available ? 8 : 0, inventory_management: 'shopify', inventory_policy: 'deny', requires_shipping: true, taxable: true, weight: 300 };
}

function product(id: number, title: string) {
  const variants = [variant(id * 10 + 1, 'S', 'Black', 4500), variant(id * 10 + 2, 'M', 'Black', 4500), variant(id * 10 + 3, 'M', 'Sand', 4900), variant(id * 10 + 4, 'L', 'Sand', 4900, false)];
  const handle = title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const images = [img(id), img(id + 1), img(id + 2), img(id + 3)];
  return {
    id, title, handle, url: `/products/${handle}`, description: '<p>A soft, well made piece for everyday wear.</p><ul><li>Cotton</li><li>Machine wash</li></ul>', content: '<p>A soft, well made piece for everyday wear.</p>',
    price: 4500, price_min: 4500, price_max: 4900, price_varies: true, compare_at_price: 5500, compare_at_price_max: 5900, available: true, type: 'Shirts', vendor: 'Atelier', tags: ['new', 'cotton'],
    images, featured_image: images[0], variants, selected_or_first_available_variant: variants[0], first_available_variant: variants[0],
    options: ['Size', 'Color'], options_with_values: [{ name: 'Size', position: 1, values: ['S', 'M', 'L'] }, { name: 'Color', position: 2, values: ['Black', 'Sand'] }],
    media: images.map((m, i) => ({ id: id * 100 + i, media_type: 'image', alt: m.alt, preview_image: m, src: m.src, position: i + 1 })), has_only_default_variant: false,
    published_at: '2026-01-01T00:00:00Z', created_at: '2026-01-01T00:00:00Z', metafields: {},
  };
}

const PRODUCTS = Array.from({ length: 24 }, (_, i) => ({ ...product(i + 1, `Everyday Shirt ${i + 1}`), object_type: 'product' }));
const COLLECTION = {
  id: 2, title: 'All products', handle: 'all', url: '/collections/all', products: PRODUCTS, products_count: 24, all_products_count: 24, image: img(9, 1600, 800), description: '<p>Everything we make.</p>',
  all_tags: ['new', 'cotton'], sort_options: [{ name: 'Featured', value: 'manual' }, { name: 'Price, low to high', value: 'price-ascending' }], default_sort_by: 'manual', sort_by: 'manual',
  filters: [{ label: 'Availability', param_name: 'filter.v.availability', type: 'boolean', active_values: [], values: [{ label: 'In stock', value: 1, count: 20, active: false }] }],
  current_vendor: null, current_type: null, handle_alias: 'all',
};
const ARTICLE = { id: 5, title: 'How we make our shirts', handle: 'how-we-make', url: '/blogs/news/how-we-make', author: 'Sana', content: '<p>Long story short: slowly.</p>', excerpt: 'Slowly.', image: img(4, 1600, 900), published_at: '2026-02-01T00:00:00Z', tags: ['craft'], comments_count: 0, comments_enabled: false };
const BLOG = { id: 6, title: 'News', handle: 'news', url: '/blogs/news', articles: [ARTICLE, { ...ARTICLE, id: 7, handle: 'two', url: '/blogs/news/two', title: 'Second post' }], articles_count: 2, tags: ['craft'] };
const PAGE = { id: 8, title: 'About us', handle: 'about-us', url: '/pages/about-us', content: '<p>We are a small team.</p>' };

const COMMON = { shop: { name: 'Atelier Shop', currency: 'USD', money_format: '${{amount}}', url: 'https://shop.test', email: 'hi@shop.test', description: 'A shop.' }, linklists: {} };
const PAGES: Array<{ label: string; path: string; type: string; extra: Record<string, any>; markers: Array<[string, RegExp]> }> = [
  { label: 'home', path: '/', type: 'index', extra: { collections: [COLLECTION], products: PRODUCTS }, markers: [] },
  { label: 'collection', path: '/collections/all', type: 'collection', extra: { collection: COLLECTION, products: PRODUCTS }, markers: [['product title', /Everyday Shirt 1/], ['price', /45\.00|4500/], ["photos", /<img[\s>]/]] },
  { label: 'product', path: `/products/${PRODUCTS[0].handle}`, type: 'product', extra: { product: PRODUCTS[0], collection: COLLECTION }, markers: [['title', /Everyday Shirt 1/], ['price', /45\.00|4500/], ['add-to-cart form', /\/cart\/add/], ["photos", /<img[\s>]/], ['option picker', /Sand/]] },
  { label: 'cart', path: '/cart', type: 'cart', extra: { cart: { item_count: 0, items: [], total_price: 0, currency: 'USD' } }, markers: [] },
  { label: 'search', path: '/search?q=shirt', type: 'search', extra: { search: { performed: true, terms: 'shirt', results: PRODUCTS.slice(0, 8), results_count: 8 } }, markers: [['result', /Everyday Shirt/]] },
  { label: 'blog', path: '/blogs/news', type: 'blog', extra: { blog: BLOG, articles: BLOG.articles }, markers: [['article title', /How we make our shirts/]] },
  { label: 'article', path: '/blogs/news/how-we-make', type: 'article', extra: { blog: BLOG, article: ARTICLE }, markers: [['article body', /Long story short/]] },
  { label: 'page', path: '/pages/about-us', type: 'page', extra: { page: PAGE }, markers: [['page body', /small team/]] },
  { label: 'list-collections', path: '/collections', type: 'list-collections', extra: { collections: [COLLECTION] }, markers: [['collection title', /All products/]] },
  { label: '404', path: '/nothing-here', type: '404', extra: {}, markers: [] },
];

(async () => {
  const lines: string[] = [`# Liquid parity report (${new Date().toISOString().slice(0, 10)})`, '', 'Rendered through the Solvexo engine with a richer sample set (24 products, 4 variants each, photos, blog, page). Pure render: no browser.', ''];
  for (const zipPath of zips) {
    const name = path.basename(zipPath, '.zip');
    lines.push(`## ${name}`, '');
    let files: any[];
    try { files = await readThemeZip(fs.readFileSync(zipPath)); validateThemePackage(files); } catch (e) { lines.push(`Import failed: ${(e as Error).message}`, ''); continue; }
    lines.push(`${files.length} files.`, '', '| Page | Result | KB | Liquid errors | Missing markers |', '|---|---|---|---|---|');
    let names: { filters: Set<string>; tags: Set<string> } | undefined;
    const inspect = (engine: any) => { names = { filters: new Set(Object.keys(engine.filters ?? {})), tags: new Set(Object.keys(engine.tags ?? {})) }; };
    for (const p of PAGES) {
      try {
        const html = await Promise.race([
          renderThemePreview(files, { __inspectEngine: inspect, request: { page_type: p.type, origin: "" }, ...COMMON, ...p.extra }, p.path),
          new Promise<string>((_, rej) => setTimeout(() => rej(new Error('timeout 30s')), 30_000)),
        ]);
        fs.writeFileSync(path.join(outDir, `${name}-${p.label}.html`), html);
        const errors = (html.match(/Liquid (?:syntax )?error[^<]{0,120}/gi) ?? []).slice(0, 3);
        const missing = p.markers.filter(([, re]) => !re.test(html)).map(([m]) => m);
        lines.push(`| ${p.label} | ${html.trim() ? 'renders' : 'EMPTY'} | ${Math.round(html.length / 1024)} | ${errors.length ? errors.join(' / ').replace(/\|/g, '/') : '-'} | ${missing.length ? missing.join(', ') : '-'} |`);
      } catch (e) {
        lines.push(`| ${p.label} | FAILS | - | ${String((e as Error).message).replace(/\s+/g, ' ').slice(0, 160).replace(/\|/g, '/')} | - |`);
      }
    }
    if (names) {
      const u = findUnsupportedLiquid(files, names.filters, names.tags);
      lines.push('', `Unsupported filters (${u.filters.length}): ${u.filters.join(', ') || 'none'}`, `Unsupported tags (${u.tags.length}): ${u.tags.join(', ') || 'none'}`);
    }
    lines.push('');
  }
  fs.writeFileSync(path.join(outDir, 'REPORT.md'), lines.join('\n'));
  console.log(lines.join('\n'));
})().catch((e) => { console.error(e); process.exit(1); });
