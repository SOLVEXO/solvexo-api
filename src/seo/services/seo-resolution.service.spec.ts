/* eslint-disable prettier/prettier */
import { SeoResolutionService, isSellable, plainText } from './seo-resolution.service';
import { SeoSchemaGeneratorService } from './seo-schema-generator.service';

const PRODUCT_ID = 'a'.repeat(24);
const lean = (value: any) => ({ lean: () => Promise.resolve(value) });

function build(opts: { productSeo?: any; storeSeo?: any; categorySeo?: any; template?: any } = {}) {
  const product = { _id: PRODUCT_ID, storeId: 's1', categoryId: 'c1', name: 'Blue Shirt', slug: 'blue-shirt', description: 'A soft cotton shirt.', images: ['p.jpg'], type: 'physical', seo: opts.productSeo };
  const repositories: any = {
    productModel: { findOne: () => lean(product) },
    productVariantModel: { find: () => lean([{ isDefault: true, price: 10, stock: 5 }]) },
    categoryModel: { findById: () => lean({ _id: 'c1', name: 'Shirts', slug: 'shirts', seo: opts.categorySeo }) },
    storeModel: (() => { const row = { _id: 's1', name: 'Acme', slug: 'acme', seo: opts.storeSeo }; return { findById: () => lean(row), findOne: () => lean(row) }; })(),
  };
  const redis: any = { isConnected: false, get: jest.fn(), set: jest.fn(), del: jest.fn() };
  const platform: any = { getSettings: async () => ({ metaTemplates: opts.template ? [opts.template] : [] }) };
  const schema: any = { buildProductSchema: () => ({}), buildBreadcrumbSchema: () => ({}), buildStoreSchema: () => ({}) };
  return new SeoResolutionService({ repositories } as any, redis, platform, schema);
}

describe('SeoResolutionService.resolve(product)', () => {
  it('defaults to "Product – Store" and the product description', async () => {
    const meta = await build().resolve('product', PRODUCT_ID);
    expect(meta.title).toBe('Blue Shirt – Acme');
    expect(meta.description).toBe('A soft cotton shirt.');
  });

  it('never reuses the store or category meta title/description for a product with no SEO of its own', async () => {
    const meta = await build({
      storeSeo: { metaTitle: 'Acme | Best clothes', metaDescription: 'Store-wide description' },
      categorySeo: { metaTitle: 'Shirts category', metaDescription: 'Category description' },
    }).resolve('product', PRODUCT_ID);
    expect(meta.title).toBe('Blue Shirt – Acme');
    expect(meta.description).toBe('A soft cotton shirt.');
    expect(meta.ogTitle).toBe('Blue Shirt – Acme');
  });

  it('uses the seller\'s own product SEO when set', async () => {
    const meta = await build({
      productSeo: { metaTitle: 'Custom title', metaDescription: 'Custom description' },
      storeSeo: { metaTitle: 'Store title' },
    }).resolve('product', PRODUCT_ID);
    expect(meta.title).toBe('Custom title');
    expect(meta.description).toBe('Custom description');
  });

  it('ignores the platform admin meta templates: only the seller shapes a storefront title', async () => {
    const meta = await build({ template: { key: 'product', titleTemplate: '{{productName}} | Solvexo', descriptionTemplate: 'Buy on Solvexo' } }).resolve('product', PRODUCT_ID);
    expect(meta.title).toBe('Blue Shirt – Acme');
    expect(meta.description).toBe('A soft cotton shirt.');
  });

  it('store home: seller title wins, else the plain store name, never an admin template', async () => {
    const withTemplate = { key: 'store', titleTemplate: '{{storeName}} | Solvexo', descriptionTemplate: 'On Solvexo' };
    const plain = await build({ template: withTemplate }).resolve('store', 's1');
    expect(plain.title).toBe('Acme');
    expect(plain.description).toBe('');
    const custom = await build({ template: withTemplate, storeSeo: { metaTitle: 'Acme – Shirts', metaDescription: 'Great shirts' } }).resolve('store', 's1');
    expect(custom.title).toBe('Acme – Shirts');
    expect(custom.description).toBe('Great shirts');
  });
});

describe('emptied SEO fields count as unset', () => {
  it('product: a seller who clears title/description gets the default back, not a blank tab', async () => {
    const meta = await build({ productSeo: { metaTitle: '', metaDescription: '', ogTitle: '', ogDescription: '' } }).resolve('product', PRODUCT_ID);
    expect(meta.title).toBe('Blue Shirt – Acme');
    expect(meta.description).toBe('A soft cotton shirt.');
    expect(meta.ogTitle).toBe('Blue Shirt – Acme');
  });

  it('store home: empty title falls back to the store name', async () => {
    const meta = await build({ storeSeo: { metaTitle: '', metaDescription: '' } }).resolve('store', 's1');
    expect(meta.title).toBe('Acme');
  });
});

