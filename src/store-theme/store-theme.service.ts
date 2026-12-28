/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import { randomBytes } from 'crypto';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipStrict } from '../common/store-ownership.util';
import { sanitizeChromeItems } from '../common/chrome-items.util';
import { assertLinkTarget, validateBlockSettings, HEADER_ALLOWED_BLOCK_TYPES, FOOTER_ALLOWED_BLOCK_TYPES } from '../common/store-content/section-settings.validator';
import { ContentVersioningService } from '../common/content-versioning/content-versioning.service';
import { StoreThemeDraft } from './schemas/store-theme.schema';
import { UpdateThemeDto } from './dto/update-theme.dto';
import { UpdateHeaderDto } from './dto/update-header.dto';
import { UpdateFooterDto } from './dto/update-footer.dto';
import { UpdateIdentityBannerDto } from './dto/update-identity-banner.dto';
import { InstallThemeDto } from './dto/install-theme.dto';
import { CreateColorSchemeDto } from './dto/color-scheme.dto';
import { BRAND_KIT_EXTRA_COLOR_KEYS, BRAND_KIT_EXTRA_STYLE_KEYS, UpdateBrandKitDto } from './dto/brand-kit.dto';
import { validateSections } from '../store-pages/store-pages.service';
import { MenusService } from '../menus/menus.service';
import { ThemeCatalogService } from '../theme-catalog/theme-catalog.service';
import { assertThemeSupportsSections, filterSectionsToTheme } from '../common/store-content/theme-section-capabilities';

const BRAND_KIT_HISTORY_LIMIT = 10;
const sortKeys = (o: Record<string, any>) => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)));
const MAX_HEADER_LINKS = 10;
const MAX_FOOTER_BLOCKS = 20;

// The one theme package every new store starts with: a real theme in the frontend registry
// (`storefront-themes/registry.ts`). Backend only ever needs the id, never the definition's content.
const DEFAULT_THEME_DEFINITION_ID = 'theme-03-fashion';

function validateBlocks(blocks: { type: string; settings: Record<string, any> }[], allowed: string[], max: number) {
  if (blocks.length > max) throw new BadRequestException(`Cannot have more than ${max} items`);
  for (const block of blocks) {
    if (!allowed.includes(block.type)) throw new BadRequestException(`Block type "${block.type}" is not allowed here`);
    validateBlockSettings(block.type, block.settings ?? {});
  }
}

/** Section types allowed in the header/footer groups (content strips only: nothing that needs a product, cart or page context). */
const CHROME_SECTION_TYPES = new Set(['chrome_bar', 'newsletter', 'trust_badges', 'image_banner', 'rich_text', 'testimonials', 'marquee', 'logo_list', 'multicolumn', 'custom_html', 'divider', 'image_with_text', 'multirow', 'gallery_grid', 'faq']);
const MAX_CHROME_SECTIONS = 6;
export function assertChromeSections(sections: { type: any; settings: Record<string, any>; blocks: { type: string; settings: Record<string, any> }[] }[]) {
  const bars = sections.filter(sec => sec.type === 'chrome_bar').length;
  if (bars > 1) throw new BadRequestException('The header and footer can each have only one bar marker');
  if (sections.length - bars > MAX_CHROME_SECTIONS) throw new BadRequestException(`Header and footer can each have at most ${MAX_CHROME_SECTIONS} sections`);
  const bad = sections.find(sec => !CHROME_SECTION_TYPES.has(sec.type));
  if (bad) throw new BadRequestException(`Section "${bad.type}" cannot be used in the header or footer`);
  validateSections(sections, 0, true);
}

