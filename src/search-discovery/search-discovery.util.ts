/* eslint-disable prettier/prettier */
/** Pure rules for seller-managed search: synonyms, pinned products, filter settings. */

export const norm = (s: unknown): string => String(s ?? '').toLowerCase().normalize('NFKC').replace(/\s+/g, ' ').trim();
export const escapeRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const MAX_SYNONYM_GROUPS = 100;
export const MAX_TERMS_PER_GROUP = 12;
export const MAX_PINNED_QUERIES = 50;
export const MAX_PINNED_PRODUCTS = 12;

/** Cleans seller input: lowercased, deduped, a group needs two or more distinct terms. */
export function cleanSynonymGroups(input: unknown): { terms: string[] }[] {
  if (!Array.isArray(input)) throw new Error('Synonyms must be a list');
  const out: { terms: string[] }[] = [];
  for (const g of input.slice(0, MAX_SYNONYM_GROUPS)) {
    const raw: unknown[] = Array.isArray((g as any)?.terms) ? (g as any).terms : [];
    const terms = [...new Set(raw.map((t) => norm(t).slice(0, 40)).filter(Boolean))].slice(0, MAX_TERMS_PER_GROUP);
    if (terms.length >= 2) out.push({ terms });
  }
  return out;
}

/**
 * The search terms to look for: the typed query plus, for every synonym group that contains the whole query or one of its words,
 * the other terms of that group. The typed query always comes first. Capped so a big group cannot blow up the query.
 */
export function expandQuery(groups: { terms: string[] }[], query: string, cap = 12): string[] {
  const q = norm(query);
  if (!q) return [];
  const words = new Set(q.split(' '));
  const out = [q];
  for (const g of groups ?? []) {
    const hit = g.terms.includes(q) || g.terms.some((t) => words.has(t));
    if (!hit) continue;
    for (const t of g.terms) if (!out.includes(t)) out.push(t);
    if (out.length >= cap) break;
  }
  return out.slice(0, cap);
}

/** One regex source that matches any of the terms (each escaped). */
export const termsRegexSource = (terms: string[]): string => terms.map(escapeRx).join('|');

export function cleanPinned(input: unknown): { query: string; productIds: string[] }[] {
  if (!Array.isArray(input)) throw new Error('Pinned products must be a list');
  const seen = new Set<string>(); const out: { query: string; productIds: string[] }[] = [];
  for (const p of input.slice(0, MAX_PINNED_QUERIES)) {
    const query = norm((p as any)?.query).slice(0, 80);
    const ids = [...new Set((Array.isArray((p as any)?.productIds) ? (p as any).productIds : []).map(String).filter((x: string) => /^[0-9a-f]{24}$/i.test(x)))].slice(0, MAX_PINNED_PRODUCTS) as string[];
    if (!query || ids.length === 0 || seen.has(query)) continue;
    seen.add(query); out.push({ query, productIds: ids });
  }
  return out;
}

/** Pinned products shown first for exactly this query (also when the query is one of its synonyms' spellings). */
export function pinnedFor(pinned: { query: string; productIds: string[] }[], terms: string[]): string[] {
  const out: string[] = [];
  for (const p of pinned ?? []) if (terms.includes(p.query)) for (const id of p.productIds) if (!out.includes(id)) out.push(id);
  return out;
}

export const FILTER_KEYS = ['availability', 'price', 'categories', 'vendor', 'type', 'tags', 'options'] as const;
export type FilterKey = (typeof FILTER_KEYS)[number];
/** `label` = the seller's own name for the filter on the storefront (empty = the theme's default). */
export interface FilterSetting { key: string; enabled: boolean; label?: string }
export const defaultFilters = (): { key: string; enabled: boolean }[] => FILTER_KEYS.map((key) => ({ key, enabled: true }));
/** Shopify's limit: standard and custom filters together. */
export const MAX_FILTERS = 25;
/** A filter made from a product custom field (metafield): `mf:<field key>`. */
export const CUSTOM_FILTER_RX = /^mf:[a-z0-9_-]{1,64}$/i;
/** Field types a filter can be made from (the ones with a short, repeatable value). */
export const FILTERABLE_FIELD_TYPES = ['single_line_text_field', 'number_integer', 'number_decimal', 'boolean'];
/** The values one product has for a filter field: text may list several, separated by commas; yes/no fields read as Yes / No. */
export function fieldValues(type: string, raw: unknown): string[] {
  const v = String(raw ?? '').trim();
  if (!v) return [];
  if (type === 'boolean') return [v === 'true' ? 'Yes' : 'No'];
  return [...new Set(v.split(',').map((x) => x.trim()).filter(Boolean))].slice(0, 20);
}

