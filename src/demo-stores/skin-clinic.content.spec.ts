/* eslint-disable prettier/prettier */
import { validateSections } from '../store-pages/store-pages.service';
import { validateBlockSettings } from '../common/store-content/section-settings.validator';
import { DEMO_STORES } from './demo-store-catalog';

/**
 * The demo-store content must pass exactly the checks a seller's own page content passes, otherwise `create` would
 * fail half-way on a real server. No database: the validators are pure.
 */
describe('demo store content', () => {
  const img = (file: string) => `https://www.solvexo.store/demo/skin-clinic/${file}`;

  for (const [kind, def] of Object.entries(DEMO_STORES)) {
    describe(kind, () => {
      const content = def(img);

      it('has a store, a theme and a home page', () => {
        expect(content.store.slug).toMatch(/^[a-z0-9-]+$/);
        expect(content.theme.themeDefinitionId).toBeTruthy();
        expect(content.home.length).toBeGreaterThan(3);
      });

      it('home page sections validate', () => {
        expect(() => validateSections(content.home as any, 0)).not.toThrow();
      });

      for (const page of content.pages) {
        it(`page "${page.slug}" sections validate`, () => {
          expect(page.slug).toMatch(/^[a-z0-9-]+$/);
          expect(() => validateSections(page.sections as any, 0)).not.toThrow();
        });
      }

      it('header and footer blocks validate', () => {
        for (const b of ((content.theme.header as any).blocks ?? []) as { type: string; settings: Record<string, any> }[]) expect(() => validateBlockSettings(b.type, b.settings)).not.toThrow();
        for (const b of ((content.theme.footer as any).blocks ?? []) as { type: string; settings: Record<string, any> }[]) expect(() => validateBlockSettings(b.type, b.settings)).not.toThrow();
      });

      it('services referenced by packages, providers and reviews exist', () => {
        const names = new Set(content.services.map((s) => s.name));
        for (const p of content.packages) expect(names.has(p.service)).toBe(true);
        for (const p of content.providers) for (const s of p.services) expect(names.has(s)).toBe(true);
        const providers = new Set(content.providers.map((p) => p.name));
        for (const r of content.reviews) { expect(names.has(r.service)).toBe(true); expect(providers.has(r.provider)).toBe(true); expect(r.rating).toBeGreaterThanOrEqual(1); expect(r.rating).toBeLessThanOrEqual(5); }
      });

      it('every image address is https', () => {
        const urls: string[] = [];
        const walk = (v: unknown) => { if (typeof v === 'string') { if (/^https?:\/\//.test(v)) urls.push(v); } else if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') Object.values(v).forEach(walk); };
        walk(content);
        expect(urls.length).toBeGreaterThan(10);
        for (const u of urls) expect(u).toMatch(/^https:\/\//);
      });

      it('blog posts have unique slugs and non-empty content', () => {
        const slugs = content.blog.posts.map((p) => p.slug);
        expect(new Set(slugs).size).toBe(slugs.length);
        for (const p of content.blog.posts) { expect(p.content.length).toBeGreaterThan(2); for (const b of p.content) expect(typeof b.type).toBe('string'); }
      });
    });
  }
});
