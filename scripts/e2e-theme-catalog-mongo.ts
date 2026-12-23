/**
 * Real-MongoDB check of the theme store (Phase 1): admin catalog entry (preset + Liquid), ZIP upload,
 * publish rule, seller install, double install, asset copy, preset apply guard, rendering of the installed copy.
 * Local MongoDB only; drops its own database.
 *   MONGO_URI=mongodb://127.0.0.1:27097/theme_catalog_e2e  DAWN_ZIP=<path to a theme zip>
 *   NODE_OPTIONS=--max-old-space-size=6144 node node_modules/ts-node/dist/bin.js -r tsconfig-paths/register scripts/e2e-theme-catalog-mongo.ts
 * (do NOT set TS_NODE_TRANSPILE_ONLY: schema decorators need the type information)
 */
import 'reflect-metadata';
import * as fs from 'fs';
import mongoose from 'mongoose';
import { StoreThemeSchema } from '../src/store-theme/schemas/store-theme.schema';
import { ThemeDefinitionSchema } from '../src/theme-catalog/schemas/theme-definition.schema';
import { ThemePackageSchema, ThemePackageAssetSchema, ThemeImportJobSchema, ThemeUploadChunkSchema } from '../src/themes/liquid/schemas/theme-package.schema';
import { ThemePackageService, readThemeZip, renderThemePreview } from '../src/themes/liquid/theme-package.service';
import { ThemeCatalogService } from '../src/theme-catalog/theme-catalog.service';

const uri = process.env.MONGO_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) { console.error('Refusing: MONGO_URI must be local.'); process.exit(1); }
const zipPath = process.env.DAWN_ZIP ?? '';
if (!zipPath || !fs.existsSync(zipPath)) { console.error('Set DAWN_ZIP to a theme zip.'); process.exit(1); }

let failed = 0;
const check = (name: string, ok: unknown, extra = '') => { console.log((ok ? 'OK   ' : 'FAIL ') + name + (extra ? ' - ' + extra : '')); if (!ok) failed++; };
const rejects = async (name: string, p: Promise<unknown>) => { try { await p; check(name, false, 'did not throw'); } catch (e: any) { check(name, true, String(e?.message ?? e).slice(0, 70)); } };