/** Seller order + on/off; unknown keys are dropped and missing ones appended enabled (so a new filter never disappears). */
export function cleanFilters(input: unknown): FilterSetting[] {
  if (!Array.isArray(input)) throw new Error('Filters must be a list');
  const out: FilterSetting[] = [];
  for (const f of input) { const key = (f as any)?.key; if (typeof key === 'string' && ((FILTER_KEYS as readonly string[]).includes(key) || CUSTOM_FILTER_RX.test(key)) && !out.some((o) => o.key === key)) {
    const label = typeof (f as any)?.label === 'string' ? (f as any).label.replace(/\s+/g, ' ').trim().slice(0, 30) : '';
    out.push(label ? { key, enabled: (f as any)?.enabled !== false, label } : { key, enabled: (f as any)?.enabled !== false });
  } }
  for (const key of FILTER_KEYS) if (!out.some((o) => o.key === key)) out.push({ key, enabled: true });
  if (out.length > MAX_FILTERS) throw new Error(`You can have at most ${MAX_FILTERS} filters`);
  return out;
}

/** The sort choices of a product list (same keys the storefront URL / products API use). */
export const SORT_KEYS = ['newest', 'best_selling', 'trending', 'best_rated', 'price_asc', 'price_desc', 'title_asc', 'title_desc', 'oldest'] as const;
export type SortKey = (typeof SORT_KEYS)[number];
export interface SortSetting { key: SortKey; enabled: boolean }
export const defaultSorts = (): SortSetting[] => SORT_KEYS.map((key) => ({ key, enabled: true }));

/** Seller order + on/off for the sort menu. "newest" (the shop's own order, shown as Featured) can not be switched off: it is what every list opens with. */
export function cleanSorts(input: unknown): SortSetting[] {
  if (!Array.isArray(input)) throw new Error('Sort options must be a list');
  const out: SortSetting[] = [];
  for (const s of input) { const key = (s as any)?.key; if ((SORT_KEYS as readonly string[]).includes(key) && !out.some((o) => o.key === key)) out.push({ key, enabled: key === 'newest' ? true : (s as any)?.enabled !== false }); }
  for (const key of SORT_KEYS) if (!out.some((o) => o.key === key)) out.push({ key, enabled: true });
  return out;
}

/** A search worth reporting: 2+ characters, not just digits/punctuation noise. */
export const reportableQuery = (q: unknown): string | null => { const n = norm(q).slice(0, 80); return n.length >= 2 && /[\p{L}\p{N}]/u.test(n) ? n : null; };

/** How the values of one filter are shown: grouped, ordered, with colour swatches, and (tags / custom fields) matched with AND. */
export interface ValueSetting {
  /** 'vendor' | 'type' | 'tags' | 'opt:<option name>' | 'mf:<field key>' */
  filter: string;
  logic?: 'and';
  order: string[];
  groups: { label: string; values: string[] }[];
  swatches: { value: string; color: string }[];
}
export const EMPTY_VALUE_MODES = ['hide', 'end', 'default'] as const;
export type EmptyValueMode = (typeof EMPTY_VALUE_MODES)[number];
export const supportsAnd = (filter: string) => filter === 'tags' || filter.startsWith('mf:');

const text = (v: unknown, max = 100) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const list = (v: unknown, max: number): unknown[] => (Array.isArray(v) ? v.slice(0, max) : []);

