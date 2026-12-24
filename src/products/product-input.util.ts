/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';

/**
 * Strict, dependency-free validation + normalisation of the product fields the dashboard sends to
 * add-physical-product / add-digital-product / edit-product. The bodies are untyped (`any`), so this is where every
 * limit lives; the service only ever stores what comes out of here.
 */
export const PRODUCT_LIMITS = {
  nameMax: 255,
  descriptionMax: 50_000,
  imagesMax: 250,
  imageUrlMax: 2048,
  tagsMax: 250,
  tagMax: 255,
  skuMax: 64,
  barcodeMax: 64,
} as const;

const STATUSES = ['active', 'inactive', 'draft', 'scheduled'] as const;
export type ProductStatus = (typeof STATUSES)[number];

const isHttpUrl = (v: string) => /^https?:\/\/\S+$/i.test(v);

export function normalizeName(raw: unknown): string {
  if (typeof raw !== 'string') throw new BadRequestException('Product name is required');
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!name) throw new BadRequestException('Product name is required');
  if (name.length > PRODUCT_LIMITS.nameMax) throw new BadRequestException(`Product name must be at most ${PRODUCT_LIMITS.nameMax} characters`);
  return name;
}

export function normalizeDescription(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new BadRequestException('Description must be text');
  if (raw.length > PRODUCT_LIMITS.descriptionMax) throw new BadRequestException(`Description must be at most ${PRODUCT_LIMITS.descriptionMax} characters`);
  return raw;
}

export const PRODUCT_TAB_LIMITS = { shortMax: 500, tabsMax: 6, tabTitleMax: 40, tabContentMax: 20_000 };

export function normalizeShortDescription(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new BadRequestException('Short description must be text');
  const v = raw.trim();
  if (v.length > PRODUCT_TAB_LIMITS.shortMax) throw new BadRequestException(`Short description must be at most ${PRODUCT_TAB_LIMITS.shortMax} characters`);
  return v;
}

/** Extra product tabs ("Delivery", "Size guide"...). Rows with no title or no content are dropped. */
export function normalizeProductTabs(raw: unknown): { title: string; content: string }[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new BadRequestException('Tabs must be a list');
  if (raw.length > PRODUCT_TAB_LIMITS.tabsMax * 3) throw new BadRequestException('Too many tabs');
  const out: { title: string; content: string }[] = [];
  for (const row of raw) {
    const title = typeof row?.title === 'string' ? row.title.replace(/\s+/g, ' ').trim() : '';
    const content = typeof row?.content === 'string' ? row.content : '';
    if (!title || !content.trim()) continue;
    if (title.length > PRODUCT_TAB_LIMITS.tabTitleMax) throw new BadRequestException(`Tab title must be at most ${PRODUCT_TAB_LIMITS.tabTitleMax} characters`);
    if (content.length > PRODUCT_TAB_LIMITS.tabContentMax) throw new BadRequestException(`Tab content must be at most ${PRODUCT_TAB_LIMITS.tabContentMax} characters`);
    out.push({ title, content });
  }
  if (out.length > PRODUCT_TAB_LIMITS.tabsMax) throw new BadRequestException(`At most ${PRODUCT_TAB_LIMITS.tabsMax} tabs`);
  return out;
}

export const SIZE_CHART_LIMITS = { title: 60, columns: 8, column: 30, rows: 30, label: 40, value: 30, note: 300 };

export interface SizeChart { title: string; unit?: 'cm' | 'in' | 'mixed'; columns: string[]; rows: { label: string; values: string[] }[]; note?: string }

/** Size chart table. Returns null when empty (so it can be cleared). Values are padded/trimmed to the column count. */
export function normalizeSizeChart(raw: unknown): SizeChart | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequestException('Size chart is not valid');
  const r = raw as any;
  const L = SIZE_CHART_LIMITS;
  const clean = (v: unknown, max: number, what: string) => {
    const t = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : typeof v === 'number' ? String(v) : '';
    if (t.length > max) throw new BadRequestException(`${what} must be at most ${max} characters`);
    return t;
  };
  const title = clean(r.title, L.title, 'Size chart title');
  if (r.columns !== undefined && !Array.isArray(r.columns)) throw new BadRequestException('Size chart columns must be a list');
  if (r.rows !== undefined && !Array.isArray(r.rows)) throw new BadRequestException('Size chart rows must be a list');
  const columns: string[] = (r.columns ?? []).map((c: unknown) => clean(c, L.column, 'Size chart column'));
  if (columns.length > L.columns) throw new BadRequestException(`At most ${L.columns} size chart columns`);
  while (columns.length && !columns[columns.length - 1]) columns.pop();
  const rows: { label: string; values: string[] }[] = [];
  for (const row of (r.rows ?? []) as any[]) {
    const label = clean(row?.label, L.label, 'Size chart row name');
    const values: string[] = (Array.isArray(row?.values) ? row.values : []).map((v: unknown) => clean(v, L.value, 'Size chart value'));
    if (!label && !values.some(Boolean)) continue;
    rows.push({ label, values });
  }
  if (rows.length > L.rows) throw new BadRequestException(`At most ${L.rows} size chart rows`);
  if (!columns.length || !rows.length) return null;
  for (const row of rows) { row.values = row.values.slice(0, columns.length); while (row.values.length < columns.length) row.values.push(''); }
  const note = clean(r.note, L.note, 'Size chart note');
  const out: SizeChart = { title: title || 'Size chart', columns, rows };
  if (r.unit === 'cm' || r.unit === 'in' || r.unit === 'mixed') out.unit = r.unit;
  if (note) out.note = note;
  return out;
}

