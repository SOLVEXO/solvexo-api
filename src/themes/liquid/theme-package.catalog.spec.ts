import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CATALOG_NAMESPACE, ThemePackageService, buildStoredZip } from './theme-package.service';

// In-memory models with just enough Mongo behaviour (equality filters, $in, $set, $inc) for the catalog flow.
const matches = (row: any, filter: Record<string, any>) => Object.entries(filter).every(([k, v]) => {
  if (v && typeof v === 'object' && '$in' in v) return v.$in.includes(row[k]);
  if (v && typeof v === 'object' && '$nin' in v) return !v.$nin.includes(row[k]);
  if (v && typeof v === 'object' && '$lte' in v) return row[k] <= v.$lte && (!('$ne' in v) || row[k] !== v.$ne);
  return row[k] === v;
});
const query = (get: () => any) => {
  const q: any = {
    select: () => q,
    sort: () => q,
    lean: () => Promise.resolve(get()),
    then: (a: any, b: any) => Promise.resolve(get()).then(a, b),
  };
  return q;
};
let counter = 0;
const newId = () => (++counter).toString(16).padStart(24, '0');

function fakeModel(rows: any[]) {
  return {
    rows,
    findOne: (filter: any) => query(() => rows.find((r) => matches(r, filter)) ?? null),
    findById: (id: string) => query(() => rows.find((r) => r._id === id) ?? null),
    find: (filter: any) => query(() => rows.filter((r) => matches(r, filter))),
    create: async (doc: any) => { const row = { _id: newId(), ...doc }; rows.push(row); return row; },
    deleteOne: async (filter: any) => { const i = rows.findIndex((r) => matches(r, filter)); if (i >= 0) rows.splice(i, 1); },
    deleteMany: async (filter: any) => { for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i], filter)) rows.splice(i, 1); },
    updateOne: async (filter: any, update: any) => {
      const row = rows.find((r) => matches(r, filter));
      if (!row) return;
      if (update.$set) Object.assign(row, update.$set);
      if (update.$inc) for (const [k, v] of Object.entries(update.$inc)) row[k] = (row[k] ?? 0) + (v as number);
    },
  };
}

function makeService() {
  const definitions = fakeModel([]);
  const packages: any = fakeModel([]);
  const themes = fakeModel([]);
  const assetRows: any[] = [];
  const assets: any = {
    rows: assetRows,
    bulkWrite: async (ops: any[]) => {
      for (const { updateOne: { filter, update } } of ops) {
        if (!assetRows.find((r) => r.storeId === filter.storeId && r.sha256 === filter.sha256)) assetRows.push({ ...update.$setOnInsert });
      }
    },
    find: (filter: any) => query(() => assetRows.filter((r) => matches(r, filter))),
    deleteMany: async (filter: any) => { for (let i = assetRows.length - 1; i >= 0; i--) if (matches(assetRows[i], filter)) assetRows.splice(i, 1); },
  };
  packages.distinct = async (_field: string, filter: any) => packages.rows.filter((r: any) => matches(r, filter)).flatMap((r: any) => r.files.map((f: any) => f.sha256));
  const repositories: any = {
    storeModel: { findById: async () => ({ isDelete: false, sellerId: 'seller1' }) },
    themeDefinitionModel: definitions,
    themePackageModel: packages,
    storeThemeModel: themes,
    themePackageAssetModel: assets,
  };
  const service = new ThemePackageService({ repositories } as any, { add: async () => undefined } as any);
  return { service, definitions, packages, themes, assets: assetRows };
}

const zipOf = (entries: Record<string, string>) => buildStoredZip(Object.entries(entries).map(([path, text]) => ({ path, data: Buffer.from(text) })));
const themeZip = (title = 'Hello') => zipOf({
  'layout/theme.liquid': '<html><body>{{ content_for_layout }}</body></html>',
  'config/settings_schema.json': '[]',
  'templates/index.json': JSON.stringify({ sections: { m: { type: 'main' } }, order: ['m'] }),
  'sections/main.liquid': `<h1>${title}</h1>`,
  'assets/logo.png': 'PNGDATA',
});

