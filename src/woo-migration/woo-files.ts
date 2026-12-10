/* eslint-disable prettier/prettier */
/**
 * The upload path, for sites whose host blocks the REST API: WooCommerce's own product CSV export (Products → Export)
 * and the WordPress export file (Tools → Export, "WXR" XML) for pages and blog posts. Both are turned into the same
 * shapes the REST API gives (products with `_variations`, pages/posts as WpEntry), with the same WooCommerce ids, so
 * they go through the same importer and id links: a later sync over the API updates them instead of copying them.
 *
 * CSV parsing reuses the bulk-import engine's parser (analytics/utils/csv.util).
 */
import { detectDelimiter, parseCsv } from '../analytics/utils/csv.util';
import { slugify } from '../common/slug.util';
import { decodeEntities } from './woo-client';
import { WpEntry, wooPath } from './woo-mappers';

export const UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
export const CSV_MAX_ROWS = 50_000;

export class WooFileError extends Error {}

/** A product category, from the REST API or the CSV (where it is known only by its name path). */
export interface WooCategory { key: string; name: string; slug: string; parentKey: string | null; description: string; imageUrl: string | null; path: string | null }

/** "Clothing > T-shirts" → the key the CSV path uses for it (a REST category is keyed by its numeric id). */
export const categoryNameKey = (path: string) => `name:${path.split('>').map((s) => s.trim().toLowerCase()).filter(Boolean).join(' > ')}`;

const norm = (h: string) => h.toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]/g, '');

