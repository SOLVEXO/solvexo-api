import { NotFoundException } from '@nestjs/common';
import { StorefrontSeoController } from './storefront-seo.controller';
import { SeoSchemaGeneratorService } from '../services/seo-schema-generator.service';

const q = (value: unknown): any => ({ select: () => q(value), sort: () => q(value), limit: () => q(value), lean: async () => value });

function make(overrides: { page?: unknown; collection?: unknown; faqs?: unknown[]; post?: unknown; languages?: string[]; defaultLanguage?: string } = {}) {
  const db: any = {
    repositories: {
      storePageModel: { findOne: () => q(overrides.page ?? null) },
      productModel: { findOne: () => q(null) },
      collectionModel: { findOne: () => q(overrides.collection ?? null) },
      storeFaqModel: { find: () => q(overrides.faqs ?? []) },
      categoryModel: { findOne: () => q(null) },
      blogModel: { findOne: () => q({ _id: 'B1', title: 'Journal', slug: 'journal' }) },
      blogPostModel: { findOne: () => q(overrides.post ?? null) },
      marketModel: { find: () => q(overrides.languages ? [{ languages: overrides.languages }] : []) },
      storeModel: { findById: () => q({ defaultLanguage: overrides.defaultLanguage ?? 'en' }) },
    },
  };
  const redirects: any = { resolve: async () => null };
  return new StorefrontSeoController(db, {} as any, redirects, { resolveForPath: async () => null } as any, new SeoSchemaGeneratorService());
}
const store: any = { _id: 'S1', name: 'Hello Shop', slug: 'hello' };
const meta = (c: StorefrontSeoController, path: string) => (c as any).routeMeta(store, 'S1', path);

describe('storefront SEO document: which addresses exist', () => {
  it('/collections is a real, indexable page (it used to answer 404)', async () => {
    const m = await meta(make(), '/collections');
    expect(m.noindex).toBe(false);
    expect(m.title).toBe('Collections – Hello Shop');
    expect(m.description).toContain('Hello Shop');
    expect(m.jsonLd.map((j: any) => j['@type'])).toEqual(['CollectionPage', 'BreadcrumbList']);
    expect(m.canonicalUrl).toBe('https://hello.solvexo.store/collections');
  });

  it('/faqs is a real, indexable page even when the seller made no page of that name', async () => {
    const m = await meta(make(), '/faqs');
    expect(m.noindex).toBe(false);
    expect(m.title).toBe('FAQs – Hello Shop');
    expect(m.description).toBeTruthy();
  });

  it('a seller-made faqs page still wins', async () => {
    const m = await meta(make({ page: { title: 'Our questions', slug: 'faqs', seo: {} } }), '/faqs');
    expect(m.title).toBe('Our questions – Hello Shop');
    expect(m.description).toBeTruthy();
    expect(m.jsonLd.map((j: any) => j['@type'])).toEqual(['WebPage', 'BreadcrumbList']);
  });

  it('customer-area and digital pages exist for the app but stay out of search engines', async () => {
    for (const p of ['/library', '/memberships', '/licenses', '/learn', '/wholesale', '/subscriptions', '/messaging-preferences', '/discount/SAVE10', '/cod-confirm/abc', '/gift-cards/view/tok']) {
      const m = await meta(make(), p);
      expect(m.noindex).toBe(true);
    }
  });

  it('the FAQ page lists the active questions as FAQPage data', async () => {
    const m = await meta(make({ faqs: [{ question: 'Do you ship?', answer: '<p>Yes, <b>worldwide</b>.</p>' }] }), '/faqs');
    const faq = m.jsonLd.find((j: any) => j['@type'] === 'FAQPage');
    expect(faq.mainEntity[0].acceptedAnswer.text).toBe('Yes, worldwide .');
  });

  it('a collection gets a description, a title with the store and CollectionPage + breadcrumb data', async () => {
    const m = await meta(make({ collection: { name: 'Shoes', slug: 'shoes', description: '', seo: {} } }), '/collections/shoes');
    expect(m.title).toBe('Shoes – Hello Shop');
    expect(m.description).toBe('Shop Shoes at Hello Shop.');
    expect(m.jsonLd.map((j: any) => j['@type'])).toEqual(['CollectionPage', 'BreadcrumbList']);
  });

  it('a blog post description is cut to 160 characters and the post gets Article data', async () => {
    const long = 'word '.repeat(80);
    const m = await meta(make({ post: { title: 'Hello', slug: 'hello-post', excerpt: long, authorName: 'Sam', publishedAt: new Date('2026-01-01') } }), '/blog/hello-post');
    expect(m.description.length).toBeLessThanOrEqual(160);
    expect(m.jsonLd[0]['@type']).toBe('BlogPosting');
    expect(m.jsonLd[0].author.name).toBe('Sam');
  });

  it('a made-up address is still a 404', async () => {
    await expect(meta(make(), '/definitely-not-a-page')).rejects.toBeInstanceOf(NotFoundException);
    await expect(meta(make(), '/collections/nope')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('storefront SEO document: language pages', () => {
  const full = (c: StorefrontSeoController, path: string) => c.metaForStore(store, path);
  it('an Urdu page is marked lang ur and reads right to left from the first HTML', async () => {
    const m: any = await full(make({ languages: ['ur'] }), '/ur/faqs');
    expect(m.lang).toBe('ur');
    expect(m.dir).toBe('rtl');
  });
  it('the default English page and a left-to-right language stay ltr', async () => {
    const en: any = await full(make({ languages: ['ur', 'hi'] }), '/faqs');
    expect(en.lang).toBe('en');
    expect(en.dir).toBe('ltr');
    const hi: any = await full(make({ languages: ['ur', 'hi'] }), '/hi/faqs');
    expect(hi.lang).toBe('hi');
    expect(hi.dir).toBe('ltr');
  });
  it('a store whose own default language is Arabic is right to left on every page', async () => {
    const m: any = await full(make({ defaultLanguage: 'ar' }), '/faqs');
    expect(m.lang).toBe('ar');
    expect(m.dir).toBe('rtl');
  });
});