describe('catalog Liquid package upload (admin)', () => {
  it('saves the package under the catalog namespace and marks the entry as a Liquid theme', async () => {
    const { service, definitions, packages, assets } = makeService();
    const def = await definitions.create({ name: 'Dawn', slug: 'dawn', status: 'draft', kind: 'preset', version: 1 });
    const res = await service.uploadCatalogPackage(def._id, 'admin1', themeZip());
    expect(res.data.packageVersion).toBe(1);
    expect(packages.rows).toHaveLength(1);
    expect(packages.rows[0].storeId).toBe(CATALOG_NAMESPACE);
    expect(packages.rows[0].installedThemeId).toBe(def._id);
    expect(packages.rows[0].version).toBe(1);
    expect(assets).toHaveLength(1);
    const after: any = definitions.rows[0];
    expect(after.kind).toBe('liquid');
    expect(after.liquid.packageVersion).toBe(1);
    expect(after.version).toBe(2);
  });

  it('a second upload becomes version 2 and the entry points at it', async () => {
    const { service, definitions } = makeService();
    const def = await definitions.create({ name: 'Dawn', slug: 'dawn', status: 'draft', kind: 'preset', version: 1 });
    await service.uploadCatalogPackage(def._id, 'admin1', themeZip('One'));
    const second = await service.uploadCatalogPackage(def._id, 'admin1', themeZip('Two'));
    expect(second.data.packageVersion).toBe(2);
    expect((definitions.rows[0] as any).liquid.packageVersion).toBe(2);
  });

  it('refuses a file that is not a ZIP, an invalid id and an unknown entry', async () => {
    const { service, definitions } = makeService();
    const def = await definitions.create({ name: 'Dawn', slug: 'dawn', status: 'draft', kind: 'preset', version: 1 });
    await expect(service.uploadCatalogPackage(def._id, 'a', Buffer.from('not a zip'))).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.uploadCatalogPackage('nope', 'a', themeZip())).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.uploadCatalogPackage('f'.repeat(24), 'a', themeZip())).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses a ZIP that is not a theme and leaves the entry unchanged', async () => {
    const { service, definitions } = makeService();
    const def = await definitions.create({ name: 'Dawn', slug: 'dawn', status: 'draft', kind: 'preset', version: 1 });
    await expect(service.uploadCatalogPackage(def._id, 'a', zipOf({ 'README.md': 'x', 'sections/a.liquid': '<p/>' }))).rejects.toBeInstanceOf(BadRequestException);
    expect((definitions.rows[0] as any).kind).toBe('preset');
  });
});

describe('install a catalog Liquid theme (seller)', () => {
  const published = async (ctx: ReturnType<typeof makeService>) => {
    const def = await ctx.definitions.create({ name: 'Dawn', slug: 'dawn', status: 'published', kind: 'preset', version: 1 });
    await ctx.service.uploadCatalogPackage(def._id, 'admin1', themeZip());
    return def;
  };

  it('creates an inactive installed theme with its own copy of the files, assets included', async () => {
    const ctx = makeService();
    const def = await published(ctx);
    const res = await ctx.service.installCatalogLiquid('store1', 'seller1', def._id);
    const row: any = ctx.themes.rows[0];
    expect(res.data.status).toBe('installed');
    expect(res.data.name).toBe('Dawn');
    expect(res.data.catalogDefinitionId).toBe(def._id);
    expect(res.data.catalogVersion).toBe(1);
    expect(row.sourcePackageVersion).toBe(undefined);
    const copy: any = ctx.packages.rows.find((p: any) => p.storeId === 'store1');
    expect(copy.installedThemeId).toBe(String(row._id));
    expect(copy.version).toBe(1);
    expect(copy.files.map((f: any) => f.path).sort()).toEqual(['assets/logo.png', 'config/settings_schema.json', 'layout/theme.liquid', 'sections/main.liquid', 'templates/index.json']);
    expect(ctx.assets.map((a: any) => a.storeId).sort()).toEqual(['catalog', 'store1']);
    expect(copy.compatibility).toBeTruthy();
    expect((ctx.definitions.rows[0] as any).applyCount).toBe(1);
  });

  it('installing twice returns the same row and does not copy again', async () => {
    const ctx = makeService();
    const def = await published(ctx);
    const first = await ctx.service.installCatalogLiquid('store1', 'seller1', def._id);
    const again = await ctx.service.installCatalogLiquid('store1', 'seller1', def._id);
    expect(String(again.data._id)).toBe(String(first.data._id));
    expect(ctx.themes.rows).toHaveLength(1);
    expect(ctx.packages.rows.filter((p: any) => p.storeId === 'store1')).toHaveLength(1);
  });

  it('two stores get independent copies', async () => {
    const ctx = makeService();
    const def = await published(ctx);
    await ctx.service.installCatalogLiquid('store1', 'seller1', def._id);
    await ctx.service.installCatalogLiquid('store2', 'seller1', def._id);
    expect(ctx.packages.rows.filter((p: any) => p.storeId === 'store1')).toHaveLength(1);
    expect(ctx.packages.rows.filter((p: any) => p.storeId === 'store2')).toHaveLength(1);
    expect(ctx.themes.rows).toHaveLength(2);
  });

  it('is not available while the entry is a draft, a preset, has no package, or the id is bad', async () => {
    const ctx = makeService();
    const draft = await ctx.definitions.create({ name: 'D', slug: 'd', status: 'draft', kind: 'liquid', version: 1, liquid: { packageVersion: 1 } });
    const preset = await ctx.definitions.create({ name: 'P', slug: 'p', status: 'published', kind: 'preset', version: 1 });
    const empty = await ctx.definitions.create({ name: 'E', slug: 'e', status: 'published', kind: 'liquid', version: 1, liquid: null });
    for (const id of [draft._id, preset._id, empty._id, 'bad-id']) {
      await expect(ctx.service.installCatalogLiquid('store1', 'seller1', id)).rejects.toBeInstanceOf(NotFoundException);
    }
    expect(ctx.themes.rows).toHaveLength(0);
  });
});

