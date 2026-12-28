/* eslint-disable prettier/prettier */
import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { SearchConfig, SearchConfigDocument, SearchMiss, SearchMissDocument } from './search-discovery.schema';
import { boostedFor, boostsFromPinned, boostsOf, cleanBoosts, OUT_OF_STOCK_MODES, PREDICTIVE_TYPES, RESULT_TYPES, SearchBehaviour, cleanTypes, searchBehaviour, EMPTY_VALUE_MODES, EmptyValueMode, FILTERABLE_FIELD_TYPES, ValueSetting, cleanValueSettings, fieldValues, cleanFilters, cleanPinned, cleanSorts, cleanSynonymGroups, defaultFilters, defaultSorts, expandQuery, norm, pinnedFor, reportableQuery, termsRegexSource } from './search-discovery.util';
import { addWords, correctedQueries } from './typo.util';

const CACHE_MS = 30_000;
const VOCABULARY_MS = 5 * 60_000;

@Injectable()
export class SearchDiscoveryService {
  private cache = new Map<string, { at: number; cfg: any }>();
  private words = new Map<string, { at: number; set: Set<string> }>();
  constructor(
    @InjectModel(SearchConfig.name) private readonly cfgModel: Model<SearchConfigDocument>,
    @InjectModel(SearchMiss.name) private readonly missModel: Model<SearchMissDocument>,
    private readonly db: DatabaseService,
  ) {}