/** WooCommerce writes a comma inside a list item as "\,". */
const splitList = (cell: string) => String(cell ?? '').split(/(?<!\\),/).map((s) => s.replace(/\\,/g, ',').trim()).filter(Boolean);
/** WooCommerce's exporter writes new lines as "\n" and guards formula-looking cells with a leading quote. */
const unescape = (s: string) => String(s ?? '').replace(/\\n/g, '\n').replace(/^'(?=[=+\-@])/, '');

export interface WooCsvResult {
  products: any[];
  categories: WooCategory[];
  counts: { products: number; variations: number; categories: number };
  units: { weight: string; dimension: string };
  warnings: string[];
}

/** WooCommerce's product CSV export → products in the REST shape (variations attached), plus the categories it names. */
export function parseWooProductsCsv(text: string, now = new Date()): WooCsvResult {
  const clean = String(text ?? '').replace(/^\uFEFF/, '');
  const rows = parseCsv(clean, detectDelimiter(clean));
  if (!rows.length) throw new WooFileError('The file has no products in it.');
  if (rows.length > CSV_MAX_ROWS) throw new WooFileError(`The file has more than ${CSV_MAX_ROWS.toLocaleString('en')} rows. Export products in smaller parts (for example by category) and upload each.`);
  const headers = Object.keys(rows[0]);
  const col = new Map<string, string>();
  for (const h of headers) if (!col.has(norm(h))) col.set(norm(h), h);
  if (!col.has('id') || !col.has('type') || !col.has('name')) {
    throw new WooFileError('This is not a WooCommerce product export. In WooCommerce go to Products → Export, keep all columns, and upload that file.');
  }
  const unitOf = (prefix: string, fallback: string) => {
    const h = headers.find((x) => norm(x) === prefix);
    const m = h ? /\(([^)]+)\)/.exec(h) : null;
    return m ? m[1].trim().toLowerCase() : fallback;
  };
  const units = { weight: unitOf('weight', 'kg'), dimension: unitOf('length', 'cm') };
  const get = (row: Record<string, string>, key: string) => { const h = col.get(key); return h ? String(row[h] ?? '').trim() : ''; };
  const attrCount = Math.max(0, ...headers.map((h) => Number(/^attribute(\d+)name$/.exec(norm(h))?.[1] ?? 0)));
  const warnings: string[] = [];
  const categories = new Map<string, WooCategory>();
  const byId = new Map<string, any>();
  const bySku = new Map<string, any>();
  const variationRows: { row: Record<string, string>; n: number }[] = [];
  const products: any[] = [];

  const saleActive = (row: Record<string, string>) => {
    const from = get(row, 'datesalepricestarts'), to = get(row, 'datesalepriceends');
    if (from && !isNaN(Date.parse(from)) && new Date(from) > now) return false;
    if (to && !isNaN(Date.parse(to)) && new Date(to) < now) return false;
    return true;
  };
  const common = (row: Record<string, string>) => {
    const regular = get(row, 'regularprice'), sale = get(row, 'saleprice');
    const stockCell = get(row, 'stock');
    const inStock = get(row, 'instock').toLowerCase();
    const back = get(row, 'backordersallowed').toLowerCase();
    return {
      sku: get(row, 'sku'),
      regular_price: regular,
      sale_price: sale && saleActive(row) ? sale : '',
      price: sale && saleActive(row) ? sale : regular,
      tax_status: get(row, 'taxstatus') || 'taxable',
      manage_stock: stockCell !== '',
      stock_quantity: stockCell !== '' ? Number(stockCell.replace(/,/g, '')) || 0 : null,
      stock_status: inStock === '0' ? 'outofstock' : inStock === 'backorder' ? 'onbackorder' : 'instock',
      backorders: back === '1' ? 'yes' : back === 'notify' ? 'notify' : 'no',
      weight: get(row, 'weight'),
      dimensions: { length: get(row, 'length'), width: get(row, 'width'), height: get(row, 'height') },
    };
  };
  const statusOf = (cell: string) => (cell === '-1' ? 'draft' : cell === '0' ? 'private' : 'publish');

  rows.forEach((row, i) => {
    const n = i + 2;
    const types = get(row, 'type').toLowerCase().split(',').map((t) => t.trim()).filter(Boolean);
    const type = ['variation', 'variable', 'grouped', 'external', 'simple'].find((t) => types.includes(t)) ?? 'simple';
    if (type === 'variation') { variationRows.push({ row, n }); return; }
    const id = get(row, 'id');
    if (!/^\d+$/.test(id)) { warnings.push(`Row ${n}: no WooCommerce ID; skipped. Export again with the ID column.`); return; }
    const attributes: any[] = [];
    for (let a = 1; a <= attrCount; a++) {
      const name = get(row, `attribute${a}name`);
      if (!name) continue;
      attributes.push({ name, options: splitList((get(row, `attribute${a}values`) || get(row, `attribute${a}value`))), variation: false, position: a });
    }
    const catKeys: any[] = [];
    for (const path of splitList(get(row, 'categories'))) {
      const parts = path.split('>').map((s) => s.trim()).filter(Boolean);
      let parentKey: string | null = null;
      for (let d = 0; d < parts.length; d++) {
        const key = categoryNameKey(parts.slice(0, d + 1).join(' > '));
        if (!categories.has(key)) categories.set(key, { key, name: parts[d], slug: slugify(parts[d]), parentKey, description: '', imageUrl: null, path: null });
        parentKey = key;
      }
      if (parentKey) catKeys.push({ _key: parentKey, name: parts[parts.length - 1] });
    }
    const p = {
      id: Number(id), type, name: unescape(get(row, 'name')), status: statusOf(get(row, 'published')),
      description: unescape(get(row, 'description')), short_description: unescape(get(row, 'shortdescription')),
      ...common(row),
      categories: catKeys,
      tags: splitList(get(row, 'tags')).map((name) => ({ name })),
      images: get(row, 'images').split(/\s*,\s*(?=https?:\/\/)/).map((s) => s.trim()).filter((s) => /^https?:\/\//i.test(s)).map((src) => ({ src })),
      attributes,
      downloadable: types.includes('downloadable'),
      virtual: types.includes('virtual'),
      menu_order: Number(get(row, 'position')) || 0,
      permalink: null,
      _variations: [] as any[],
      _source: 'csv',
    };
    byId.set(id, p);
    if (p.sku) bySku.set(p.sku.toLowerCase(), p);
    products.push(p);
  });

  let variations = 0;
  for (const { row, n } of variationRows) {
    const parentRef = get(row, 'parent');
    const parent = /^id:\d+$/i.test(parentRef) ? byId.get(parentRef.slice(3)) : bySku.get(parentRef.toLowerCase());
    const id = get(row, 'id');
    if (!parent || parent.type !== 'variable') { warnings.push(`Row ${n}: a variation whose parent product is not in the file; skipped.`); continue; }
    if (!/^\d+$/.test(id)) { warnings.push(`Row ${n}: a variation with no WooCommerce ID; skipped.`); continue; }
    const attributes: any[] = [];
    for (let a = 1; a <= attrCount; a++) {
      const name = get(row, `attribute${a}name`);
      if (!name) continue;
      const option = (get(row, `attribute${a}values`) || get(row, `attribute${a}value`));
      attributes.push({ name, option });
      // An option a variation sets is one the product varies by.
      const pa = parent.attributes.find((x: any) => x.name.toLowerCase() === name.toLowerCase());
      if (pa && option) pa.variation = true;
      else if (!pa && option) parent.attributes.push({ name, options: [option], variation: true, position: 100 + a });
    }
    const image = get(row, 'images').split(/\s*,\s*(?=https?:\/\/)/)[0]?.trim();
    parent._variations.push({ id: Number(id), status: statusOf(get(row, 'published')), ...common(row), attributes, image: image && /^https?:\/\//i.test(image) ? { src: image } : null, menu_order: Number(get(row, 'position')) || 0 });
    variations++;
  }
  for (const p of products) {
    if (p.type !== 'variable') continue;
    // Keep only the options variations use; options of variations that the product does not vary by are dropped.
    const vary = new Set(p.attributes.filter((a: any) => a.variation).map((a: any) => a.name.toLowerCase()));
    for (const v of p._variations) v.attributes = v.attributes.filter((a: any) => vary.has(a.name.toLowerCase()));
  }
  return { products, categories: [...categories.values()], counts: { products: products.length, variations, categories: categories.size }, units, warnings: warnings.slice(0, 200) };
}

// ── WordPress export (WXR) ────────────────────────────────────────────────

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' };
const decodeXml = (s: string) => s.replace(/&(amp|lt|gt|quot|apos);/g, (_m, e) => XML_ENTITIES[e]).replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d))).replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16)));

