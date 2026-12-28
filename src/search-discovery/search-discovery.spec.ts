/* eslint-disable prettier/prettier */
import mongoose, { Connection, Types } from 'mongoose';
import { cleanFilters, cleanPinned, fieldValues, cleanSorts, defaultSorts, cleanSynonymGroups, expandQuery, pinnedFor, reportableQuery, termsRegexSource } from './search-discovery.util';
import { addWords, correctedQueries } from './typo.util';
import { SearchConfigSchema, SearchMissSchema } from './search-discovery.schema';
import { SearchDiscoveryService } from './search-discovery.service';

const G = [{ terms: ['sofa', 'couch', 'settee'] }, { terms: ['tee', 't-shirt'] }];

describe('synonyms', () => {
  it('a typed word brings its group; the typed query stays first; unrelated words add nothing', () => {
    expect(expandQuery(G, 'Couch')).toEqual(['couch', 'sofa', 'settee']);
    expect(expandQuery(G, 'blue sofa')).toEqual(['blue sofa', 'sofa', 'couch', 'settee']);
    expect(expandQuery(G, 'lamp')).toEqual(['lamp']);
    expect(expandQuery(G, '  ')).toEqual([]);
  });
  it('regex source escapes every term', () => { expect(termsRegexSource(['t-shirt', 'a.b', 'c+d'])).toBe('t-shirt|a\\.b|c\\+d'); });
  it('cleaning: lowercased, deduped, a group needs two distinct terms', () => {
    expect(cleanSynonymGroups([{ terms: ['Sofa', 'sofa', ' COUCH '] }, { terms: ['alone'] }, { terms: [] }])).toEqual([{ terms: ['sofa', 'couch'] }]);
    expect(() => cleanSynonymGroups('x' as any)).toThrow();
  });
});

describe('pinned products', () => {
  const id = (n: number) => n.toString(16).padStart(24, '0');
  it('cleaning drops bad ids, empty and duplicate queries', () => {
    expect(cleanPinned([{ query: 'Sofa', productIds: [id(1), 'nope', id(1)] }, { query: 'sofa', productIds: [id(2)] }, { query: '', productIds: [id(3)] }, { query: 'x', productIds: [] }])).toEqual([{ query: 'sofa', productIds: [id(1)] }]);
  });
  it('a pin applies when the query (or one of its synonyms) matches exactly', () => {
    const pins = [{ query: 'sofa', productIds: ['a', 'b'] }];
    expect(pinnedFor(pins, expandQuery(G, 'couch'))).toEqual(['a', 'b']);
    expect(pinnedFor(pins, expandQuery(G, 'sofa bed'))).toEqual(['a', 'b']);
    expect(pinnedFor(pins, expandQuery(G, 'lamp'))).toEqual([]);
  });
});

describe('filters and report', () => {
  it('unknown filter keys are dropped and missing ones come back enabled', () => {
    const f = cleanFilters([{ key: 'price', enabled: false }, { key: 'bogus' }, { key: 'vendor' }]);
    expect(f.map((x) => x.key)).toEqual(['price', 'vendor', 'availability', 'categories', 'type', 'tags', 'options']);
    expect(f.find((x) => x.key === 'price')!.enabled).toBe(false); expect(f.find((x) => x.key === 'tags')!.enabled).toBe(true);
  });
  it('only meaningful queries are reported', () => { expect(reportableQuery(' Red  Shoes ')).toBe('red shoes'); expect(reportableQuery('a')).toBeNull(); expect(reportableQuery('!!')).toBeNull(); });
});

describe('sort menu and filter counts', () => {
  it('keeps the seller order, drops unknown keys, adds missing ones back on', () => {
    const r = cleanSorts([{ key: 'price_asc', enabled: true }, { key: 'bogus' }, { key: 'trending', enabled: false }]);
    expect(r.map((x) => x.key).slice(0, 2)).toEqual(['price_asc', 'trending']);
    expect(r.find((x) => x.key === 'trending')!.enabled).toBe(false);
    expect(r.find((x) => x.key === 'oldest')!.enabled).toBe(true);
    expect(r).toHaveLength(defaultSorts().length);
  });
  it('"newest" (Featured) can not be switched off, so a list always opens with a valid sort', () => {
    expect(cleanSorts([{ key: 'newest', enabled: false }]).find((x) => x.key === 'newest')).toEqual({ key: 'newest', enabled: true });
  });
  it('a list is required', () => { expect(() => cleanSorts('x')).toThrow(/list/); });
});

describe('SearchDiscoveryService config (in memory)', () => {
  const makeSvc = () => {
    const docs = new Map<string, any>();
    const cfg: any = {
      findOne: (f: any) => ({ lean: async () => docs.get(f.storeId) ?? null }),
      updateOne: async (f: any, u: any) => { docs.set(f.storeId, { ...(docs.get(f.storeId) ?? {}), storeId: f.storeId, ...u.$set }); },
    };
    return new SearchDiscoveryService(cfg, {} as any, { repositories: {} } as any);
  };
  it('a store that never configured anything gets every filter and sort on, with counts', async () => {
    const pub = await makeSvc().publicFilters('S1');
    expect(pub.filters.every((f: any) => f.enabled)).toBe(true);
    expect(pub.sorts.every((x: any) => x.enabled)).toBe(true);
    expect(pub.showCounts).toBe(true);
  });
  it('saves the sort menu and the counts switch, and the public read returns them', async () => {
    const svc = makeSvc();
    await svc.save('S1', { sorts: [{ key: 'price_desc', enabled: true }, { key: 'oldest', enabled: false }], showCounts: false });
    const pub = await svc.publicFilters('S1');
    expect(pub.sorts[0]).toEqual({ key: 'price_desc', enabled: true });
    expect(pub.sorts.find((x: any) => x.key === 'oldest')!.enabled).toBe(false);
    expect(pub.showCounts).toBe(false);
    // another store is untouched
    expect((await svc.publicFilters('S2')).showCounts).toBe(true);
  });
  it('a bad value is refused and nothing is saved', async () => {
    const svc = makeSvc();
    await expect(svc.save('S1', { showCounts: 'no' })).rejects.toThrow(/true or false/);
    await expect(svc.save('S1', { sorts: 'x' })).rejects.toThrow(/list/);
    expect((await svc.publicFilters('S1')).showCounts).toBe(true);
  });
});