  private async load(storeId: string) {
    const hit = this.cache.get(storeId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.cfg;
    const cfg = (await this.cfgModel.findOne({ storeId }).lean()) ?? { synonyms: [], pinned: [], filters: defaultFilters(), sorts: defaultSorts(), showCounts: true };
    if (this.cache.size > 2000) this.cache.clear();
    this.cache.set(storeId, { at: Date.now(), cfg });
    return cfg;
  }

  /** The words shoppers can find in this store (typo tolerance corrects towards these). */
  private async vocabulary(storeId: string): Promise<Set<string>> {
    const hit = this.words.get(storeId);
    if (hit && Date.now() - hit.at < VOCABULARY_MS) return hit.set;
    const repo = this.db.repositories as any;
    const set = new Set<string>();
    for (const g of (await this.load(storeId)).synonyms ?? []) for (const t of g.terms ?? []) addWords(set, t);
    const products: any[] = await repo.productModel.find({ storeId, isDelete: false, status: 'active' }).select('_id name vendor merchantType productType tags').limit(5000).lean();
    for (const p of products) for (const v of [p.name, p.vendor, p.merchantType, p.productType, ...(p.tags ?? [])]) addWords(set, v);
    const variants: any[] = await repo.productVariantModel.find({ productId: { $in: products.map((p) => String(p._id)) }, status: 'active', isDelete: false }).select('options').limit(20000).lean();
    for (const v of variants) for (const o of v.options ?? []) addWords(set, o?.value);
    const [pages, posts] = await Promise.all([
      repo.storePageModel.find({ storeId, type: 'custom', status: 'published', isDelete: false }).select('title').limit(500).lean(),
      repo.blogPostModel.find({ storeId, status: 'published', isDelete: false }).select('title').limit(1000).lean(),
    ]);
    for (const row of [...pages, ...posts]) addWords(set, row.title);
    // Descriptions last, so names and tags are never pushed out by the size limit.
    const bodies: any[] = await repo.productModel.find({ storeId, isDelete: false, status: 'active' }).select('description').limit(1000).lean();
    for (const p of bodies) addWords(set, p.description);
    if (this.words.size >= 200) this.words.delete(this.words.keys().next().value as string);
    this.words.set(storeId, { at: Date.now(), set });
    return set;
  }

  /** Corrected spellings of a misspelled query. Never throws. */
  private async corrections(storeId: string, query: string): Promise<string[]> {
    try { return correctedQueries(await this.vocabulary(storeId), query); } catch { return []; }
  }

  /** The terms to search for (typed query first, then spelling corrections and synonyms). Never throws. */
  async terms(storeId: string, query: string): Promise<string[]> {
    const typed = norm(query);
    if (!typed) return [];
    const spellings = [typed, ...(await this.corrections(storeId, typed))];
    try {
      const groups = (await this.load(storeId)).synonyms;
      return [...new Set(spellings.flatMap((s) => expandQuery(groups, s)))].slice(0, 18);
    } catch { return spellings; }
  }
  /** Regex source for the spellings only (pages and articles: synonyms are for products), or null. */
  async typoSource(storeId: string, query: string): Promise<string | null> {
    const fixed = await this.corrections(storeId, query);
    return fixed.length ? termsRegexSource([norm(query), ...fixed]) : null;
  }
  /** Regex source for the expanded terms, or null = no expansion (use the plain behaviour). */
  async regexSource(storeId: string, query: string): Promise<string | null> {
    const t = await this.terms(storeId, query);
    return t.length > 1 ? termsRegexSource(t) : null;
  }
  async pinned(storeId: string, query: string): Promise<string[]> {
    try { return pinnedFor((await this.load(storeId)).pinned, await this.terms(storeId, query)); } catch { return []; }
  }

  /** Product custom fields a filter can be made from. Only fields shown on the storefront: a filter makes their values public. */
  private async eligibleFields(storeId: string): Promise<{ key: string; name: string; type: string }[]> {
    const defs: any[] = await (this.db.repositories as any).metafieldDefinitionModel
      .find({ storeId, ownerResource: 'product', namespace: 'custom', storefrontAccess: true, type: { $in: FILTERABLE_FIELD_TYPES } })
      .select('key name type').sort({ position: 1, createdAt: 1 }).lean();
    return defs.map((d) => ({ key: d.key, name: d.name, type: d.type }));
  }

  /** The custom-field filters shoppers get right now: switched on by the seller and still public. Never throws. */
  async filterFields(storeId: string): Promise<{ key: string; label: string; type: string }[]> {
    try {
      const on = new Map<string, any>(((await this.load(storeId)).filters ?? []).filter((f: any) => f.enabled !== false && String(f.key).startsWith('mf:')).map((f: any) => [String(f.key).slice(3), f]));
      if (!on.size) return [];
      return (await this.eligibleFields(storeId)).filter((d) => on.has(d.key)).map((d) => ({ key: d.key, label: on.get(d.key).label || d.name, type: d.type }));
    } catch { return []; }
  }

  /** Products boosted for this search (the typed words or one of their synonyms). Never throws. */
  async boosted(storeId: string, query: string): Promise<string[]> {
    try { return boostedFor(boostsOf(await this.load(storeId)), await this.terms(storeId, query)); } catch { return []; }
  }

  /** Sold-out handling and result types. Never throws: search must work without this feature. */
  async behaviour(storeId: string): Promise<SearchBehaviour> {
    try { return searchBehaviour(await this.load(storeId)); } catch { return searchBehaviour(null); }
  }

  /** How filter values are shown. Never throws. */
  async valueSettings(storeId: string): Promise<{ byFilter: Map<string, ValueSetting>; empty: EmptyValueMode }> {
    try {
      const c: any = await this.load(storeId);
      return { byFilter: new Map(((c.values ?? []) as ValueSetting[]).map((v) => [v.filter, v])), empty: c.emptyValues ?? 'hide' };
    } catch { return { byFilter: new Map(), empty: 'hide' }; }
  }

  /** The values the store's live products really have, per filter (what the seller can group, order and colour). */
  private async availableValues(storeId: string, fields: { key: string; type: string }[]): Promise<Record<string, string[]>> {
    const repo = this.db.repositories as any;
    const products: any[] = await repo.productModel.find({ storeId, isDelete: false, status: 'active' }).select('_id vendor merchantType tags').limit(5000).lean();
    const ids = products.map((p) => String(p._id));
    const out = new Map<string, Set<string>>();
    const add = (key: string, v: unknown) => { const s = String(v ?? '').trim(); if (!s) return; if (!out.has(key)) out.set(key, new Set()); if (out.get(key)!.size < 200) out.get(key)!.add(s); };
    for (const p of products) { add('vendor', p.vendor); add('type', p.merchantType); for (const t of p.tags ?? []) add('tags', t); }
    const variants: any[] = await repo.productVariantModel.find({ productId: { $in: ids }, status: 'active', isDelete: false }).select('options').lean();
    for (const v of variants) for (const o of v.options ?? []) if (o?.name) add(`opt:${o.name}`, o.value);
    const rows: any[] = fields.length ? await repo.metafieldValueModel.find({ storeId, ownerResource: 'product', namespace: 'custom', ownerId: { $in: ids }, key: { $in: fields.map((f) => f.key) } }).select('key value').lean() : [];
    const types = new Map(fields.map((f) => [f.key, f.type]));
    for (const r of rows) for (const v of fieldValues(types.get(r.key)!, r.value)) add(`mf:${r.key}`, v);
    return Object.fromEntries([...out].map(([k, set]) => [k, [...set].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))]));
  }

  async recordMiss(storeId: string, query: string): Promise<void> {
    const q = reportableQuery(query); if (!q) return;
    try { await this.missModel.updateOne({ storeId, query: q }, { $inc: { count: 1 }, $set: { lastAt: new Date() }, $setOnInsert: { storeId, query: q } }, { upsert: true }); } catch { /* a report must never break a search */ }
  }

  /** Names of this store's live products among `ids`. */
  private async ownProducts(storeId: string, ids: string[]): Promise<Map<string, string>> {
    const rows: any[] = ids.length ? await (this.db.repositories as any).productModel.find({ _id: { $in: ids }, storeId, isDelete: false }).select('_id name').lean() : [];
    return new Map(rows.map((r) => [String(r._id), r.name]));
  }

  async getConfig(storeId: string) { this.cache.delete(storeId); const c: any = await this.load(storeId); return { synonyms: c.synonyms ?? [], pinned: c.pinned ?? [], filters: c.filters?.length ? c.filters : defaultFilters(), sorts: c.sorts?.length ? c.sorts : defaultSorts(), showCounts: c.showCounts !== false, availableFields: await this.eligibleFields(storeId).catch(() => []), ...searchBehaviour(c), boosts: boostsOf(c), boostProducts: Object.fromEntries(await this.ownProducts(storeId, boostsOf(c).map((b) => b.productId)).catch(() => new Map<string, string>())), values: c.values ?? [], emptyValues: c.emptyValues ?? 'hide', availableValues: await this.eligibleFields(storeId).then((f) => this.availableValues(storeId, f)).catch(() => ({})) }; }

  async save(storeId: string, body: any) {
    const set: any = {};
    try {
      if (body?.synonyms !== undefined) set.synonyms = cleanSynonymGroups(body.synonyms);
      // `pinned` is what a dashboard from before boosts still sends.
      if (body?.boosts !== undefined || body?.pinned !== undefined) {
        const boosts = body.boosts !== undefined ? cleanBoosts(body.boosts) : boostsFromPinned(cleanPinned(body.pinned));
        const own = await this.ownProducts(storeId, boosts.map((b) => b.productId));
        set.boosts = boosts.filter((b) => own.has(b.productId));
        set.pinned = [];
      }
      if (body?.filters !== undefined) set.filters = cleanFilters(body.filters);
      if (body?.sorts !== undefined) set.sorts = cleanSorts(body.sorts);
      if (body?.outOfStock !== undefined) {
        if (!(OUT_OF_STOCK_MODES as readonly string[]).includes(body.outOfStock)) throw new Error('Choose how to show sold-out products');
        set.outOfStock = body.outOfStock;
      }
      if (body?.resultTypes !== undefined) set.resultTypes = cleanTypes(body.resultTypes, RESULT_TYPES);
      if (body?.predictiveTypes !== undefined) set.predictiveTypes = cleanTypes(body.predictiveTypes, PREDICTIVE_TYPES);
      if (body?.values !== undefined) set.values = cleanValueSettings(body.values);
      if (body?.emptyValues !== undefined) {
        if (!(EMPTY_VALUE_MODES as readonly string[]).includes(body.emptyValues)) throw new Error('Choose what to do with empty values');
        set.emptyValues = body.emptyValues;
      }
      if (body?.showCounts !== undefined) {
        if (typeof body.showCounts !== 'boolean') throw new Error('showCounts must be true or false');
        set.showCounts = body.showCounts;
      }
    } catch (e: any) { throw new BadRequestException(e.message); }
    await this.cfgModel.updateOne({ storeId }, { $set: set, $setOnInsert: { storeId } }, { upsert: true });
    // Synonym words are part of the typo vocabulary.
    this.words.delete(storeId);
    return this.getConfig(storeId);
  }

  /** What shoppers searched for and found nothing, most frequent first. */
  async noResults(storeId: string, q: { page?: any; limit?: any }) {
    const page = Math.max(1, Number(q.page) || 1); const limit = Math.min(50, Math.max(1, Number(q.limit) || 20));
    const [items, total] = await Promise.all([this.missModel.find({ storeId }).sort({ count: -1, lastAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.missModel.countDocuments({ storeId })]);
    return { items, total, page, limit };
  }
  async clearMiss(storeId: string, query: string) { await this.missModel.deleteOne({ storeId, query: norm(query) }); return { success: true }; }

  /** Public view: only what the storefront needs to draw its filters and sort menu. */
  async publicFilters(storeId: string) { const c: any = await this.load(storeId); return { filters: c.filters?.length ? c.filters : defaultFilters(), sorts: c.sorts?.length ? c.sorts : defaultSorts(), showCounts: c.showCounts !== false }; }
}
