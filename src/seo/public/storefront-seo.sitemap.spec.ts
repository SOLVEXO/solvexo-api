import { StorefrontSeoController } from './storefront-seo.controller';
import { SeoSchemaGeneratorService } from '../services/seo-schema-generator.service';

/** A query that remembers its filter and, like Mongo, drops rows that mention seo.noindex = true when the filter says `$ne: true`. */
function model(rows: any[], filters: any[]) {
  const make = (filter: any): any => {
    filters.push(filter);
    const keep = rows.filter((r) => !(filter?.['seo.noindex']?.$ne === true && r.seo?.noindex === true));
    const q: any = { select: () => q, sort: () => q, lean: async () => keep };
    return q;
  };
  return { find: make };
}

function make(rows: { products?: any[]; pages?: any[]; collections?: any[]; categories?: any[] }, rules: Record<string, string> = {}) {
  const filters: Record<string, any[]> = { product: [], page: [], collection: [], category: [] };
  const db: any = {
    repositories: {
      productModel: model(rows.products ?? [], filters.product),
      storePageModel: model(rows.pages ?? [], filters.page),
      collectionModel: model(rows.collections ?? [], filters.collection),
      categoryModel: model(rows.categories ?? [], filters.category),
      blogPostModel: model([], []),
      blogModel: model([], []),
    },
  };
  return { c: new StorefrontSeoController(db, {} as any, {} as any, { pathResolver: async () => (path: string) => rules[path] ?? null } as any, new SeoSchemaGeneratorService()), filters };
}
const store: any = { _id: 'S1', name: 'Hello', slug: 'hello', updatedAt: new Date() };
const locs = (urls: any[]) => urls.map((u) => u.loc.replace('https://hello.solvexo.store', ''));

describe('sitemap only lists pages that may be indexed', () => {
  const rows = {
    products: [{ slug: 'shown', categoryId: 'c1' }, { slug: 'hidden', categoryId: 'c2', seo: { noindex: true } }],
    pages: [{ slug: 'about' }, { slug: 'secret', seo: { noindex: true } }],
    collections: [{ slug: 'sale' }, { slug: 'private', seo: { noindex: true } }],
    categories: [{ _id: 'c1', slug: 'shoes' }, { _id: 'c2', slug: 'old', seo: { noindex: true } }],
  };

  it('leaves out a product, page, collection and category set to noindex', async () => {
    const { c } = make(rows);
    const urls = locs(await (c as any).sitemapUrls(store, false));
    for (const shown of ['/', '/product/shown', '/about', '/collections/sale', '/category/shoes']) expect(urls).toContain(shown);
    for (const gone of ['/product/hidden', '/secret', '/collections/private', '/category/old']) expect(urls).not.toContain(gone);
  });

  it('the single file and the numbered chunks list the same addresses', async () => {
    const { c } = make(rows);
    const single = locs(await (c as any).sitemapUrls(store, false)).sort();
    const chunked = locs(await (c as any).sitemapUrls(store, true)).sort();
    expect(chunked).toEqual(single);
  });

  it('every query carries the noindex filter', async () => {
    const { c, filters } = make(rows);
    await (c as any).sitemapUrls(store, false);
    for (const key of Object.keys(filters)) expect(filters[key][0]['seo.noindex']).toEqual({ $ne: true });
  });
});

describe('a category with no product in it', () => {
  it('is left out of the sitemap, a parent of a filled sub-category is not', async () => {
    const { c } = make({
      categories: [{ _id: 'a', slug: 'meat' }, { _id: 'b', slug: 'beef', parentId: 'a' }, { _id: 'm', slug: 'mutton', parentId: 'a' }],
      products: [{ slug: 'steak', categoryId: 'b' }],
    });
    const urls = locs(await (c as any).sitemapUrls(store, false));
    expect(urls).toContain('/category/meat');
    expect(urls).toContain('/category/beef');
    expect(urls).not.toContain('/category/mutton');
  });
});

describe('a category under a hidden parent is hidden too', () => {
  const cats = [
    { _id: 'p', slug: 'hidden-parent', status: 'inactive' },
    { _id: 'k', slug: 'kid', parentId: 'p' },
    { _id: 'v', slug: 'visible' },
    { _id: 'vk', slug: 'visible-kid', name: 'Visible Kid', parentId: 'v' },
  ];

  it('the sitemap lists neither the hidden parent nor its sub-category', async () => {
    const { c } = make({ categories: cats, products: [{ slug: 'x', categoryId: 'vk' }, { slug: 'y', categoryId: 'k' }] });
    const urls = locs(await (c as any).sitemapUrls(store, false));
    expect(urls).toContain('/category/visible');
    expect(urls).toContain('/category/visible-kid');
    expect(urls).not.toContain('/category/hidden-parent');
    expect(urls).not.toContain('/category/kid');
  });

  it('the category page of the sub-category is a 404 for crawlers, the visible one is served', async () => {
    const rows = cats;
    const categoryModel: any = {
      findOne: (filter: any) => {
        const slug = filter.$or?.[0]?.slug;
        const found = rows.find((r) => r.slug === slug) ?? null;
        const q: any = { select: () => q, lean: async () => found };
        return q;
      },
      findById: (id: string) => ({ select: () => ({ lean: async () => rows.find((r) => r._id === id) ?? null }) }),
      find: () => ({ select: () => ({ lean: async () => rows }) }),
    };
    const productModel = model([{ categoryId: 'vk' }], []);
    const db: any = { repositories: { categoryModel, productModel, marketModel: { find: () => ({ select: () => ({ lean: async () => [] }) }) }, storeModel: {} } };
    const c: any = new StorefrontSeoController(db, {} as any, { resolve: async () => null } as any, {} as any, new SeoSchemaGeneratorService());
    const ok = await c.routeMeta(store, 'S1', '/category/visible-kid');
    expect(ok.title).toBe('Visible Kid – Hello');
    await expect(c.routeMeta(store, 'S1', '/category/kid')).rejects.toThrow('Category not found');
  });
});

describe('a page whose canonical is another address', () => {
  const origin = 'https://hello.solvexo.store';
  const rows = {
    products: [{ slug: 'shown', categoryId: 'c1', images: ['https://cdn.test/a&b.jpg', 'data:image/png;base64,x'] }, { slug: 'copy', categoryId: 'c1', seo: { canonicalUrlOverride: `${origin}/product/shown` } }],
    collections: [{ slug: 'meat', image: 'https://cdn.test/meat.jpg' }],
    categories: [{ _id: 'c1', slug: 'meat' }],
  };

  it('is left out of the sitemap (path rule or its own override); the target stays', async () => {
    const { c } = make(rows, { '/category/meat': `${origin}/collections/meat`, '/collections/meat': `${origin}/collections/meat` });
    const urls = locs(await (c as any).sitemapUrls(store, false));
    expect(urls).toContain('/collections/meat');
    expect(urls).toContain('/product/shown');
    expect(urls).not.toContain('/category/meat');
    expect(urls).not.toContain('/product/copy');
  });

  it('lists public pictures only', async () => {
    const { c } = make(rows);
    const urls = await (c as any).sitemapUrls(store, false);
    expect(urls.find((u: any) => u.loc.endsWith('/product/shown')).images).toEqual(['https://cdn.test/a&b.jpg']);
    expect(urls.find((u: any) => u.loc.endsWith('/collections/meat')).images).toEqual(['https://cdn.test/meat.jpg']);
  });
});