const URI = process.env.MONGO_TEST_URI;
const d = URI ? describe : describe.skip;

d('SearchDiscoveryService on a real MongoDB', () => {
  jest.setTimeout(60000);
  let conn: Connection; let svc: SearchDiscoveryService; const S1 = new Types.ObjectId().toHexString(); const S2 = new Types.ObjectId().toHexString(); let own: string; let foreign: string;
  beforeAll(async () => {
    conn = await mongoose.createConnection(URI as string, { dbName: `search_it_${Date.now()}` }).asPromise();
    const cfg = conn.model('SearchConfig', SearchConfigSchema); const miss = conn.model('SearchMiss', SearchMissSchema); await miss.init();
    const productModel = conn.model('Product', new mongoose.Schema({}, { strict: false }));
    own = String(((await productModel.create({ storeId: S1, isDelete: false })) as any)._id); foreign = String(((await productModel.create({ storeId: S2, isDelete: false })) as any)._id);
    svc = new SearchDiscoveryService(cfg as any, miss as any, { repositories: { productModel } } as any);
  });
  afterAll(async () => { await conn?.dropDatabase(); await conn?.close(); });

  it('saves synonyms and expands them for that store only', async () => {
    await svc.save(S1, { synonyms: [{ terms: ['sofa', 'couch'] }] });
    expect(await svc.terms(S1, 'couch')).toEqual(['couch', 'sofa']);
    expect(await svc.terms(S2, 'couch')).toEqual(['couch']);
    expect(await svc.regexSource(S1, 'couch')).toBe('couch|sofa'); expect(await svc.regexSource(S2, 'couch')).toBeNull();
  });
  it('a pin can only point at this store\'s own products', async () => {
    const r = await svc.save(S1, { pinned: [{ query: 'sofa', productIds: [own, foreign] }] });
    expect(r.pinned).toEqual([{ query: 'sofa', productIds: [own] }]);
    expect(await svc.pinned(S1, 'couch')).toEqual([own]); expect(await svc.pinned(S2, 'sofa')).toEqual([]);
  });
  it('bad input is rejected with a clear error, and nothing is half-saved', async () => {
    await expect(svc.save(S1, { synonyms: 'x' })).rejects.toThrow(/list/);
  });
  it('searches with no result are counted per store and can be cleared', async () => {
    await svc.recordMiss(S1, 'Red Shoes'); await svc.recordMiss(S1, 'red shoes'); await svc.recordMiss(S1, 'x'); await svc.recordMiss(S2, 'red shoes');
    const r = await svc.noResults(S1, {});
    expect(r.items).toHaveLength(1); expect(r.items[0]).toMatchObject({ query: 'red shoes', count: 2 });
    await svc.clearMiss(S1, 'RED SHOES');
    expect((await svc.noResults(S1, {})).total).toBe(0); expect((await svc.noResults(S2, {})).total).toBe(1);
  });
  it('filters default to all on and keep the seller order', async () => {
    expect((await svc.publicFilters(S2)).filters.every((f: any) => f.enabled)).toBe(true);
    await svc.save(S1, { filters: [{ key: 'vendor', enabled: false }] });
    const f = (await svc.getConfig(S1)).filters; expect(f[0]).toEqual({ key: 'vendor', enabled: false });
  });
});

describe('custom field filters', () => {
  it('keeps an added field filter with its place and name, and drops bad keys', () => {
    const out = cleanFilters([{ key: 'mf:material', label: ' Fabric ' }, { key: 'mf:bad key' }, { key: 'price', enabled: false }]);
    expect(out[0]).toEqual({ key: 'mf:material', enabled: true, label: 'Fabric' });
    expect(out.some((f) => f.key === 'mf:bad key')).toBe(false);
  });
  it('refuses more than 25 filters', () => {
    expect(() => cleanFilters(Array.from({ length: 20 }, (_, i) => ({ key: 'mf:f' + i })))).toThrow();
  });
  it('splits text values, words yes/no, ignores empty', () => {
    expect(fieldValues('single_line_text_field', 'Cotton, Linen, Cotton')).toEqual(['Cotton', 'Linen']);
    expect(fieldValues('boolean', 'false')).toEqual(['No']);
    expect(fieldValues('number_integer', '')).toEqual([]);
  });
});

describe('typo tolerance', () => {
  const words = new Set<string>();
  addWords(words, 'Velvet <b>Sofa</b> and Coffee table, model X200');
  it('corrects one missing, extra, wrong or swapped letter', () => {
    for (const q of ['soffa', 'sfa', 'sofs', 'osfa']) expect(correctedQueries(words, q)).toEqual(q.length < 4 ? [] : ['sofa']);
    expect(correctedQueries(words, 'velvte cofee')).toEqual(['velvet coffee']);
  });
  it('leaves known, partial, short, numbered and search-syntax words alone', () => {
    for (const q of ['sofa', 'coff', 'tabel2', 'title:soffa', '"soffa"', 'lamp']) expect(correctedQueries(words, q)).toEqual([]);
  });
});