/** Seller-chosen swatch colours of option values (Shopify: the colour entry behind a Color value).
 *  Rows without a colour are dropped; a colour must be a hex code (#rgb or #rrggbb). */
export function normalizeOptionSwatches(raw: unknown): { option: string; value: string; color: string }[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new BadRequestException('optionSwatches must be a list');
  if (raw.length > 300) throw new BadRequestException('Too many swatch colours');
  const out: { option: string; value: string; color: string }[] = [];
  const seen = new Set<string>();
  for (const row of raw) {
    const option = typeof row?.option === 'string' ? row.option.trim() : '';
    const value = typeof row?.value === 'string' ? row.value.trim() : '';
    const colorRaw = typeof row?.color === 'string' ? row.color.trim().toLowerCase() : '';
    if (!option || !value || !colorRaw) continue;
    if (option.length > 40 || value.length > 60) throw new BadRequestException('Swatch option or value is too long');
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(colorRaw);
    if (!m) throw new BadRequestException(`Swatch colour for "${value}" must be a hex code like #1b5e20`);
    const color = m[1].length === 3 ? '#' + m[1].split('').map((c: string) => c + c).join('') : colorRaw;
    const key = `${option.toLowerCase()}|${value.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ option, value, color });
  }
  return out;
}

export function normalizeImages(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new BadRequestException('images must be a list of URLs');
  if (raw.length > PRODUCT_LIMITS.imagesMax) throw new BadRequestException(`A product can have at most ${PRODUCT_LIMITS.imagesMax} images`);
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new BadRequestException('Each image must be a URL');
    const url = item.trim();
    if (!url) continue;
    if (url.length > PRODUCT_LIMITS.imageUrlMax || !isHttpUrl(url)) throw new BadRequestException('Each image must be a valid http(s) URL');
    out.push(url);
  }
  return out;
}

/** Alt text (what a screen reader and Google read for a photo) per product image, keyed by the image URL so reordering never mixes them up. */
export const IMAGE_ALT_MAX = 125;
export function normalizeImageAlts(raw: unknown, images: string[]): { url: string; alt: string }[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new BadRequestException('imageAlts must be a list');
  const known = new Set(images);
  const seen = new Set<string>();
  const out: { url: string; alt: string }[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw new BadRequestException('Each image description needs a url and an alt text');
    const url = typeof (item as any).url === 'string' ? (item as any).url.trim() : '';
    const altRaw = (item as any).alt;
    if (altRaw !== undefined && altRaw !== null && typeof altRaw !== 'string') throw new BadRequestException('Image description must be text');
    const alt = String(altRaw ?? '').replace(/\s+/g, ' ').trim();
    if (!url || !alt || !known.has(url) || seen.has(url)) continue;
    if (alt.length > IMAGE_ALT_MAX) throw new BadRequestException(`An image description can be at most ${IMAGE_ALT_MAX} characters`);
    seen.add(url);
    out.push({ url, alt });
  }
  return out;
}

/** Up to 5 extra product videos (after the first one in `videoUrl`): each one a valid https link, duplicates and empties dropped. */
export const MAX_MORE_VIDEOS = 5;
export function normalizeMoreVideos(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new BadRequestException('moreVideos must be a list of links');
  const out: string[] = [];
  for (const item of raw) {
    const url = normalizeVideoUrl(item);
    if (url && !out.includes(url)) out.push(url);
  }
  if (out.length > MAX_MORE_VIDEOS) throw new BadRequestException(`A product can have up to ${MAX_MORE_VIDEOS + 1} videos`);
  return out;
}

/** Optional product video: '' (none) or any https link (an uploaded file, YouTube / Vimeo, a direct video file or a page). */
export function normalizeVideoUrl(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new BadRequestException('videoUrl must be a link');
  const url = raw.trim();
  if (!url) return '';
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new BadRequestException('Product video must be a valid link'); }
  if (parsed.protocol !== 'https:' || url.length > PRODUCT_LIMITS.imageUrlMax) throw new BadRequestException('Product video must be a valid https link');
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || /^[\d.]+$/.test(host) || host.includes(':')) {
    throw new BadRequestException('Product video must be a public https link');
  }
  if (host === 'res.cloudinary.com' && !/\/video\/upload\//.test(parsed.pathname)) {
    throw new BadRequestException('Upload a video file (not an image) as the product video');
  }
  return url;
}

export function normalizeTags(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new BadRequestException('tags must be a list');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new BadRequestException('Each tag must be text');
    const tag = item.replace(/\s+/g, ' ').trim();
    if (!tag) continue;
    if (tag.length > PRODUCT_LIMITS.tagMax) throw new BadRequestException(`A tag must be at most ${PRODUCT_LIMITS.tagMax} characters`);
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  if (out.length > PRODUCT_LIMITS.tagsMax) throw new BadRequestException(`A product can have at most ${PRODUCT_LIMITS.tagsMax} tags`);
  return out;
}

export function normalizeStatus(raw: unknown, fallback: ProductStatus = 'draft'): ProductStatus {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'string' || !(STATUSES as readonly string[]).includes(raw)) {
    throw new BadRequestException(`status must be one of: ${STATUSES.join(', ')}`);
  }
  return raw as ProductStatus;
}

/**
 * A scheduled product needs a real, future publish time. A past time would be activated by the next cron tick, which is
 * almost never what a seller meant — reject it (a minute of clock skew is tolerated). Returns null for any other status.
 */
export function resolveScheduledAt(status: ProductStatus, raw: unknown, now = new Date()): Date | null {
  if (status !== 'scheduled') return null;
  if (raw === undefined || raw === null || raw === '') throw new BadRequestException('scheduledAt is required when status is scheduled');
  const when = new Date(raw as any);
  if (Number.isNaN(when.getTime())) throw new BadRequestException('scheduledAt is not a valid date');
  if (when.getTime() < now.getTime() - 60_000) throw new BadRequestException('scheduledAt must be in the future');
  return when;
}

/** Trimmed SKU (null when blank). SKUs are matched exactly, so case is kept as typed. */
export function normalizeSku(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new BadRequestException('SKU must be text');
  const sku = raw.trim();
  if (!sku) return null;
  if (sku.length > PRODUCT_LIMITS.skuMax) throw new BadRequestException(`SKU must be at most ${PRODUCT_LIMITS.skuMax} characters`);
  if (/\s/.test(sku)) throw new BadRequestException('SKU cannot contain spaces');
  return sku;
}

export function normalizeBarcode(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' && typeof raw !== 'number') throw new BadRequestException('Barcode must be text');
  const barcode = String(raw).trim();
  if (!barcode) return null;
  if (barcode.length > PRODUCT_LIMITS.barcodeMax) throw new BadRequestException(`Barcode must be at most ${PRODUCT_LIMITS.barcodeMax} characters`);
  return barcode;
}

/** Non-negative finite number (price, compare-at, stock...). */
export function assertMoney(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new BadRequestException(`${label} must be a number that is 0 or more`);
  return Math.round(value * 100) / 100;
}

export function assertStockQuantity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
    throw new BadRequestException('Stock quantity must be a whole number that is 0 or more');
  }
  return value;
}

/**
 * Picks SKUs for variants that did not get one: `SKU-<product tail>-<n>`, unique inside the product and never one that is
 * already taken. Deterministic (no clock), so two quick calls can't collide.
 */
export function generateSkus(productId: string, count: number, taken: Iterable<string>, startAt = 1): string[] {
  const used = new Set<string>(taken);
  const tail = productId.slice(-6).toUpperCase();
  const out: string[] = [];
  let n = startAt;
  while (out.length < count) {
    const candidate = `SKU-${tail}-${n}`;
    n += 1;
    if (used.has(candidate)) continue;
    used.add(candidate);
    out.push(candidate);
  }
  return out;
}

/** The first SKU that appears more than once in `skus` (case-sensitive), or null. */
export function findDuplicateSku(skus: (string | null | undefined)[]): string | null {
  const seen = new Set<string>();
  for (const sku of skus) {
    if (!sku) continue;
    if (seen.has(sku)) return sku;
    seen.add(sku);
  }
  return null;
}

/** "ABC-1" -> "ABC-1-COPY", "ABC-1-COPY" -> "ABC-1-COPY-2" ... first one not in `taken`. Used when a product is duplicated. */
export function copySku(sku: string, taken: Set<string>): string {
  let candidate = `${sku}-COPY`.slice(0, PRODUCT_LIMITS.skuMax);
  let n = 2;
  while (taken.has(candidate)) {
    const suffix = `-COPY-${n}`;
    candidate = `${sku.slice(0, PRODUCT_LIMITS.skuMax - suffix.length)}${suffix}`;
    n += 1;
  }
  taken.add(candidate);
  return candidate;
}
