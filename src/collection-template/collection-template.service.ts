/* eslint-disable prettier/prettier */
import { BadRequestException, ForbiddenException, HttpException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipStrict } from '../common/store-ownership.util';
import { validateSectionSettings, validateBlocksOfType, assertSectionCount, SECTION_ALLOWED_BLOCK_TYPES } from '../common/store-content/section-settings.validator';
import { sectionAcceptsAppBlocks } from '../common/store-content/app-block.util';
import { SectionType } from '../common/schemas/section.schema';
import { ContentVersioningService } from '../common/content-versioning/content-versioning.service';
import { UpdateSectionsDto } from '../store-pages/dto/update-sections.dto';
import { ResourceTemplateType } from './schemas/collection-template.schema';
import { CreateResourceTemplateDto } from './dto/create-resource-template.dto';
import { buildCoreSections, findMissingCoreParts, optionalProductBlock, PRODUCT_MAIN_OPTIONAL_BLOCK_TYPES } from './core-sections.util';
import { AppsService } from '../apps/apps.service';
import { MetafieldsService } from '../metafields/metafields.service';
import { assertThemeSupportsSections } from '../common/store-content/theme-section-capabilities';
import type { MetafieldOwnerResource } from '../metafields/schemas/metafield-definition.schema';

const DEFAULT_TEMPLATE_KEY = 'default';


/** The one section (or two, for Cart) a template of each resource type can't
 *  meaningfully ship without. `collection` keeps its own pre-existing
 *  `collection_product_grid` seed. Every other resource type (Product, and
 *  the `page` bucket's Search/Cart/Blog-Index/Blog-Article templateKeys)
 *  seeds its real, locked "core" section(s) — see `core-sections.util.ts`
 *  for what these represent and why they exist (Phase 4: these templates
 *  used to seed `[]`, which made the Customize editor's section list/live
 *  preview look blank even though the real page never was). A seller can
 *  still add more sections above/below a core one, reorder, or hide it — but
 *  never remove the core section/its required blocks outright (enforced in
 *  the editor UI and, server-side, by `findMissingCoreParts` below). */
function starterSections(resourceType: ResourceTemplateType, templateKey: string) {
  if (resourceType === 'collection') {
    return [{ type: 'collection_product_grid' as SectionType, settings: { columns: 3, showFilters: true }, blocks: [] }];
  }
  const core = buildCoreSections(resourceType, templateKey);
  // A new product page ships with a related-products row under the buy box (renders nothing when the category has no other products).
  if (resourceType === 'product') return [...core, { type: 'related_products' as SectionType, settings: { heading: 'You may also like', limit: 4, columns: 4 }, blocks: [] }];
  return core;
}

/**
 * Phase 9 — Dynamic Sources. Which real, singular resource (if any) a
 * template's own `dynamicSourceKey` bindings resolve against: Product/
 * Collection templates each bind to whichever real Product/Collection is
 * currently being viewed (same "one shared template, resolved per real
 * instance" pattern Product Template already used before this phase); the
 * Blog Article template (`resourceType:'page', templateKey:'blog-article'`)
 * binds to whichever real BlogPost is being viewed — a real, singular
 * resource despite living in the same `resourceType:'page'` bucket Search/
 * Cart/Blog-Index also use. Those three have no single resource at all
 * (Search/Cart render aggregate results; Blog Index lists many posts) —
 * `null`, matching the Home-page precedent on the StorePage side.
 */
export function resolveTemplateOwnerResource(resourceType: ResourceTemplateType, templateKey: string): MetafieldOwnerResource | null {
  if (resourceType === 'product') return 'product';
  if (resourceType === 'collection') return 'collection';
  if (resourceType === 'page' && templateKey === 'blog-article') return 'article';
  return null;
}

function validateSections(sections: { type: SectionType; settings: Record<string, any>; blocks: { type: string; settings: Record<string, any> }[] }[], previousCount = 0) {
  assertSectionCount(sections.length, previousCount);
  for (const section of sections) {
    validateSectionSettings(section.type, section.settings ?? {});
    validateBlocksOfType(section.blocks ?? [], SECTION_ALLOWED_BLOCK_TYPES[section.type], sectionAcceptsAppBlocks(section.type));
  }
}