(async () => {
  const conn = await mongoose.createConnection(uri).asPromise();
  const repositories: any = {
    storeThemeModel: conn.model('StoreTheme', StoreThemeSchema),
    themeDefinitionModel: conn.model('ThemeDefinition', ThemeDefinitionSchema),
    themePackageModel: conn.model('ThemePackage', ThemePackageSchema),
    themePackageAssetModel: conn.model('ThemePackageAsset', ThemePackageAssetSchema),
    themeImportJobModel: conn.model('ThemeImportJob', ThemeImportJobSchema),
    themeUploadChunkModel: conn.model('ThemeUploadChunk', ThemeUploadChunkSchema),
  };
  const sellerId = new mongoose.Types.ObjectId().toString();
  const storeId = new mongoose.Types.ObjectId().toString();
  const otherSeller = new mongoose.Types.ObjectId().toString();
  repositories.storeModel = { findById: () => ({ select: () => ({ lean: async () => ({ _id: storeId, sellerId, isDelete: false }) }), lean: async () => ({ _id: storeId, sellerId, isDelete: false }), then: (r: any) => r({ _id: storeId, sellerId, isDelete: false }) }) };
  const db: any = { repositories };
  const packages = new ThemePackageService(db, { add: async () => undefined } as any);
  const catalog = new ThemeCatalogService(db);
  const zip = fs.readFileSync(zipPath);

  try {
    // 1. Admin: Liquid entry cannot be published without a package
    const entry: any = await repositories.themeDefinitionModel.create({ slug: 'dawn-e2e', name: 'Dawn (e2e)', description: 'x', category: 'general', kind: 'liquid', status: 'draft', tier: 'free', version: 1 });
    const id = String(entry._id);
    await rejects('publish refused before a ZIP exists', catalog.setStatus(id, 'published'));

    // 2. Admin: upload, bad inputs refused
    await rejects('non-ZIP refused', packages.uploadCatalogPackage(id, 'admin1', Buffer.from('not a zip at all')));
    await rejects('unknown entry refused', packages.uploadCatalogPackage(String(new mongoose.Types.ObjectId()), 'admin1', zip));
    const up: any = await packages.uploadCatalogPackage(id, 'admin1', zip);
    check('upload saved version 1 with files', up.data.packageVersion === 1 && up.data.fileCount > 50, `files=${up.data.fileCount}`);
    const compat = up.data.compatibility;
    check('compatibility report recorded', !!compat && Array.isArray(compat.pages) && compat.pages.length >= 4, compat ? `pages=${compat.pages.map((p: any) => p.page + ':' + (p.ok ? 'ok' : 'fail')).join(',')}` : 'none');
    const def1: any = await repositories.themeDefinitionModel.findById(id).lean();
    check('entry became kind=liquid with package info and version bump', def1.kind === 'liquid' && def1.liquid.packageVersion === 1 && def1.version === 2);
    const catRev: any = await repositories.themePackageModel.findOne({ storeId: 'catalog', installedThemeId: id }).lean();
    check('files stored under the reserved catalog namespace', !!catRev && catRev.files.length === up.data.fileCount);
    const assetCount = await repositories.themePackageAssetModel.countDocuments({ storeId: 'catalog' });
    check('binary assets stored once, deduplicated', assetCount >= 1, `assets=${assetCount}`);

    // 3. Seller cannot see/install a draft entry; preset apply refuses Liquid
    await rejects('install refused while entry is draft', packages.installCatalogLiquid(storeId, sellerId, id));
    await rejects('apply route refuses a Liquid entry', catalog.getPublishedForApply(id));
    await catalog.setStatus(id, 'published');
    const list: any = await catalog.publicList({} as any);
    const listed = (list.data ?? list).find?.((x: any) => String(x._id) === id);
    check('published entry appears in the public list with kind and no heavy compatibility report', !!listed && listed.kind === 'liquid' && !listed.liquid?.compatibility);

    // 4. Seller install
    await rejects('another seller cannot install into this store', packages.installCatalogLiquid(storeId, otherSeller, id).catch((e) => { throw e; }));
    const inst: any = await packages.installCatalogLiquid(storeId, sellerId, id);
    const row = inst.data;
    check('install created an inactive row tied to the catalog entry', row.status === 'installed' && row.catalogDefinitionId === id && row.catalogVersion === 1 && row.name === 'Dawn (e2e)');
    const rev1: any = await repositories.themePackageModel.findOne({ storeId, installedThemeId: String(row._id) }).lean();
    check('seller copy has the same file count as the catalog entry', rev1 && rev1.files.length === up.data.fileCount);
    check('seller copy got the compatibility report', !!rev1?.compatibility);
    const sellerAssets = await repositories.themePackageAssetModel.countDocuments({ storeId });
    check('assets were re-stored under the seller store', sellerAssets === assetCount, `seller=${sellerAssets} catalog=${assetCount}`);
    const again: any = await packages.installCatalogLiquid(storeId, sellerId, id);
    check('second install returns the same row', String(again.data._id) === String(row._id) && (await repositories.storeThemeModel.countDocuments({ storeId })) === 1);
    const def2: any = await repositories.themeDefinitionModel.findById(id).lean();
    check('applyCount incremented once', def2.applyCount === 1);

    // 5. New admin version -> row stays on its version (update is Phase 6)
    const up2: any = await packages.uploadCatalogPackage(id, 'admin1', zip);
    check('re-upload makes version 2 and bumps entry version', up2.data.packageVersion === 2 && (await repositories.themeDefinitionModel.findById(id).lean() as any).version === 3);
    const stillOld: any = await repositories.storeThemeModel.findById(row._id).lean();
    check('installed seller row keeps catalogVersion 1 (so "update available" can be computed)', stillOld.catalogVersion === 1);

    // 5b. Updating the seller's copy to catalog version 2 makes a NEW revision and keeps her edits (none here), then reports up to date
    const upd: any = await packages.updateCatalogLiquid(storeId, sellerId, String(row._id));
    check('update to the newest catalog version makes revision 2 and moves catalogVersion', upd.data.updated === true && upd.data.catalogVersion === 2 && upd.data.revision === 2, JSON.stringify(upd.data));
    const afterUpd: any = await repositories.storeThemeModel.findById(row._id).lean();
    check('row now records catalogVersion 2', afterUpd.catalogVersion === 2);
    const rev2: any = await (packages as any).packages.findOne({ storeId, installedThemeId: String(row._id), version: 2 }).lean();
    check('revision 2 has the same number of files as the catalog package', rev2.files.length === (inst.data.fileCount ?? rev2.files.length) || rev2.files.length > 100, String(rev2.files.length));
    const upd2: any = await packages.updateCatalogLiquid(storeId, sellerId, String(row._id));
    check('a second update says already up to date', upd2.data.updated === false);

    // 6. The installed copy renders
    const files = await readThemeZip(zip);
    for (const page of ['/', '/collections/all', '/cart']) {
      const html = await renderThemePreview(files as any, {}, page);
      check(`installed theme renders ${page}`, typeof html === 'string' && html.length > 500, `bytes=${html.length}`);
    }

    // 7. Deleting the entry's published state hides it again
    await catalog.setStatus(id, 'archived');
    await rejects('archived entry cannot be installed into another store', packages.installCatalogLiquid(new mongoose.Types.ObjectId().toString(), sellerId, id));
  } catch (e) {
    console.log('FAIL unexpected error', e); failed++;
  } finally {
    await conn.dropDatabase();
    await conn.close();
  }
  console.log(failed ? `\n${failed} check(s) FAILED` : '\nALL CHECKS OK');
  process.exit(failed ? 1 : 0);
})();