export function cleanValueSettings(input: unknown): ValueSetting[] {
  if (!Array.isArray(input)) throw new Error('Filter values must be a list');
  const out: ValueSetting[] = [];
  for (const raw of input.slice(0, 40) as any[]) {
    const filter = text(raw?.filter, 80);
    if (!(filter === 'vendor' || filter === 'type' || filter === 'tags' || filter.startsWith('opt:') || CUSTOM_FILTER_RX.test(filter))) continue;
    if (out.some((o) => o.filter === filter)) continue;
    const order = [...new Set(list(raw.order, 200).map((v) => text(v)).filter(Boolean))];
    const taken = new Set<string>();
    const groups = list(raw.groups, 50).map((g: any) => ({
      label: text(g?.label),
      values: [...new Set(list(g?.values, 100).map((v) => text(v)))].filter((v) => v && !taken.has(v) && taken.add(v)),
    })).filter((g) => g.label && g.values.length);
    const swatches = list(raw.swatches, 200)
      .map((s: any) => ({ value: text(s?.value), color: text(s?.color, 7) }))
      .filter((s) => s.value && /^#[0-9a-f]{6}$/i.test(s.color));
    const logic = raw.logic === 'and' && supportsAnd(filter) ? { logic: 'and' as const } : {};
    if (order.length || groups.length || swatches.length || logic.logic) out.push({ filter, ...logic, order, groups, swatches });
  }
  return out;
}

/** A product's own values as the shopper sees them (grouped values collapse into the group's name). */
export function groupValues(values: string[], setting?: ValueSetting): string[] {
  if (!setting?.groups?.length) return values;
  const to = new Map(setting.groups.flatMap((g) => g.values.map((v) => [v, g.label] as const)));
  return [...new Set(values.map((v) => to.get(v) ?? v))];
}

const SIZES = ['xxxs', 'xxs', 'xs', 's', 'm', 'l', 'xl', 'xxl', '2xl', 'xxxl', '3xl', '4xl', '5xl'];
/** Shopify's automatic order: ascending, with a size order for clothing sizes; a seller's manual order wins. */
export function sortValues<T extends { value: string; count: number }>(rows: T[], setting: ValueSetting | undefined, empty: EmptyValueMode): T[] {
  const manual = new Map((setting?.order ?? []).map((v, i) => [v, i] as const));
  const size = (v: string) => SIZES.indexOf(v.toLowerCase());
  return [...rows].sort((a, b) => {
    if (empty === 'end' && (a.count === 0) !== (b.count === 0)) return a.count === 0 ? 1 : -1;
    const ma = manual.get(a.value); const mb = manual.get(b.value);
    if (ma !== undefined || mb !== undefined) return (ma ?? Infinity) - (mb ?? Infinity);
    const sa = size(a.value); const sb = size(b.value);
    if (sa >= 0 && sb >= 0) return sa - sb;
    return a.value.localeCompare(b.value, undefined, { numeric: true, sensitivity: 'base' });
  });
}

/** Sold-out products in search: after all other matches (Shopify's default), mixed in, or left out. */
export const OUT_OF_STOCK_MODES = ['last', 'show', 'hide'] as const;
export type OutOfStockMode = (typeof OUT_OF_STOCK_MODES)[number];
/** What the search results page can list besides products (products are the page itself). */
export const RESULT_TYPES = ['page', 'article'] as const;
/** What the header's suggestions can list. */
export const PREDICTIVE_TYPES = ['query', 'product', 'collection', 'article', 'page'] as const;
export interface SearchBehaviour { outOfStock: OutOfStockMode; resultTypes: string[]; predictiveTypes: string[] }
export const cleanTypes = (input: unknown, allowed: readonly string[]): string[] => {
  if (!Array.isArray(input)) throw new Error('Result types must be a list');
  return allowed.filter((t) => input.includes(t));
};
/** A store that never saved the lists gets everything it has today. */
export const searchBehaviour = (c: any): SearchBehaviour => ({
  outOfStock: (OUT_OF_STOCK_MODES as readonly string[]).includes(c?.outOfStock) ? c.outOfStock : 'last',
  resultTypes: Array.isArray(c?.resultTypes) ? c.resultTypes : [...RESULT_TYPES],
  predictiveTypes: Array.isArray(c?.predictiveTypes) ? c.predictiveTypes : [...PREDICTIVE_TYPES],
});

/** Keeps the order, moving what is not in stock to the end. */
export function soldOutLast<T>(rows: T[], inStock: (row: T) => boolean): T[] {
  return [...rows.filter(inStock), ...rows.filter((r) => !inStock(r))];
}

/** A product boost (Shopify): search words for which this product is shown, ahead of the other results. */
export interface Boost { productId: string; terms: string[] }
export const MAX_TERMS_PER_BOOST = 10;
export const MAX_BOOSTED_PRODUCTS = 200;
export function cleanBoosts(input: unknown): Boost[] {
  if (!Array.isArray(input)) throw new Error('Product boosts must be a list');
  const out: Boost[] = [];
  for (const raw of input as any[]) {
    const productId = String(raw?.productId ?? '');
    if (!/^[0-9a-f]{24}$/i.test(productId) || out.some((o) => o.productId === productId)) continue;
    const terms = [...new Set<string>((Array.isArray(raw?.terms) ? raw.terms : []).map((t: unknown) => norm(t).slice(0, 80)).filter(Boolean))];
    if (terms.length > MAX_TERMS_PER_BOOST) throw new Error(`A product can have at most ${MAX_TERMS_PER_BOOST} search words`);
    if (terms.length) out.push({ productId, terms });
  }
  if (out.length > MAX_BOOSTED_PRODUCTS) throw new Error(`At most ${MAX_BOOSTED_PRODUCTS} products can be boosted`);
  return out;
}
/** The older "pinned products for a search word" settings, read as boosts. */
export function boostsFromPinned(pinned: { query: string; productIds: string[] }[]): Boost[] {
  const by = new Map<string, string[]>();
  for (const p of pinned ?? []) for (const id of p.productIds ?? []) {
    const terms = by.get(id) ?? [];
    if (!terms.includes(p.query) && terms.length < MAX_TERMS_PER_BOOST) terms.push(p.query);
    by.set(id, terms);
  }
  return [...by].map(([productId, terms]) => ({ productId, terms }));
}
export const boostedFor = (boosts: Boost[], terms: string[]): string[] => boosts.filter((b) => b.terms.some((t) => terms.includes(t))).map((b) => b.productId);
/** A stored config's boosts (a config saved before boosts existed has only pinned products). */
export const boostsOf = (c: any): Boost[] => (Array.isArray(c?.boosts) ? c.boosts : boostsFromPinned(c?.pinned ?? []));
