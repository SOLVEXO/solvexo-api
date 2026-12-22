import { BadRequestException, ConflictException } from '@nestjs/common';
import { SeoCanonicalService } from './seo-canonical.service';
import { canonicalPathKey, matchesCanonicalPattern, normalizeCanonicalPattern, patternSpecificity } from './seo-canonical-pattern.util';
import { assertSafeSeoDestination } from './seo-url-safety.util';
import { FakeModel } from '../../digital-access/testing/fake-db.kit-spec';

const actor = { id: 'a1' };

function setup() {
  const model = new FakeModel({ isActive: true, isDelete: false });
  // FakeModel documents are plain rows: give them a save() like a Mongoose document.
  const origFindOne = model.findOne.bind(model);
  (model as any).findOne = async (filter: any) => {
    const row = await origFindOne(filter);
    if (row && !row.save) row.save = async () => row;
    return row;
  };
  const db: any = { repositories: { seoCanonicalRuleModel: model, storeModel: new FakeModel() } };
  const svc = new SeoCanonicalService(db, { log: async () => undefined } as any);
  return { svc, model };
}
const add = (svc: SeoCanonicalService, pathPattern: string, canonicalUrl = '/preferred', extra: any = {}) => svc.create('s1', { pathPattern, canonicalUrl, ...extra } as any, actor);

describe('canonical rule patterns', () => {
  it('cleans an address: leading slash, no query, no trailing slash', () => {
    expect(normalizeCanonicalPattern('collections/:handle/')).toBe('/collections/:handle');
    expect(normalizeCanonicalPattern(' /collections/:handle?x=1#top ')).toBe('/collections/:handle');
    expect(normalizeCanonicalPattern('//a//b')).toBe('/a/b');
  });
  it('refuses what can never match, in plain words', () => {
    expect(() => normalizeCanonicalPattern('')).toThrow(/page address/);
    expect(() => normalizeCanonicalPattern('https://shop.com/a')).toThrow(/only the page path/);
    expect(() => normalizeCanonicalPattern('/a/*')).toThrow(/Wildcards/);
    expect(() => normalizeCanonicalPattern('/a b')).toThrow(/not allowed/);
    expect(() => normalizeCanonicalPattern('/' + 'x'.repeat(300))).toThrow(/too long/);
  });
  it('matches one word per placeholder, ignoring case, a trailing slash and the query string', () => {
    expect(matchesCanonicalPattern('/Collections/Sale/', '/collections/:handle')).toBe(true);
    expect(matchesCanonicalPattern('/collections/sale?page=2', '/collections/:handle')).toBe(true);
    expect(matchesCanonicalPattern('/collections', '/collections/:handle')).toBe(false);
    expect(matchesCanonicalPattern('/collections/a/b', '/collections/:handle')).toBe(false);
  });
  it('a fixed word beats a placeholder', () => {
    expect(patternSpecificity('/collections/sale')).toBeGreaterThan(patternSpecificity('/collections/:handle'));
    expect(canonicalPathKey('/A/B/?x')).toBe('/a/b');
  });
});

describe('canonical rules: what a seller experiences', () => {
  it('the most specific rule wins, not the first one saved', async () => {
    const { svc } = setup();
    await add(svc, '/collections/:handle', 'https://x.solvexo.store/general');
    await add(svc, '/collections/sale', 'https://x.solvexo.store/sale-page');
    expect(await svc.resolveForPath('s1', '/collections/sale')).toBe('https://x.solvexo.store/sale-page');
    expect(await svc.resolveForPath('s1', '/collections/shoes')).toBe('https://x.solvexo.store/general');
    expect(await svc.resolveForPath('s1', '/blog')).toBe(null);
  });

  it('a second rule for the same pattern (however it is typed) is refused with a clear sentence', async () => {
    const { svc } = setup();
    await add(svc, '/collections/:handle');
    await expect(add(svc, 'collections/:handle/')).rejects.toBeInstanceOf(ConflictException);
    await expect(add(svc, '/collections/:handle')).rejects.toThrow(/already have a rule for \/collections\/:handle/);
  });

  it('a deleted rule does not block its pattern: adding it again brings it back', async () => {
    const { svc, model } = setup();
    const first: any = await add(svc, '/pages/:slug', '/one');
    await svc.delete('s1', String(first._id), actor);
    expect(await svc.resolveForPath('s1', '/pages/x')).toBe(null);
    const again: any = await add(svc, '/pages/:slug', '/two');
    expect(model.rows.filter((r: any) => r.pathPattern === '/pages/:slug')).toHaveLength(1);
    expect(again.isDelete).toBe(false);
    expect(await svc.resolveForPath('s1', '/pages/x')).toBe('/two');
  });

  it('editing a rule onto a pattern another rule has is refused', async () => {
    const { svc } = setup();
    await add(svc, '/a/:x');
    const b: any = await add(svc, '/b/:x');
    await expect(svc.update('s1', String(b._id), { pathPattern: '/a/:x/' } as any, actor)).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('error wording names the thing the seller typed', () => {
  it('a canonical address says "preferred address"/"canonical address", not "destination"', () => {
    expect(() => assertSafeSeoDestination('not a url', [], 'The canonical address')).toThrow(/^The canonical address must be a page path starting with \//);
    expect(() => assertSafeSeoDestination('http://acme.solvexo.store/a', [], 'The canonical address')).toThrow(/must start with https/);
    expect(() => assertSafeSeoDestination('https://evil.com/a', [], 'The canonical address')).toThrow(/must be on your store.*evil\.com/);
  });
  it('the default label is still "The destination" (redirects)', () => {
    expect(() => assertSafeSeoDestination('nope')).toThrow(/^The destination must be/);
    expect(() => assertSafeSeoDestination('/fine')).not.toThrow();
    expect(() => assertSafeSeoDestination('https://shop.solvexo.store/fine')).not.toThrow();
  });
  it('a rule with a bad preferred address is refused before anything is saved', async () => {
    const { svc, model } = setup();
    await expect(add(svc, '/a/:x', 'https://evil.com/a')).rejects.toBeInstanceOf(BadRequestException);
    expect(model.rows).toHaveLength(0);
  });
});