/** The text of an XML element's content: CDATA sections as they are, the rest with XML entities decoded. */
function xmlText(raw: string | null): string {
  if (raw == null) return '';
  let out = '';
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(raw))) { out += decodeXml(raw.slice(last, m.index)) + m[1]; last = m.index + m[0].length; }
  return (out + decodeXml(raw.slice(last))).trim();
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function tagRaw(xml: string, name: string): string | null {
  const m = new RegExp(`<${esc(name)}(?:\\s[^>]*)?>([\\s\\S]*?)</${esc(name)}>`).exec(xml);
  return m ? m[1] : null;
}
const tag = (xml: string, name: string) => xmlText(tagRaw(xml, name));

export interface WxrResult {
  entries: WpEntry[];
  categories: string[];
  siteUrl: string | null;
  counts: { pages: number; posts: number; categories: number };
  warnings: string[];
}

/** The WordPress export file → its pages and blog posts (published, draft and private; never the bin or revisions). */
export function parseWxr(xml: string): WxrResult {
  const text = String(xml ?? '').replace(/^\uFEFF/, '');
  if (!/<rss[\s>]/.test(text) || !/xmlns:wp="https?:\/\/wordpress\.org\/export\//.test(text)) {
    throw new WooFileError('This is not a WordPress export file. In WordPress go to Tools → Export, choose "All content" (or Pages / Posts), and upload the .xml file.');
  }
  const channelHead = text.split(/<item[\s>]/)[0];
  const siteUrl = tag(channelHead, 'wp:base_blog_url') || tag(channelHead, 'link') || null;
  const items = text.match(/<item[\s>][\s\S]*?<\/item>/g) ?? [];
  const attachments = new Map<string, string>();
  for (const it of items) {
    if (tag(it, 'wp:post_type') === 'attachment') attachments.set(tag(it, 'wp:post_id'), tag(it, 'wp:attachment_url'));
  }
  const warnings: string[] = [];
  const entries: WpEntry[] = [];
  const categories = new Set<string>();
  for (const m of channelHead.match(/<wp:category>[\s\S]*?<\/wp:category>/g) ?? []) {
    const name = decodeEntities(tag(m, 'wp:cat_name'));
    if (name && name.toLowerCase() !== 'uncategorized') categories.add(name);
  }
  let products = 0;
  for (const it of items) {
    const type = tag(it, 'wp:post_type');
    if (type === 'product' || type === 'product_variation') { products++; continue; }
    if (type !== 'page' && type !== 'post') continue;
    const status = tag(it, 'wp:status');
    if (!['publish', 'draft', 'private', 'pending', 'future'].includes(status)) continue;
    const id = tag(it, 'wp:post_id');
    if (!/^\d+$/.test(id)) continue;
    const terms = (domain: string) => (it.match(new RegExp(`<category[^>]*domain="${domain}"[^>]*>[\\s\\S]*?</category>`, 'g')) ?? [])
      .map((c) => decodeEntities(xmlText(c.replace(/^<category[^>]*>|<\/category>$/g, '')))).filter(Boolean);
    const thumb = /<wp:postmeta>\s*<wp:meta_key>(?:<!\[CDATA\[)?_thumbnail_id(?:\]\]>)?<\/wp:meta_key>\s*<wp:meta_value>(?:<!\[CDATA\[)?(\d+)/.exec(it)?.[1];
    const cats = terms('category').filter((c) => c.toLowerCase() !== 'uncategorized');
    cats.forEach((c) => categories.add(c));
    const cover = thumb ? attachments.get(thumb) ?? null : null;
    entries.push({
      id, type, slug: tag(it, 'wp:post_name'), path: wooPath(tag(it, 'link')), status,
      title: decodeEntities(tag(it, 'title')),
      html: tag(it, 'content:encoded'),
      excerptHtml: tag(it, 'excerpt:encoded'),
      author: tag(it, 'dc:creator') || null,
      categories: cats,
      tags: terms('post_tag'),
      coverUrl: cover && /^https?:\/\//i.test(cover) ? cover : null,
    });
  }
  if (products) warnings.push(`The file also has ${products} product(s); products come from the product CSV export instead, so they were left out of this file.`);
  const pages = entries.filter((e) => e.type === 'page').length;
  return { entries, categories: [...categories], siteUrl, counts: { pages, posts: entries.length - pages, categories: categories.size }, warnings };
}