describe('product JSON-LD and description (storefront SEO audit fixes)', () => {
  function buildReal(opts: { description?: string; type?: string; variants?: any[]; baseCurrency?: string | null; ratings?: { averageRating: number; ratingSum: number; totalRatings: number } } = {}) {
    const product = {
      _id: PRODUCT_ID, storeId: 's1', categoryId: null, name: 'Tasbeeh Counter', slug: 'tasbeeh-counter', images: ['p.jpg'], type: opts.type ?? 'physical',
      description: opts.description ?? '<p>A digital counter.</p>',
      ...(opts.ratings ?? {}),
    };
    const repositories: any = {
      productModel: { findOne: () => lean(product) },
      productVariantModel: { find: () => lean(opts.variants ?? [{ isDefault: true, price: 500, stock: 0, unlimitedStock: true }]) },
      categoryModel: { findById: () => lean(null) },
      storeModel: { findById: () => lean({ _id: 's1', name: 'Zam Zam', slug: 'zamzam', baseCurrency: opts.baseCurrency === undefined ? 'PKR' : opts.baseCurrency }) },
    };
    const redis: any = { isConnected: false };
    const platform: any = { getSettings: async () => ({ metaTemplates: [] }) };
    return new SeoResolutionService({ repositories } as any, redis, platform, new SeoSchemaGeneratorService()).resolve('product', PRODUCT_ID);
  }
  const productLd = (meta: any) => meta.jsonLd.find((j: any) => j['@type'] === 'Product');

  it('prices the offer in the store currency, not USD', async () => {
    expect(productLd(await buildReal()).offers.priceCurrency).toBe('PKR');
    expect(productLd(await buildReal({ baseCurrency: 'GBP' })).offers.priceCurrency).toBe('GBP');
  });

  it('an older store with no currency set reads as PKR (the backfill default)', async () => {
    expect(productLd(await buildReal({ baseCurrency: null })).offers.priceCurrency).toBe('PKR');
  });

  it('untracked stock (unlimited) is in stock, as the cart sells it', async () => {
    expect(productLd(await buildReal()).offers.availability).toBe('https://schema.org/InStock');
  });

  it('backorders and preorders are in stock; tracked stock at zero is out of stock', async () => {
    const at = async (v: any) => productLd(await buildReal({ variants: [{ isDefault: true, price: 1, ...v }] })).offers.availability;
    expect(await at({ stock: 0, allowBackorder: true })).toBe('https://schema.org/InStock');
    expect(await at({ stock: 0, preorder: { enabled: true } })).toBe('https://schema.org/InStock');
    expect(await at({ stock: 3, committedStock: 3 })).toBe('https://schema.org/OutOfStock');
    expect(await at({ stock: 0 })).toBe('https://schema.org/OutOfStock');
  });

  it('any sellable variant makes the product in stock, even when the default one is sold out', async () => {
    const meta = await buildReal({ variants: [{ isDefault: true, price: 1, stock: 0 }, { price: 1, stock: 2 }] });
    expect(productLd(meta).offers.availability).toBe('https://schema.org/InStock');
  });

  it('meta description and JSON-LD description are plain text, never HTML', async () => {
    const meta = await buildReal({ description: '<table><tr><td>- Accurate&nbsp;clock<br />- Jamat &amp; Jumma time</td></tr></table>' });
    expect(meta.description).toBe('- Accurate clock - Jamat & Jumma time');
    expect(meta.ogDescription).toBe(meta.description);
    expect(productLd(meta).description).toBe('- Accurate clock - Jamat & Jumma time');
  });

  it('long descriptions are cut to 160 characters after the HTML is removed', async () => {
    const meta = await buildReal({ description: `<p>${'word '.repeat(100)}</p>` });
    expect(meta.description.length).toBeLessThanOrEqual(160);
    expect(meta.description).not.toContain('<');
  });

  it('review count is the number of ratings, not the sum of the stars', async () => {
    const meta = await buildReal({ ratings: { averageRating: 4.5, ratingSum: 9, totalRatings: 2 } });
    expect(productLd(meta).aggregateRating).toEqual({ '@type': 'AggregateRating', ratingValue: 4.5, reviewCount: 2 });
  });

  it('plainText decodes entities and drops scripts and comments', () => {
    expect(plainText('<script>x()</script><!-- c --><p>Qur&#39;an &#x2013; Urdu</p>')).toBe('Qur\'an – Urdu');
    expect(plainText(null)).toBe('');
    expect(plainText('<p>اقوال الامام</p>')).toBe('اقوال الامام');
  });

  it('isSellable: non-physical products are always sellable', () => {
    expect(isSellable({ type: 'digital' }, [])).toBe(true);
    expect(isSellable({ type: 'physical' }, [])).toBe(false);
  });
});
