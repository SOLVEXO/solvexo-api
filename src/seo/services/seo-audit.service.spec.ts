import { SeoAuditService, computeScore } from './seo-audit.service';
import { FakeModel } from '../../digital-access/testing/fake-db.kit-spec';

/** The audit judges the title and description a visitor really gets (the storefront falls back to automatic text), and scores fairly. */

function setup(store: any, products: any[], categories: any[] = [], extra: { collections?: any[]; pages?: any[] } = {}) {
  const m = { storeModel: new FakeModel(), productModel: new FakeModel(), categoryModel: new FakeModel(), seoAuditResultModel: new FakeModel(), collectionModel: new FakeModel({ isDelete: false, status: 'active', type: 'manual' }), storePageModel: new FakeModel({ isDelete: false, type: 'custom', status: 'published' }) };
  (extra.collections ?? []).forEach((c, i) => m.collectionModel.rows.push({ _id: `c${i + 1}`, storeId: 's1', isDelete: false, status: 'active', type: 'manual', productIds: ['p1'], ...c }));
  (extra.pages ?? []).forEach((pg, i) => m.storePageModel.rows.push({ _id: `g${i + 1}`, storeId: 's1', isDelete: false, type: 'custom', status: 'published', ...pg }));
  m.storeModel.rows.push({ _id: 's1', name: 'Shop One', ...store });
  products.forEach((p, i) => m.productModel.rows.push({ _id: `p${i + 1}`, storeId: 's1', isDelete: false, images: ['a.jpg'], description: 'x'.repeat(200), ...p }));
  categories.forEach((c) => m.categoryModel.rows.push(c));
  const svc = new SeoAuditService(
    { repositories: m } as any,
    { log: async () => undefined } as any,
    { getSettings: async () => ({ rules: [] }) } as any,
    { getChecklist: async () => [] } as any,
    {} as any,
    {} as any,
  );
  return { svc, m };
}
const codes = (r: any) => r.issues.map((i: any) => i.code);
const storeOk = { description: 'A good shop that sells good things.', seo: {} };

describe('SEO audit judges what the storefront really serves', () => {
  it('a product with no meta title is fine: the storefront shows "Name – Store"', async () => {
    const { svc } = setup(storeOk, [{ name: 'Mug', seo: {} }]);
    const r: any = await svc.run('s1');
    expect(codes(r).includes('title_length')).toBe(false);
  });
  it('a meta title the seller wrote is still checked for length', async () => {
    const { svc } = setup(storeOk, [{ name: 'Mug', seo: { metaTitle: 'x'.repeat(80) } }]);
    const r: any = await svc.run('s1');
    expect(codes(r)).toContain('title_length');
  });
  it('a title inherited from the category or store counts as a title too (and is checked for length)', async () => {
    const withCat = setup(storeOk, [{ name: 'Mug', categoryId: '64b7f0f2a1b2c3d4e5f60701', seo: {} }], [{ _id: '64b7f0f2a1b2c3d4e5f60701', seo: { metaTitle: 'y'.repeat(90) } }]);
    expect(codes(await withCat.svc.run('s1'))).toContain('title_length');
    const fine = setup(storeOk, [{ name: 'Mug', categoryId: '64b7f0f2a1b2c3d4e5f60701', seo: {} }], [{ _id: '64b7f0f2a1b2c3d4e5f60701', seo: { metaTitle: 'Mugs' } }]);
    expect(codes(await fine.svc.run('s1')).includes('title_length')).toBe(false);
  });
  it('a product with a description but no meta description is fine (the description is used)', async () => {
    const { svc } = setup(storeOk, [{ name: 'Mug', seo: {}, description: 'A hand made ceramic mug. '.repeat(10) }]);
    expect(codes(await svc.run('s1')).includes('description_length')).toBe(false);
  });
  it('no meta description AND no product description is reported', async () => {
    const { svc } = setup(storeOk, [{ name: 'Mug', seo: {}, description: '' }]);
    const r: any = await svc.run('s1');
    expect(r.issues.some((i: any) => i.code === 'description_length' && i.entityType === 'product')).toBe(true);
  });
  it('a meta description outside the ideal length is an info, not a warning', async () => {
    const { svc } = setup(storeOk, [{ name: 'Mug', seo: { metaDescription: 'short' } }]);
    const r: any = await svc.run('s1');
    expect(r.issues.find((i: any) => i.code === 'description_length').severity).toBe('info');
  });
  it('the store home page is fine with just a name and a description', async () => {
    const { svc } = setup(storeOk, []);
    const r: any = await svc.run('s1');
    expect(r.issues.filter((i: any) => i.entityType === 'store')).toEqual([]);
  });
  it('a store with no description anywhere is reported', async () => {
    const { svc } = setup({ description: '', seo: {} }, []);
    const r: any = await svc.run('s1');
    expect(r.issues.some((i: any) => i.entityType === 'store' && i.code === 'description_length')).toBe(true);
  });
});