@Injectable()
export class StoreThemeService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly contentVersioningService: ContentVersioningService,
    private readonly menusService: MenusService,
    private readonly themeCatalogService: ThemeCatalogService,
  ) {}

  /** If `header.menuId` is set, replaces `header.blocks` with that Menu's
   *  items — resolved into the identical `{type:'nav_link', settings}`
   *  shape a real nav_link block already has, so every existing consumer
   *  (both themes' Navbar components, the seller-facing preview) needed
   *  zero changes to render an attached menu. A dangling/deleted menuId
   *  falls back to the header's own `blocks` untouched, never a crash or an
   *  empty nav — the header is simply as if no menu were attached. */
  private async resolveHeaderMenu(storeId: string, header: any) {
    if (!header?.menuId) return header;
    const menu = await this.menusService.getRaw(storeId, header.menuId);
    if (!menu) return header;
    return {
      ...header,
      blocks: menu.items.map(item => ({
        _id: item.id,
        type: 'nav_link',
        settings: item,
        enabled: true,
      })),
    };
  }

  /** Footer's own version of `resolveHeaderMenu` — see `StorefrontFooter.menuId`'s
   *  schema doc comment for why this can't just swap out `blocks` wholesale
   *  the way the header does. The resolved menu becomes ONE synthetic
   *  `footer_column` block (heading = the menu's own name) that REPLACES only
   *  the footer's existing `footer_column` block(s); any `social_link`/
   *  `copyright_text` blocks pass through untouched. */
  private async resolveFooterMenu(storeId: string, footer: any) {
    if (!footer?.menuId) return footer;
    const menu = await this.menusService.getRaw(storeId, footer.menuId);
    if (!menu) return footer;
    // A footer column is one flat list: an item with no link of its own is replaced by its sub-items
    // (otherwise it would show as dead text), and nested levels are dropped.
    const flatten = (items: any[]): any[] => (items ?? []).flatMap((it: any) => {
      if (it?.linkType === 'none') return flatten(it.children ?? []);
      const { children: _children, ...rest } = it ?? {};
      return [rest];
    });
    const menuColumn = {
      _id: `menu-${menu._id}`,
      type: 'footer_column',
      settings: { heading: menu.name, links: flatten(menu.items) },
      enabled: true,
    };
    const blocks: any[] = footer.blocks ?? [];
    const firstColumn = blocks.findIndex((b: any) => b.type === 'footer_column');
    // The menu takes the place of the retailer's first link column (or sits after the brand block).
    const at = firstColumn >= 0 ? firstColumn : blocks.findIndex((b: any) => b.type === 'footer_brand') + 1;
    const out = blocks.filter((b: any, i: number) => b.type !== 'footer_column' || i === firstColumn);
    if (firstColumn >= 0) out[out.findIndex((b: any) => b.type === 'footer_column')] = menuColumn;
    else out.splice(at, 0, menuColumn);
    return { ...footer, blocks: out };
  }

  private get storeThemeModel() {
    return this.databaseService.repositories.storeThemeModel;
  }
  private get storeModel() {
    return this.databaseService.repositories.storeModel;
  }

  // ── Brand Kit — store-level brand colors that outlive any one theme ─────

  /** The theme color fields a Brand Kit controls. Optional roles (bg/text/sale) are only included when the seller set them; otherwise the theme keeps its own. */
  private brandKitPatch(kit: { primaryColor: string; accentColor: string; bgColor?: string | null; textColor?: string | null; saleColor?: string | null } & Record<string, any>) {
    const patch: Record<string, string> = { primaryColor: kit.primaryColor, accentColor: kit.accentColor };
    if (kit.bgColor) patch.bgColor = kit.bgColor;
    if (kit.textColor) patch.textColor = kit.textColor;
    if (kit.saleColor) patch.saleColor = kit.saleColor;
    // fonts, shape, buttons and the optional colour roles: only the ones the seller set; a missing one leaves the theme's own value
    for (const key of [...BRAND_KIT_EXTRA_COLOR_KEYS, ...BRAND_KIT_EXTRA_STYLE_KEYS]) {
      const v = kit[key];
      if (typeof v === 'string' && v) patch[key] = v;
    }
    return patch;
  }

  /** Returns the store's LOCKED brand kit patch, or null when there is none / it is unlocked. */
  private async lockedBrandPatch(storeId: string) {
    const store = await this.storeModel.findById(storeId).select('brandKit').lean();
    const kit = (store as any)?.brandKit;
    return kit?.locked ? this.brandKitPatch(kit) : null;
  }

  /** Overlays a locked Brand Kit onto a theme's color object (used when a theme is installed or applied). */
  private async overlayBrandKit<T extends Record<string, any>>(storeId: string, theme: T, themeDefinitionId?: string): Promise<T> {
    const patch = await this.lockedBrandPatch(storeId);
    if (!patch) return theme;
    const out: Record<string, any> = { ...theme, ...patch };
    if (this.kitRadiusShape(themeDefinitionId, patch)) out.themeSettings = { ...((theme as any).themeSettings ?? {}), techShape: 'brand' };
    return out as T;
  }

  /** Tech has its own "Shape" control for corners; a kit that sets any corner radius switches it to "Brand Kit" so the kit wins there. */
  private kitRadiusShape(themeDefinitionId: string | undefined, patch: Record<string, any>) {
    return themeDefinitionId === 'theme-04-tech'
      && ['buttonRadius', 'imageRadius', 'sectionRadius', 'inputRadius', 'productCardRadius'].some(k => !!patch[k]);
  }

  async getBrandKit(storeId: string, sellerId: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const store = await this.storeModel.findById(storeId).select('brandKit').lean();
    return { success: true, data: (store as any)?.brandKit ?? null };
  }

  /** Earlier kits, newest first (what the seller can go back to). */
  async getBrandKitHistory(storeId: string, sellerId: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const store: any = await this.storeModel.findById(storeId).select('+brandKitHistory').lean();
    const items = ((store?.brandKitHistory ?? []) as { savedAt: Date; kit: Record<string, any> }[]).slice().reverse().map(h => ({ savedAt: new Date(h.savedAt).toISOString(), kit: h.kit }));
    return { success: true, data: items };
  }

  /** Puts an earlier kit back through the normal save, so it lands in the draft and the kit being replaced is kept too (restoring can itself be undone). */
  async restoreBrandKit(storeId: string, sellerId: string, savedAt: string, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const store: any = await this.storeModel.findById(storeId).select('+brandKitHistory').lean();
    const entry = ((store?.brandKitHistory ?? []) as { savedAt: Date; kit: Record<string, any> }[]).find(h => new Date(h.savedAt).toISOString() === savedAt);
    if (!entry) throw new NotFoundException('That earlier version is no longer available.');
    return this.saveBrandKit(storeId, sellerId, entry.kit as unknown as UpdateBrandKitDto, installedThemeId);
  }

  /** Flips only the lock flag of an already-saved kit — never touches any theme colours, so toggling "keep my colours" can't clobber the seller's draft. */
  async setBrandKitLocked(storeId: string, sellerId: string, locked: boolean) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const res = await this.storeModel.updateOne({ _id: storeId, brandKit: { $ne: null } }, { $set: { 'brandKit.locked': locked } });
    if (!res.matchedCount) throw new BadRequestException('Apply your brand colours first, then you can lock them.');
    return { success: true, message: locked ? 'Brand colours will stay when you change theme.' : 'Brand colours will follow the theme.', data: { locked } };
  }

  /** Saves the kit on the Store and writes its colors into the ACTIVE theme's DRAFT, so the seller sees it in the preview and publishes it like any other edit — never straight to the live storefront. */
  async saveBrandKit(storeId: string, sellerId: string, dto: UpdateBrandKitDto, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const kit = {
      primaryColor: dto.primaryColor,
      accentColor: dto.accentColor,
      bgColor: dto.bgColor ?? null,
      textColor: dto.textColor ?? null,
      saleColor: dto.saleColor ?? null,
      locked: dto.locked,
    } as Record<string, any>;
    // a caller that does not send a field (the older colours-only card) keeps what is already stored; sending null clears it
    const prev = ((await this.storeModel.findById(storeId).select('brandKit').lean()) as any)?.brandKit ?? {};
    for (const key of [...BRAND_KIT_EXTRA_COLOR_KEYS, ...BRAND_KIT_EXTRA_STYLE_KEYS, 'presetId'] as const) {
      const v = (dto as Record<string, any>)[key];
      if (v !== undefined) kit[key] = v ?? null;
      else if (prev[key] !== undefined) kit[key] = prev[key];
    }
    // keep the kit being replaced, so the seller can go back to it (only when something really changed)
    const changed = !!prev.primaryColor && JSON.stringify(sortKeys(prev)) !== JSON.stringify(sortKeys(kit));
    await this.storeModel.updateOne({ _id: storeId }, {
      $set: { brandKit: kit },
      ...(changed ? { $push: { brandKitHistory: { $each: [{ savedAt: new Date(), kit: prev }], $slice: -BRAND_KIT_HISTORY_LIMIT } } } : {}),
    });
    const instance = await this.resolveInstance(storeId, installedThemeId);
    const set: Record<string, string> = {};
    const kitPatch = this.brandKitPatch(kit as any);
    for (const [k, v] of Object.entries(kitPatch)) set[`draft.theme.${k}`] = v;
    if (this.kitRadiusShape((instance as any).themeDefinitionId, kitPatch)) set['draft.theme.themeSettings.techShape'] = 'brand';
    const updated = await this.storeThemeModel.findOneAndUpdate({ _id: instance._id }, { $set: set }, { new: true });
    return { success: true, message: 'Brand colors saved to your draft — publish to make them live.', data: { brandKit: kit, theme: updated } };
  }
  private get storePageModel() {
    return this.databaseService.repositories.storePageModel;
  }
  private get collectionTemplateModel() {
    return this.databaseService.repositories.collectionTemplateModel;
  }

  // ── Theme Definition ⟷ Installed Theme Instance ─────────────────────────
  // A `themeDefinitionId` names a code-shipped theme package (frontend
  // `builder/themes/<id>/` — never stored here, theme source is code, not
  // merchant data). Every method below operates on one INSTALLED ROW for a
  // store. Callers that don't care which installed theme (the entire
  // pre-existing surface — Store Builder's Theme/Header/Footer tabs, Live
  // Preview, the public storefront) simply omit `installedThemeId` and
  // always get the store's one ACTIVE row, so none of that existing surface
  // needed to change to keep working.

  /** Idempotent — called once from `StoreService.createStore()` right after a store is created, and safe to call again (upsert) for the one-off backfill of pre-existing stores. Ensures the store has an ACTIVE installed theme (the default package, if none exists yet). Never called from an unauthenticated read path (see plan: eager creation avoids a public-GET-does-a-write race). */
  async ensureDefaultTheme(storeId: string) {
    await this.storeThemeModel.findOneAndUpdate(
      { storeId, status: 'active' },
      {
        $setOnInsert: {
          storeId, status: 'active', themeDefinitionId: DEFAULT_THEME_DEFINITION_ID,
          // Real bug found via fresh sign-off QA on a brand-new store: this
          // upsert only ever set the ROOT `themeDefinitionId` — `draft`'s
          // own `themeDefinitionId`/`baseThemeId` were left to the schema's
          // `null` default (Mongoose still persists the `draft` subdocument
          // itself at insert, so `backfillDraft`'s `$exists` guard below
          // correctly saw "a draft already exists" and never touched it).
          // The mismatch stayed invisible until the seller's first Publish,
          // which copies `draft.themeDefinitionId` over the correct root
          // value — silently corrupting a brand-new store's very first
          // installed row to an unrecognized theme id (breaks Draft/Share
          // Preview, matches `installTheme`'s own already-correct seeding).
          'draft.themeDefinitionId': DEFAULT_THEME_DEFINITION_ID,
          'draft.baseThemeId': DEFAULT_THEME_DEFINITION_ID,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    // Backfill `themeDefinitionId` for any active row written before this
    // field existed (a real app-level check is safe here, unlike `draft`
    // below, since `null` can never be a legitimately-chosen value).
    await this.storeThemeModel.updateMany(
      { storeId, status: 'active', themeDefinitionId: null },
      { $set: { themeDefinitionId: DEFAULT_THEME_DEFINITION_ID, 'draft.themeDefinitionId': DEFAULT_THEME_DEFINITION_ID } },
    );
    // Backfill `draft` = a copy of the live root fields, for any store that
    // predates the draft/publish split — see ContentVersioningService for
    // why the raw `$exists` filter is required. No-ops harmlessly (0
    // matched) for every store that already has a real `draft`, including a
    // brand-new store — `setDefaultsOnInsert` already populated `draft` at
    // insert time above.
    await this.contentVersioningService.backfillDraft(this.storeThemeModel, { storeId, status: 'active' }, 'draft', {
      theme: '$theme',
      header: '$header',
      footer: '$footer',
      identityBanner: '$identityBanner',
      baseThemeId: '$baseThemeId',
      themeDefinitionId: '$themeDefinitionId',
    });
    return this.storeThemeModel.findOne({ storeId, status: 'active' });
  }

  /** Resolves the row a call should operate on: a specific installed theme if `installedThemeId` is given (verified to belong to the store), otherwise the store's active row (auto-creating the default if this is the store's very first touch). */
  private async resolveInstance(storeId: string, installedThemeId?: string) {
    const doc = installedThemeId
      ? await this.storeThemeModel.findOne({ _id: installedThemeId, storeId })
      : await this.ensureDefaultTheme(storeId);
    if (!doc) throw new NotFoundException('Installed theme not found');
    return doc;
  }

  async listInstalled(storeId: string, sellerId: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    await this.ensureDefaultTheme(storeId);
    const rows = await this.storeThemeModel.find({ storeId }).sort({ status: -1, installedAt: -1 }).lean();
    return { success: true, data: rows };
  }

  /** Theme Library "Install" — creates a new installed row for a theme package, seeded from the definition's own default bundle (sent by the frontend, which is the single source of truth for what a definition's defaults are). Installing does NOT activate it — a merchant reviews/customizes via Customize first, then explicitly Activates. Re-installing an already-installed definition just returns the existing row (idempotent), matching Shopify's own "already installed" behavior. */
  async installTheme(storeId: string, sellerId: string, dto: InstallThemeDto) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    await this.ensureDefaultTheme(storeId);

    const existing = await this.storeThemeModel.findOne({ storeId, themeDefinitionId: dto.themeDefinitionId });
    if (existing) return { success: true, message: 'Theme already installed', data: existing };

    const seed = {
      theme: await this.overlayBrandKit(storeId, (dto.theme ?? {}) as Record<string, any>, dto.themeDefinitionId),
      header: dto.header ?? {},
      footer: dto.footer ?? {},
      identityBanner: dto.identityBanner ?? {},
    };
    const created = await this.storeThemeModel.create({
      storeId,
      themeDefinitionId: dto.themeDefinitionId,
      status: 'installed',
      baseThemeId: dto.themeDefinitionId,
      ...seed,
      draft: { ...seed, baseThemeId: dto.themeDefinitionId, themeDefinitionId: dto.themeDefinitionId },
    });
    return { success: true, message: 'Theme installed', data: created };
  }

  /** Theme Library "Duplicate" — a second, independently-configurable
   *  installed row for the SAME theme package, seeded from `source`'s
   *  current live+draft content so the copy starts out identical (real
   *  Shopify convention — you edit a duplicate, not the original, while
   *  experimenting). Always lands as `status: 'installed'`, never active —
   *  duplicating never changes what's currently live. `versions`/
   *  `lastPublishedAt` are deliberately NOT copied: this is a new row with
   *  its own fresh history, not a fork of the source's publish history. */
  async duplicateTheme(storeId: string, sellerId: string, installedThemeId: string, name?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const source = await this.storeThemeModel.findOne({ _id: installedThemeId, storeId }).lean();
    if (!source) throw new NotFoundException('Installed theme not found');
    if (!source.themeDefinitionId) throw new BadRequestException('The installed theme has no registered section capabilities');
    const duplicate = await this.storeThemeModel.create({
      storeId,
      themeDefinitionId: source.themeDefinitionId,
      status: 'installed',
      name: name?.trim() || `Copy of ${source.name || 'this theme'}`,
      baseThemeId: source.baseThemeId,
      theme: source.theme,
      header: source.header,
      footer: source.footer,
      identityBanner: source.identityBanner,
      draft: source.draft,
    });
    const duplicateId = String(duplicate._id);
    try {
      // Shopify duplicates a theme's page templates along with its settings.
      // Clone this installed instance's layouts so editing the copy starts
      // from the exact same storefront design, without sharing later edits.
      const pages = await this.storePageModel.find({ storeId }).lean();
      for (const page of pages) {
        let sourceTemplate = page.themeTemplates?.find((entry: any) => String(entry.installedThemeId) === String(source._id));
        if (!sourceTemplate) {
          const live = filterSectionsToTheme(page.sections ?? [], source.themeDefinitionId);
          const draft = filterSectionsToTheme(page.draft?.sections ?? page.sections ?? [], source.themeDefinitionId);
          sourceTemplate = {
            installedThemeId: String(source._id), sections: live, draftSections: draft,
            lastPublishedAt: page.lastPublishedAt ?? null, versions: page.versions ?? [],
          } as any;
          await this.storePageModel.updateOne(
            { _id: page._id, storeId, 'themeTemplates.installedThemeId': { $ne: String(source._id) } },
            { $push: { themeTemplates: sourceTemplate } },
          );
        }
        await this.storePageModel.updateOne(
          { _id: page._id, storeId, 'themeTemplates.installedThemeId': { $ne: duplicateId } },
          { $push: { themeTemplates: {
            ...sourceTemplate,
            installedThemeId: duplicateId,
            versions: [],
          } } },
        );
      }

      const sourceTemplates = await this.collectionTemplateModel.find({ storeId, installedThemeId: String(source._id) }).lean();
      if (sourceTemplates.length) {
        await this.collectionTemplateModel.insertMany(sourceTemplates.map((template: any) => ({
          storeId,
          installedThemeId: duplicateId,
          resourceType: template.resourceType,
          templateKey: template.templateKey,
          name: template.name,
          isDefault: template.isDefault,
          sections: template.sections,
          draft: template.draft,
          lastPublishedAt: template.lastPublishedAt,
          status: template.status,
          versions: [],
        })));
      }
      // An installed theme's source package belongs to that installed row.
      // Duplicate the recent immutable source history alongside the JSON
      // templates so both the seller's configuration and code snapshot fork.
      const sourcePackages = await this.databaseService.repositories.themePackageModel
        .find({ storeId, installedThemeId: String(source._id) }).sort({ version: 1 }).lean();
      if (sourcePackages.length) {
        await this.databaseService.repositories.themePackageModel.insertMany(sourcePackages.map((pkg: any) => ({
          storeId,
          installedThemeId: duplicateId,
          version: pkg.version,
          createdBy: sellerId,
          changeType: 'upload',
          restoredFromVersion: null,
          files: pkg.files,
        })));
      }
    } catch (error) {
      await Promise.all([
        this.storePageModel.updateMany({ storeId }, { $pull: { themeTemplates: { installedThemeId: duplicateId } } }),
        this.collectionTemplateModel.deleteMany({ storeId, installedThemeId: duplicateId }),
        this.databaseService.repositories.themePackageModel.deleteMany({ storeId, installedThemeId: duplicateId }),
        this.storeThemeModel.deleteOne({ _id: duplicateId, storeId }),
      ]);
      throw error;
    }
    return { success: true, message: 'Theme duplicated', data: duplicate };
  }

  async renameTheme(storeId: string, sellerId: string, installedThemeId: string, name: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const updated = await this.storeThemeModel.findOneAndUpdate(
      { _id: installedThemeId, storeId },
      { $set: { name: name.trim() || null } },
      { new: true },
    );
    if (!updated) throw new NotFoundException('Installed theme not found');
    return { success: true, message: 'Theme renamed', data: updated };
  }

  /** Theme Library "Activate" — makes exactly one installed row the store's live theme. Not atomic across the two updates (this codebase doesn't use Mongo transactions elsewhere either — see `store.service.ts`), an acceptable risk for a low-frequency, single-actor-per-store admin action. */
  async activateTheme(storeId: string, sellerId: string, installedThemeId: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const target = await this.storeThemeModel.findOne({ _id: installedThemeId, storeId });
    if (!target) throw new NotFoundException('Installed theme not found');
    await this.storeThemeModel.updateMany({ storeId, _id: { $ne: installedThemeId } }, { $set: { status: 'installed' } });
    target.status = 'active';
    await target.save();
    // A locked Brand Kit follows the seller to the newly active theme (live + draft).
    const brand = await this.lockedBrandPatch(storeId);
    if (brand) {
      const set: Record<string, string> = {};
      for (const [k, v] of Object.entries(brand)) { set[`theme.${k}`] = v; set[`draft.theme.${k}`] = v; }
      const refreshed = await this.storeThemeModel.findOneAndUpdate({ _id: target._id }, { $set: set }, { new: true });
      if (refreshed) return { success: true, message: 'Theme activated', data: refreshed };
    }
    return { success: true, message: 'Theme activated', data: target };
  }

  /** Cannot uninstall the active theme — a store must always have exactly one live theme; deactivate by activating another one first. */
  async uninstallTheme(storeId: string, sellerId: string, installedThemeId: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const target = await this.storeThemeModel.findOne({ _id: installedThemeId, storeId });
    if (!target) throw new NotFoundException('Installed theme not found');
    if (target.status === 'active') throw new ForbiddenException('Cannot remove the active theme — activate a different theme first');
    await target.deleteOne();
    await this.databaseService.repositories.themePackageModel.deleteMany({ storeId, installedThemeId: String(target._id) });
    return { success: true, message: 'Theme removed' };
  }

  /** Theme Marketplace "Use Theme" — copies a catalog `ThemeDefinition`'s colors/header/footer/identityBanner into this store's active installed row's DRAFT (never live), and stages its home-page composition in `draft.pendingHomeSections` for `publishTheme` to commit into the home `StorePage` on the seller's next explicit publish. Never mutates the catalog document beyond its own apply counter. */
  async applyThemeDefinition(storeId: string, sellerId: string, themeDefinitionId: string, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const instance = await this.resolveInstance(storeId, installedThemeId);
    const themeDef = await this.themeCatalogService.getPublishedForApply(themeDefinitionId);
    assertThemeSupportsSections(themeDef.homePageSections ?? [], instance.themeDefinitionId);

    // A theme definition's header/footer often only sets style/alignment and
    // ships with NO nav-link/footer blocks of its own — falling back to the
    // seller's own existing draft blocks in that case, so applying a theme
    // never silently wipes real navigation content the seller already built.
    const existingHeader = (instance.draft as any)?.header ?? {};
    const existingFooter = (instance.draft as any)?.footer ?? {};
    const header = {
      ...themeDef.header,
      blocks: themeDef.header?.blocks?.length ? themeDef.header.blocks : (existingHeader.blocks ?? []),
    };
    const footer = {
      ...themeDef.footer,
      blocks: themeDef.footer?.blocks?.length ? themeDef.footer.blocks : (existingFooter.blocks ?? []),
    };

    const updated = await this.storeThemeModel.findOneAndUpdate(
      { _id: instance._id },
      { $set: {
        'draft.theme': await this.overlayBrandKit(storeId, ((themeDef.theme as any)?.toObject?.() ?? themeDef.theme ?? {}) as Record<string, any>, (instance as any).themeDefinitionId),
        'draft.header': header,
        'draft.footer': footer,
        'draft.identityBanner': themeDef.identityBanner,
        'draft.baseThemeId': themeDefinitionId,
        // NOT 'draft.themeDefinitionId' — that field is a code-registry key
        // (`NEW_THEME_REGISTRY`'s theme ids, see
        // registry.ts), and `themeDefinitionId` here is a `ThemeDefinition`
        // catalog Mongo _id — a completely different ID namespace. Writing
        // the catalog id into that field (as this line used to) would get
        // copied to the document root on the next publishTheme() call,
        // silently corrupting which theme's REACT CODE the storefront
        // renders — confirmed live: applying a catalog theme then publishing
        // flipped a store's root `themeDefinitionId` to a raw
        // Mongo ObjectId, which `NEW_THEME_REGISTRY` doesn't recognize, so
        // every consumer (ThemedRoute, ThemeLivePreview, getThemeManifest)
        // silently fell back to DEFAULT_THEME_ID. `appliedCatalogThemeId` is
        // its own field precisely so this can never collide with the
        // code-registry key again.
        'draft.appliedCatalogThemeId': themeDefinitionId,
        'draft.pendingHomeSections': themeDef.homePageSections ?? [],
      } },
      { new: true },
    );

    await this.themeCatalogService.incrementApplyCount(themeDefinitionId);
    return { success: true, message: 'Theme applied to your draft — review and publish to make it live.', data: updated };
  }

  // ── Existing surface — all operate on the resolved instance (active row
  // unless `installedThemeId` is given), unchanged behavior for every caller
  // that predates multi-install. ─────────────────────────────────────────

  async getForSeller(storeId: string, sellerId: string, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const theme = await this.resolveInstance(storeId, installedThemeId);
    return { success: true, data: theme };
  }

  /** Seller-only working copy, shaped like the public payload (theme/header/footer/identityBanner/baseThemeId) — what Store Builder's Theme/Header/Footer tabs edit, and what Live Preview (Phase 9) renders against real data. */
  async getDraft(storeId: string, sellerId: string, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const doc = await this.resolveInstance(storeId, installedThemeId);
    const draft = doc!.draft as StoreThemeDraft;
    return {
      success: true,
      data: {
        theme: draft.theme,
        header: draft.header,
        footer: draft.footer,
        identityBanner: draft.identityBanner,
        baseThemeId: draft.baseThemeId,
        themeDefinitionId: draft.themeDefinitionId ?? (doc as any).themeDefinitionId,
        lastPublishedAt: doc!.lastPublishedAt,
      },
    };
  }

  // ── Preview link — a real, shareable "see this before it's live" URL.
  // See the `PreviewToken` schema's own comment for the full scope
  // boundary (theme tokens only, demo content underneath — not the
  // seller's real product catalog). ──────────────────────────────────────

  private static readonly PREVIEW_TOKEN_TTL_MS = 2 * 24 * 60 * 60 * 1000; // 2 days — matches Shopify's own unauthenticated "visitor preview" link lifetime.

  /** Mints a fresh token, replacing any previous one for this row — a
   *  seller re-sharing always gets one live link, not an ever-growing set
   *  of forgotten ones to manage. */
  async createPreviewLink(storeId: string, sellerId: string, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const instance = await this.resolveInstance(storeId, installedThemeId);
    const token = randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + StoreThemeService.PREVIEW_TOKEN_TTL_MS);
    const updated = await this.storeThemeModel.findOneAndUpdate(
      { _id: instance._id },
      { $set: { previewToken: { token, expiresAt } } },
      { new: true },
    );
    return { success: true, message: 'Preview link created', data: { token, expiresAt, themeDefinitionId: updated?.themeDefinitionId ?? null } };
  }

  async revokePreviewLink(storeId: string, sellerId: string, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const instance = await this.resolveInstance(storeId, installedThemeId);
    await this.storeThemeModel.findOneAndUpdate({ _id: instance._id }, { $set: { previewToken: null } });
    return { success: true, message: 'Preview link revoked' };
  }

  /** Unauthenticated — the whole point of a preview link. Validates the
   *  token belongs to `storeId` and hasn't expired, then returns this row's
   *  DRAFT theme tokens plus the attached header menu's links — never the
   *  full document (no `versions`, no other rows' data, no way to enumerate
   *  anything about the store beyond what this one token was minted for). */
  async getPreviewByToken(storeId: string, token: string) {
    // Treat the bearer token as valid only while its expiry is strictly in
    // the future. Putting expiry in the query also closes the gap between a
    // successful lookup and a separate JS-side clock check.
    const doc = await this.storeThemeModel.findOne({
      storeId,
      'previewToken.token': token,
      'previewToken.expiresAt': { $gt: new Date() },
    }).lean();
    if (!doc || !doc.previewToken) {
      throw new NotFoundException('Preview link not found or has expired');
    }
    const draft = doc.draft as StoreThemeDraft;
    const header = await this.resolveHeaderMenu(storeId, draft.header) as any;
    const footer = await this.resolveFooterMenu(storeId, draft.footer) as any;
    const [store, home] = await Promise.all([
      this.storeModel.findById(storeId, { slug: 1 }).lean(),
      this.storePageModel.findOne({ storeId, type: 'home' }, { themeTemplates: 1, sections: 1, draft: 1 }).lean(),
    ]);
    const themeTemplate = home?.themeTemplates?.find((entry: any) => String(entry.installedThemeId) === String(doc._id));
    return {
      success: true,
      data: {
        theme: draft.theme,
        header,
        footer,
        identityBanner: draft.identityBanner,
        themeDefinitionId: draft.themeDefinitionId ?? doc.themeDefinitionId,
        storeSlug: store?.slug ?? null,
        // Theme layouts are isolated per installed instance. Falling back to
        // the store-wide legacy sections here could show another theme's draft.
        homeSections: themeTemplate?.draftSections ?? [],
      },
    };
  }

  /** Unauthenticated — must never leak `draft` (unpublished edits) or
   *  `versions` (full publish history) to a public visitor. Projected to
   *  exactly the live/root fields the storefront actually reads. Resolves
   *  an attached Menu (Header's `menuId`, and now Footer's) into real
   *  blocks here (not in `getForSeller`/`getDraft`) deliberately — those two
   *  feed the seller's own Header/Footer editors, which must keep showing
   *  the RAW fallback `blocks` they actually edit/save, not a
   *  menu-substituted copy a save would otherwise silently overwrite them
   *  with. The disclosed cost: the editor's own live preview doesn't yet
   *  reflect an attached menu's real items, only the true published
   *  storefront does — a follow-up, not a correctness risk. */
  async getPublic(storeId: string, themeId?: string | null): Promise<{ success: boolean; data: any }> {
    const theme = await this.storeThemeModel
      .findOne(themeId ? { storeId, _id: themeId } : { storeId, status: 'active' }, { draft: 0, versions: 0, previewToken: 0 })
      .lean();
    // The two menu lookups do not depend on each other: one round trip instead of two.
    if (theme?.header || theme?.footer) {
      const [header, footer] = await Promise.all([
        theme.header ? this.resolveHeaderMenu(storeId, theme.header) : undefined,
        theme.footer ? this.resolveFooterMenu(storeId, theme.footer) : undefined,
      ]);
      if (theme.header) theme.header = header as any;
      if (theme.footer) theme.footer = footer as any;
    }
    return { success: true, data: theme };
  }

  /** Publish expressions: a field the draft never stored (e.g. a draft seeded with only ids, then a header patch) keeps its live value instead of being wiped. */
  private static readonly DRAFT_OR_LIVE = Object.fromEntries(
    (['theme', 'header', 'footer', 'identityBanner', 'baseThemeId', 'themeDefinitionId'] as const)
      .map(key => [key, { $ifNull: [`$draft.${key}`, `$${key}`] }]),
  );

  /** Copies draft → live fields and records the rollback snapshot in one atomic document update. */
  async publishTheme(storeId: string, sellerId: string, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const instance = await this.resolveInstance(storeId, installedThemeId);
    const filter = { _id: instance._id };
    const pendingHomeSections = (instance.draft as any)?.pendingHomeSections;
    const publishAndCommit = async (session?: any) => {
      const updated = await this.contentVersioningService.publishDraftWithVersion(
        this.storeThemeModel,
        filter,
        StoreThemeService.DRAFT_OR_LIVE,
        { lastPublishedAt: '$$NOW' },
        { ...StoreThemeService.DRAFT_OR_LIVE, publishedAt: '$$NOW' },
        20,
        session,
      );
      if (!updated) throw new NotFoundException('Theme could not be published because it no longer exists. Reload the theme library and try again.');
      const publishedAt = (updated as any).lastPublishedAt ?? new Date();

      if (pendingHomeSections !== null && pendingHomeSections !== undefined) {
        const installedThemeId = String(instance._id);
        const home = await this.storePageModel.findOne(
          { storeId, type: 'home' },
          null,
          session ? { session } : undefined,
        );
        if (!home) throw new Error('Home page not found');
        const existingTemplate = (home as any).themeTemplates?.find((entry: any) => String(entry.installedThemeId) === installedThemeId);
        const result = existingTemplate
          ? await this.storePageModel.updateOne(
              { _id: home._id, storeId, 'themeTemplates.installedThemeId': installedThemeId },
              {
                $set: {
                  'themeTemplates.$.sections': pendingHomeSections,
                  'themeTemplates.$.draftSections': pendingHomeSections,
                  'themeTemplates.$.lastPublishedAt': publishedAt,
                },
                $push: {
                  'themeTemplates.$.versions': {
                    $each: [{ sections: pendingHomeSections, publishedAt }],
                    $slice: -20,
                  },
                },
              },
              session ? { session } : undefined,
            )
          : await this.storePageModel.updateOne(
              { _id: home._id, storeId, 'themeTemplates.installedThemeId': { $ne: installedThemeId } },
              { $push: { themeTemplates: {
                installedThemeId,
                sections: pendingHomeSections,
                draftSections: pendingHomeSections,
                lastPublishedAt: (updated as any).lastPublishedAt,
                versions: [{ sections: pendingHomeSections, publishedAt: (updated as any).lastPublishedAt }],
              } } },
              session ? { session } : undefined,
            );
        if (result?.matchedCount === 0) throw new Error('Home page changed before the layout could be saved');
        await this.storeThemeModel.updateOne(
          { _id: instance._id },
          { $set: { 'draft.pendingHomeSections': null } },
          session ? { session } : undefined,
        );
      }
      return updated;
    };

    let updated: any;
    if (pendingHomeSections !== null && pendingHomeSections !== undefined) {
      // Theme chrome, theme history, home layout, and the pending marker span
      // two collections. Commit them together so failures leave the published
      // storefront and its rollback history exactly as they were.
      try {
        updated = await this.storeThemeModel.db.transaction((session: any) => publishAndCommit(session));
      } catch (error) {
        if (error instanceof NotFoundException) throw error;
        throw new ConflictException({
          code: 'THEME_PUBLISH_FAILED',
          message: 'Theme and homepage layout could not be published. No changes went live; reload and try again.',
        });
      }
    } else {
      updated = await publishAndCommit();
    }

    return { success: true, message: 'Theme published', data: updated };
  }

  async listVersions(storeId: string, sellerId: string, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const instance = await this.resolveInstance(storeId, installedThemeId);
    const versions = await this.contentVersioningService.listVersions(this.storeThemeModel, { _id: instance._id });
    return { success: true, data: versions };
  }

  /** Restores a past version into the DRAFT slot for review — mirrors this
   *  file's other draft-mutating flows (never writes straight to live). The
   *  seller still has to explicitly hit Publish afterward, same as any
   *  other draft edit — a restore is not a silent instant rollback. */
  async restoreVersion(storeId: string, sellerId: string, versionId: string, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const instance = await this.resolveInstance(storeId, installedThemeId);
    const filter = { _id: instance._id };
    const version = await this.contentVersioningService.findVersion(this.storeThemeModel, filter, versionId);
    if (!version) throw new BadRequestException('Version not found');

    const updated = await this.contentVersioningService.restoreVersionToDraft(this.storeThemeModel, filter, {
      'draft.theme': version.theme,
      'draft.header': version.header,
      'draft.footer': version.footer,
      'draft.identityBanner': version.identityBanner,
      'draft.baseThemeId': version.baseThemeId,
      'draft.themeDefinitionId': version.themeDefinitionId,
    });
    return { success: true, message: 'Version restored to draft — review and publish to make it live.', data: updated };
  }

  /** Safety-net "discard unsaved changes" — copies the live root fields back over draft, the mirror image of publishTheme's copy direction. */
  async revertDraftToPublished(storeId: string, sellerId: string, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const instance = await this.resolveInstance(storeId, installedThemeId);
    const updated = await this.contentVersioningService.revertDraft(this.storeThemeModel, { _id: instance._id }, {
      draft: {
        theme: '$theme',
        header: '$header',
        footer: '$footer',
        identityBanner: '$identityBanner',
        baseThemeId: '$baseThemeId',
        themeDefinitionId: '$themeDefinitionId',
        // A theme-apply staged into the draft (applyThemeDefinition) but
        // never published must be discarded too — otherwise "revert" would
        // silently leave the pending home-section swap sitting there, ready
        // to fire on some future, unrelated publish the seller never asked
        // for. Explicit `null`, not copied from live (the live root has no
        // `pendingHomeSections` field at all — it's draft-only).
        pendingHomeSections: null,
      },
    });
    return { success: true, message: 'Draft reverted to the published theme', data: updated };
  }

  async updateTheme(storeId: string, sellerId: string, dto: UpdateThemeDto, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const instance = await this.resolveInstance(storeId, installedThemeId);
    const set: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(dto)) {
      if (value === undefined) continue;
      // `baseThemeId` lives at the draft root (sibling of `theme`), not
      // nested under it — everything else on this DTO is a `theme.*`
      // color/design field. All writes now target `draft.*`, never the
      // live root fields directly — see publishTheme() for how a draft
      // actually goes live.
      set[key === 'baseThemeId' ? 'draft.baseThemeId' : `draft.theme.${key}`] = value;
    }
    const updated = await this.storeThemeModel.findOneAndUpdate({ _id: instance._id }, { $set: set }, { new: true });
    return { success: true, message: 'Theme updated', data: updated };
  }

  // ── Color Schemes — named, reusable saved palettes (see the class comment
  // on `ColorScheme` for the scope boundary: applying one overwrites the
  // theme's own live bgColor/textColor/primaryColor, it isn't a per-section
  // assignment). ──────────────────────────────────────────────────────────

  private static readonly MAX_COLOR_SCHEMES = 20;

  async createColorScheme(storeId: string, sellerId: string, dto: CreateColorSchemeDto, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const instance = await this.resolveInstance(storeId, installedThemeId);
    const existing = (instance.draft?.theme?.colorSchemes ?? []) as { id: string }[];
    if (existing.length >= StoreThemeService.MAX_COLOR_SCHEMES) {
      throw new BadRequestException(`Cannot save more than ${StoreThemeService.MAX_COLOR_SCHEMES} color schemes`);
    }
    const scheme = { id: new Types.ObjectId().toString(), name: dto.name, bgColor: dto.bgColor, textColor: dto.textColor, primaryColor: dto.primaryColor, mutedColor: dto.mutedColor ?? null, borderColor: dto.borderColor ?? null, saleColor: dto.saleColor ?? null, extra: dto.extra ?? null };
    const updated = await this.storeThemeModel.findOneAndUpdate(
      { _id: instance._id },
      { $push: { 'draft.theme.colorSchemes': scheme } },
      { new: true },
    );
    return { success: true, message: 'Color scheme saved', data: updated };
  }

  async deleteColorScheme(storeId: string, sellerId: string, schemeId: string, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const instance = await this.resolveInstance(storeId, installedThemeId);
    const updated = await this.storeThemeModel.findOneAndUpdate(
      { _id: instance._id },
      { $pull: { 'draft.theme.colorSchemes': { id: schemeId } } },
      { new: true },
    );
    return { success: true, message: 'Color scheme deleted', data: updated };
  }

  /** Copies a saved scheme's 3 colors onto the theme's own live draft
   *  fields — the exact same fields the Theme Settings color pickers write
   *  to directly, so this needs no new rendering logic anywhere: publishing
   *  afterward makes it live exactly like any other Theme Settings edit. */
  async applyColorScheme(storeId: string, sellerId: string, schemeId: string, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const instance = await this.resolveInstance(storeId, installedThemeId);
    const scheme = ((instance.draft?.theme?.colorSchemes ?? []) as { id: string; bgColor: string; textColor: string; primaryColor: string; mutedColor?: string | null; borderColor?: string | null; saleColor?: string | null }[])
      .find(s => s.id === schemeId);
    if (!scheme) throw new NotFoundException('Color scheme not found');
    const updated = await this.storeThemeModel.findOneAndUpdate(
      { _id: instance._id },
      { $set: {
        'draft.theme.bgColor': scheme.bgColor,
        'draft.theme.textColor': scheme.textColor,
        'draft.theme.primaryColor': scheme.primaryColor,
        'draft.theme.mutedColor': scheme.mutedColor ?? null,
        'draft.theme.borderColor': scheme.borderColor ?? null,
        'draft.theme.saleColor': scheme.saleColor ?? null,
      } },
      { new: true },
    );
    return { success: true, message: 'Color scheme applied to draft', data: updated };
  }

  async updateHeader(storeId: string, sellerId: string, dto: UpdateHeaderDto, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const instance = await this.resolveInstance(storeId, installedThemeId);
    if (dto.blocks) validateBlocks(dto.blocks, HEADER_ALLOWED_BLOCK_TYPES, MAX_HEADER_LINKS);
    if (dto.sections) assertChromeSections(dto.sections);
    assertLinkTarget(dto.logoLink, 'logoLink');

    const set: Record<string, unknown> = {};
    if (dto.logoLink !== undefined) set['draft.header.logoLink'] = dto.logoLink;
    if (dto.logoSource !== undefined) set['draft.header.logoSource'] = dto.logoSource;
    if (dto.customLogoUrl !== undefined) set['draft.header.customLogoUrl'] = dto.customLogoUrl;
    if (dto.transparentLogoUrl !== undefined) set['draft.header.transparentLogoUrl'] = dto.transparentLogoUrl?.trim() || null;
    if (dto.logoTone !== undefined) set['draft.header.logoTone'] = dto.logoTone;
    if (dto.transparentLogoTone !== undefined) set['draft.header.transparentLogoTone'] = dto.transparentLogoTone;
    if (dto.blocks !== undefined) set['draft.header.blocks'] = dto.blocks;
    if (dto.sections !== undefined) set['draft.header.sections'] = dto.sections;
    if (dto.navAlignment !== undefined) set['draft.header.navAlignment'] = dto.navAlignment;
    if (dto.headerStyle !== undefined) set['draft.header.headerStyle'] = dto.headerStyle;
    if (dto.menuId !== undefined) set['draft.header.menuId'] = dto.menuId;
    const headerKeys = ['logoPosition', 'menuPosition', 'logoWidth', 'mobileLogoWidth', 'sticky', 'showSearch', 'showAccount', 'showWishlist', 'showCart', 'iconSet', 'iconSize', 'iconStroke', 'iconTooltips', 'iconLabels', 'iconTipStyle', 'iconTipPosition', 'iconTipSearch', 'iconTipAccount', 'iconTipWishlist', 'iconTipCart', 'dropdownBg', 'dropdownRadius', 'dropdownShadow', 'dropdownHover', 'showShopMenu',
      'shopMenuLabel', 'includePagesInNav', 'showDefaultBlogLink', 'blogLinkLabel', 'bgColor', 'textColor', 'paddingY', 'showDivider', 'dividerColor', 'headerShadow', 'transparentOnAllPages', 'headerPadPx', 'headerPadPxMobile', 'headerBgMobile', 'stickyMode', 'transparentOnHome', 'transparentTextColor',
      'navFontSize', 'navUppercase', 'navHoverStyle', 'searchStyle', 'searchPosition', 'iconsPosition', 'iconsOrder', 'ctaPosition', 'sectionsPosition', 'ctaLabel', 'ctaLink', 'topBarEnabled', 'topBarText', 'topBarPhone',
      'topBarEmail', 'topBarBg', 'topBarTextColor', 'topBarSize', 'topBarFontSize', 'topBarPadY', 'topBarMobileLayout', 'topBarMobileText', 'topBarMobileFontSize', 'topBarMobilePadY', 'topBarMobileShowPhone', 'topBarMobileShowEmail', 'topBarMobileHide', 'menuOverflow', 'preset'] as const;
    if (dto.topBarItems !== undefined) set['draft.header.topBarItems'] = sanitizeChromeItems(dto.topBarItems, 'topBarItems');
    const trimmed = new Set(['shopMenuLabel', 'blogLinkLabel', 'ctaLabel', 'ctaLink', 'topBarText', 'topBarPhone', 'topBarEmail', 'preset']);
    for (const key of headerKeys) {
      if (dto[key] !== undefined) set[`draft.header.${key}`] = trimmed.has(key) ? (dto[key] as string | null)?.toString().trim() || null : dto[key];
    }

    const updated = await this.storeThemeModel.findOneAndUpdate({ _id: instance._id }, { $set: set }, { new: true });
    return { success: true, message: 'Header updated', data: updated };
  }

  async updateFooter(storeId: string, sellerId: string, dto: UpdateFooterDto, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const instance = await this.resolveInstance(storeId, installedThemeId);
    validateBlocks(dto.blocks, FOOTER_ALLOWED_BLOCK_TYPES, MAX_FOOTER_BLOCKS);
    if (dto.sections) assertChromeSections(dto.sections);
    assertLinkTarget(dto.logoLink, 'logoLink');

    const set: Record<string, unknown> = { 'draft.footer.blocks': dto.blocks };
    if (dto.logoLink !== undefined) set['draft.footer.logoLink'] = dto.logoLink;
    if (dto.footerStyle !== undefined) set['draft.footer.footerStyle'] = dto.footerStyle;
    if (dto.menuId !== undefined) set['draft.footer.menuId'] = dto.menuId;
    if (dto.sections !== undefined) set['draft.footer.sections'] = dto.sections;
    if (dto.logoSource === 'custom' && !(dto.logoUrl ?? '').trim()) {
      // A custom logo needs a real image; otherwise the footer would silently show nothing.
      throw new BadRequestException('Upload a footer logo or choose another logo option');
    }
    if (dto.wordmarkSource === 'custom' && !(dto.wordmarkUrl ?? '').trim()) {
      throw new BadRequestException('Upload the big footer logo or choose another option');
    }
    const footerKeys = ['sectionsPosition', 'logoSource', 'logoUrl', 'logoWidth', 'showNewsletter', 'newsletterHeading', 'newsletterText',
      'showDefaultColumns', 'shopColumnHeading', 'accountColumnHeading', 'blogLinkLabel', 'bgColor', 'textColor', 'blockLayout', 'paddingY', 'bgImageUrl', 'bgOverlay', 'align', 'headingUppercase', 'columnGap', 'rowGap', 'columnsJustify', 'columnsAlign', 'headingSize', 'headingSizeMobile', 'headingWeight', 'linkSize', 'linkGap', 'linkHover', 'socialStyle', 'socialColor', 'socialCustomColor', 'socialFilled', 'socialSize',
      'newsletterTop', 'mobileAccordion', 'showPolicyLinks', 'showCurrency', 'showBackToTop', 'showPoweredBy', 'poweredByText', 'poweredByUrl', 'footerShape', 'wordmarkSource', 'wordmarkUrl', 'wordmarkWidth', 'bottomLayout', 'preset'] as const;
    for (const key of footerKeys) {
      if (dto[key] === undefined) continue;
      const v = dto[key];
      set[`draft.footer.${key}`] = typeof v === 'string' && key !== 'logoSource' ? (v.trim() || null) : v;
    }

    const updated = await this.storeThemeModel.findOneAndUpdate({ _id: instance._id }, { $set: set }, { new: true });
    return { success: true, message: 'Footer updated', data: updated };
  }

  async updateIdentityBanner(storeId: string, sellerId: string, dto: UpdateIdentityBannerDto, installedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const instance = await this.resolveInstance(storeId, installedThemeId);
    const set: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(dto)) {
      if (value !== undefined) set[`draft.identityBanner.${key}`] = value;
    }
    const updated = await this.storeThemeModel.findOneAndUpdate({ _id: instance._id }, { $set: set }, { new: true });
    return { success: true, message: 'Store info updated', data: updated };
  }
}