@Injectable()
export class CollectionTemplateService implements OnModuleInit {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly contentVersioningService: ContentVersioningService,
    private readonly appsService: AppsService,
    private readonly metafieldsService: MetafieldsService,
  ) {}

  /** Templates are unique per (store, theme, type, key). A database that never ran the theme-scoped migration still has the
   *  older store-wide unique index, which makes every second theme's template insert fail (500). Drop it once, at boot. */
  async onModuleInit() {
    try {
      const col = this.collectionTemplateModel.collection;
      const stale = (await col.indexes()).find(i => i.unique && JSON.stringify(i.key) === JSON.stringify({ storeId: 1, resourceType: 1, templateKey: 1 }));
      if (stale?.name) {
        await col.dropIndex(stale.name);
        console.warn(`[collection-template] dropped stale unique index ${stale.name}`);
      }
      await col.createIndex({ storeId: 1, installedThemeId: 1, resourceType: 1, templateKey: 1 }, { unique: true });
    } catch (err) {
      console.error('[collection-template] index check failed', err);
    }
  }

  private get collectionTemplateModel() {
    return this.databaseService.repositories.collectionTemplateModel;
  }
  private get storeModel() {
    return this.databaseService.repositories.storeModel;
  }

  private get storeThemeModel() {
    return this.databaseService.repositories.storeThemeModel;
  }

  private async resolveInstalledThemeId(storeId: string, installedThemeId?: string): Promise<string | undefined> {
    if (installedThemeId) {
      const theme = await this.storeThemeModel?.findOne({ _id: installedThemeId, storeId }).select('_id').lean();
      if (!theme) throw new NotFoundException('Installed theme not found');
      return String(theme._id);
    }
    const active = await this.storeThemeModel?.findOne({ storeId, status: 'active' }).select('_id').lean();
    return active?._id ? String(active._id) : undefined;
  }

  /** Idempotent getOrCreate for one (resourceType, templateKey) pair — same shape as `StorePagesService#ensureHomePage`. A brand-new template starts as a usable draft with its starter content already in it. Every pre-existing caller omits both params and gets exactly today's single collection-layout document back. Also lazily backfills a required core section (see `backfillCoreSections`) onto a template that already existed before Phase 4 — so a store that never re-opens the editor still gets it the first time anything touches this template again, without ever duplicating it on a later call. */
  async ensureTemplate(storeId: string, resourceType: ResourceTemplateType = 'collection', templateKey = DEFAULT_TEMPLATE_KEY, installedThemeId?: string) {
    const resolvedThemeId = await this.resolveInstalledThemeId(storeId, installedThemeId);
    const filter = { storeId, resourceType, templateKey, ...(resolvedThemeId ? { installedThemeId: resolvedThemeId } : {}) };
    const seed = starterSections(resourceType, templateKey);
    let doc = resolvedThemeId ? await this.collectionTemplateModel.findOne(filter) : null;
    // Older installations have a single shared record. Assign it to the
    // active theme on first access, preserving its existing content.
    if (!doc && resolvedThemeId) {
      doc = await this.collectionTemplateModel.findOneAndUpdate(
        { storeId, resourceType, templateKey, installedThemeId: null },
        { $set: { installedThemeId: resolvedThemeId } },
        { new: true },
      );
    }
    if (!doc) {
      try {
        doc = await this.collectionTemplateModel.findOneAndUpdate(
          filter,
          {
            $setOnInsert: {
              storeId,
              ...(resolvedThemeId ? { installedThemeId: resolvedThemeId } : {}),
              resourceType,
              templateKey,
              name: templateKey === DEFAULT_TEMPLATE_KEY ? 'Default' : templateKey,
              isDefault: templateKey === DEFAULT_TEMPLATE_KEY,
              sections: seed,
              draft: { sections: seed },
              status: 'draft',
            },
          },
          { upsert: true, new: true, setDefaultsOnInsert: true },
        );
      } catch (err: any) {
        // Two requests (or a leftover older unique index) raced the upsert: the row exists now, so read it instead of a 500.
        if (err?.code !== 11000) throw err;
        doc = await this.collectionTemplateModel.findOne(filter);
        if (!doc) {
          // The row is not ours: a leftover older unique index (storeId+resourceType+templateKey) is blocking the insert.
          console.error(`[collection-template] duplicate key for ${storeId}/${resourceType}/${templateKey} theme=${resolvedThemeId}: drop the stale index (see scripts/migrate-theme-scoped-resource-templates.ts)`, err?.keyPattern);
          throw err;
        }
      }
    }
    try {
      return await this.backfillCoreSections(doc, resourceType, templateKey);
    } catch (err) {
      // The backfill only tidies older rows; never block loading the template because of it.
      console.error(`[collection-template] backfill failed for ${storeId}/${resourceType}/${templateKey}`, err);
      return doc;
    }
  }

  /** Prepends any required core section that's missing from `sections`
   *  and/or `draft.sections` — a genuine no-op (no DB write at all) once
   *  it's already present, so a repeat call (every page load) never
   *  duplicates it. Only relevant for a template that already existed
   *  before this field was seeded; `ensureTemplate`'s own `$setOnInsert`
   *  already covers a brand-new one. Never touches any section a seller
   *  already added themselves.
   *
   *  Each push is its own atomic, race-safe `findOneAndUpdate` whose FILTER
   *  re-checks "not already present" against the database at write time
   *  (`'sections.type': { $ne: type }`) — not a decision made once from an
   *  earlier JS read of `doc`. Two near-simultaneous callers (e.g. a
   *  merchant with the same never-yet-touched template open in two browser
   *  tabs) can therefore never both win and double-insert the same core
   *  section — the second one's filter simply no longer matches once the
   *  first has written. (An earlier version of this method computed
   *  "missing" once from the passed-in `doc` and pushed unconditionally —
   *  found, via real browser testing, to double-insert `product_main`
   *  under exactly that race; fixed here before this ever reached a real
   *  merchant.) */
  private async backfillCoreSections(doc: any, resourceType: ResourceTemplateType, templateKey: string) {
    const required = buildCoreSections(resourceType, templateKey);
    if (required.length === 0 || !doc) return doc;
    let current = doc;
    for (const section of required) {
      const pushedLive = await this.collectionTemplateModel.findOneAndUpdate(
        { _id: doc._id, 'sections.type': { $ne: section.type } },
        { $push: { sections: { $each: [section], $position: 0 } } },
        { new: true },
      );
      if (pushedLive) current = pushedLive;
      const pushedDraft = await this.collectionTemplateModel.findOneAndUpdate(
        { _id: doc._id, 'draft.sections.type': { $ne: section.type } },
        { $push: { 'draft.sections': { $each: [section], $position: 0 } } },
        { new: true },
      );
      if (pushedDraft) current = pushedDraft;
    }
    return resourceType === 'product' ? this.backfillProductOptionalBlocks(current) : current;
  }

  /** A product template saved before the optional blocks (rating, SKU, wishlist, share, specifications) existed gets them
   *  added to its `product_main` — live and draft, never twice. The rating goes right after the title (where it always
   *  showed); the SKU, wishlist and share are appended switched off, the specifications table switched on. */
  private async backfillProductOptionalBlocks(doc: any) {
    let current = doc;
    for (const field of ['sections', 'draft.sections'] as const) {
      const list: any[] = field === 'sections' ? (current.sections ?? []) : (current.draft?.sections ?? []);
      const main = list.find(s => s.type === 'product_main');
      if (!main) continue;
      for (const type of PRODUCT_MAIN_OPTIONAL_BLOCK_TYPES) {
        if ((main.blocks ?? []).some((b: any) => b.type === type)) continue;
        const titleAt = (main.blocks ?? []).findIndex((b: any) => b.type === 'product_title');
        const push = type === 'product_rating' && titleAt >= 0
          ? { $each: [optionalProductBlock(type)], $position: titleAt + 1 }
          : optionalProductBlock(type);
        const updated = await this.collectionTemplateModel.findOneAndUpdate(
          { _id: doc._id, [field]: { $elemMatch: { type: 'product_main', 'blocks.type': { $ne: type } } } },
          { $push: { [`${field}.$.blocks`]: push } },
          { new: true },
        );
        if (updated) {
          current = updated;
          const refreshed = (field === 'sections' ? current.sections : current.draft?.sections ?? []).find((s: any) => s.type === 'product_main');
          if (refreshed) main.blocks = refreshed.blocks;
        }
      }
    }
    return current;
  }

  /** See `ContentVersioningService#backfillDraft` — a template saved before the draft/publish split gets `draft.sections` seeded from its live `sections` the first time it's touched. */
  private async backfillDraft(filter: Record<string, unknown>) {
    await this.contentVersioningService.backfillDraft(this.collectionTemplateModel, filter, 'draft', {
      sections: '$sections',
    });
  }

  private async findOwnedTemplate(storeId: string, sellerId: string, resourceType: ResourceTemplateType, templateKey: string, installedThemeId?: string) {
    try {
      return await this.findOwnedTemplateUnsafe(storeId, sellerId, resourceType, templateKey, installedThemeId);
    } catch (err) {
      // Anything that is not an intended 4xx is a real bug: record exactly what failed so it can be fixed from the log.
      if (!(err instanceof HttpException)) console.error(`[collection-template] load failed ${storeId}/${resourceType}/${templateKey} theme=${installedThemeId}`, err);
      throw err;
    }
  }

  private async findOwnedTemplateUnsafe(storeId: string, sellerId: string, resourceType: ResourceTemplateType, templateKey: string, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const resolvedThemeId = await this.resolveInstalledThemeId(storeId, installedThemeId);
    await this.ensureTemplate(storeId, resourceType, templateKey, resolvedThemeId);
    const filter = { storeId, resourceType, templateKey, ...(resolvedThemeId ? { installedThemeId: resolvedThemeId } : {}) };
    await this.backfillDraft(filter);
    const template = await this.collectionTemplateModel.findOne(filter);
    if (!template) throw new NotFoundException('Template not found');
    return template;
  }

  // ── Template management (Theme Library "alternate templates") ──────────

  async listTemplates(storeId: string, sellerId: string, resourceType: ResourceTemplateType, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const resolvedThemeId = await this.resolveInstalledThemeId(storeId, installedThemeId);
    await this.ensureTemplate(storeId, resourceType, DEFAULT_TEMPLATE_KEY, resolvedThemeId);
    const templates = await this.collectionTemplateModel.find({ storeId, resourceType, ...(resolvedThemeId ? { installedThemeId: resolvedThemeId } : {}) }).sort({ isDefault: -1, name: 1 }).lean();
    return { success: true, data: templates };
  }

  async createTemplate(storeId: string, sellerId: string, resourceType: ResourceTemplateType, dto: CreateResourceTemplateDto, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const resolvedThemeId = await this.resolveInstalledThemeId(storeId, installedThemeId);
    const themeFilter = resolvedThemeId ? { installedThemeId: resolvedThemeId } : {};
    const templateKey = dto.templateKey.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-');
    if (!templateKey) throw new BadRequestException('templateKey is required');
    const existing = await this.collectionTemplateModel.findOne({ storeId, resourceType, templateKey, ...themeFilter });
    if (existing) throw new BadRequestException(`A ${resourceType} template with key "${templateKey}" already exists`);

    const seed = dto.cloneFromTemplateKey
      ? (await this.collectionTemplateModel.findOne({ storeId, resourceType, templateKey: dto.cloneFromTemplateKey, ...themeFilter }))?.sections ?? starterSections(resourceType, templateKey)
      : starterSections(resourceType, templateKey);

    const created = await this.collectionTemplateModel.create({
      storeId,
      ...(resolvedThemeId ? { installedThemeId: resolvedThemeId } : {}),
      resourceType,
      templateKey,
      name: dto.name,
      isDefault: false,
      sections: seed,
      draft: { sections: seed },
      status: 'draft',
    });
    return { success: true, message: 'Template created', data: created };
  }

  /** Renames an alternate template (display name only — the key products/collections point at never changes). */
  async renameTemplate(storeId: string, sellerId: string, resourceType: ResourceTemplateType, templateKey: string, name: string, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const resolvedThemeId = await this.resolveInstalledThemeId(storeId, installedThemeId);
    if (templateKey === DEFAULT_TEMPLATE_KEY) throw new ForbiddenException('The default template cannot be renamed');
    const updated = await this.collectionTemplateModel.findOneAndUpdate(
      { storeId, resourceType, templateKey, ...(resolvedThemeId ? { installedThemeId: resolvedThemeId } : {}) },
      { $set: { name: name.trim() } },
      { new: true },
    );
    if (!updated) throw new NotFoundException('Template not found');
    return { success: true, message: 'Template renamed', data: updated };
  }

  async deleteTemplate(storeId: string, sellerId: string, resourceType: ResourceTemplateType, templateKey: string, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const resolvedThemeId = await this.resolveInstalledThemeId(storeId, installedThemeId);
    if (templateKey === DEFAULT_TEMPLATE_KEY) throw new ForbiddenException('Cannot remove the default template');
    const deleted = await this.collectionTemplateModel.findOneAndDelete({ storeId, resourceType, templateKey, ...(resolvedThemeId ? { installedThemeId: resolvedThemeId } : {}) });
    if (!deleted) throw new NotFoundException('Template not found');
    return { success: true, message: 'Template removed' };
  }

  // ── Seller — resolved (resourceType, templateKey) surface, backward-
  // compatible defaults so the pre-existing Collection Template caller
  // (which never passes either) is completely unaffected. ────────────────

  async getForSeller(storeId: string, sellerId: string, resourceType: ResourceTemplateType = 'collection', templateKey = DEFAULT_TEMPLATE_KEY, installedThemeId?: string) {
    const template = await this.findOwnedTemplate(storeId, sellerId, resourceType, templateKey, installedThemeId);
    return { success: true, data: template };
  }

  /** The builder's actual working copy — mirrors `StorePagesService#getDraft`'s shape/purpose. */
  async getDraft(storeId: string, sellerId: string, resourceType: ResourceTemplateType = 'collection', templateKey = DEFAULT_TEMPLATE_KEY, installedThemeId?: string) {
    const template = await this.findOwnedTemplate(storeId, sellerId, resourceType, templateKey, installedThemeId);
    return {
      success: true,
      data: {
        sections: template.draft.sections,
        lastPublishedAt: template.lastPublishedAt,
      },
    };
  }

  /** Writes to `draft.sections` only — a buyer never sees this until `publish()` is called. */
  async updateSections(storeId: string, sellerId: string, dto: UpdateSectionsDto, resourceType: ResourceTemplateType = 'collection', templateKey = DEFAULT_TEMPLATE_KEY, installedThemeId?: string) {
    const template = await this.findOwnedTemplate(storeId, sellerId, resourceType, templateKey, installedThemeId);
    this.contentVersioningService.assertDraftNotStale((template as any).updatedAt, dto.baseUpdatedAt);
    validateSections(dto.sections, ((template as any).draft?.sections ?? (template as any).sections ?? []).length);
    // Defense in depth beyond the editor UI (which already hides the Remove
    // control for a core section/its required blocks) — a direct API call
    // can't silently delete required core content either.
    const missingCore = findMissingCoreParts(resourceType, templateKey, dto.sections);
    if (missingCore.length > 0) {
      throw new BadRequestException(`This template's required content cannot be removed: ${missingCore.join(', ')}`);
    }
    if (template.installedThemeId) {
      const theme = await this.storeThemeModel.findOne({ _id: template.installedThemeId, storeId }).select('themeDefinitionId').lean();
      assertThemeSupportsSections(dto.sections, theme?.themeDefinitionId);
    }
    // Phase 8 — the second, DB-aware half of app-block validation.
    await this.appsService.assertBlocksAllowed(storeId, dto.sections);
    // Phase 9 — Dynamic Sources.
    await this.metafieldsService.assertDynamicSourceBindingsValid(storeId, resolveTemplateOwnerResource(resourceType, templateKey), dto.sections);
    const updated = await this.collectionTemplateModel.findOneAndUpdate(
      { _id: template._id },
      { $set: { 'draft.sections': dto.sections } },
      { new: true },
    );
    return { success: true, message: 'Draft saved', data: updated };
  }

  /** Copies `draft.sections` to live and records its rollback snapshot in one atomic update. */
  async publish(storeId: string, sellerId: string, resourceType: ResourceTemplateType = 'collection', templateKey = DEFAULT_TEMPLATE_KEY, installedThemeId?: string) {
    const template = await this.findOwnedTemplate(storeId, sellerId, resourceType, templateKey, installedThemeId);
    const filter = { _id: template._id };
    const updated = await this.contentVersioningService.publishDraftWithVersion(
      this.collectionTemplateModel,
      filter,
      { sections: '$draft.sections' },
      { status: 'published', lastPublishedAt: '$$NOW' },
      { sections: '$draft.sections', publishedAt: '$$NOW' },
    );
    if (!updated) throw new NotFoundException('Template could not be published because it no longer exists. Reload the template and try again.');
    return { success: true, message: 'Template published', data: updated };
  }

  async listVersions(storeId: string, sellerId: string, resourceType: ResourceTemplateType = 'collection', templateKey = DEFAULT_TEMPLATE_KEY, installedThemeId?: string) {
    const template = await this.findOwnedTemplate(storeId, sellerId, resourceType, templateKey, installedThemeId);
    const versions = await this.contentVersioningService.listVersions(this.collectionTemplateModel, { _id: template._id });
    return { success: true, data: versions };
  }

  async restoreVersion(storeId: string, sellerId: string, versionId: string, resourceType: ResourceTemplateType = 'collection', templateKey = DEFAULT_TEMPLATE_KEY, installedThemeId?: string) {
    const template = await this.findOwnedTemplate(storeId, sellerId, resourceType, templateKey, installedThemeId);
    const filter = { _id: template._id };
    const version = await this.contentVersioningService.findVersion(this.collectionTemplateModel, filter, versionId);
    if (!version) throw new BadRequestException('Version not found');
    const updated = await this.contentVersioningService.restoreVersionToDraft(this.collectionTemplateModel, filter, {
      'draft.sections': version.sections,
    });
    return { success: true, message: 'Version restored to draft — review and publish to make it live.', data: updated };
  }

  /** Safety-net "discard unsaved changes" — mirror image of `publish()`'s copy direction. */
  async revertDraft(storeId: string, sellerId: string, resourceType: ResourceTemplateType = 'collection', templateKey = DEFAULT_TEMPLATE_KEY, installedThemeId?: string) {
    const template = await this.findOwnedTemplate(storeId, sellerId, resourceType, templateKey, installedThemeId);
    const updated = await this.contentVersioningService.revertDraft(this.collectionTemplateModel, { _id: template._id }, {
      'draft.sections': '$sections',
    });
    return { success: true, message: 'Draft reverted to the published version', data: updated };
  }

  // ── Public ───────────────────────────────────────────────────────────────

  /** Falls back to a fresh (unsaved) starter template when a store hasn't been touched via `ensureTemplate` yet, rather than 404ing a store's very first browse/detail visit. */
  /** Unauthenticated — must never leak `draft` (unpublished edits) or
   *  `versions` (full publish history) to a public visitor, same reasoning
   *  as `StoreThemeService.getPublic`. */
  async getPublic(storeId: string, resourceType: ResourceTemplateType = 'collection', templateKey = DEFAULT_TEMPLATE_KEY, themeId?: string | null): Promise<any> {
    const resolvedThemeId = themeId ?? (await this.resolveInstalledThemeId(storeId));
    const template = await this.collectionTemplateModel
      .findOne({ storeId, resourceType, templateKey, ...(resolvedThemeId ? { installedThemeId: resolvedThemeId } : {}), status: 'published' }, { draft: 0, versions: 0 })
      .lean();
    if (template) return { success: true, data: template };
    return { success: true, data: { sections: starterSections(resourceType, templateKey) } };
  }
}