describe('duplicate titles are judged on the title each product really gets', () => {
  it('two products with different names and automatic titles are not duplicates', async () => {
    const { svc } = setup(storeOk, [{ name: 'Mug', seo: {} }, { name: 'Plate', seo: {} }]);
    expect(codes(await svc.run('s1')).includes('duplicate_meta')).toBe(false);
  });
  it('two products that share a written title are reported', async () => {
    const { svc } = setup(storeOk, [{ name: 'Mug', seo: { metaTitle: 'Best Mugs' } }, { name: 'Cup', seo: { metaTitle: 'best mugs' } }]);
    expect(codes(await svc.run('s1'))).toContain('duplicate_meta');
  });
  it('two products with the same name (so the same automatic title) are reported', async () => {
    const { svc } = setup(storeOk, [{ name: 'Mug', seo: {} }, { name: 'Mug', seo: {} }]);
    expect(codes(await svc.run('s1'))).toContain('duplicate_meta');
  });
  it('products that only share a category title are reported', async () => {
    const { svc } = setup(storeOk, [{ name: 'A', categoryId: '64b7f0f2a1b2c3d4e5f60701', seo: {} }, { name: 'B', categoryId: '64b7f0f2a1b2c3d4e5f60701', seo: {} }], [{ _id: '64b7f0f2a1b2c3d4e5f60701', seo: { metaTitle: 'Mugs' } }]);
    expect(codes(await svc.run('s1'))).toContain('duplicate_meta');
  });
});

describe('the score', () => {
  const warn = { severity: 'warning' as const, code: 'x', message: 'm' };
  it('is 100 on content when there are no issues', () => {
    expect(computeScore([], 100, 10)).toBe(100);
  });
  it('a large store is not scored 0 just because it is large', () => {
    const issues = Array.from({ length: 100 }, () => warn); // 100 warnings, spread over 500 products
    expect(computeScore(issues, 0, 501) >= 75).toBe(true);
  });
  it('a small store where every page has problems scores low', () => {
    const issues = Array.from({ length: 5 * 5 }, () => ({ ...warn, severity: 'error' as const })); // 5 pages with 5 errors each
    expect(computeScore(issues, 0, 5) < 40).toBe(true);
  });
  it('more issues never raise the score', () => {
    const few = computeScore([warn], 50, 10);
    const many = computeScore([warn, warn, warn, warn], 50, 10);
    expect(many <= few).toBe(true);
  });
  it('stays between 0 and 100', () => {
    expect(computeScore(Array.from({ length: 999 }, () => warn), 0, 1)).toBe(0);
    expect(computeScore([], 100, 1)).toBe(100);
  });
});

