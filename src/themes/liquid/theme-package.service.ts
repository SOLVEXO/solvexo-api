/* eslint-disable prettier/prettier */
import { resolveStoreTimeZone } from '../../common/store-timezone.util';
import { getCurrencyDecimals } from '../../common/currency-metadata.const';
import { bundleAvailability } from '../../common/bundle.util';
import { preorderPublicView } from '../../common/preorder.util';
import { expiredUnits } from '../../common/stock-availability.util';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { createHash } from 'crypto';
import * as yauzl from 'yauzl';
import { Liquid } from 'liquidjs';
import { DatabaseService } from '../../database/databaseservice';
import { verifyStoreOwnershipStrict } from '../../common/store-ownership.util';
import { QUEUE_NAMES, THEME_IMPORT_JOB } from '../../queues/queue.constants';
import { readThemePackageStructure, parseThemeJson } from './theme-package-schema.util';
import { registerShopifyFilters, applyThemeSettingDefaults, applySectionSettingDefaults, googleFontsHref } from './liquid-shopify-filters.util';
import type { LiquidRenderCartItemDto } from './dto/render-liquid-theme.dto';
import { API_PUBLIC_ORIGIN } from '../../common/api-origin';
import { checkThemeCompatibility } from './theme-compat.util';
import { registerExtraShopifyFilters } from './liquid-extra-filters.util';
import { enrichLiquidObjects } from './liquid-shopify-objects.util';

// Real-world Shopify themes (Dawn and premium themes) are several MiB with hundreds of files.
const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 40 * 1024 * 1024;
const MAX_FILES = 1500;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const THEME_FOLDERS = new Set(['assets', 'blocks', 'config', 'layout', 'locales', 'sections', 'snippets', 'templates']);
const REQUIRED_FILES = new Set(['layout/theme.liquid', 'config/settings_schema.json', 'templates/index.json']);
const MAX_REVISIONS = 20;
/** Reserved storeId under which admin-uploaded catalog packages are stored (a real store id is a 24-char hex string). */
export const CATALOG_NAMESPACE = 'catalog';
/** A catalog Liquid theme still needs a registered React theme id on its installed row (the row is never rendered by it while a Liquid package is live). */
const LIQUID_BASE_THEME_ID = 'theme-03-fashion';
const TEXT_EXTENSIONS = new Set(['.liquid', '.json', '.css', '.js', '.svg', '.txt', '.xml', '.html', '.map']);
const BINARY_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.mp4', '.webm']);

type PackageFile = { path: string; encoding: 'utf8' | 'base64'; content: string; size: number; sha256: string; external?: boolean };
// Text (liquid/json/css/js) stays inside the revision document; keep it clear of Mongo's 16 MiB document limit.
const MAX_INLINE_BYTES = 12 * 1024 * 1024;

@Injectable()
export class ThemePackageService {
  constructor(
    private readonly db: DatabaseService,
    @InjectQueue(QUEUE_NAMES.THEME_IMPORT) private readonly importQueue: Queue,
  ) {}

  private get packages() { return this.db.repositories.themePackageModel; }
  private get chunks() { return this.db.repositories.themeUploadChunkModel; }
  private get jobs() { return this.db.repositories.themeImportJobModel; }
  /** Parsed published themes (immutable per version), so a storefront page view does not re-read up to 12 MiB from Mongo. */
  private publishedCache = new Map<string, any[]>();
  private get assets() { return this.db.repositories.themePackageAssetModel; }
  private get themes() { return this.db.repositories.storeThemeModel; }
  private get stores() { return this.db.repositories.storeModel; }

