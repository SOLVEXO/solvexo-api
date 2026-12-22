import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { SellerSeoPreviewController } from './seller-seo-preview.controller';

const store = { _id: 'S1', sellerId: 'SELLER1', isDelete: false, name: 'Acme', slug: 'acme' };
const storeModel: any = {
  findById: async (id: string) => (id === 'S1' ? store : null),
  findOne: () => ({ select: () => ({ lean: async () => store }) }),
};
const req = (userId: string) => ({ user: { userId, role: 'seller' } });

function make(metaForStore: (s: any, p: string) => Promise<any>) {
  const db: any = { repositories: { storeModel } };
  return new SellerSeoPreviewController({} as any, db, { metaForStore } as any);
}

describe('seller SEO preview: a page of the real storefront', () => {
  it('returns what the live storefront head builder returns for the same address', async () => {
    let asked = '';
    const c = make(async (_s, p) => { asked = p; return { title: 'Shoes – Acme', description: 'Shop Shoes at Acme.', url: 'https://acme.solvexo.store/collections/shoes', canonicalUrl: 'https://acme.solvexo.store/collections/shoes', noindex: false, ogImage: null, jsonLd: [{ '@type': 'CollectionPage' }] }; });
    const r: any = await c.previewPage(req('SELLER1'), 'S1', '/collections/shoes');
    expect(asked).toBe('/collections/shoes');
    expect(r.found).toBe(true);
    expect(r.title).toBe('Shoes – Acme');
    expect(r.url).toBe('https://acme.solvexo.store/collections/shoes');
    expect(r.jsonLd[0]['@type']).toBe('CollectionPage');
  });

  it('answers found:false (not an error) when the storefront has no such page', async () => {
    const c = make(async () => { throw new NotFoundException('nope'); });
    const r: any = await c.previewPage(req('SELLER1'), 'S1', '/nothing');
    expect(r.found).toBe(false);
  });

  it('reports a redirect instead of a page', async () => {
    const c = make(async () => ({ redirect: '/new', statusCode: 301 }));
    const r: any = await c.previewPage(req('SELLER1'), 'S1', '/old');
    expect(r.redirectTo).toBe('/new');
  });

  it('falls back to the home page for a missing or unsafe path', async () => {
    const seen: string[] = [];
    const c = make(async (_s, p) => { seen.push(p); return { title: 'Acme' }; });
    await c.previewPage(req('SELLER1'), 'S1', undefined);
    await c.previewPage(req('SELLER1'), 'S1', '//evil.example');
    expect(seen).toEqual(['/', '/']);
  });

  it('refuses another seller', async () => {
    const c = make(async () => ({}));
    await expect(c.previewPage(req('OTHER'), 'S1', '/')).rejects.toBeInstanceOf(ForbiddenException);
  });
});