describe('collections, pages and the sitemap', () => {
  it('a collection with a description and no meta text is fine', async () => {
    const { svc } = setup(storeOk, [], [], { collections: [{ name: 'Summer', description: 'Light things for hot days.', seo: {} }] });
    const r: any = await svc.run('s1');
    expect(r.issues.filter((i: any) => i.entityType === 'collection')).toEqual([]);
  });
  it('a collection with neither a description nor meta text is reported', async () => {
    const { svc } = setup(storeOk, [], [], { collections: [{ name: 'Summer', description: '', seo: {} }] });
    const r: any = await svc.run('s1');
    expect(r.issues.some((i: any) => i.entityType === 'collection' && i.code === 'description_length')).toBe(true);
  });
  it('a written collection title that is too long is reported', async () => {
    const { svc } = setup(storeOk, [], [], { collections: [{ name: 'Summer', description: 'd'.repeat(100), seo: { metaTitle: 'x'.repeat(90) } }] });
    expect(codes(await svc.run('s1'))).toContain('title_length');
  });
  it('an empty hand-picked collection is reported, an automatic one is not', async () => {
    const empty = setup(storeOk, [], [], { collections: [{ name: 'Empty', description: 'd'.repeat(100), seo: {}, productIds: [] }] });
    expect(codes(await empty.svc.run('s1'))).toContain('thin_content');
    const auto = setup(storeOk, [], [], { collections: [{ name: 'Auto', type: 'automatic', description: 'd'.repeat(100), seo: {}, productIds: [] }] });
    expect(codes(await auto.svc.run('s1')).includes('thin_content')).toBe(false);
  });
  it('a custom page with no meta text is fine; badly sized written text is reported', async () => {
    const fine = setup(storeOk, [], [], { pages: [{ title: 'About', seo: {} }] });
    expect((await fine.svc.run('s1') as any).issues.filter((i: any) => i.entityType === 'page')).toEqual([]);
    const bad = setup(storeOk, [], [], { pages: [{ title: 'About', seo: { metaTitle: 'x'.repeat(90), metaDescription: 'tiny' } }] });
    expect((await bad.svc.run('s1') as any).issues.filter((i: any) => i.entityType === 'page').length).toBe(2);
  });
  it('a password protected store is an error: search engines can not see it', async () => {
    const { svc } = setup({ ...storeOk, privacyMode: 'password' }, []);
    const r: any = await svc.run('s1');
    const issue = r.issues.find((i: any) => i.code === 'sitemap_excluded');
    expect(issue.severity).toBe('error');
  });
  it('noindex products are mentioned once, as info', async () => {
    const { svc } = setup(storeOk, [{ name: 'A', status: 'active', seo: { noindex: true } }, { name: 'B', status: 'active', seo: { noindex: true } }, { name: 'C', status: 'active', seo: {} }]);
    const r: any = await svc.run('s1');
    const list = r.issues.filter((i: any) => i.code === 'sitemap_excluded');
    expect(list.length).toBe(1);
    expect(list[0].severity).toBe('info');
    expect(list[0].message).toContain('2 products');
  });
  it('a normal public store has no sitemap issue', async () => {
    const { svc } = setup(storeOk, [{ name: 'A', status: 'active', seo: {} }]);
    expect(codes(await svc.run('s1')).includes('sitemap_excluded')).toBe(false);
  });
});

describe('a crashing audit is no longer silent', () => {
  function withQueue(jobs: any[], products: any[] = []) {
    const { m } = setup(storeOk, products);
    const lookups: any[] = [];
    const realFind = m.categoryModel.find.bind(m.categoryModel);
    (m.categoryModel as any).find = (filter: any) => { lookups.push(filter); return realFind(filter); };
    const svc = new SeoAuditService(
      { repositories: m } as any,
      { log: async () => undefined } as any,
      { getSettings: async () => ({ rules: [] }) } as any,
      { getChecklist: async () => [] } as any,
      {} as any,
      { getJobs: async () => jobs } as any,
    );
    return { svc, m, lookups };
  }

  it('a product whose categoryId is a name (not an id) no longer breaks the run', async () => {
    const { svc, lookups } = withQueue([], [{ name: 'Mug', categoryId: 'Education & Learning', seo: {} }, { name: 'Cup', categoryId: '64b7f0f2a1b2c3d4e5f60718', seo: {} }]);
    const r: any = await svc.run('s1');
    expect(r.score).toBeGreaterThan(0);
    const asked = lookups.flatMap((f) => f?._id?.$in ?? []);
    expect(asked).toEqual(['64b7f0f2a1b2c3d4e5f60718']);
  });

  it('a failed run is stored and reported, but never shown as a score or in the history', async () => {
    const { svc } = withQueue([]);
    await svc.recordFailure('s1', new Error('boom'));
    expect((await svc.getStatus('s1'))).toMatchObject({ state: 'failed', error: 'boom' });
    await expect(svc.getLatest('s1')).rejects.toThrow();
    const history: any = await svc.getHistory('s1', {});
    expect(history.items).toHaveLength(0);
  });

  it('a good run after a failure clears the failed state; a waiting job shows as running', async () => {
    const { svc } = withQueue([]);
    await svc.recordFailure('s1', new Error('boom'));
    await new Promise((r) => setTimeout(r, 5));
    await svc.run('s1');
    expect((await svc.getStatus('s1')).state).toBe('idle');
    const running = withQueue([{ data: { storeId: 's1' } }]);
    expect((await running.svc.getStatus('s1')).state).toBe('running');
    expect((await running.svc.getStatus('other')).state).not.toBe('running');
  });
});