  async upload(storeId: string, sellerId: string, installedThemeId: string, archive: Buffer) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    if (!archive?.length || archive.length > MAX_ARCHIVE_BYTES) throw new BadRequestException('Theme ZIP must be between 1 byte and 20 MiB.');
    if (archive.length < 4 || archive[0] !== 0x50 || archive[1] !== 0x4b) throw new BadRequestException('Upload must be a ZIP archive.');
    const files = await readThemeZip(archive);
    validateThemePackage(files);
    return this.createRevision(storeId, installedThemeId, sellerId, files, 'upload');
  }

  // ── Resumable upload: the browser sends the ZIP in small pieces (each retried on its own), then asks us to assemble it ──
  private assertUploadId(uploadId: string) {
    if (!/^[a-f0-9-]{8,64}$/i.test(String(uploadId))) throw new BadRequestException('Invalid upload id.');
  }

  async saveUploadChunk(storeId: string, sellerId: string, installedThemeId: string, uploadId: string, index: number, total: number, data: Buffer) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    this.assertUploadId(uploadId);
    if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || total > 60 || index < 0 || index >= total) throw new BadRequestException('Invalid upload piece.');
    if (!data?.length || data.length > 2 * 1024 * 1024) throw new BadRequestException('Upload piece is empty or too large.');
    // Re-sending the same piece (a retry) simply replaces it.
    await this.chunks.updateOne({ storeId, uploadId, index }, { $set: { storeId, uploadId, index, total, data } }, { upsert: true });
    return { success: true, data: { index } };
  }

  async completeUpload(storeId: string, sellerId: string, installedThemeId: string, uploadId: string, total: number, fileName = '') {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    this.assertUploadId(uploadId);
    if (!Number.isInteger(total) || total < 1 || total > 60) throw new BadRequestException('Invalid upload piece count.');
    const pieces: any[] = await this.chunks.find({ storeId, uploadId }).sort({ index: 1 }).lean();
    const have = new Set(pieces.map((p) => p.index));
    const missing: number[] = [];
    for (let i = 0; i < total; i++) if (!have.has(i)) missing.push(i);
    if (missing.length) throw new BadRequestException(`Upload is incomplete (${missing.length} piece(s) missing). Please try again.`);
    const archive = Buffer.concat(pieces.slice(0, total).map((p) => binaryToBuffer(p.data)));
    await this.chunks.deleteMany({ storeId, uploadId });
    return this.startImport(storeId, sellerId, installedThemeId, archive, fileName);
  }

  // ── Background import (the upload returns at once, the theme shows as "Processing" until it is ready) ──
  async startImport(storeId: string, sellerId: string, installedThemeId: string, archive: Buffer, fileName = '') {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    if (!archive?.length || archive.length > MAX_ARCHIVE_BYTES) throw new BadRequestException('Theme ZIP must be between 1 byte and 20 MiB.');
    if (archive.length < 4 || archive[0] !== 0x50 || archive[1] !== 0x4b) throw new BadRequestException('Upload must be a ZIP archive.');
    const running = await this.jobs.findOne({ storeId, installedThemeId, status: 'processing', updatedAt: { $gt: new Date(Date.now() - 5 * 60 * 1000) } }).select('_id').lean();
    if (running) throw new BadRequestException('Another import for this theme is still running. Please wait for it to finish.');
    // The ZIP bytes are persisted on the job row (Mongo), not handed to BullMQ as job data — Redis is the wrong
    // place for a 20 MiB blob, and this way a worker restart/redeploy mid-import can still pick the job back up
    // from a fresh process instead of it simply vanishing (the old `setImmediate` version could not survive that).
    const job = await this.jobs.create({ storeId, installedThemeId, createdBy: sellerId, fileName: String(fileName).slice(0, 200), status: 'processing', stage: 'reading', archive });
    await this.importQueue.add(THEME_IMPORT_JOB, { jobId: String(job._id) });
    return { success: true, data: { jobId: String(job._id), status: 'processing', stage: 'reading' } };
  }

  private async setJob(jobId: string, patch: Record<string, any>) {
    await this.jobs.updateOne({ _id: jobId }, { $set: patch });
  }

  /** Run by `ThemeImportProcessor` — one BullMQ job per theme import, safe to retry (each run only ever adds a new revision). */
  async processImportJob(jobId: string): Promise<void> {
    const job: any = await this.jobs.findById(jobId).select('+archive storeId installedThemeId createdBy').lean();
    if (!job) return; // the job row is gone (e.g. its 7-day TTL passed) — nothing left to do
    const { storeId, installedThemeId, createdBy: sellerId, archive } = job;
    try {
      if (!archive?.length) throw new BadRequestException('The uploaded ZIP is no longer available. Please upload the theme again.');
      const files = await readThemeZip(binaryToBuffer(archive));
      await this.setJob(jobId, { stage: 'checking' });
      validateThemePackage(files);
      await this.setJob(jobId, { stage: 'saving' });
      const created: any = await this.createRevision(storeId, installedThemeId, sellerId, files, 'upload');
      const version = created?.data?.version;
      await this.setJob(jobId, { stage: 'compatibility', version });
      try {
        const report = await checkThemeCompatibility(files, (list, context, path) => renderThemePreview(list as any, context, path));
        await this.packages.updateOne({ storeId, installedThemeId, version }, { $set: { compatibility: report } });
      } catch { /* the theme is saved either way; a missing report must never fail an import */ }
      await this.setJob(jobId, { status: 'ready', stage: 'done', version, archive: undefined });
      await this.jobs.updateOne({ _id: jobId }, { $unset: { archive: 1 } });
    } catch (error: any) {
      // A bad/incompatible ZIP fails the same way every time — only let BullMQ retry errors that
      // might be transient (a Mongo blip, say); otherwise a retry would just redo the identical,
      // deterministic failure a few seconds later for no benefit.
      const isUserError = error instanceof BadRequestException;
      const message = isUserError ? String(error.message) : 'The theme could not be imported. Please check the ZIP and try again.';
      await this.setJob(jobId, { status: 'failed', stage: 'failed', error: message }).catch(() => undefined);
      if (isUserError) await this.jobs.updateOne({ _id: jobId }, { $unset: { archive: 1 } }).catch(() => undefined);
      if (!isUserError) throw error; // let BullMQ retry; the archive is still on the job row for that next attempt
    }
  }

  async getImportJob(storeId: string, sellerId: string, installedThemeId: string, jobId: string) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    if (!/^[a-f\d]{24}$/i.test(jobId)) throw new NotFoundException('Import not found');
    const job: any = await this.jobs.findOne({ _id: jobId, storeId, installedThemeId }).lean();
    if (!job) throw new NotFoundException('Import not found');
    // A server restart mid-import would leave the job "processing" forever; give up after 5 minutes without progress.
    if (job.status === 'processing' && Date.now() - new Date(job.updatedAt).getTime() > 5 * 60 * 1000) {
      await this.setJob(jobId, { status: 'failed', stage: 'failed', error: 'The import did not finish. Please upload the theme again.' });
      job.status = 'failed'; job.error = 'The import did not finish. Please upload the theme again.';
    }
    return { success: true, data: { jobId: String(job._id), status: job.status, stage: job.stage, error: job.error ?? null, version: job.version ?? null } };
  }

  /** One file's text for the code editor (the revision list stays light; content is fetched on click). */
  async getFile(storeId: string, sellerId: string, installedThemeId: string, version: number, path: string) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    const rev: any = await this.packages.findOne({ storeId, installedThemeId, version }, { files: { $elemMatch: { path: String(path) } } }).lean();
    const file = rev?.files?.[0];
    if (!file) throw new NotFoundException('Theme file not found');
    return { success: true, data: { path: file.path, encoding: file.encoding, size: file.size, content: file.encoding === 'utf8' ? file.content : '' } };
  }

  async list(storeId: string, sellerId: string, installedThemeId: string) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    const docs = await this.packages.find({ storeId, installedThemeId }).select('version changeType restoredFromVersion createdBy createdAt compatibility files.path files.size files.sha256').sort({ version: -1 }).lean();
    return { success: true, data: docs.map((d: any) => ({ ...d, files: d.files.map(({ path, size, sha256 }: any) => ({ path, size, sha256 })) })) };
  }

  async getRevision(storeId: string, sellerId: string, installedThemeId: string, version: number) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    const doc: any = await this.packages.findOne({ storeId, installedThemeId, version }).lean();
    if (!doc) throw new NotFoundException('Theme source revision not found');
    // File text is loaded per file (getFile); sending every file here made opening a big theme slow.
    return { success: true, data: { ...doc, files: doc.files.map(({ path, encoding, size, sha256 }: any) => ({ path, encoding, size, sha256 })) } };
  }

  async getStructure(storeId: string, sellerId: string, installedThemeId: string, version: number) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    const revision = await this.packages.findOne({ storeId, installedThemeId, version }).lean();
    if (!revision) throw new NotFoundException('Theme source revision not found');
    try {
      return { success: true, data: { version, ...readThemePackageStructure(revision.files) } };
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Theme package schema could not be read');
    }
  }

  async editFile(storeId: string, sellerId: string, installedThemeId: string, path: string, content: string) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    const latest = await this.latest(storeId, installedThemeId);
    if (!latest) throw new NotFoundException('Upload a theme package before editing its source files');
    const normalizedPath = normalizePath(path);
    const existing = latest.files.find((file: any) => file.path === normalizedPath);
    if (!existing || existing.encoding !== 'utf8') throw new NotFoundException('Editable theme source file not found');
    if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) throw new BadRequestException('Theme source file exceeds 5 MiB');
    const files = latest.files.map((file: any) => file.path === normalizedPath ? makeFile(normalizedPath, Buffer.from(content, 'utf8'), 'utf8') : file.toObject?.() ?? file);
    validateThemePackage(files);
    return this.createRevision(storeId, installedThemeId, sellerId, files, 'file_edit');
  }

  /** Edit code → "Add a new file": text (utf8) or binary asset (base64), inside a standard theme folder. */
  async addFile(storeId: string, sellerId: string, installedThemeId: string, path: string, content: string, encoding: 'utf8' | 'base64' = 'utf8') {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    const latest = await this.latest(storeId, installedThemeId);
    if (!latest) throw new NotFoundException('Upload a theme package before adding files');
    const normalizedPath = normalizePath(String(path ?? ''));
    const folder = normalizedPath.split('/')[0];
    if (!THEME_FOLDERS.has(folder) || normalizedPath.split('/').length < 2) throw new BadRequestException(`Files must live in one of: ${[...THEME_FOLDERS].join(', ')}`);
    const ext = extension(normalizedPath);
    const isText = TEXT_EXTENSIONS.has(ext);
    if (!isText && !BINARY_EXTENSIONS.has(ext)) throw new BadRequestException('This file type is not allowed in a theme');
    if (!isText && encoding !== 'base64') throw new BadRequestException('Binary theme files must be sent base64-encoded');
    if (typeof content !== 'string') throw new BadRequestException('File content is required');
    const data = Buffer.from(content, isText ? 'utf8' : 'base64');
    if (data.length > MAX_FILE_BYTES) throw new BadRequestException('Theme file exceeds 5 MiB');
    const existing = latest.files.map((f: any) => f.toObject?.() ?? f) as PackageFile[];
    if (existing.some((f) => f.path === normalizedPath)) throw new BadRequestException('A file with that name already exists');
    if (existing.length + 1 > MAX_FILES) throw new BadRequestException('Theme has too many files');
    const files = [...existing, makeFile(normalizedPath, data, isText ? 'utf8' : 'base64')];
    validateThemePackage(files);
    return this.createRevision(storeId, installedThemeId, sellerId, files, 'file_edit');
  }

  async deleteFile(storeId: string, sellerId: string, installedThemeId: string, path: string) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    const latest = await this.latest(storeId, installedThemeId);
    if (!latest) throw new NotFoundException('Theme source not found');
    const normalizedPath = normalizePath(String(path ?? ''));
    if (REQUIRED_FILES.has(normalizedPath)) throw new BadRequestException(`${normalizedPath} is required by every theme and cannot be deleted`);
    const existing = latest.files.map((f: any) => f.toObject?.() ?? f) as PackageFile[];
    if (!existing.some((f) => f.path === normalizedPath)) throw new NotFoundException('Theme file not found');
    const files = existing.filter((f) => f.path !== normalizedPath);
    validateThemePackage(files);
    return this.createRevision(storeId, installedThemeId, sellerId, files, 'file_edit');
  }

  async renameFile(storeId: string, sellerId: string, installedThemeId: string, from: string, to: string) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    const latest = await this.latest(storeId, installedThemeId);
    if (!latest) throw new NotFoundException('Theme source not found');
    const source = normalizePath(String(from ?? ''));
    const target = normalizePath(String(to ?? ''));
    if (REQUIRED_FILES.has(source)) throw new BadRequestException(`${source} is required by every theme and cannot be renamed`);
    if (!THEME_FOLDERS.has(target.split('/')[0]) || target.split('/').length < 2) throw new BadRequestException(`Files must live in one of: ${[...THEME_FOLDERS].join(', ')}`);
    if (extension(source) !== extension(target)) throw new BadRequestException('A file extension cannot be changed');
    const existing = latest.files.map((f: any) => f.toObject?.() ?? f) as PackageFile[];
    if (!existing.some((f) => f.path === source)) throw new NotFoundException('Theme file not found');
    if (existing.some((f) => f.path === target)) throw new BadRequestException('A file with that name already exists');
    const files = existing.map((f) => (f.path === source ? { ...f, path: target } : f));
    validateThemePackage(files);
    return this.createRevision(storeId, installedThemeId, sellerId, files, 'file_edit');
  }

  /** Back to the native (React) storefront: the active theme stops rendering from its Liquid source. Revisions are kept. */
  async unpublish(storeId: string, sellerId: string, installedThemeId: string) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    await this.themes.updateOne({ _id: installedThemeId, storeId }, { $set: { sourcePackageVersion: null } });
    return { success: true, message: 'Liquid source unpublished — the storefront uses the native theme again', data: { installedThemeId, version: null } };
  }

  /** Download a revision as a standard Shopify theme ZIP (no compression, hand-written — no extra dependency). */
  async exportZip(storeId: string, sellerId: string, installedThemeId: string, version?: number): Promise<{ filename: string; buffer: Buffer }> {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    const revision = version === undefined || Number.isNaN(version)
      ? await this.latest(storeId, installedThemeId)
      : await this.packages.findOne({ storeId, installedThemeId, version });
    if (!revision) throw new NotFoundException('Theme source revision not found');
    const hydrated = await this.hydrateAssets(storeId, revision.files as any[]);
    const files = hydrated.map((f) => ({ path: String(f.path), data: Buffer.from(f.content, f.encoding === 'base64' ? 'base64' : 'utf8') }));
    return { filename: `theme-v${revision.version}.zip`, buffer: buildStoredZip(files) };
  }

  async rollback(storeId: string, sellerId: string, installedThemeId: string, version: number) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    const target = await this.packages.findOne({ storeId, installedThemeId, version }).lean();
    if (!target) throw new NotFoundException('Theme source revision not found');
    return this.createRevision(storeId, installedThemeId, sellerId, target.files as any, 'rollback', version);
  }

  /** `draft` lets the editor preview an UNSAVED edit: it replaces one text file in memory for this render only — nothing is persisted. */
  async preview(storeId: string, sellerId: string, installedThemeId: string, version?: number, path = '/', draft?: { path: string; content: string }) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    const revision = version === undefined
      ? await this.latest(storeId, installedThemeId)
      : await this.packages.findOne({ storeId, installedThemeId, version });
    if (!revision) throw new NotFoundException('Upload a theme package before previewing it');
    const requestedPath = normalizeStorefrontPath(path);
    let files = revision.files as PackageFile[];
    if (draft && typeof draft.path === 'string' && typeof draft.content === 'string') {
      const draftPath = normalizePath(draft.path);
      if (Buffer.byteLength(draft.content, 'utf8') > MAX_FILE_BYTES) throw new BadRequestException('Theme source file exceeds 5 MiB');
      const target = files.find((f) => f.path === draftPath);
      if (!target || target.encoding !== 'utf8') throw new NotFoundException('Editable theme source file not found');
      files = files.map((f: any) => (f.path === draftPath ? makeFile(draftPath, Buffer.from(draft.content, 'utf8'), 'utf8') : (f.toObject?.() ?? f)));
    }
    const context = await this.getStorefrontContext(storeId, requestedPath, [], files);
    const html = await renderThemePreview(files as any[], { ...context, assetBase: this.assetBase(storeId, installedThemeId, revision.version) }, requestedPath);
    return { success: true, data: { version: revision.version, html } };
  }

  async publish(storeId: string, sellerId: string, installedThemeId: string, version: number) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    await this.assertInstalledTheme(storeId, installedThemeId);
    const revision = await this.packages.findOne({ storeId, installedThemeId, version }).select('_id version').lean();
    if (!revision) throw new NotFoundException('Theme source revision not found');
    await this.themes.updateMany({ storeId, _id: { $ne: installedThemeId } }, { $set: { status: 'installed' } });
    const published = await this.themes.findOneAndUpdate(
      { _id: installedThemeId, storeId },
      { $set: { status: 'active', sourcePackageVersion: version, lastPublishedAt: new Date() } },
      { new: true },
    ).select('_id sourcePackageVersion status');
    if (!published) throw new NotFoundException('Installed theme not found');
    return {
      success: true,
      message: `Theme source revision ${version} published`,
      data: { installedThemeId, version: published.sourcePackageVersion, status: published.status },
    };
  }

  async renderPublished(storeId: string, path: string, cartItems: LiquidRenderCartItemDto[] = []) {
    const requestedPath = normalizeStorefrontPath(path);
    const theme = await this.themes.findOne({ storeId, status: 'active', sourcePackageVersion: { $ne: null } })
      .select('_id sourcePackageVersion').lean();
    if (!theme || theme.sourcePackageVersion === null || theme.sourcePackageVersion === undefined) {
      throw new NotFoundException('This store does not have a published Liquid theme');
    }
    const cacheKey = `${storeId}:${String(theme._id)}:${theme.sourcePackageVersion}`;
    let themeFiles = this.publishedCache.get(cacheKey);
    if (!themeFiles) {
      const revision: any = await this.packages.findOne({
        storeId, installedThemeId: String(theme._id), version: theme.sourcePackageVersion,
      }).select('files').lean();
      if (!revision) throw new NotFoundException('Published Liquid theme source is unavailable');
      themeFiles = revision.files as any[];
      if (this.publishedCache.size >= 6) this.publishedCache.delete(this.publishedCache.keys().next().value as string);
      this.publishedCache.set(cacheKey, themeFiles);
    }
    const revision = { files: themeFiles };
    const context = await this.getStorefrontContext(storeId, requestedPath, cartItems, revision.files as PackageFile[]);
    const html = await renderThemePreview(revision.files as any[], { ...context, assetBase: this.assetBase(storeId, String(theme._id), theme.sourcePackageVersion) }, requestedPath);
    return { success: true, data: { html, version: theme.sourcePackageVersion } };
  }

  /**
   * Answers a theme's own `fetch('/recommendations/products.json?section_id=&product_id=&limit=')` call (Dawn's
   * `product-recommendations.js` and similar). Shopify returns that section RE-RENDERED as HTML (not JSON) with
   * `recommendations.products` populated — not a plain product list — so a theme's own section markup/styling is
   * reused exactly. We get there by rendering the WHOLE page once (same engine as every other page) with
   * `recommendations` added to the context, then cutting out just the matching `id="shopify-section-<sectionId>"`
   * element, rather than duplicating the section-rendering internals of `renderThemePreview`.
   */
  async renderRecommendationsFragment(storeId: string, path: string, sectionId: string, productId: string, limit: number): Promise<string> {
    const requestedPath = normalizeStorefrontPath(path);
    const theme = await this.themes.findOne({ storeId, status: 'active', sourcePackageVersion: { $ne: null } }).select('_id sourcePackageVersion').lean();
    if (!theme || theme.sourcePackageVersion == null) return '';
    const revision: any = await this.packages.findOne({ storeId, installedThemeId: String(theme._id), version: theme.sourcePackageVersion }).select('files').lean();
    if (!revision) return '';
    const files = revision.files as PackageFile[];
    const productModel = this.db.repositories.productModel;
    const current = await productModel.findOne({ _id: productId, storeId, status: 'active', isDelete: false }).select('categoryId subCategoryId').lean();
    const recommended = current
      ? await productModel.find({
          storeId, status: 'active', isDelete: false, _id: { $ne: productId },
          $or: [{ categoryId: current.categoryId }, { subCategoryId: current.categoryId }],
        }).select('_id name slug images').limit(Math.min(10, Math.max(1, limit))).lean()
      : [];
    const context = await this.getStorefrontContext(storeId, requestedPath, [], files);
    const recommendations = {
      performed: true,
      products_count: recommended.length,
      products: recommended.map((p: any) => ({ id: String(p._id), title: p.name, handle: p.slug, url: `/products/${p.slug}`, featured_image: p.images?.[0] ? { src: p.images[0], alt: p.name } : null, images: p.images ?? [] })),
    };
    const html = await renderThemePreview(files as any[], { ...context, recommendations }, requestedPath);
    return extractSectionFragment(html, sectionId);
  }

  private async getStorefrontContext(
    storeId: string,
    path: string,
    requestedCartItems: LiquidRenderCartItemDto[] = [],
    themeFiles: PackageFile[] = [],
  ) {
    const {
      storeModel, productModel, productVariantModel, collectionModel, blogModel,
      blogPostModel, storePageModel,
    } = this.db.repositories;
    const store = await storeModel.findById(storeId)
      .select('name slug logo baseCurrency currencyDisplay timezone country description tagline contactEmail contactPhone primaryDomain')
      .lean();
    if (!store) throw new NotFoundException('Store not found');
    const productFilter: Record<string, any> = { storeId, status: 'active', isDelete: false };
    const pageType = getPageType(path);
    const productSlug = routeSegment(path, 2);
    const searchTerms = pageType === 'search'
      // Liquid output is not auto-escaped (like Shopify), so a theme that prints `search.terms` raw would reflect
      // attacker HTML into the storefront frame — drop markup characters from the buyer-controlled query up front.
      ? (new URLSearchParams(path.split('?')[1] ?? '').get('q') ?? '').replace(/[<>"'`\u0000-\u001f]/g, '').trim().slice(0, 200)
      : '';

    const collections = await collectionModel.find({ storeId, status: 'active', isDelete: false })
      .select('_id name slug description image type productIds rules sortOrder templateKey')
      .sort({ sortOrder: 1, createdAt: -1 }).limit(100).lean();
    const collectionSlug = pageType === 'collection' ? routeSegment(path, 2) : undefined;
    const currentCollection = collectionSlug
      ? collections.find((collection: any) => collection.slug === collectionSlug)
      : undefined;
    const collectionPageSize = findPaginatePageSize(themeFiles, 'collection.products');
    let currentPage = getRequestedPage(path);
    const requestedSort = COLLECTION_SORTS.find((option) => option.value === new URLSearchParams(path.split('?')[1] ?? '').get('sort_by'));
    const isPaginatedCollection = collectionPageSize !== null && pageType === 'collection';
    let collectionTotal = 0;
    let collectionProductFilter = productFilter;
    let manualCollectionIds: string[] | null = null;
    if (isPaginatedCollection) {
      if (collectionSlug === 'all') {
        collectionTotal = await productModel.countDocuments(productFilter);
      } else if (currentCollection?.type === 'manual') {
        manualCollectionIds = (currentCollection.productIds ?? []).map(String);
        const matchingIds = manualCollectionIds.length
          ? await productModel.find({ ...productFilter, _id: { $in: manualCollectionIds } }).distinct('_id')
          : [];
        const activeIds = new Set(matchingIds.map(String));
        manualCollectionIds = manualCollectionIds.filter((id) => activeIds.has(id));
        collectionTotal = manualCollectionIds.length;
      } else if (currentCollection) {
        collectionProductFilter = { ...productFilter, ...buildCollectionProductFilter(currentCollection.rules) };
        collectionTotal = await productModel.countDocuments(collectionProductFilter);
      } else {
        collectionProductFilter = { ...productFilter, _id: { $in: [] } };
      }
      currentPage = Math.min(currentPage, Math.max(1, Math.ceil(collectionTotal / collectionPageSize!)));
    }
    const isManualPaginatedCollection = isPaginatedCollection && currentCollection?.type === 'manual';
    const pagedManualIds = isManualPaginatedCollection
      ? (manualCollectionIds ?? []).slice((currentPage - 1) * collectionPageSize!, currentPage * collectionPageSize!)
      : null;
    let productQuery = productModel.find(isManualPaginatedCollection
      ? { ...productFilter, _id: { $in: pagedManualIds } }
      : isPaginatedCollection ? collectionProductFilter : productFilter)
      .select('_id name slug description type templateKey images tags categoryId subCategoryId averageRating totalRatings isBundle bundleComponents')
      .sort(requestedSort && !isManualPaginatedCollection ? requestedSort.mongo : { createdAt: -1 })
      .collation({ locale: 'en' });
    if (isPaginatedCollection) {
      if (!isManualPaginatedCollection) productQuery = productQuery.skip((currentPage - 1) * collectionPageSize!).limit(collectionPageSize!);
    } else {
      productQuery = productQuery.limit(250);
    }
    let productRows = await productQuery.lean();
    if (isPaginatedCollection && manualCollectionIds) {
      const order = new Map(manualCollectionIds.map((id, index) => [id, index]));
      productRows = productRows.sort((a: any, b: any) => (order.get(String(a._id)) ?? 0) - (order.get(String(b._id)) ?? 0));
    }
    const productIds = productRows.map((product: any) => String(product._id));
    const variants = productIds.length
      ? await productVariantModel.find({ productId: { $in: productIds }, isDelete: false })
        .select('_id productId price compareAtPrice options sku stock committedStock damagedStock inTransitStock expiredStock expiryBuckets unlimitedStock allowBackorder preorder')
        .lean()
      : [];
    // Bundles: derived availability from the COMPONENT variants (the bundle's own variant carries no stock).
    const compVariantIds = productRows.filter((pr: any) => pr.isBundle).flatMap((pr: any) => (pr.bundleComponents ?? []).map((c: any) => c.variantId));
    const compVariants: any[] = compVariantIds.length
      ? await productVariantModel.find({ _id: { $in: compVariantIds }, isDelete: false }).lean()
      : [];
    const compVariantById = new Map(compVariants.map((v) => [String(v._id), v]));
    const variantsByProduct = new Map<string, any[]>();
    for (const variant of variants as any[]) {
      const key = String(variant.productId);
      variantsByProduct.set(key, [...(variantsByProduct.get(key) ?? []), variant]);
    }
    const products = productRows.map((product: any) => {
      const productVariants = variantsByProduct.get(String(product._id)) ?? [];
      const firstVariant = productVariants[0];
      const optionNames = [...new Set(productVariants.flatMap((variant: any) =>
        (variant.options ?? []).map((option: any) => option.name)).filter(Boolean))];
      const bundleAvail: number | null | undefined = product.isBundle && (product.bundleComponents?.length ?? 0) > 0 ? bundleAvailability(product.bundleComponents, compVariantById) : undefined;
      const storefrontVariants = productVariants.map((variant: any) => ({
        id: String(variant._id),
        title: variant.options?.map((option: any) => option.value).join(' / ') || 'Default',
        price: Math.round(Number(variant.price) * 100),
        compare_at_price: variant.compareAtPrice == null ? null : Math.round(Number(variant.compareAtPrice) * 100),
        sku: variant.sku,
        available: bundleAvail !== undefined ? (bundleAvail === null || bundleAvail > 0) : (variant.unlimitedStock || variant.allowBackorder || availableQuantity(variant) > 0 || (!!variant.preorder?.enabled && !(variant.preorder.limit > 0 && (variant.preorder.sold ?? 0) >= variant.preorder.limit))),
        inventory_quantity: bundleAvail !== undefined ? (bundleAvail ?? 0) : availableQuantity(variant),
        // Pre-order (Solvexo extension): only while the variant is out of stock.
        preorder: bundleAvail === undefined ? preorderPublicView(variant.preorder, availableQuantity(variant)) : null,
        options: variant.options?.map((option: any) => option.value) ?? [],
        option1: variant.options?.[0]?.value ?? null,
        option2: variant.options?.[1]?.value ?? null,
        option3: variant.options?.[2]?.value ?? null,
        option4: variant.options?.[3]?.value ?? null,
        option5: variant.options?.[4]?.value ?? null,
        option6: variant.options?.[5]?.value ?? null,
      }));
      const selectedVariant = storefrontVariants.find((variant: any) => variant.available) ?? storefrontVariants[0] ?? null;
      const prices = productVariants.map((variant: any) => Number(variant.price)).filter(Number.isFinite);
      const compareAtPrices = productVariants.map((variant: any) => Number(variant.compareAtPrice))
        .filter((price: number) => Number.isFinite(price) && price > 0);
      return {
        id: String(product._id),
        type: product.type,
        templateKey: product.templateKey ?? 'default',
        title: product.name,
        handle: product.slug,
        description: product.description,
        description_html: product.description,
        url: `/products/${encodeURIComponent(product.slug ?? '')}`,
        options: optionNames,
        options_with_values: optionNames.map((name, index) => ({
          name, position: index + 1,
          values: [...new Set(productVariants.flatMap((variant: any) =>
            (variant.options ?? []).filter((option: any) => option.name === name).map((option: any) => option.value)))],
        })),
        has_only_default_variant: optionNames.length === 0,
        selected_or_first_available_variant: selectedVariant,
        first_available_variant: storefrontVariants.find((variant: any) => variant.available) ?? null,
        available: bundleAvail !== undefined ? (bundleAvail === null || bundleAvail > 0) : productVariants.some((variant: any) => variant.unlimitedStock || variant.allowBackorder || availableQuantity(variant) > 0 || !!variant.preorder?.enabled),
        // Bundles (Solvexo extension): what the bundle includes.
        bundle: bundleAvail !== undefined ? { components: (product.bundleComponents ?? []).map((c: any) => ({ name: c.name ?? null, quantity: c.quantity })), available: bundleAvail } : null,
        price: Math.round(Math.min(...(prices.length ? prices : [Number(firstVariant?.price ?? 0)])) * 100),
        price_min: Math.round(Math.min(...(prices.length ? prices : [0])) * 100),
        price_max: Math.round(Math.max(...(prices.length ? prices : [0])) * 100),
        compare_at_price: compareAtPrices.length ? Math.round(Math.min(...compareAtPrices) * 100) : null,
        vendor: product.vendor ?? '',
        featured_image: product.images?.[0] ? { src: product.images[0], alt: product.name } : null,
        images: (product.images ?? []).map((src: string) => ({ src, alt: product.name })), video_url: product.videoUrl ?? '', video_first: !!product.videoFirst,
        tags: product.tags ?? [],
        variants: storefrontVariants,
        rating: product.averageRating ?? 0,
        rating_count: product.totalRatings ?? 0,
      };
    });
    const currentProduct = pageType === 'product'
      ? products.find((product) => product.handle === productSlug)
      : undefined;
    const collectionProducts = collections.map((collection: any) => {
      const ids = collection.type === 'manual'
        ? collection.productIds ?? []
        : products.filter((product) => productMatchesCollection(product, collection.rules)).map((product) => product.id);
      const matchingProducts = products.filter((product) => ids.includes(product.id));
      if (collection.type === 'manual') {
        const order = new Map<string, number>(ids.map((id: string, index: number) => [id, index]));
        matchingProducts.sort((a, b) => (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER));
      }
      return {
        id: String(collection._id), title: collection.name, handle: collection.slug,
        template_suffix: collection.templateKey && collection.templateKey !== 'default' ? collection.templateKey : '',
        templateKey: collection.templateKey ?? 'default',
        description: collection.description ?? '', url: `/collections/${encodeURIComponent(collection.slug)}`,
        image: collection.image ? { src: collection.image, alt: collection.name } : null,
        ...collectionSortFields(collection.slug === collectionSlug ? requestedSort?.value : undefined),
        products: matchingProducts,
        products_count: isPaginatedCollection && collection.slug === collectionSlug ? collectionTotal : matchingProducts.length,
        all_products_count: isPaginatedCollection && collection.slug === collectionSlug ? collectionTotal : matchingProducts.length,
      };
    });
    const currentCollectionObject = currentCollection
      ? collectionProducts.find((collection: any) => collection.handle === currentCollection.slug)
      : undefined;
    const allProductsCollection = collectionSlug === 'all' ? {
      id: 'all', title: 'All products', handle: 'all', description: '',
      url: '/collections/all', image: null, products, ...collectionSortFields(requestedSort?.value),
      products_count: isPaginatedCollection ? collectionTotal : products.length,
      all_products_count: isPaginatedCollection ? collectionTotal : products.length,
    } : undefined;
    const searchResults = searchTerms
      ? products.filter((product) => {
        const query = searchTerms.toLocaleLowerCase();
        return product.title.toLocaleLowerCase().includes(query)
          || product.description.toLocaleLowerCase().includes(query)
          || product.tags.some((tag: string) => tag.toLocaleLowerCase().includes(query));
      })
      : [];
    const pageSlug = pageType === 'page' ? routeSegment(path, path.startsWith('/pages/') ? 2 : 1) : undefined;
    const pageRow = pageSlug
      ? await storePageModel.findOne({ storeId, slug: pageSlug, type: 'custom', status: 'published', isDelete: false })
        .select('title slug sections').lean()
      : null;
    const blogs = await blogModel.find({ storeId, isDelete: false })
      .select('_id title slug commentsEnabled createdAt').sort({ createdAt: 1 }).limit(100).lean();
    const blogSlug = pageType === 'blog' || pageType === 'article'
      ? (path.startsWith('/blog/') ? undefined : routeSegment(path, 2))
      : undefined;
    const currentBlog: any = blogSlug
      ? blogs.find((blog: any) => blog.slug === blogSlug)
      : blogs[0];
    const articleSlug = pageType === 'article'
      ? (path.startsWith('/blog/') ? routeSegment(path, 2) : routeSegment(path, 3))
      : undefined;
    const articleRow = articleSlug && currentBlog
      ? await blogPostModel.findOne({
        storeId, blogId: String(currentBlog._id), slug: articleSlug, status: 'published', isDelete: false,
      }).select('title slug excerpt coverImage authorName tags publishedAt content').lean()
      : null;
    const articleContent = articleRow ? renderBlogContent(articleRow.content ?? []) : '';
    const article = articleRow ? {
      id: String(articleRow._id), title: articleRow.title, handle: articleRow.slug,
      excerpt: articleRow.excerpt ?? '', content: articleContent,
      content_html: articleContent,
      image: articleRow.coverImage ? { src: articleRow.coverImage, alt: articleRow.title } : null,
      author: articleRow.authorName ?? '', tags: articleRow.tags ?? [], published_at: articleRow.publishedAt,
      url: `/blogs/${encodeURIComponent(currentBlog.slug)}/${encodeURIComponent(articleRow.slug)}`,
      blog: { title: currentBlog.title, handle: currentBlog.slug, url: `/blogs/${encodeURIComponent(currentBlog.slug)}` },
    } : null;
    const blogPosts = pageType === 'blog' && currentBlog
      ? await blogPostModel.find({
        storeId, blogId: String(currentBlog._id), status: 'published', isDelete: false,
      }).select('title slug excerpt coverImage authorName publishedAt').sort({ publishedAt: -1 }).limit(50).lean()
      : [];
    const page = pageRow ? {
      id: String(pageRow._id), title: pageRow.title, handle: pageRow.slug,
      url: `/pages/${encodeURIComponent(pageRow.slug)}`,
      content: renderPageContent(pageRow.sections ?? []),
      content_html: renderPageContent(pageRow.sections ?? []),
    } : {
      title: article?.title ?? currentCollectionObject?.title ?? currentProduct?.title ?? store.name,
      url: path,
    };
    const resolvedCart = await this.resolveLiquidCart(storeId, requestedCartItems);
    const currency = store.baseCurrency || 'USD';
    const storeOrigin = `https://${store.primaryDomain || `${store.slug}.solvexo.store`}`;
    return {
      shop: {
        name: store.name,
        url: storeOrigin,
        domain: store.primaryDomain || `${store.slug}.solvexo.store`,
        currency,
        description: store.description ?? store.tagline ?? '',
        email: store.contactEmail ?? '',
        phone: store.contactPhone ?? '',
        money_format: liquidMoneyFormat(currency, store.currencyDisplay),
        currency_display: store.currencyDisplay ?? 'symbol',
        timezone: resolveStoreTimeZone(store as any),
        enabled_payment_types: ['visa', 'master', 'american_express', 'apple_pay', 'google_pay'],
      },
      localization: singleMarketLocalization(currency, store.country),
      request: { page_type: pageType, origin: storeOrigin, path },
      page,
      product: currentProduct ?? null,
      collection: currentCollectionObject ?? allProductsCollection ?? null,
      blog: currentBlog ? {
        id: String(currentBlog._id), title: currentBlog.title, handle: currentBlog.slug,
        url: `/blogs/${encodeURIComponent(currentBlog.slug)}`, comments_enabled: currentBlog.commentsEnabled,
        articles: blogPosts.map((post: any) => ({
          id: String(post._id), title: post.title, handle: post.slug, excerpt: post.excerpt ?? '',
          author: post.authorName ?? '', published_at: post.publishedAt,
          image: post.coverImage ? { src: post.coverImage, alt: post.title } : null,
          url: `/blogs/${encodeURIComponent(currentBlog.slug)}/${encodeURIComponent(post.slug)}`,
        })),
      } : null,
      article,
      products: { featured: products[0] ?? null, ...Object.fromEntries(products.map((product) => [product.handle, product])) },
      collections: shopifyCollections(collectionProducts, allProductsCollection, products),
      search: {
        terms: searchTerms,
        performed: getPageType(path) === 'search' && searchTerms.length > 0,
        results: { products: searchResults, count: searchResults.length },
      },
      cart: resolvedCart,
      paginate: isPaginatedCollection
        ? buildShopifyPagination(collectionTotal, collectionPageSize!, currentPage, path)
        : {},
      routes: {
        root_url: '/', cart_url: '/cart', search_url: '/search', account_url: '/account',
        products_url: '/products', collections_url: '/collections', all_products_collection_url: '/collections/all',
        account_login_url: '/login', account_register_url: '/register', cart_add_url: '/cart/add',
      },
      __storefront: { storeId, path, products },
      __resources: await this.getLiquidResources(storeId, themeFiles),
      __storefrontOrigin: storeOrigin,
    };
  }

  private async getLiquidResources(storeId: string, themeFiles: PackageFile[]) {
    const ids = collectLiquidResourceIds(themeFiles);
    if (!ids.length) return {};
    const { productModel, productVariantModel, collectionModel, storePageModel, blogModel, blogPostModel, menuModel } = this.db.repositories;
    const [products, collections, pages, blogs, articles, menus] = await Promise.all([
      productModel.find({ _id: { $in: ids }, storeId, status: 'active', isDelete: false })
        .select('_id name slug description type images tags').lean(),
      collectionModel.find({ _id: { $in: ids }, storeId, status: 'active', isDelete: false })
        .select('_id name slug description image productIds').lean(),
      storePageModel.find({ _id: { $in: ids }, storeId, type: 'custom', status: 'published', isDelete: false })
        .select('_id title slug sections').lean(),
      blogModel.find({ _id: { $in: ids }, storeId, isDelete: false })
        .select('_id title slug commentsEnabled').lean(),
      blogPostModel.find({ _id: { $in: ids }, storeId, status: 'published', isDelete: false })
        .select('_id blogId title slug excerpt coverImage authorName tags publishedAt content').lean(),
      menuModel.find({ _id: { $in: ids }, storeId })
        .select('_id name items').lean(),
    ]);
    const selectedArticleBlogIds = [...new Set((articles as any[]).map((article) => String(article.blogId)).filter(Boolean))];
    const relatedBlogs = selectedArticleBlogIds.length
      ? await blogModel.find({ _id: { $in: selectedArticleBlogIds }, storeId, isDelete: false })
        .select('_id title slug commentsEnabled').lean()
      : [];
    const allBlogs = [...new Map([...blogs as any[], ...relatedBlogs as any[]].map((blog: any) => [String(blog._id), blog])).values()];
    const blogIds = (allBlogs as any[]).map((blog) => String(blog._id));
    const blogArticles = blogIds.length
      ? await blogPostModel.find({ storeId, blogId: { $in: blogIds }, status: 'published', isDelete: false })
        .select('_id blogId title slug excerpt coverImage authorName tags publishedAt content')
        .sort({ publishedAt: -1 }).limit(100).lean()
      : [];
    const allArticles = [...new Map([...articles as any[], ...blogArticles as any[]].map((article: any) => [String(article._id), article])).values()];
    const variants = products.length
      ? await productVariantModel.find({ productId: { $in: products.map((product: any) => String(product._id)) }, isDelete: false, status: 'active' })
        .select('_id productId price compareAtPrice options sku stock committedStock damagedStock inTransitStock expiredStock expiryBuckets unlimitedStock allowBackorder').lean()
      : [];
    const variantsByProduct = new Map<string, any[]>();
    for (const variant of variants as any[]) {
      const productId = String(variant.productId);
      variantsByProduct.set(productId, [...(variantsByProduct.get(productId) ?? []), variant]);
    }
    const resourceMap: Record<string, any> = {};
    for (const product of products as any[]) {
      const productVariants = variantsByProduct.get(String(product._id)) ?? [];
      const mappedVariants = productVariants.map((variant) => ({
        id: String(variant._id), title: variant.options?.map((option: any) => option.value).join(' / ') || 'Default',
        price: Math.round(Number(variant.price) * 100),
        compare_at_price: variant.compareAtPrice == null ? null : Math.round(Number(variant.compareAtPrice) * 100),
        sku: variant.sku,
        available: variant.unlimitedStock || variant.allowBackorder || availableQuantity(variant) > 0,
        inventory_quantity: availableQuantity(variant),
        options: variant.options?.map((option: any) => option.value) ?? [],
        option1: variant.options?.[0]?.value ?? null, option2: variant.options?.[1]?.value ?? null,
        option3: variant.options?.[2]?.value ?? null, option4: variant.options?.[3]?.value ?? null,
        option5: variant.options?.[4]?.value ?? null, option6: variant.options?.[5]?.value ?? null,
      }));
      const prices = productVariants.map((variant) => Number(variant.price)).filter(Number.isFinite);
      resourceMap[String(product._id)] = {
        id: String(product._id), title: product.name, handle: product.slug,
        description: product.description ?? '', description_html: product.description ?? '',
        url: `/products/${encodeURIComponent(product.slug ?? '')}`,
        price: Math.round(Math.min(...(prices.length ? prices : [0])) * 100),
        price_min: Math.round(Math.min(...(prices.length ? prices : [0])) * 100),
        price_max: Math.round(Math.max(...(prices.length ? prices : [0])) * 100),
        available: mappedVariants.some((variant) => variant.available),
        variants: mappedVariants,
        selected_or_first_available_variant: mappedVariants.find((variant) => variant.available) ?? mappedVariants[0] ?? null,
        first_available_variant: mappedVariants.find((variant) => variant.available) ?? null,
        vendor: product.vendor ?? '',
        featured_image: product.images?.[0] ? { src: product.images[0], alt: product.name } : null,
        images: (product.images ?? []).map((src: string) => ({ src, alt: product.name })), video_url: product.videoUrl ?? '', video_first: !!product.videoFirst,
        tags: product.tags ?? [],
      };
    }
    const linkedProductIds = [...new Set((collections as any[]).flatMap((collection) => collection.productIds ?? []).map(String))]
      .filter((id) => /^[a-f\d]{24}$/i.test(id) && !products.some((product: any) => String(product._id) === id));
    const [linkedProducts, automaticCollectionProducts] = await Promise.all([
      linkedProductIds.length
      ? await productModel.find({ _id: { $in: linkedProductIds }, storeId, status: 'active', isDelete: false })
        .select('_id name slug description type images tags').lean()
      : [],
      Promise.all((collections as any[]).filter((collection) => collection.type === 'automatic').map((collection) =>
        productModel.find({ storeId, status: 'active', isDelete: false, ...buildCollectionProductFilter(collection.rules) })
          .select('_id name slug description type images tags').limit(250).lean(),
      )),
    ]);
    const additionalProducts = [...new Map(
      [...linkedProducts as any[], ...automaticCollectionProducts.flat()]
        .filter((product: any) => !products.some((existing: any) => String(existing._id) === String(product._id)))
        .map((product: any) => [String(product._id), product]),
    ).values()];
    if (additionalProducts.length) {
      const linkedVariants = await productVariantModel.find({ productId: { $in: additionalProducts.map((product: any) => String(product._id)) }, isDelete: false, status: 'active' })
        .select('_id productId price compareAtPrice options sku stock committedStock damagedStock inTransitStock expiredStock expiryBuckets unlimitedStock allowBackorder').lean();
      for (const variant of linkedVariants as any[]) {
        const productId = String(variant.productId);
        variantsByProduct.set(productId, [...(variantsByProduct.get(productId) ?? []), variant]);
      }
      for (const product of additionalProducts as any[]) {
        const productVariants = variantsByProduct.get(String(product._id)) ?? [];
        const mappedVariants = productVariants.map((variant) => ({
          id: String(variant._id), title: variant.options?.map((option: any) => option.value).join(' / ') || 'Default',
          price: Math.round(Number(variant.price) * 100),
          compare_at_price: variant.compareAtPrice == null ? null : Math.round(Number(variant.compareAtPrice) * 100),
          sku: variant.sku, available: variant.unlimitedStock || variant.allowBackorder || availableQuantity(variant) > 0,
          inventory_quantity: availableQuantity(variant), options: variant.options?.map((option: any) => option.value) ?? [],
        }));
        const prices = productVariants.map((variant) => Number(variant.price)).filter(Number.isFinite);
        resourceMap[String(product._id)] = {
          id: String(product._id), title: product.name, handle: product.slug,
          description: product.description ?? '', description_html: product.description ?? '',
          url: `/products/${encodeURIComponent(product.slug ?? '')}`,
          price: Math.round(Math.min(...(prices.length ? prices : [0])) * 100),
          price_min: Math.round(Math.min(...(prices.length ? prices : [0])) * 100),
          price_max: Math.round(Math.max(...(prices.length ? prices : [0])) * 100),
          available: mappedVariants.some((variant) => variant.available), variants: mappedVariants,
          selected_or_first_available_variant: mappedVariants.find((variant) => variant.available) ?? mappedVariants[0] ?? null,
          first_available_variant: mappedVariants.find((variant) => variant.available) ?? null,
          vendor: product.vendor ?? '',
        featured_image: product.images?.[0] ? { src: product.images[0], alt: product.name } : null,
          images: (product.images ?? []).map((src: string) => ({ src, alt: product.name })), video_url: product.videoUrl ?? '', video_first: !!product.videoFirst, tags: product.tags ?? [],
        };
      }
    }
    for (const collection of collections as any[]) {
      const linkedProducts = (collection.productIds ?? [])
        .map((id: string) => resourceMap[String(id)])
        .filter(Boolean);
      resourceMap[String(collection._id)] = {
        id: String(collection._id), title: collection.name, handle: collection.slug,
        description: collection.description ?? '', url: `/collections/${encodeURIComponent(collection.slug)}`,
        image: collection.image ? { src: collection.image, alt: collection.name } : null,
        products: linkedProducts, products_count: linkedProducts.length, all_products_count: linkedProducts.length,
      };
    }
    for (const page of pages as any[]) {
      const content = renderPageContent(page.sections ?? []);
      resourceMap[String(page._id)] = { id: String(page._id), title: page.title, handle: page.slug, url: `/pages/${encodeURIComponent(page.slug)}`, content, content_html: content };
    }
    const articleBlogById = new Map((allBlogs as any[]).map((blog) => [String(blog._id), blog]));
    const articlesByBlog = new Map<string, any[]>();
    for (const article of allArticles as any[]) {
      const blog = articleBlogById.get(String(article.blogId));
      const articleResource = {
        id: String(article._id), title: article.title, handle: article.slug,
        excerpt: article.excerpt ?? '', content: renderBlogContent(article.content ?? []),
        content_html: renderBlogContent(article.content ?? []),
        image: article.coverImage ? { src: article.coverImage, alt: article.title } : null,
        author: article.authorName ?? '', tags: article.tags ?? [], published_at: article.publishedAt,
        url: `/blogs/${encodeURIComponent(blog?.slug ?? String(article.blogId))}/${encodeURIComponent(article.slug)}`,
        blog: blog ? { id: String(blog._id), title: blog.title, handle: blog.slug, url: `/blogs/${encodeURIComponent(blog.slug)}` } : null,
      };
      resourceMap[String(article._id)] = articleResource;
      const blogId = String(article.blogId);
      articlesByBlog.set(blogId, [...(articlesByBlog.get(blogId) ?? []), articleResource]);
    }
    for (const blog of allBlogs as any[]) {
      resourceMap[String(blog._id)] = {
        id: String(blog._id), title: blog.title, handle: blog.slug,
        url: `/blogs/${encodeURIComponent(blog.slug)}`, comments_enabled: blog.commentsEnabled,
        articles: articlesByBlog.get(String(blog._id)) ?? [],
      };
    }
    for (const menu of menus as any[]) {
      resourceMap[String(menu._id)] = {
        id: String(menu._id), title: menu.name, handle: String(menu.name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
        links: (menu.items ?? []).map((item: any) => toLiquidMenuLink(item, resourceMap)),
      };
    }
    return resourceMap;
  }

  private async resolveLiquidCart(storeId: string, requestedItems: LiquidRenderCartItemDto[]) {
    const distinctItems = [...new Map(
      requestedItems.map((item) => [`${item.productId}:${item.productVariantId}`, item]),
    ).values()];
    if (!distinctItems.length) return { item_count: 0, total_price: 0, items: [] };

    const productIds = [...new Set(distinctItems.map((item) => item.productId))];
    const variantIds = distinctItems.map((item) => item.productVariantId);
    const [products, variants] = await Promise.all([
      this.db.repositories.productModel.find({ _id: { $in: productIds }, storeId, status: 'active', isDelete: false })
        .select('_id name slug type images').lean(),
      this.db.repositories.productVariantModel.find({
        _id: { $in: variantIds }, productId: { $in: productIds }, isDelete: false, status: 'active',
      }).select('_id productId price compareAtPrice options sku').lean(),
    ]);
    const productsById = new Map(products.map((product: any) => [String(product._id), product]));
    const variantsById = new Map(variants.map((variant: any) => [String(variant._id), variant]));
    const items = distinctItems.flatMap((requested) => {
      const product: any = productsById.get(requested.productId);
      const variant: any = variantsById.get(requested.productVariantId);
      if (!product || !variant || String(variant.productId) !== requested.productId) return [];
      const unitPrice = Math.round(Number(variant.price) * 100);
      return [{
        id: String(variant._id),
        key: String(variant._id),
        product_id: String(product._id),
        variant_id: String(variant._id),
        product: {
          id: String(product._id), title: product.name, handle: product.slug,
          url: `/products/${encodeURIComponent(product.slug ?? "")}`,
          vendor: product.vendor ?? '',
        featured_image: product.images?.[0] ? { src: product.images[0], alt: product.name } : null,
        },
        variant: {
          id: String(variant._id), title: variant.options?.map((option: any) => option.value).join(' / ') || 'Default',
          sku: variant.sku, price: unitPrice,
        },
        title: product.name,
        quantity: requested.quantity,
        price: unitPrice,
        original_price: unitPrice,
        final_price: unitPrice,
        line_price: unitPrice * requested.quantity,
        final_line_price: unitPrice * requested.quantity,
        image: product.images?.[0] ?? null,
        url: `/products/${encodeURIComponent(product.slug ?? "")}`,
        product_type: product.type,
      }];
    });
    return {
      item_count: items.reduce((count, item) => count + item.quantity, 0),
      total_price: items.reduce((total, item) => total + item.final_line_price, 0),
      items,
    };
  }

  // ── Admin theme catalog: Liquid entries ────────────────────────────────────────────────────────────────────────
  // A catalog package is a normal ThemePackage revision stored under the reserved namespace storeId = 'catalog'
  // and installedThemeId = the ThemeDefinition id, so it reuses the same asset de-duplication and revision pruning.

  /** Admin: read, validate and save a ZIP as the newest package of one catalog entry, and record the compatibility report on it. */
  async uploadCatalogPackage(definitionId: string, adminId: string, archive: Buffer) {
    if (!/^[a-f\d]{24}$/i.test(String(definitionId))) throw new NotFoundException('Theme not found');
    const definition: any = await this.db.repositories.themeDefinitionModel.findById(definitionId).select('_id kind').lean();
    if (!definition) throw new NotFoundException('Theme not found');
    if (!archive?.length || archive.length > MAX_ARCHIVE_BYTES) throw new BadRequestException('Theme ZIP must be between 1 byte and 20 MiB.');
    if (archive.length < 4 || archive[0] !== 0x50 || archive[1] !== 0x4b) throw new BadRequestException('Upload must be a ZIP archive.');
    const files = await readThemeZip(archive);
    validateThemePackage(files);
    const created: any = await this.createRevision(CATALOG_NAMESPACE, definitionId, adminId, files, 'upload');
    const version: number = created.data.version;
    let compatibility: Record<string, any> | null = null;
    try {
      compatibility = await checkThemeCompatibility(files, (list, context, path) => renderThemePreview(list as any, context, path)) as any;
      await this.packages.updateOne({ storeId: CATALOG_NAMESPACE, installedThemeId: definitionId, version }, { $set: { compatibility } });
    } catch { /* the package is saved either way; a missing report must never block the admin */ }
    await this.db.repositories.themeDefinitionModel.updateOne({ _id: definitionId }, {
      $set: { kind: 'liquid', liquid: { packageVersion: version, fileCount: files.length, uploadedAt: new Date(), uploadedBy: adminId, compatibility } },
      $inc: { version: 1 },
    });
    return { success: true, message: `Theme package saved as version ${version}`, data: { packageVersion: version, fileCount: files.length, compatibility } };
  }

  /**
   * Seller: install a published Liquid catalog entry. Creates a new installed row (never active: the seller
   * previews and publishes it like any imported theme) and copies the entry's files into that row as revision 1.
   * Installing the same entry twice returns the row that already exists.
   */
  async installCatalogLiquid(storeId: string, sellerId: string, definitionId: string) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    if (!/^[a-f\d]{24}$/i.test(String(definitionId))) throw new NotFoundException('Theme not found');
    const definition: any = await this.db.repositories.themeDefinitionModel.findOne({ _id: definitionId, status: 'published', kind: 'liquid' }).select('name slug kind liquid').lean();
    const packageVersion = definition?.liquid?.packageVersion;
    if (!definition || !packageVersion) throw new NotFoundException('Theme not found or not available');
    const existing: any = await this.themes.findOne({ storeId, catalogDefinitionId: definitionId }).lean();
    if (existing) return { success: true, message: 'Theme already installed', data: existing };
    const source: any = await this.packages.findOne({ storeId: CATALOG_NAMESPACE, installedThemeId: definitionId, version: packageVersion }).lean();
    if (!source) throw new NotFoundException('The theme files are not available. Please tell the platform team.');
    const files: PackageFile[] = (await this.hydrateAssets(CATALOG_NAMESPACE, source.files)).map((f: any) => ({
      path: f.path, encoding: f.encoding, content: f.content ?? '', size: f.size, sha256: f.sha256,
    }));
    const row: any = await this.themes.create({
      storeId,
      themeDefinitionId: LIQUID_BASE_THEME_ID,
      baseThemeId: LIQUID_BASE_THEME_ID,
      status: 'installed',
      name: String(definition.name).slice(0, 80),
      catalogDefinitionId: definitionId,
      catalogVersion: packageVersion,
    });
    try {
      await this.createRevision(storeId, String(row._id), sellerId, files, 'upload');
      if (source.compatibility) await this.packages.updateOne({ storeId, installedThemeId: String(row._id), version: 1 }, { $set: { compatibility: source.compatibility } });
    } catch (error) {
      await this.themes.deleteOne({ _id: row._id }); // never leave an installed theme with no files
      throw error;
    }
    await this.db.repositories.themeDefinitionModel.updateOne({ _id: definitionId }, { $inc: { applyCount: 1 } });
    const created = await this.themes.findById(row._id).lean();
    return { success: true, message: 'Theme installed. Preview it and publish when you are ready.', data: created };
  }

  /**
   * Brings an installed catalog theme up to the catalog's newest version WITHOUT losing what the seller did. The new files become a NEW
   * revision (nothing goes live until the seller previews and publishes it; the old revision stays for rollback). A file the seller
   * never touched takes the new version; a file the seller edited (settings_data.json, their templates, Edit code changes) stays theirs.
   */
  async updateCatalogLiquid(storeId: string, sellerId: string, installedThemeId: string) {
    await verifyStoreOwnershipStrict(this.stores, storeId, sellerId);
    const row: any = await this.themes.findOne({ _id: installedThemeId, storeId }).lean();
    if (!row?.catalogDefinitionId) throw new NotFoundException('This theme did not come from the theme store');
    const definition: any = await this.db.repositories.themeDefinitionModel.findOne({ _id: row.catalogDefinitionId, status: 'published', kind: 'liquid' }).select('liquid').lean();
    const newest = definition?.liquid?.packageVersion;
    if (!newest) throw new NotFoundException('This theme is no longer available in the theme store');
    const current = Number(row.catalogVersion ?? 0);
    if (newest <= current) return { success: true, message: 'Already up to date', data: { updated: false, catalogVersion: current } };
    const [newSource, oldSource, mine]: any[] = await Promise.all([
      this.packages.findOne({ storeId: CATALOG_NAMESPACE, installedThemeId: String(row.catalogDefinitionId), version: newest }).lean(),
      this.packages.findOne({ storeId: CATALOG_NAMESPACE, installedThemeId: String(row.catalogDefinitionId), version: current }).lean(),
      this.packages.findOne({ storeId, installedThemeId }).sort({ version: -1 }).lean(),
    ]);
    if (!newSource || !mine) throw new NotFoundException('The theme files are not available. Please tell the platform team.');
    const toFiles = (list: any[]): PackageFile[] => list.map((f: any) => ({ path: f.path, encoding: f.encoding, content: f.content ?? '', size: f.size, sha256: f.sha256, ...(f.external ? { external: true } : {}) }));
    const merged = mergeThemeUpdate(toFiles(oldSource?.files ?? []), toFiles(newSource.files), toFiles(mine.files));
    const hydrated = (await this.hydrateAssets(storeId, merged.files)) as PackageFile[];
    // Files taken from the catalog still point at catalog-namespace assets; re-store them under this store.
    const fromCatalog = new Set(merged.taken);
    const catalogFiles = (await this.hydrateAssets(CATALOG_NAMESPACE, toFiles(newSource.files))) as PackageFile[];
    const catalogByPath = new Map(catalogFiles.map((f) => [f.path, f]));
    const finalFiles = hydrated.map((f) => (fromCatalog.has(f.path) && catalogByPath.has(f.path) ? catalogByPath.get(f.path)! : f)).map((f) => ({ ...f, external: undefined }));
    const result = await this.createRevision(storeId, installedThemeId, sellerId, finalFiles, 'upload');
    await this.themes.updateOne({ _id: installedThemeId, storeId }, { $set: { catalogVersion: newest } });
    if (newSource.compatibility) await this.packages.updateOne({ storeId, installedThemeId, version: (result as any).data?.version }, { $set: { compatibility: newSource.compatibility } });
    return {
      success: true,
      message: 'The theme was updated to the newest version as a new revision. Your own changes were kept. Preview it and publish when you are ready (the previous revision stays available to restore).',
      data: { updated: true, catalogVersion: newest, revision: (result as any).data?.version, keptEdited: merged.keptEdited, added: merged.added, removed: merged.removed, updatedFiles: merged.taken.length },
    };
  }

  private async assertInstalledTheme(storeId: string, installedThemeId: string) {
    const theme = await this.themes.findOne({ _id: installedThemeId, storeId }).select('_id').lean();
    if (!theme) throw new NotFoundException('Installed theme not found');
  }

  private async latest(storeId: string, installedThemeId: string) {
    return this.packages.findOne({ storeId, installedThemeId }).sort({ version: -1 });
  }

  /** Moves binary assets into ThemePackageAsset (deduplicated by sha256) and leaves a small stub in the revision. */
  private async offloadAssets(storeId: string, files: PackageFile[]): Promise<PackageFile[]> {
    const binary = files.filter((f) => f.encoding === 'base64' && !f.external && f.content);
    if (binary.length) {
      await this.assets.bulkWrite(binary.map((f) => ({
        updateOne: { filter: { storeId, sha256: f.sha256 }, update: { $setOnInsert: { storeId, sha256: f.sha256, content: f.content, size: f.size } }, upsert: true },
      })), { ordered: false });
    }
    const out = files.map((f) => (f.encoding === 'base64' ? { ...f, content: '', external: true } : f));
    const inline = out.reduce((sum, f) => sum + Buffer.byteLength(f.content ?? '', 'utf8'), 0);
    if (inline > MAX_INLINE_BYTES) throw new BadRequestException('Theme code (liquid, json, css, js) is larger than 12 MiB. Remove unused files and try again.');
    return out;
  }

  /** Fills binary content back in (export only). */
  private async hydrateAssets(storeId: string, files: any[]): Promise<any[]> {
    const shas = files.filter((f) => f.external).map((f) => f.sha256);
    if (!shas.length) return files;
    const rows = await this.assets.find({ storeId, sha256: { $in: shas } }).select('sha256 content').lean() as any[];
    const bySha = new Map(rows.map((r) => [r.sha256, r.content]));
    return files.map((f) => (f.external ? { ...f, content: bySha.get(f.sha256) ?? '' } : f));
  }

  /** One theme file for the public asset URL (images, fonts, css, js) — immutable per (theme, version, path). */
  async getAssetFile(storeId: string, installedThemeId: string, version: number, path: string): Promise<{ buffer: Buffer; mime: string }> {
    const rev = await this.packages.findOne({ storeId, installedThemeId, version }, { files: { $elemMatch: { path } } }).lean() as any;
    const file = rev?.files?.[0];
    if (!file || !/^assets\//i.test(file.path)) throw new NotFoundException('Asset not found');
    let b64 = file.content as string;
    if (file.external) {
      const row = await this.assets.findOne({ storeId, sha256: file.sha256 }).select('content').lean() as any;
      if (!row) throw new NotFoundException('Asset not found');
      b64 = row.content;
    }
    return { buffer: Buffer.from(b64 ?? '', file.encoding === 'base64' ? 'base64' : 'utf8'), mime: mimeType(file.path) };
  }

  private assetBase(storeId: string, installedThemeId: string, version: number) {
    return `${API_PUBLIC_ORIGIN}/api/public/store-theme/${storeId}/source/asset/${installedThemeId}/${version}`;
  }

  private async createRevision(storeId: string, installedThemeId: string, createdBy: string, files: PackageFile[], changeType: 'upload' | 'file_edit' | 'rollback', restoredFromVersion: number | null = null) {
    files = await this.offloadAssets(storeId, files);
    let doc: any;
    let version = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      const previous = await this.packages.findOne({ storeId, installedThemeId }).select('version').sort({ version: -1 }).lean() as any;
      version = (previous?.version ?? 0) + 1;
      try {
        doc = await this.packages.create({ storeId, installedThemeId, version, createdBy, changeType, restoredFromVersion, files });
        break;
      } catch (error: any) {
        if (error?.code !== 11000 || attempt === 2) throw error;
      }
    }
    if (!doc) throw new BadRequestException('Could not create a unique source revision; please retry.');
    // Never prune the revision the live storefront renders from — otherwise 20 edits after publishing take the store down.
    const live = await this.themes.findOne({ _id: installedThemeId, storeId }).select('sourcePackageVersion').lean() as any;
    const pruneFilter: Record<string, any> = { storeId, installedThemeId, version: { $lte: version - MAX_REVISIONS } };
    if (typeof live?.sourcePackageVersion === 'number') pruneFilter.version.$ne = live.sourcePackageVersion;
    await this.packages.deleteMany(pruneFilter);
    // Drop binary assets no remaining revision of this store still references.
    const used = await this.packages.distinct('files.sha256', { storeId }) as string[];
    await this.assets.deleteMany({ storeId, sha256: { $nin: used } });
    return { success: true, message: changeType === 'rollback' ? `Theme source restored as revision ${version}` : `Theme source saved as revision ${version}`, data: { version: doc.version, changeType: doc.changeType, restoredFromVersion: doc.restoredFromVersion, files: doc.files.map(({ path, size, sha256 }: any) => ({ path, size, sha256 })) } };
  }
}

/**
 * File-level three-way merge for a theme update. `oldCatalog` = the version the seller installed, `newCatalog` = the version being
 * installed, `mine` = the seller's current files. Same sha as the old catalog file = untouched = take the new one; different = the
 * seller edited it = keep it. New files are added; files the catalog dropped go away only when the seller never touched them.
 */
export function mergeThemeUpdate(oldCatalog: PackageFile[], newCatalog: PackageFile[], mine: PackageFile[]) {
  const oldBy = new Map(oldCatalog.map((f) => [f.path, f]));
  const newBy = new Map(newCatalog.map((f) => [f.path, f]));
  const mineBy = new Map(mine.map((f) => [f.path, f]));
  const files: PackageFile[] = [];
  const taken: string[] = [];
  const keptEdited: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const [path, next] of newBy) {
    const own = mineBy.get(path);
    const old = oldBy.get(path);
    if (!own) {
      if (old) continue; // the seller deleted it: stays deleted
      files.push(next); taken.push(path); added.push(path);
    } else if (old && own.sha256 === old.sha256) {
      files.push(next); if (next.sha256 !== own.sha256) taken.push(path);
    } else if (!old && own.sha256 === next.sha256) {
      files.push(own);
    } else {
      files.push(own); if (own.sha256 !== next.sha256) keptEdited.push(path);
    }
  }
  for (const [path, own] of mineBy) {
    if (newBy.has(path)) continue;
    const old = oldBy.get(path);
    if (old && own.sha256 === old.sha256) { removed.push(path); continue; } // dropped upstream, never touched
    files.push(own); // the seller's own file
  }
  return { files, taken, keptEdited, added, removed };
}