import { mergeThemeUpdate } from './theme-package.service';

describe('mergeThemeUpdate (updating a theme-store theme without losing the seller\'s changes)', () => {
  const file = (path: string, sha: string) => ({ path, encoding: 'utf8' as const, content: sha, size: 1, sha256: sha });
  it('takes new code for untouched files, keeps files the seller edited, adds new files, drops removed untouched ones', () => {
    const oldV = [file('sections/a.liquid', 'a1'), file('config/settings_data.json', 's1'), file('sections/gone.liquid', 'g1'), file('templates/index.json', 't1')];
    const newV = [file('sections/a.liquid', 'a2'), file('config/settings_data.json', 's2'), file('sections/new.liquid', 'n1'), file('templates/index.json', 't2')];
    const mine = [file('sections/a.liquid', 'a1'), file('config/settings_data.json', 'seller'), file('sections/gone.liquid', 'g1'), file('templates/index.json', 't1'), file('sections/mine.liquid', 'm1')];
    const r = mergeThemeUpdate(oldV, newV, mine);
    const by = new Map(r.files.map((f) => [f.path, f.sha256]));
    expect(by.get('sections/a.liquid')).toBe('a2');
    expect(by.get('templates/index.json')).toBe('t2');
    expect(by.get('config/settings_data.json')).toBe('seller');
    expect(by.get('sections/new.liquid')).toBe('n1');
    expect(by.get('sections/mine.liquid')).toBe('m1');
    expect(by.has('sections/gone.liquid')).toBe(false);
    expect(r.keptEdited).toEqual(['config/settings_data.json']);
    expect(r.added).toEqual(['sections/new.liquid']);
    expect(r.removed).toEqual(['sections/gone.liquid']);
  });

  it('keeps a file the seller deleted deleted, and treats every changed file as the seller\'s when the old version is unknown', () => {
    const newV = [file('sections/a.liquid', 'a2'), file('sections/b.liquid', 'b2')];
    const gone = mergeThemeUpdate([file('sections/a.liquid', 'a1'), file('sections/b.liquid', 'b1')], newV, [file('sections/a.liquid', 'a1')]);
    expect(gone.files.map((f) => f.path)).toEqual(['sections/a.liquid']);
    const unknown = mergeThemeUpdate([], newV, [file('sections/a.liquid', 'mine')]);
    expect(unknown.files.find((f) => f.path === 'sections/a.liquid')?.sha256).toBe('mine');
    expect(unknown.added).toEqual(['sections/b.liquid']);
  });
});