/** A Mongo Binary (lean) or a Buffer, as exactly the bytes that were stored. */
function binaryToBuffer(value: any): Buffer {
  if (Buffer.isBuffer(value)) return value;
  const raw = value?.buffer;
  if (raw) return Buffer.from(raw).subarray(0, typeof value.position === 'number' ? value.position : undefined);
  return Buffer.from(value);
}

export async function readThemeZip(buffer: Buffer): Promise<PackageFile[]> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true, decodeStrings: true }, (openError, zip) => {
      if (openError || !zip) return reject(new BadRequestException('Could not read the theme ZIP archive'));
      const files: PackageFile[] = [];
      let expandedBytes = 0;
      let finished = false;
      const fail = (message: string) => { if (finished) return; finished = true; zip.close(); reject(new BadRequestException(message)); };
      zip.on('error', () => fail('Theme ZIP is malformed'));
      zip.on('end', () => {
        if (finished) return;
        finished = true;
        try { resolve(keepThemeFolders(stripCommonRoot(files))); } catch (error: any) { reject(error); }
      });
      zip.on('entry', (entry: yauzl.Entry) => {
        if (/\/$/.test(entry.fileName)) return zip.readEntry();
        if (/(^|\/)(\.DS_Store|__MACOSX)(\/|$)/i.test(entry.fileName)) return zip.readEntry();
        if (files.length >= MAX_FILES) return fail(`Theme ZIP cannot contain more than ${MAX_FILES} files`);
        let path: string;
        try { path = normalizePath(entry.fileName); } catch { return fail('Theme ZIP contains an unsafe file path'); }
        const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
        if (mode === 0o120000) return fail('Symbolic links are not allowed in theme ZIPs');
        if (files.some((file) => file.path.toLowerCase() === path.toLowerCase())) return fail(`Duplicate theme file path: ${path}`);
        if (entry.uncompressedSize > MAX_FILE_BYTES) return fail(`Theme file exceeds 5 MiB: ${path}`);
        expandedBytes += entry.uncompressedSize;
        if (expandedBytes > MAX_EXPANDED_BYTES) return fail('Uncompressed theme package exceeds 40 MiB');
        const ext = extension(path);
        // Real theme repos (GitHub ZIPs) carry README/.github/yml files; Shopify ignores what it does not use, so do we.
        if (!TEXT_EXTENSIONS.has(ext) && !BINARY_EXTENSIONS.has(ext)) return zip.readEntry();
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) return fail(`Could not read theme file: ${path}`);
          const chunks: Buffer[] = [];
          let bytes = 0;
          stream.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > MAX_FILE_BYTES || expandedBytes - entry.uncompressedSize + bytes > MAX_EXPANDED_BYTES) return fail('Theme ZIP expands beyond the allowed size');
            chunks.push(chunk);
          });
          stream.on('error', () => fail(`Theme file is corrupt: ${path}`));
          stream.on('end', () => {
            if (finished) return;
            const data = Buffer.concat(chunks);
            files.push(makeFile(path, data, TEXT_EXTENSIONS.has(ext) ? 'utf8' : 'base64'));
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

export function validateThemePackage(files: PackageFile[]) {
  const byPath = new Map(files.map((file) => [file.path, file]));
  if (!byPath.has('layout/theme.liquid')) throw new BadRequestException('Theme ZIP is missing required file: layout/theme.liquid');
  // Shopify accepts either a JSON template (sections everywhere) or a classic Liquid template for the home page.
  const indexJson = byPath.get('templates/index.json');
  if (!indexJson && !byPath.has('templates/index.liquid')) throw new BadRequestException('Theme ZIP is missing a home page template: templates/index.json or templates/index.liquid');
  const settingsSchemaFile = byPath.get('config/settings_schema.json');
  if (settingsSchemaFile) {
    let settingsSchema: unknown;
    try { settingsSchema = parseThemeJson(String(settingsSchemaFile.content)); } catch { throw new BadRequestException('Theme package contains invalid JSON: config/settings_schema.json'); }
    if (!Array.isArray(settingsSchema)) throw new BadRequestException('config/settings_schema.json must contain a JSON array');
  }
  if (indexJson) {
    let indexTemplate: any;
    try { indexTemplate = parseThemeJson(String(indexJson.content)); } catch { throw new BadRequestException('Theme package contains invalid JSON: templates/index.json'); }
    if (!indexTemplate || typeof indexTemplate !== 'object' || !indexTemplate.sections || !Array.isArray(indexTemplate.order)) {
      throw new BadRequestException('templates/index.json must define section objects and an ordered section list');
    }
    if (indexTemplate.order.some((key: unknown) => typeof key !== 'string' || !(key in indexTemplate.sections))) {
      throw new BadRequestException('templates/index.json order contains a missing section key');
    }
  }
  try {
    readThemePackageStructure(files);
  } catch (error) {
    throw new BadRequestException(error instanceof Error ? error.message : 'Theme package schema is invalid');
  }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  return table;
})();
function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
/** Minimal ZIP writer (method 0 = stored). Themes are mostly already-compressed assets plus small text, so this is fine. */
function buildStoredZip(entries: { path: string; data: Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { path, data } of entries) {
    const name = Buffer.from(path, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10); local.writeUInt16LE(0x21, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10); central.writeUInt16LE(0, 12); central.writeUInt16LE(0x21, 14); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

function normalizePath(input: string): string {
  const path = input.replace(/\\/g, '/');
  if (!path || path.startsWith('/') || /^[a-z]:/i.test(path) || path.includes('\0') || path.split('/').some((part) => part === '..' || part === '.' || !part)) throw new BadRequestException('Theme file path is unsafe');
  if (path.split('/').length > 12 || path.length > 240 || /(^|\/)(\.git|node_modules)(\/|$)/i.test(path)) throw new BadRequestException('Theme file path is not allowed');
  return path;
}

function stripCommonRoot(files: PackageFile[]): PackageFile[] {
  if (!files.length) throw new BadRequestException('Theme ZIP is empty');
  const first = files[0].path.split('/')[0];
  if (!THEME_FOLDERS.has(first) && files.every((file) => file.path.startsWith(`${first}/`))) return files.map((file) => ({ ...file, path: normalizePath(file.path.slice(first.length + 1)) }));
  return files;
}

/** Only the standard Shopify theme folders are part of a theme; anything else in the ZIP (README, .github, package.json…) is ignored. */
function keepThemeFolders(files: PackageFile[]): PackageFile[] {
  const kept = files.filter((file) => THEME_FOLDERS.has(file.path.split('/')[0]) && file.path.includes('/'));
  if (!kept.length) throw new BadRequestException('This ZIP does not look like a theme (no layout/, templates/ or sections/ folder found).');
  return kept;
}

function extension(path: string): string { return path.slice(path.lastIndexOf('.')).toLowerCase(); }
function makeFile(path: string, data: Buffer, encoding: 'utf8' | 'base64'): PackageFile {
  return { path, encoding, content: data.toString(encoding), size: data.length, sha256: createHash('sha256').update(data).digest('hex') };
}

export { buildStoredZip };

export async function renderThemePreview(files: PackageFile[], contextOverrides: Record<string, any> = {}, requestedPath = '/'): Promise<string> {
  const byPath = new Map(files.map((file) => [file.path, file]));
  // Snippets/blocks pulled in through {% render %} must get the same Shopify-tag handling (form, style, nested render paths) as top-level files.
  const textTemplates = Object.fromEntries(files.filter((file) => file.encoding === 'utf8').map((file) => [file.path, file.path.endsWith('.liquid') ? preprocessShopifyTags(file.content) : file.content]));
  let settings: Record<string, any> = {};
  let staticSections: Record<string, any> = {};
  try {
    const data: any = parseThemeJson(byPath.get('config/settings_data.json')?.content ?? '{}');
    // `current` may be a preset NAME (string) pointing into `presets` — resolve it instead of exposing a string as `settings`.
    const current = typeof data.current === 'string' ? data.presets?.[data.current] : data.current;
    settings = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
    // Static `{% section 'x' %}` instances keep their saved settings under current.sections.
    if (settings.sections && typeof settings.sections === 'object') staticSections = settings.sections;
  } catch { /* optional settings data */ }
  settings = applyThemeSettingDefaults(files, settings);
  const moneyCurrency = String(contextOverrides.shop?.currency ?? 'USD');
  // The seller's price format (Settings > General): symbol, code or both. Unset (previews) keeps the plain format.
  const moneyDisplay: string | undefined = contextOverrides.shop?.currency_display;
  // Shopify resolves {% render 'name' %} to snippets/name.liquid wherever the tag appears (also inside multi-line {% liquid %} blocks), so resolve at engine level.
  const findTemplate = (name: string): string | undefined => {
    const key = String(name).replace(/^\.?\//, '');
    const bare = key.replace(/\.liquid$/i, '');
    for (const candidate of [key, `${bare}.liquid`, `snippets/${bare}.liquid`, `blocks/${bare}.liquid`, `sections/${bare}.liquid`]) {
      if (Object.prototype.hasOwnProperty.call(textTemplates, candidate)) return textTemplates[candidate];
    }
    return undefined;
  };
  const virtualFs = {
    sep: '/',
    resolve: (_root: string, file: string, ext: string) => (file.endsWith(ext) ? file : `${file}${ext}`),
    dirname: () => '.',
    contains: () => true,
    exists: async (file: string) => findTemplate(file) !== undefined,
    existsSync: (file: string) => findTemplate(file) !== undefined,
    readFile: async (file: string) => { const t = findTemplate(file); if (t === undefined) throw new Error(`ENOENT: ${file}`); return t; },
    readFileSync: (file: string) => { const t = findTemplate(file); if (t === undefined) throw new Error(`ENOENT: ${file}`); return t; },
  };
  const engine = new Liquid({ fs: virtualFs as any, root: ['.'], extname: '.liquid', strictFilters: false, strictVariables: false, ownPropertyOnly: true, renderLimit: 8000, memoryLimit: 32 * 1024 * 1024, timezoneOffset: String(contextOverrides.shop?.timezone ?? 'UTC') });
  // Shopify's {% content_for 'blocks' %} (children of the current section/block) and {% content_for 'block', type: 'x', id: 'y' %} (static block).
  const parsedTemplates = new Map<string, any>();
  const parseTemplate = (path: string) => {
    if (!parsedTemplates.has(path)) parsedTemplates.set(path, engine.parse(textTemplates[path]));
    return parsedTemplates.get(path);
  };
  engine.registerTag('content_for', {
    parse(token: any) { this.rawArgs = String(token.args ?? '').trim(); },
    *render(ctx: any, emitter: any) {
      const raw: string = this.rawArgs;
      const kindMatch = /^(['"])([^'"]+)\1/.exec(raw);
      const kind = kindMatch?.[2];
      const params: Record<string, any> = {};
      for (const m of raw.slice(kindMatch?.[0].length ?? 0).matchAll(/([\w.-]+)\s*:\s*('[^']*'|"[^"]*"|[^,\s]+)/g)) {
        const expr = m[2];
        params[m[1]] = /^(['"]).*\1$/.test(expr) ? expr.slice(1, -1) : yield engine.evalValue(expr, ctx);
      }
      const depth = Number(ctx.get(['__content_for_depth']) ?? 0);
      if (depth > 8) return;
      const section = ctx.get(['section']);
      const parentBlock = ctx.get(['block']);
      const closest: Record<string, any> = { ...(ctx.get(['closest']) ?? {}) };
      for (const [key, value] of Object.entries(params)) if (key.startsWith('closest.')) closest[key.slice(8)] = value;
      // Any other named argument ({% content_for 'block', id: 'heading', type: '_heading', text: article.title %}) is a variable the block can read.
      const extraVars: Record<string, any> = {};
      for (const [key, value] of Object.entries(params)) if (/^[a-z_][a-z0-9_]*$/i.test(key) && key !== 'id' && key !== 'type') extraVars[key] = value;
      const renderBlock = function* (child: any) {
        const type = String(child?.type ?? '');
        if (!/^[a-z0-9_-]+$/i.test(type)) return;
        const path = 'blocks/' + type + '.liquid';
        if (!Object.prototype.hasOwnProperty.call(textTemplates, path)) return;
        // A setting that reads `closest.*` (a text block saying "{{ closest.article.title }}") can only be worked out here, where the
        // card's own product / article / collection is known; evaluating it earlier, for the whole section, printed nothing.
        let own = child;
        if (child?.settings && Object.values(child.settings).some((v) => typeof v === 'string' && v.includes('closest.') && /\{[{%]/.test(v))) {
          const settings: Record<string, any> = { ...child.settings };
          for (const [k, v] of Object.entries(settings)) {
            if (typeof v === 'string' && v.includes('closest.') && /\{[{%]/.test(v)) {
              try { settings[k] = yield engine.parseAndRender(v, { ...ctx.getAll(), section, block: child, closest }); } catch { /* keep the raw text */ }
            }
          }
          own = { ...child, settings };
        }
        const childScope = { ...ctx.getAll(), ...extraVars, section, block: own, closest, __content_for_depth: depth + 1 };
        const html = yield engine.render(parseTemplate(path), childScope, { globals: childScope });
        emitter.write(html);
      };
      if (kind === 'blocks') {
        // Inside a block, `content_for 'blocks'` means THAT block's children (never the section's: a block whose children are missing
        // used to fall back to the section's own block list, which made every product card render the whole section again).
        const children = parentBlock ? (Array.isArray(parentBlock.blocks) ? parentBlock.blocks : []) : (Array.isArray(section?.blocks) ? section.blocks : []);
        for (const child of children) yield* renderBlock(child);
      } else if (kind === 'block') {
        const id = String(params.id ?? params.type ?? '');
        const type = String(params.type ?? '');
        const file = byPath.get('blocks/' + type + '.liquid');
        // The block tree (ordered, children as arrays) holds the template's own static blocks; blocks_by_id is the raw map (children as an object).
        const findBlock = (list: any, wanted: string): any => { for (const b of Array.isArray(list) ? list : []) { if (b?.id === wanted) return b; if (b?.static_blocks?.[wanted]) return b.static_blocks[wanted]; const inner = findBlock(b?.blocks, wanted) ?? findBlock(Object.values(b?.static_blocks ?? {}), wanted); if (inner) return inner; } return null; };
        const saved = parentBlock?.static_blocks?.[id] ?? findBlock(section?.blocks, id) ?? section?.blocks_by_id?.[id];
        const defaults = file ? applySectionSettingDefaults(file.content, { settings: saved?.settings ?? {}, blocks: {} }).settings : (saved?.settings ?? {});
        yield* renderBlock({ ...(saved ?? {}), id, type, settings: defaults, shopify_attributes: 'data-shopify-editor-block="' + escapeAttribute(id) + '"', blocks: Array.isArray(saved?.blocks) ? saved.blocks : (saved?.blocks && typeof saved.blocks === 'object' ? buildBlockTree(saved.blocks, saved.block_order, (ctx.get(['__resources']) as any), byPath) : []), static_blocks: saved?.static_blocks ?? (saved?.blocks && !Array.isArray(saved.blocks) && typeof saved.blocks === 'object' ? Object.fromEntries(buildBlockTree(Object.fromEntries(Object.entries(saved.blocks).filter(([, b]: [string, any]) => b?.static === true)), undefined, (ctx.get(['__resources']) as any), byPath).map((b: any) => [b.id, b])) : {}), static: true });
      }
    },
  } as any);
  // Newer Shopify themes (Skeleton) compose pages with {% block 'name', arg: value %} ... {% endblock %}: the block file blocks/<name>.liquid is
  // rendered with the arguments as variables and the enclosed markup as `content`. (liquidjs has its own layout `block` tag; this replaces it.)
  engine.registerTag('block', {
    parse(token: any, remainTokens: any) {
      this.rawArgs = String(token.args ?? '').trim();
      this.templates = [] as any[];
      const stream = this.liquid.parser.parseStream(remainTokens)
        .on('tag:endblock', () => stream.stop())
        .on('template', (tpl: any) => this.templates.push(tpl))
        .on('end', () => { throw new Error('tag "block" is not closed'); });
      stream.start();
    },
    *render(ctx: any, emitter: any) {
      const raw: string = this.rawArgs;
      const nameMatch = /^(['"])([^'"]+)\1/.exec(raw);
      const name = nameMatch?.[2] ?? '';
      if (!/^[a-z0-9_-]+$/i.test(name)) return;
      const path = 'blocks/' + name + '.liquid';
      if (!Object.prototype.hasOwnProperty.call(textTemplates, path)) return;
      const depth = Number(ctx.get(['__content_for_depth']) ?? 0);
      if (depth > 8) return;
      const params: Record<string, any> = {};
      const rest = raw.slice(nameMatch![0].length).replace(/^\s*,/, '');
      // Values can be quoted text, a variable, or an array literal such as ['a', 'b'].
      for (const m of rest.matchAll(/([\w-]+)\s*:\s*(\[[^\]]*\]|'[^']*'|"[^"]*"|[^,\s]+)/g)) {
        const expr = m[2];
        if (expr.startsWith('[')) params[m[1]] = [...expr.slice(1, -1).matchAll(/'([^']*)'|"([^"]*)"/g)].map((x) => x[1] ?? x[2]);
        else params[m[1]] = /^(['"]).*\1$/.test(expr) ? expr.slice(1, -1) : yield engine.evalValue(expr, ctx);
      }
      const content = yield this.liquid.renderer.renderTemplates(this.templates, ctx);
      const file = byPath.get(path);
      const settings = file ? applySectionSettingDefaults(file.content, { settings: {}, blocks: {} }).settings : {};
      const scope = { ...ctx.getAll(), ...params, content, block: { id: name, type: name, settings, blocks: [], shopify_attributes: 'data-shopify-editor-block="' + escapeAttribute(name) + '"' }, __content_for_depth: depth + 1 };
      emitter.write(yield engine.render(parseTemplate(path), scope, { globals: scope }));
    },
  } as any);
  // {% partial 'name' %} ... {% endpartial %} marks a region a theme can re-fetch on its own; a normal page render just prints its body.
  engine.registerTag('partial', {
    parse(_token: any, remainTokens: any) {
      this.templates = [] as any[];
      const stream = this.liquid.parser.parseStream(remainTokens)
        .on('tag:endpartial', () => stream.stop())
        .on('template', (tpl: any) => this.templates.push(tpl))
        .on('end', () => { throw new Error('tag "partial" is not closed'); });
      stream.start();
    },
    *render(ctx: any, emitter: any) { emitter.write(yield this.liquid.renderer.renderTemplates(this.templates, ctx)); },
  } as any);
  const themeAssetUrl = (name: string) => {
    const assetName = String(name ?? '').replace(/^\/?assets\//i, '').replace(/^\//, '');
    const file = byPath.get(`assets/${assetName}`);
    if (!file) return '';
    // Served from a cacheable public URL instead of inlining every file into every page.
    if (contextOverrides.assetBase) return `${contextOverrides.assetBase}?path=${encodeURIComponent(file.path)}`;
    if (file.external) return '';
    if (file.encoding === 'utf8') return `data:${mimeType(file.path)};base64,${Buffer.from(file.content).toString('base64')}`;
    return `data:${mimeType(file.path)};base64,${file.content}`;
  };
  engine.registerFilter('asset_url', (name: string) => themeAssetUrl(name));
  engine.registerFilter('stylesheet_tag', (url: string) => `<link rel="stylesheet" href="${escapeAttribute(url)}">`);
  engine.registerFilter('script_tag', (url: string) => `<script src="${escapeAttribute(url)}"></script>`);
  engine.registerFilter('money', (value: unknown) => formatMoney(value, moneyCurrency, false, moneyDisplay));
  engine.registerFilter('money_with_currency', (value: unknown) => `${formatMoney(value, moneyCurrency, false, moneyDisplay === 'code' ? 'code' : moneyDisplay && 'symbol')}${moneyDisplay === 'code' ? '' : ` ${moneyCurrency}`}`);
  engine.registerFilter('money_without_currency', (value: unknown) => formatMoneyAmount(value));
  engine.registerFilter('money_without_trailing_zeros', (value: unknown) => formatMoney(value, moneyCurrency, true, moneyDisplay));
  engine.registerFilter('image_url', (value: any) => resolveThemeImageUrl(value, themeAssetUrl));
  engine.registerFilter('image_tag', (url: any, ...args: any[]) => buildImageTag(url, args, themeAssetUrl));
  engine.registerFilter('img_url', (value: any) => resolveThemeImageUrl(value, themeAssetUrl));
  engine.registerFilter('img_tag', (url: any, ...args: any[]) => buildImageTag(url, args, themeAssetUrl));
  engine.registerFilter('video_tag', (value: any) => {
    const src = typeof value === 'string' && value.startsWith('assets/') ? themeAssetUrl(value) : String(value?.sources?.[0]?.url ?? value?.url ?? value ?? '');
    return src ? `<video controls><source src="${escapeAttribute(src)}"></video>` : '';
  });
  registerShopifyFilters(engine, files);
  registerExtraShopifyFilters(engine, { files: byPath, assetUrl: themeAssetUrl });
  engine.registerFilter('handleize', (value: unknown) => String(value ?? '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''));
  engine.registerFilter('handle', (value: unknown) => String(value ?? '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''));

  const context: Record<string, any> = {
    shop: { name: 'Store preview', currency: 'USD', money_format: '${{amount}}' },
    localization: singleMarketLocalization('USD', 'US'),
    settings,
    request: { page_type: 'index', origin: '' },
    page: { title: 'Home' },
    cart: { item_count: 0, total_price: 0, items: [] },
    routes: { root_url: '/', cart_url: '/cart', search_url: '/search', account_url: '/account' },
    products: { featured: { id: 1, title: 'Featured product', price: 0, available: true, url: '/product/featured', featured_image: null, images: [], variants: [] } },
    content_for_header: '',
    ...contextOverrides,
  };
  // Shopify's `closest` (nearest product/collection/article/page of the current template) used by theme blocks and dynamic sources.
  // Shopify media fields (featured_media, media, image sizes) on every product the theme can reach.
  enrichLiquidObjects(context);
  // `{{ content_for_header }}` (output form, used by Dawn/Horizon) must also provide the Shopify global theme scripts expect.
  context.content_for_header = context.content_for_header || shopifyGlobalsScript(context);
  context.closest = context.closest ?? { product: context.product, collection: context.collection, article: context.article, page: context.page };
  if (typeof contextOverrides.__inspectEngine === 'function') contextOverrides.__inspectEngine(engine);
  const renderLiquid = async (source: string, scope: Record<string, any> = {}) => {
    const productId = scope.product?.id ?? context.product?.id;
    const productType = scope.product?.type ?? context.product?.type;
    // `render` gives a snippet a clean scope, but Shopify still shows it the global objects (settings, shop, request, product...)
    // and the `section` / `block` it is rendered from (Dawn's media gallery reads section.id and product.media without being passed them).
    // liquidjs keeps `globals` visible through render, so the same names are handed over there.
    const visible = { ...context, ...scope };
    return engine.parseAndRender(preprocessShopifyTags(source, productId, productType), visible, { globals: visible });
  };
  // Font pickers set inside a section (not only theme-wide) also need their Google Fonts stylesheet.
  const sectionFontSettings: Record<string, any>[] = [];
  const renderSection = async (key: string, section: any, group?: string) => {
    const type = String(section?.type ?? '');
    if (!/^[a-z0-9_-]+$/i.test(type)) return '';
    const file = byPath.get(`sections/${type}.liquid`);
    if (!file) return '';
    section = { ...(staticSections[key] ?? {}), ...(section ?? {}), type };
    const withDefaults = applySectionSettingDefaults(file.content, section);
    section = { ...section, settings: withDefaults.settings, blocks: withDefaults.blocks };
    sectionFontSettings.push(withDefaults.settings);
    const resolvedBlocks = Object.fromEntries(Object.entries(section.blocks ?? {}).map(([blockId, block]: [string, any]) => [
      blockId, { ...block, settings: resolveLiquidResourceSettings(block.settings ?? {}, context.__resources) },
    ]));
    // In Shopify `section.blocks` is an ordered ARRAY ({% for block in section.blocks %} / block.id / block.type / block.settings), with nested `block.blocks`.
    const blockList = buildBlockTree(section.blocks ?? {}, section.block_order, context.__resources, byPath);
    const sectionContext = { id: key, type, settings: resolveLiquidResourceSettings(section.settings ?? {}, context.__resources), blocks: blockList, blocks_by_id: resolvedBlocks, block_order: blockList.map((b: any) => b.id) };
    // Settings may hold Liquid / dynamic sources ("{{ product.vendor }}", "{{ closest.collection.title }}"); Shopify evaluates them before the theme prints them.
    const evalSettings = async (settings: Record<string, any> | undefined, scope: Record<string, any>) => {
      for (const settingKey of Object.keys(settings ?? {})) {
        const value = settings![settingKey];
        if (typeof value === 'string' && (value.includes('{{') || value.includes('{%')) && !value.includes('closest.')) {
          try { settings![settingKey] = await renderLiquid(value, scope); } catch { /* keep the raw text rather than failing the page */ }
        }
      }
    };
    const evalBlocks = async (list: any[]) => {
      for (const b of list) { await evalSettings(b.settings, { section: sectionContext, block: b }); await evalBlocks(b.blocks ?? []); }
    };
    await evalSettings(sectionContext.settings, { section: sectionContext });
    await evalBlocks(blockList);
    // {% content_for 'blocks' %} / {% content_for 'block', type:, id: %} are handled by the engine tag registered above.
    const markup = await renderLiquid(file.content, { section: sectionContext });
    const groupClass = group ? ` shopify-section-group-${escapeAttribute(group)}` : '';
    return `<div id="shopify-section-${escapeAttribute(key)}" class="shopify-section${groupClass}" data-shopify-section="${escapeAttribute(key)}">${markup}</div>`;
  };
  const renderJsonTemplate = async (path: string) => {
    const file = byPath.get(path);
    if (!file) return null;
    const definition = safeJson(file.content);
    if (!definition) return null;
    const parts: string[] = [];
    for (const key of definition.order ?? []) {
      const section = definition.sections?.[key];
      if (section?.disabled === true) continue;
      parts.push(await renderSection(key, section));
    }
    return parts.join('\n');
  };

  const template = selectTemplatePath(byPath, requestedPath, context.product, context.collection);
  let content = await renderJsonTemplate(template.json);
  if (content === null && byPath.has(template.liquid)) content = await renderLiquid(byPath.get(template.liquid)!.content);
  if (content === null) content = '<main><h1>Theme preview</h1><p>This theme has no home page template.</p></main>';
  const layoutFile = byPath.get('layout/theme.liquid');
  if (layoutFile) {
    let layout = preprocessShopifyTags(layoutFile.content).replace(/\{\%[-+]?\s*content_for_header\s*[-+]?\%\}/g, () => shopifyGlobalsScript(context));
    layout = layout.replace(/\{\{[-+]?\s*content_for_layout\s*[-+]?\}\}/g, '<!-- SHOPIFY_CONTENT_FOR_LAYOUT -->');
    layout = await replaceAsync(layout, /\{%[-+]?\s*section\s+['"]([^'"]+)['"]\s*[-+]?%\}/g, async (_match, sectionName) => renderSection(sectionName, { type: sectionName }));
    layout = await replaceAsync(layout, /\{%[-+]?\s*sections\s+['"]([^'"]+)['"]\s*[-+]?%\}/g, async (_match, groupName) => {
      const group = byPath.get(`sections/${groupName}.json`);
      if (!group) return '';
      const definition = safeJson(group.content);
      if (!definition) return '';
      const blocks: string[] = [];
      for (const key of definition.order ?? []) {
        const section = definition.sections?.[key];
        if (section?.disabled === true) continue;
        blocks.push(await renderSection(key, section, groupName));
      }
      return blocks.join('\n');
    });
    let rendered = await renderLiquid(layout);
    rendered = rendered.replace('<!-- SHOPIFY_CONTENT_FOR_LAYOUT -->', content);
    if (!/<html[\s>]/i.test(rendered)) rendered = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>${rendered}</body></html>`;
    const fontsHref = googleFontsHref([settings, ...sectionFontSettings]);
    if (fontsHref) rendered = rendered.replace(/<\/head>/i, () => `<link rel="stylesheet" href="${fontsHref}"></head>`);
    rendered = applyPreviewCsp(appendStorefrontBridge(rendered, String(context.__storefrontOrigin ?? '')));
    return dedupeInlineAssets(rendered);
  }
  return applyPreviewCsp(appendStorefrontBridge(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Theme preview</title></head><body>${dedupeInlineAssets(content)}</body></html>`, String(context.__storefrontOrigin ?? '')));
}

/**
 * Shopify prints a section's `{% stylesheet %}` / `{% javascript %}` once per page however many times the section or block is on it.
 * Here each use printed its own copy (Horizon's collection page: 1,176 style tags, 7 MB of HTML, scripts run again). An inline
 * style or script block that is byte for byte the same as an earlier one is dropped; short blocks (per-instance values such as a
 * section id) and anything with a src, a type other than plain JavaScript, or JSON data are never touched.
 */
export function dedupeInlineAssets(html: string): string {
  const seen = new Set<string>();
  return html.replace(/<(style|script)(\s[^>]*)?>([\s\S]*?)<\/\1>/gi, (whole, tag: string, attrs: string | undefined, body: string) => {
    if (body.length < 300) return whole;
    const a = (attrs ?? '').toLowerCase();
    if (tag.toLowerCase() === 'script' && (/\ssrc=/.test(a) || (/\stype=/.test(a) && !/type=["']?(module|text\/javascript)/.test(a)))) return whole;
    const key = `${tag.toLowerCase()}|${a}|${body}`;
    if (seen.has(key)) return '';
    seen.add(key);
    return whole;
  });
}

function stripSchemaTags(source: string): string { return source.replace(/\{%\s*schema\s*%\}[\s\S]*?\{%\s*endschema\s*%\}/g, ''); }
export function findPaginatePageSize(files: PackageFile[], expression: string): number | null {
  const escapedExpression = expression.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`\\{%[-+]?\\s*paginate\\s+${escapedExpression}\\s+by\\s+(\\d+)\\b[^%]*[-+]?%\\}`, 'i');
  for (const file of files) {
    if (file.encoding !== 'utf8' || !/\.(?:liquid|json)$/i.test(file.path)) continue;
    const match = pattern.exec(file.content);
    if (match) return Math.max(1, Math.min(Number(match[1]), 250));
  }
  return null;
}
function getRequestedPage(path: string): number {
  const value = new URLSearchParams(path.split('?')[1] ?? '').get('page');
  if (value === null || !/^\d+$/.test(value)) return 1;
  const page = Number(value);
  if (!Number.isSafeInteger(page) || page < 1 || page > 10000) throw new BadRequestException('Requested page is out of range');
  return page;
}
function buildCollectionProductFilter(rules: any): Record<string, any> {
  const clauses: Record<string, any>[] = [];
  if (rules?.categoryId) clauses.push({ $or: [{ categoryId: rules.categoryId }, { subCategoryId: rules.categoryId }] });
  if (rules?.tags?.length) clauses.push({ tags: rules?.matchType === 'all' ? { $all: rules.tags } : { $in: rules.tags } });
  if (!clauses.length) return {};
  return rules?.matchType === 'all' ? { $and: clauses } : { $or: clauses };
}
export function buildShopifyPagination(totalItems: number, pageSize: number, currentPage: number, path: string) {
  const pages = Math.ceil(totalItems / pageSize);
  const query = new URLSearchParams(path.split('?')[1] ?? '');
  const pageUrl = (page: number) => {
    const params = new URLSearchParams(query);
    params.set('page', String(page));
    return `${path.split('?')[0]}?${params.toString()}`;
  };
  const visiblePages = new Set<number>([1, pages]);
  for (let page = Math.max(1, currentPage - 2); page <= Math.min(pages, currentPage + 2); page++) visiblePages.add(page);
  const sortedPages = [...visiblePages].filter((page) => page > 0).sort((a, b) => a - b);
  const parts: Record<string, any>[] = [];
  let previousPage = 0;
  for (const page of sortedPages) {
    if (previousPage && page - previousPage > 1) parts.push({ type: 'ellipsis', title: '…', is_link: false, is_current: false, url: null });
    parts.push({ type: 'page', title: String(page), is_link: page !== currentPage, is_current: page === currentPage, url: pageUrl(page) });
    previousPage = page;
  }
  const hasPrevious = currentPage > 1 && pages > 0;
  const hasNext = currentPage < pages;
  return {
    page_size: pageSize,
    current_page: currentPage,
    current_offset: Math.min((currentPage - 1) * pageSize, totalItems),
    items: Math.max(0, Math.min(pageSize, totalItems - (currentPage - 1) * pageSize)),
    pages,
    parts,
    previous: hasPrevious ? { title: 'Previous', url: pageUrl(currentPage - 1) } : null,
    next: hasNext ? { title: 'Next', url: pageUrl(currentPage + 1) } : null,
  };
}
function preprocessShopifyTags(source: string, productId?: string, productType?: string): string {
  return stripSchemaTags(source)
    // {% doc %}…{% enddoc %} is documentation for snippet/block parameters; it renders nothing.
    .replace(/\{%[-+]?\s*doc\s*[-+]?%\}[\s\S]*?\{%[-+]?\s*enddoc\s*[-+]?%\}/g, '')
    .replace(/\{%[-+]?\s*stylesheet\s*[-+]?%\}/g, '<style>')
    .replace(/\{%[-+]?\s*endstylesheet\s*[-+]?%\}/g, '</style>')
    .replace(/\{%[-+]?\s*style\s*[-+]?%\}/g, '<style>')
    .replace(/\{%[-+]?\s*endstyle\s*[-+]?%\}/g, '</style>')
    .replace(/\{%[-+]?\s*javascript\s*[-+]?%\}/g, '<script>')
    .replace(/\{%[-+]?\s*endjavascript\s*[-+]?%\}/g, '</script>')
    .replace(/(\{%[-+]?\s*(?:render|include)\s+)(['"])([^'"]+)\2/g, (_match, prefix, quote, name) => {
      const fileName = String(name).replace(/\.liquid$/i, '');
      const withDirectory = fileName.includes('/') ? fileName : `snippets/${fileName}`;
      return `${prefix}${quote}${withDirectory}${quote}`;
    })
    .replace(/\{%[-+]?\s*form\s+['"]([^'"]+)['"]([^%]*?)[-+]?%\}/g, (_match, formType: string, rest: string) => {
      const action = formType === 'product' ? '/cart/add' : formType === 'cart' ? '/cart'
        : formType === 'customer_login' ? '/login' : formType === 'create_customer' ? '/register'
          : formType === 'recover_customer_password' ? '/forgot-password' : formType === 'customer' ? '/newsletter'
            : formType === 'contact' ? '/contact' : '/search';
      let productAttrs = '';
      if (formType === 'product') {
        // `{% form 'product', card_product %}` — the product expression is the form's second argument.
        const expr = /^\s*,\s*([A-Za-z_][\w.\[\]'"-]*)/.exec(rest)?.[1];
        productAttrs = expr
          ? ` data-product-id="{{ ${expr}.id }}" data-product-type="{{ ${expr}.type | default: 'physical' }}"`
          : productId ? ` data-product-id="${escapeAttribute(productId)}" data-product-type="${productType === 'digital' ? 'digital' : 'physical'}"` : '';
      }
      return `<form method="post" action="${action}" data-shopify-form="${formType}"${productAttrs}>`;
    })
    .replace(/\{%[-+]?\s*endform\s*[-+]?%\}/g, '</form>')
    .replace(/\{%[-+]?\s*paginate\b[^%]*[-+]?%\}/g, '')
    .replace(/\{%[-+]?\s*endpaginate\s*[-+]?%\}/g, '');
}
/** Ordered block list for Liquid (`section.blocks` / `block.blocks`): ids, types, settings with schema defaults, nested children. */
function buildBlockTree(definitions: Record<string, any>, order: unknown, resources: Record<string, any> | undefined, files: Map<string, { content: string }>): any[] {
  const ids: string[] = Array.isArray(order) ? (order as string[]) : Object.keys(definitions ?? {});
  return ids
    .filter((id) => definitions?.[id] && definitions[id].disabled !== true)
    .map((id) => {
      const def = definitions[id];
      const type = String(def.type ?? '');
      const file = /^[a-z0-9_-]+$/i.test(type) ? files.get('blocks/' + type + '.liquid') : undefined;
      const withDefaults = file ? applySectionSettingDefaults(file.content, { settings: def.settings ?? {}, blocks: {} }).settings : (def.settings ?? {});
      return {
        ...def,
        id,
        type,
        settings: resolveLiquidResourceSettings(withDefaults, resources),
        shopify_attributes: 'data-shopify-editor-block="' + escapeAttribute(id) + '"',
        blocks: buildBlockTree(def.blocks ?? {}, def.block_order, resources, files),
        // Static children ({% content_for "block", id: ... %}) are not in block_order but carry the settings the template gave them.
        static_blocks: Object.fromEntries(buildBlockTree(Object.fromEntries(Object.entries(def.blocks ?? {}).filter(([, b]: [string, any]) => b?.static === true)), undefined, resources, files).map((b: any) => [b.id, b])),
      };
    });
}
async function renderSectionBlocks(
  section: any,
  sectionContext: Record<string, any>,
  files: Map<string, { content: string }>,
  renderLiquid: (source: string, scope?: Record<string, any>) => Promise<string>,
  resources: Record<string, any> = {},
): Promise<string> {
  const definitions = section?.blocks ?? {};
  const order: string[] = Array.isArray(section?.block_order) ? section.block_order : Object.keys(definitions);
  const rendered = await Promise.all(order.map(async (id) => {
    const definition = definitions[id];
    if (definition?.disabled === true) return '';
    const type = String(definition?.type ?? '');
    if (!/^[a-z0-9_-]+$/i.test(type)) return '';
    const file = files.get(`blocks/${type}.liquid`);
    if (!file) return '';
    const block = {
      id,
      type,
      settings: resolveLiquidResourceSettings(definition.settings ?? {}, resources),
      shopify_attributes: `data-shopify-editor-block="${escapeAttribute(id)}"`,
    };
    return renderLiquid(file.content, { section: sectionContext, block });
  }));
  return rendered.join('\n');
}
function collectLiquidResourceIds(files: PackageFile[]): string[] {
  const ids = new Set<string>();
  const addValues = (value: unknown) => {
    if (ids.size >= 500 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach(addValues);
      return;
    }
    for (const [key, nested] of Object.entries(value)) {
      if (key === 'settings' || key === 'current') addValues(nested);
      else if (key === 'blocks' || key === 'sections' || key === 'presets') addValues(nested);
      else if (typeof nested === 'string' && /^[a-f\d]{24}$/i.test(nested)) ids.add(nested);
      else if (nested && typeof nested === 'object') addValues(nested);
    }
  };
  for (const file of files) {
    if (file.encoding !== 'utf8' || !file.path.endsWith('.json')) continue;
    try {
      addValues(parseThemeJson(file.content));
    } catch {
      continue;
    }
  }
  return [...ids];
}
function resolveLiquidResourceSettings(settings: Record<string, any>, resources: Record<string, any> = {}) {
  const resolve = (value: any): any => {
    if (Array.isArray(value)) return value.map(resolve);
    if (typeof value === 'string' && Object.hasOwn(resources, value)) return resources[value];
    return value;
  };
  return Object.fromEntries(Object.entries(settings).map(([key, value]) => [key, resolve(value)]));
}
function toLiquidMenuLink(item: any, resources: Record<string, any>) {
  const collection = item.collectionId ? resources[String(item.collectionId)] : undefined;
  const product = item.productId ? resources[String(item.productId)] : undefined;
  const href = item.linkType === 'external' ? item.url
    : item.linkType === 'page' ? `/pages/${encodeURIComponent(item.pageSlug ?? '')}`
      : item.linkType === 'blog' ? `/blogs/${encodeURIComponent(item.pageSlug ?? '')}`
        : item.linkType === 'collection' ? collection?.url ?? `/collections/${encodeURIComponent(item.collectionId ?? '')}`
          : item.linkType === 'category' ? `/collections/${encodeURIComponent(item.categoryId ?? '')}`
            : item.linkType === 'product' ? product?.url ?? `/products/${encodeURIComponent(item.productId ?? '')}`
            : item.linkType === 'search' ? '/search' : '/';
  return {
    title: item.label ?? '',
    url: href || '/',
    object: null,
    active: false,
    current: false,
    child_active: false,
    levels: item.children?.length ? 1 : 0,
    links: (item.children ?? []).map((child: any) => toLiquidMenuLink(child, resources)),
  };
}
function appendStorefrontBridge(html: string, origin: string): string {
  const safeOrigin = escapeAttribute(origin);
  const base = `<base href="${safeOrigin}/">`;
  const bridge = `<script>(function(){function send(data){parent.postMessage(data,'*');}var cartAjaxPending={};var cartAjaxReqId=0;var realFetch=window.fetch?window.fetch.bind(window):null;function parseAjaxBody(body){if(!body)return null;if(typeof body==='string'){try{return JSON.parse(body);}catch(e){var o={};try{new URLSearchParams(body).forEach(function(v,k){o[k]=v;});}catch(e2){}return o;}}if(typeof FormData!=='undefined'&&body instanceof FormData){var o2={};body.forEach(function(v,k){o2[k]=v;});return o2;}return null;}if(window.fetch){window.fetch=function(input,init){var url;try{url=new URL(typeof input==='string'?input:input.url,location.href);}catch(e){return realFetch(input,init);}var m=/^\\/cart\\/(add|change|update|clear)\\.js$/.exec(url.pathname)||(url.pathname==='/cart.js'?[null,'get']:null);if(m){var action=m[1];var payload=parseAjaxBody(init&&init.body);var id='ca'+(++cartAjaxReqId);return new Promise(function(resolve){cartAjaxPending[id]=resolve;send({type:'solvexo:cart-ajax',id:id,action:action,payload:payload});}).then(function(r){return new Response(JSON.stringify(r.body),{status:r.status,headers:{'Content-Type':'application/json'}});});}if(url.pathname==='/search/suggest.json'){var sid='sa'+(++cartAjaxReqId);var q={};url.searchParams.forEach(function(v,k){q[k]=v;});return new Promise(function(resolve){cartAjaxPending[sid]=resolve;send({type:'solvexo:store-ajax',id:sid,action:'predictive-search',query:q});}).then(function(r){return new Response(JSON.stringify(r.body),{status:r.status,headers:{'Content-Type':'application/json'}});});}if(url.pathname==='/recommendations/products.json'){var rid='ra'+(++cartAjaxReqId);var rq={};url.searchParams.forEach(function(v,k){rq[k]=v;});return new Promise(function(resolve){cartAjaxPending[rid]=resolve;send({type:'solvexo:store-ajax',id:rid,action:'recommendations',query:rq});}).then(function(r){return new Response(r.html||'',{status:r.status,headers:{'Content-Type':'text/html'}});});}return realFetch(input,init);};}function size(){send({type:'solvexo:resize',height:Math.max(document.documentElement.scrollHeight,document.body?document.body.scrollHeight:0)});}document.addEventListener('click',function(e){var a=e.target.closest('a[href]');if(!a)return;var u;try{u=new URL(a.getAttribute('href'),${JSON.stringify(origin)});}catch(_){return;}if(u.origin!==${JSON.stringify(origin)})return;if(u.pathname==='/cart/clear'){e.preventDefault();send({type:'solvexo:cart-clear'});return;}if(u.pathname==='/cart/change'){e.preventDefault();var variantId=u.searchParams.get('id');var line=Number(u.searchParams.get('line'));var quantity=Number(u.searchParams.get('quantity')||0);if(Number.isInteger(quantity)&&quantity>=0&&quantity<=999)send({type:'solvexo:cart-update',items:[variantId?{variantId:variantId,quantity:quantity}:{index:line-1,quantity:quantity}]});return;}e.preventDefault();send({type:'solvexo:navigate',path:u.pathname+u.search+u.hash});});document.addEventListener('submit',function(e){var f=e.target;if(!(f instanceof HTMLFormElement))return;var kind=f.dataset.shopifyForm;if(kind==='product'){e.preventDefault();var d=new FormData(f);send({type:'solvexo:add-to-cart',productId:f.dataset.productId,productType:f.dataset.productType,variantId:String(d.get('id')||''),quantity:Number(d.get('quantity')||1),buyNow:!!(e.submitter&&e.submitter.name==='buy-now')});}else if(kind==='search'){e.preventDefault();var d=new FormData(f);send({type:'solvexo:navigate',path:'/search?q='+encodeURIComponent(String(d.get('q')||''))});}else if(kind==='cart'){e.preventDefault();if(f.action.indexOf('/cart/clear')!==-1){send({type:'solvexo:cart-clear'});return;}if(e.submitter&&e.submitter.name==='checkout'){send({type:'solvexo:checkout'});return;}var items=[];var index=0;new FormData(f).forEach(function(value,key){var match=/^updates\\[([^\\]]*)\\]$/.exec(key);if(!match)return;var quantity=Number(value);if(Number.isInteger(quantity)&&quantity>=0&&quantity<=999)items.push(match[1]?{variantId:match[1],quantity:quantity}:{index:index,quantity:quantity});index++;});send({type:'solvexo:cart-update',items:items});}else if(kind==='customer'){e.preventDefault();var d=new FormData(f);send({type:'solvexo:subscribe',email:String(d.get('contact[email]')||d.get('email')||'')});window.__solvexoForm=f;}else if(kind==='contact'){e.preventDefault();note(f,'Contact messages are not available on this store yet.',false);}else if(kind){e.preventDefault();send({type:'solvexo:navigate',path:f.getAttribute('action')||'/'});}},true);function note(f,text,ok){var n=f.querySelector('[data-solvexo-note]');if(!n){n=document.createElement('p');n.setAttribute('data-solvexo-note','');n.setAttribute('role',ok?'status':'alert');f.appendChild(n);}n.textContent=text;}window.addEventListener('message',function(ev){var m=ev.data;if(ev.source!==parent||!m)return;if((m.type==='solvexo:cart-ajax-reply'||m.type==='solvexo:store-ajax-reply')&&cartAjaxPending[m.id]){var resolve=cartAjaxPending[m.id];delete cartAjaxPending[m.id];resolve(m);return;}if(m.type==='solvexo:subscribed'&&window.__solvexoForm)note(window.__solvexoForm,String(m.message||''),!!m.ok);});new MutationObserver(size).observe(document.documentElement,{childList:true,subtree:true,attributes:true});window.addEventListener('load',size);window.addEventListener('resize',size);size();})();</script>`;
  let output = html;
  if (/<head(?:\s[^>]*)?>/i.test(output)) output = output.replace(/<head(?:\s[^>]*)?>/i, (tag) => `${tag}${base}`);
  else output = `${base}${output}`;
  if (/<\/body>/i.test(output)) return output.replace(/<\/body>/i, `${bridge}</body>`);
  return `${output}${bridge}`;
}
async function replaceAsync(source: string, pattern: RegExp, replacer: (...args: any[]) => Promise<string>): Promise<string> {
  const matches = [...source.matchAll(pattern)];
  const rendered = await Promise.all(matches.map((match) => replacer(...match)));
  let result = source;
  for (let i = matches.length - 1; i >= 0; i--) {
    const match = matches[i];
    result = `${result.slice(0, match.index)}${rendered[i]}${result.slice(match.index! + match[0].length)}`;
  }
  return result;
}
function mimeType(path: string): string {
  const ext = extension(path);
  return ({ '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf' } as Record<string, string>)[ext] ?? 'application/octet-stream';
}
function normalizeStorefrontPath(input: string): string {
  if (typeof input !== 'string' || !input.startsWith('/') || input.startsWith('//') || /[\r\n\\]/.test(input)) {
    throw new BadRequestException('Storefront path must be a local absolute path');
  }
  const withoutHash = input.split('#', 1)[0];
  const queryIndex = withoutHash.indexOf('?');
  const pathname = (queryIndex < 0 ? withoutHash : withoutHash.slice(0, queryIndex)) || '/';
  if (pathname.split('/').some((part) => part === '.' || part === '..')) throw new BadRequestException('Storefront path is invalid');
  if (withoutHash.length > 2048) throw new BadRequestException('Storefront path is too long');
  return pathname + (queryIndex < 0 ? '' : withoutHash.slice(queryIndex));
}
/**
 * Shopify's `collections` object: iterating it (`{% for collection in collections %}`) gives every collection, and a handle reads
 * one (`collections.summer`, `collections.all`). It used to be `{ all: [list] }`, which made `collections.all.products` empty and
 * a collection list page loop over nothing. An array that also carries the handles as properties does both.
 */
function shopifyCollections(list: any[], allProducts: any | undefined, products: any[]): any[] {
  const out: any = [...list];
  for (const c of list) if (c?.handle) out[String(c.handle)] = c;
  out.all = allProducts ?? { id: 'all', title: 'All products', handle: 'all', description: '', url: '/collections/all', image: null, products, products_count: products.length, all_products_count: products.length };
  return out;
}

function getPageType(path: string): string {
  const pathname = path.split(/[?#]/, 1)[0];
  if (pathname === '/') return 'index';
  if (pathname.startsWith('/products/') || pathname.startsWith('/product/')) return 'product';
  if (pathname === '/collections' || pathname === '/collections/') return 'list-collections';
  if (pathname.startsWith('/collections/')) return 'collection';
  if (pathname === '/blog') return 'blog';
  if (pathname.startsWith('/blog/')) return 'article';
  if (pathname.startsWith('/blogs/')) return routeSegment(pathname, 3) ? 'article' : 'blog';
  if (pathname.startsWith('/pages/')) return 'page';
  if (pathname === '/search') return 'search';
  if (pathname === '/cart') return 'cart';
  if (/^\/[^/]+$/.test(pathname) && ![
    '/checkout', '/login', '/register', '/account', '/wishlist', '/messages',
    '/notifications', '/returns', '/gift-cards', '/store-credit', '/orders',
    '/addresses', '/reviews', '/faqs', '/search', '/cart', '/blog',
  ].includes(pathname)) return 'page';
  return '404';
}
function selectTemplatePath(byPath: Map<string, PackageFile>, path: string, product?: { templateKey?: string } | null, collection?: { templateKey?: string } | null) {
  const pageType = getPageType(path);
  // Shopify "alternate templates" (product.alt.json / collection.alt.json) assigned per resource.
  const templateKey = pageType === 'product' ? product?.templateKey ?? 'default' : pageType === 'collection' ? collection?.templateKey ?? 'default' : 'default';
  const json = `templates/${pageType}.${templateKey}.json`;
  if (byPath.has(json)) return { json, liquid: `templates/${pageType}.${templateKey}.liquid` };
  // Classic themes ship templates/product.liquid etc. instead of JSON templates; Shopify renders those for their own page type.
  const altLiquid = `templates/${pageType}.${templateKey}.liquid`;
  if (byPath.has(altLiquid)) return { json: json, liquid: altLiquid };
  const fallbackJson = `templates/${pageType}.json`;
  if (byPath.has(fallbackJson)) return { json: fallbackJson, liquid: `templates/${pageType}.liquid` };
  const fallbackLiquid = `templates/${pageType}.liquid`;
  if (byPath.has(fallbackLiquid)) return { json: fallbackJson, liquid: fallbackLiquid };
  return { json: 'templates/index.json', liquid: 'templates/index.liquid' };
}
/** A theme file saved through Edit code can hold malformed JSON — never let that 500 a live page. */
function safeJson(text: string): any | null {
  try { const v: any = parseThemeJson(text); return v && typeof v === 'object' ? v : null; } catch { return null; }
}
function routeSegment(path: string, index: number): string | undefined {
  const segment = path.split(/[?#]/, 1)[0].split('/')[index];
  if (!segment) return undefined;
  try { return decodeURIComponent(segment); }
  catch { throw new BadRequestException('Storefront path contains invalid URL encoding'); }
}
function availableQuantity(variant: any): number {
  return Math.max(0, Number(variant.stock ?? 0) - Number(variant.committedStock ?? 0)
    - Number(variant.damagedStock ?? 0) - Number(variant.inTransitStock ?? 0) - expiredUnits(variant as any));
}
function productMatchesCollection(product: any, rules: any): boolean {
  const clauses: boolean[] = [];
  if (rules?.categoryId) clauses.push(product.categoryId === rules.categoryId || product.subCategoryId === rules.categoryId);
  if (rules?.tags?.length) clauses.push(rules?.matchType === 'all' ? rules.tags.every((tag: string) => (product.tags ?? []).includes(tag)) : (product.tags ?? []).some((tag: string) => rules.tags.includes(tag)));
  if (!clauses.length) return true;
  return rules?.matchType === 'all' ? clauses.every(Boolean) : clauses.some(Boolean);
}
function renderBlogContent(blocks: any[]): string {
  if (!Array.isArray(blocks)) return '';
  return blocks.filter((block) => block?.enabled !== false).map((block) => {
    const settings = block.settings ?? {};
    const text = escapeAttribute(settings.text ?? settings.content ?? '');
    if (block.type === 'heading') return `<h2>${text}</h2>`;
    if (block.type === 'image' && settings.url) return `<img src="${escapeAttribute(settings.url)}" alt="${escapeAttribute(settings.alt ?? '')}">`;
    if (block.type === 'quote') return `<blockquote>${text}</blockquote>`;
    if (block.type === 'divider') return '<hr>';
    if (block.type === 'list') {
      const items = String(settings.text ?? '').split(/\r?\n/).filter(Boolean)
        .map((item) => `<li>${escapeAttribute(item)}</li>`).join('');
      return `<ul>${items}</ul>`;
    }
    return `<p>${text}</p>`;
  }).join('\n');
}
function renderPageContent(sections: any[]): string {
  if (!Array.isArray(sections)) return '';
  return sections.filter((section) => section?.enabled !== false).map((section) => {
    const settings = section.settings ?? {};
    const headingText = settings.heading ?? settings.title ?? '';
    const heading = headingText ? `<h2>${escapeAttribute(headingText)}</h2>` : '';
    const text = settings.text ?? settings.content ?? settings.body ?? '';
    const body = text ? `<p>${escapeAttribute(text)}</p>` : '';
    const blocks = renderBlogContent(section.blocks ?? []);
    return heading || body || blocks ? `<section>${heading}${body}${blocks}</section>` : '';
  }).join('\n');
}
function escapeAttribute(value: unknown): string { return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c); }
function formatMoney(value: unknown, currency: string, trimZeros = false, display?: string): string {
  const numeric = Number(value ?? 0);
  const safeCurrency = /^[A-Z]{3}$/.test(currency) ? currency : 'USD';
  const amount = Number.isFinite(numeric) ? numeric / 100 : 0;
  // With the seller's format known, match the native storefront: that currency's own decimals and short symbol.
  // PKR prices without paisas on this platform (same rule as the storefront's getCurrencyDecimals).
  const decimals = !display ? 2 : safeCurrency === 'PKR' ? 0 : getCurrencyDecimals(safeCurrency);
  const digits = { maximumFractionDigits: decimals, minimumFractionDigits: trimZeros ? 0 : decimals };
  if (display === 'code') return `${safeCurrency} ${new Intl.NumberFormat('en-US', digits).format(amount)}`;
  const text = new Intl.NumberFormat('en-US', { style: 'currency', currency: safeCurrency, ...(display ? { currencyDisplay: 'narrowSymbol' as const } : {}), ...digits }).format(amount);
  return display === 'symbol_code' ? `${text} ${safeCurrency}` : text;
}
/** `shop.money_format`, used by theme JavaScript to print a price. */
function liquidMoneyFormat(currency: string, display?: string): string {
  if (display === 'code') return `${currency} {{amount}}`;
  let symbol = currency;
  try {
    symbol = new Intl.NumberFormat('en-US', { style: 'currency', currency, currencyDisplay: 'narrowSymbol' }).formatToParts(0).find((x) => x.type === 'currency')?.value ?? currency;
  } catch { /* unknown code: print the code itself */ }
  return display === 'symbol_code' ? `${symbol}{{amount}} ${currency}` : `${symbol}{{amount}}`;
}
function formatMoneyAmount(value: unknown): string {
  const numeric = Number(value ?? 0) / 100;
  if (!Number.isFinite(numeric)) return '0.00';
  return numeric.toFixed(2);
}
function resolveThemeImageUrl(value: any, themeAssetUrl: (name: string) => string): string {
  const source = typeof value === 'string' ? value : value?.src ?? value?.url ?? '';
  if (typeof source !== 'string') return '';
  if (/^\/?assets\//i.test(source)) return themeAssetUrl(source) || source;
  return source;
}
/** The same picture at another width where the host can resize it (Cloudinary, Pexels); null elsewhere (then no srcset is written). */
function imageAtWidth(src: string, width: number): string | null {
  if (/^https:\/\/images\.pexels\.com\//.test(src) && /[?&]w=\d+/.test(src)) return src.replace(/([?&]w=)\d+/, `$1${width}`);
  const m = /^(https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)((?:[a-z]{1,3}_[^/]*\/)*)(.+)$/.exec(src);
  if (m && !/(^|,)w_\d+/.test(m[2])) return `${m[1]}w_${width},c_limit,q_auto,f_auto/${m[3]}`;
  return null;
}

/**
 * Shopify's image_tag: `<img>` with the attributes given as named arguments (class, width, height, sizes, loading, fetchpriority,
 * data-*, ...) and a srcset built from `widths`. liquidjs hands named arguments to a filter as [name, value] pairs, so the first
 * plain argument is the alt text (the old img_tag form) and every pair becomes an attribute. Attribute names are checked and
 * event handlers refused, because a theme (or a value it prints) must not be able to inject script through this tag.
 */
function buildImageTag(value: any, args: any[], themeAssetUrl: (name: string) => string): string {
  const attrs: Record<string, unknown> = {};
  args.forEach((a, i) => {
    if (Array.isArray(a) && a.length === 2 && typeof a[0] === 'string') attrs[a[0]] = a[1];
    else if (i === 0 && a != null && typeof a !== 'object') attrs.alt = a;
  });
  const src = resolveThemeImageUrl(value, themeAssetUrl);
  const alt = attrs.alt ?? (typeof value === 'object' && value ? value.alt : '') ?? '';
  const widths = String(attrs.widths ?? '').split(',').map((w) => Number(w.trim())).filter((w) => Number.isFinite(w) && w > 0 && w < 6000).slice(0, 12);
  const srcset = widths.map((w) => { const u = imageAtWidth(src, w); return u ? `${escapeAttribute(u)} ${w}w` : ''; }).filter(Boolean).join(', ');
  const SKIP = new Set(['alt', 'widths', 'src', 'srcset', 'preload']);
  let out = `<img src="${escapeAttribute(src)}" alt="${escapeAttribute(alt)}"`;
  if (srcset) out += ` srcset="${srcset}"`;
  for (const [k, v] of Object.entries(attrs)) {
    if (SKIP.has(k) || v == null || v === false || v === '') continue;
    if (!/^[a-z][a-z0-9_:-]*$/i.test(k) || /^on/i.test(k)) continue;
    out += v === true ? ` ${k}` : ` ${k}="${escapeAttribute(v)}"`;
  }
  return out + '>';
}

/** Sorting a collection page can offer: only orders the database can apply to a page of products (price needs variants, so it is not offered). */
const COLLECTION_SORTS: { value: string; name: string; mongo: Record<string, 1 | -1> }[] = [
  { value: 'title-ascending', name: 'Alphabetically, A-Z', mongo: { name: 1 } },
  { value: 'title-descending', name: 'Alphabetically, Z-A', mongo: { name: -1 } },
  { value: 'created-descending', name: 'Date, new to old', mongo: { createdAt: -1 } },
  { value: 'created-ascending', name: 'Date, old to new', mongo: { createdAt: 1 } },
];

function collectionSortFields(active?: string) {
  return {
    sort_options: [{ name: 'Featured', value: 'manual' }, ...COLLECTION_SORTS.map(({ name, value }) => ({ name, value }))],
    default_sort_by: 'manual',
    sort_by: active ?? 'manual',
    filters: [],
  };
}

/** Shopify's `localization` object for a store with one language and one country, so themes hide their language / country selectors (they show them when there is more than one). */
export function singleMarketLocalization(currency: string, countryCode?: string | null) {
  const iso = String(countryCode || 'US').toUpperCase().slice(0, 2);
  const cur = { iso_code: currency, name: currency, symbol: currency, unit_symbol: currency };
  const language = { iso_code: 'en', name: 'English', endonym_name: 'English', primary: true, root_url: '/' };
  const country = { iso_code: iso, name: iso, currency: cur, market: { handle: 'primary' }, 'popular?': false };
  return { language, country, market: { handle: 'primary' }, available_languages: [language], available_countries: [country], available_currencies: [cur] };
}

/** What Shopify's content_for_header gives theme JavaScript: the `Shopify` global and a few analytics stubs, so theme scripts do not crash. */
function shopifyGlobalsScript(context: Record<string, any>): string {
  const shop = context.shop ?? {};
  const data = {
    shop: String(shop.domain ?? shop.permanent_domain ?? shop.name ?? ''),
    locale: 'en',
    currency: { active: String(shop.currency ?? 'USD'), rate: '1.0' },
    country: String(shop.country ?? 'US'),
    theme: { name: 'Solvexo theme', id: 1, role: 'main', handle: 'solvexo-theme', style: { id: null, handle: null } },
    designMode: false,
    routes: { root: '/' },
  };
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  return '<script>window.Shopify=Object.assign(' + json + ',window.Shopify||{});window.ShopifyAnalytics=window.ShopifyAnalytics||{lib:{track:function(){},page:function(){},identify:function(){}},meta:{}};window.theme=window.theme||{};</script>';
}
/** Cuts the balanced `<div id="shopify-section-<id>" ...>...</div>` out of a full rendered page — `<` and `>`
 * nest, so a non-greedy regex would stop at the first inner `</div>` instead of the real matching one. */
function extractSectionFragment(html: string, sectionId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(sectionId)) return '';
  const marker = `id="shopify-section-${sectionId}"`;
  const markerIndex = html.indexOf(marker);
  if (markerIndex < 0) return '';
  const start = html.lastIndexOf('<div', markerIndex);
  if (start < 0) return '';
  let depth = 0;
  const tag = /<div\b|<\/div>/gi;
  tag.lastIndex = start;
  let match: RegExpExecArray | null;
  while ((match = tag.exec(html))) {
    depth += match[0][1] === '/' ? -1 : 1;
    if (depth === 0) return html.slice(start, tag.lastIndex);
  }
  return '';
}
function applyPreviewCsp(html: string): string {
  // Theme assets (css/js/fonts/images) are served from the API origin, so that origin must be allowed for them (and only for them).
  const assetOrigin = API_PUBLIC_ORIGIN;
  const policy = `default-src 'none'; img-src data: blob: https: ${assetOrigin}; style-src 'unsafe-inline' data: ${assetOrigin} https://fonts.googleapis.com; font-src data: ${assetOrigin} https://fonts.gstatic.com; script-src 'unsafe-inline' data: ${assetOrigin}; connect-src 'none'; form-action 'none'; frame-src 'none'; base-uri https:`;
  const tag = `<meta http-equiv="Content-Security-Policy" content="${policy}">`;
  return /<head(?:\s[^>]*)?>/i.test(html) ? html.replace(/<head(?:\s[^>]*)?>/i, (head) => `${head}${tag}`) : html;
}
