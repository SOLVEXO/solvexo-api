/* eslint-disable prettier/prettier */
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { MembersGateService, type Viewer } from '../memberships/members-gate.service';
import { translatedHandleClause } from '../common/translated-handle.util';
import { Types } from 'mongoose';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipStrict } from '../common/store-ownership.util';
import { validateSectionSettings, validateBlocksOfType, assertSectionCount, SECTION_ALLOWED_BLOCK_TYPES } from '../common/store-content/section-settings.validator';
import { sectionAcceptsAppBlocks } from '../common/store-content/app-block.util';
import { SectionType } from '../common/schemas/section.schema';
import { ContentVersioningService } from '../common/content-versioning/content-versioning.service';
import { StorefrontCachePurgeService } from '../storefront/storefront-cache-purge.service';
import { AppsService } from '../apps/apps.service';
import { MetafieldsService } from '../metafields/metafields.service';
import { CreatePageDto } from './dto/create-page.dto';
import { UpdatePageDto } from './dto/update-page.dto';
import { UpdateSectionsDto } from './dto/update-sections.dto';
import { assertThemeSupportsSections, filterSectionsToTheme } from '../common/store-content/theme-section-capabilities';
import { STORE_PAGE_POLICY_TYPES, type StorePagePolicyType } from './schemas/store-page.schema';
import { policyTemplate } from './policy-templates.util';

// Custom pages are served at the bare `/:slug/:pageSlug` (no `/pages/`
// prefix), so a page slug now shares its namespace directly with sibling
// storefront routes — 'blog' must be reserved to avoid shadowing
// `/:slug/blog`. 'home' stays reserved since the home page's own slug is
// always the fixed empty string, never seller-assignable. 'category'/
// 'collections' reserved alongside the new store-scoped category-browse
// (`/category/:slugOrId`) and collection-detail (`/collections/:slugOrId`)
// storefront routes (Store Builder plan, Phase 11) for the same reason.
// 'search' reserved for the navbar search box's results route.
const RESERVED_CUSTOM_PAGE_SLUGS = ['home', 'blog', 'category', 'collections', 'product', 'search', 'cart', 'checkout', 'login', 'register', 'verify-otp', 'forgot-password', 'new-password', 'account', 'wishlist', 'loyalty', 'messages', 'notifications', 'returns', 'gift-cards', 'subscriptions', 'blogs', 'store-credit', 'orders', 'order-status', 'addresses', 'reviews', 'offline-catalog', 'book', 'tickets', 'en', 'ur', 'ar', 'fa', 'he', 'fr', 'de', 'es', 'hi'];

export function validateSections(sections: { type: SectionType; settings: Record<string, any>; blocks: { type: string; settings: Record<string, any> }[] }[], previousCount = 0, allowChromeBar = false) {
  assertSectionCount(sections.length, previousCount);
  for (const section of sections) {
    if (section.type === 'chrome_bar' && !allowChromeBar) throw new BadRequestException('The header/footer bar marker can only be used in the header or footer');
    validateSectionSettings(section.type, section.settings ?? {});
    validateBlocksOfType(section.blocks ?? [], SECTION_ALLOWED_BLOCK_TYPES[section.type], sectionAcceptsAppBlocks(section.type));
  }
}

/** Public (anonymous) reads must never expose unpublished work: `draft` and `versions` hold unreleased edits and history. */
export function stripUnpublished<T extends Record<string, any>>(page: T): Omit<T, 'draft' | 'versions' | 'themeTemplates'> {
  const { draft: _draft, versions: _versions, themeTemplates: _themeTemplates, ...rest } = page as any;
  return rest;
}

export function starterHomeSections() {
  return [
    // Text-only welcome banner (no image needed): the seller swaps in a photo and their own words.
    { type: 'image_banner' as SectionType, settings: { heading: 'Welcome to our store', subheading: 'Discover our latest products, picked with care.', ctaText: 'Shop now', ctaLink: { linkType: 'search' }, heightPreset: 'medium', contentAlign: 'center', contentPosition: 'middle' }, blocks: [] },
    // Shopify rule: nothing on the storefront that the seller did not choose. This is ONE empty "Featured products" slot (hand-picked,
    // nothing picked yet): it stays hidden on the live store until the seller picks products. No auto "New arrivals" / "Best sellers"
    // lists, no trust row, no sign-up block: the seller adds those from "Add section" when they want them.
    { type: 'featured_products' as SectionType, settings: { heading: 'Featured products', source: 'manual', productIds: [], limit: 8, columns: 4 }, blocks: [] },
  ];
}

@Injectable()
export class StorePagesService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly contentVersioningService: ContentVersioningService,
    private readonly appsService: AppsService,
    private readonly metafieldsService: MetafieldsService,
    // Last + optional so positional-constructor specs keep working.
    @Optional() private readonly membersGate?: MembersGateService,
  ) {}

  private get storePageModel() {
    return this.databaseService.repositories.storePageModel;
  }
  private get storeModel() {
    return this.databaseService.repositories.storeModel;
  }
  private get storeThemeModel() {
    return this.databaseService.repositories.storeThemeModel;
  }

  private async resolveInstalledThemeId(storeId: string, installedThemeId?: string): Promise<string | undefined> {
    if (!this.storeThemeModel) return undefined;
    const query = installedThemeId
      ? { _id: installedThemeId, storeId }
      : { storeId, status: 'active' as const };
    const theme = await this.storeThemeModel.findOne(query).select('_id themeDefinitionId').lean();
    if (!theme && installedThemeId) throw new NotFoundException('Installed theme not found');
    return theme?._id ? String(theme._id) : undefined;
  }

  private async ensurePageThemeTemplate(page: any, installedThemeId?: string) {
    if (!installedThemeId) return page;
    if (page.themeTemplates?.some((template: any) => String(template.installedThemeId) === installedThemeId)) return page;

    const theme = await this.storeThemeModel.findOne({ _id: installedThemeId, storeId: page.storeId }).select('themeDefinitionId').lean();
    if (!theme) throw new NotFoundException('Installed theme not found');
    if (!theme.themeDefinitionId) throw new BadRequestException('The installed theme has no registered section capabilities');
    const liveSections = filterSectionsToTheme(page.sections ?? [], theme.themeDefinitionId);
    const draftSections = filterSectionsToTheme(page.draft?.sections ?? page.sections ?? [], theme.themeDefinitionId);
    await this.storePageModel.updateOne(
      { _id: page._id, storeId: page.storeId, 'themeTemplates.installedThemeId': { $ne: installedThemeId } },
      { $push: { themeTemplates: {
        installedThemeId,
        sections: liveSections,
        draftSections,
        lastPublishedAt: page.lastPublishedAt ?? null,
        versions: Array.isArray(page.versions) ? page.versions : [],
      } } },
    );
    return this.storePageModel.findOne({ _id: page._id, storeId: page.storeId, isDelete: false });
  }

  private async presentPageForTheme(page: any, installedThemeId?: string) {
    const themed = await this.ensurePageThemeTemplate(page, installedThemeId);
    if (!installedThemeId) return themed;
    const plain = typeof themed?.toObject === 'function' ? themed.toObject() : { ...themed };
    const template = plain.themeTemplates?.find((entry: any) => String(entry.installedThemeId) === installedThemeId);
    const { themeTemplates: _themeTemplates, ...safePage } = plain;
    return {
      ...safePage,
      installedThemeId,
      sections: template?.sections ?? plain.sections,
      draft: { ...(plain.draft ?? {}), sections: template?.draftSections ?? plain.draft?.sections ?? plain.sections },
      lastPublishedAt: template?.lastPublishedAt ?? plain.lastPublishedAt,
      versions: template?.versions ?? plain.versions,
    };
  }

  /** Idempotent — called from `StoreService.createStore()` right after creation, and from the one-off backfill script for pre-existing stores. A brand-new home page starts as a usable draft with a hero + product catalog, not empty — its `draft.sections` starts identical to `sections`, since there's nothing yet to diverge. */
  /** Root-cause fix: this used to seed a new store's home page at
   *  `status: 'draft'` — real starter content (`starterHomeSections()`) sat
   *  in both `sections` AND `draft.sections`, but `getPublicHome` only ever
   *  serves a `status: 'published'` doc, so a brand-new store's live
   *  storefront had literally nothing to show — no theme/home page ever
   *  looked "active" — until the seller happened to open the Theme Editor
   *  and click Publish once. Shopify's own default theme (Horizon) is live
   *  the instant a store exists, with zero manual publish step required;
   *  this makes Solvexo match that. The seller's OWN edits still go through
   *  the normal draft→Publish cycle exactly as before — only the initial
   *  seed state changes from draft to already-published, mirroring exactly
   *  what `publish()` itself sets (`status`+`lastPublishedAt`) below. */
  async ensureHomePage(storeId: string) {
    // Read first: an upsert that matches still bumps `updatedAt` (Mongoose
    // timestamps), which made every page list call look like a newer draft
    // and failed the editor's next Save with a false 409 DRAFT_CONFLICT.
    const existing = await this.storePageModel.findOne({ storeId, type: 'home' });
    if (existing) return existing;
    return this.storePageModel.findOneAndUpdate(
      { storeId, type: 'home' },
      {
        $setOnInsert: {
          storeId,
          type: 'home',
          slug: '',
          title: 'Home',
          sections: starterHomeSections(),
          draft: { sections: starterHomeSections() },
          status: 'published',
          lastPublishedAt: new Date(),
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
  }

  /** See `ContentVersioningService#backfillDraft` — any page saved before the draft/publish split gets `draft.sections` seeded from its live `sections` the first time it's touched, never left at the schema-default empty array. */
  private async backfillPageDrafts(filter: Record<string, unknown>) {
    await this.contentVersioningService.backfillDraft(this.storePageModel, filter, 'draft', {
      sections: '$sections',
    });
  }

  private async findOwnedPage(storeId: string, sellerId: string, pageId: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    await this.backfillPageDrafts({ _id: pageId, storeId });
    const page = await this.storePageModel.findOne({ _id: pageId, storeId, isDelete: false });
    if (!page) throw new NotFoundException('Page not found');
    return page;
  }

  // ── Seller ───────────────────────────────────────────────────────────────

  async listForSeller(storeId: string, sellerId: string, requestedThemeId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    await this.ensureHomePage(storeId);
    await this.backfillPageDrafts({ storeId });
    const [pages, installedThemeId] = await Promise.all([
      this.storePageModel.find({ storeId, isDelete: false }).sort({ type: -1, createdAt: 1 }).lean(),
      this.resolveInstalledThemeId(storeId, requestedThemeId),
    ]);
    return { success: true, data: await Promise.all(pages.map(page => this.presentPageForTheme(page, installedThemeId))) };
  }

  async getForSeller(storeId: string, sellerId: string, pageId: string, installedThemeId?: string) {
    const page = await this.findOwnedPage(storeId, sellerId, pageId);
    const themeId = await this.resolveInstalledThemeId(storeId, installedThemeId);
    return { success: true, data: await this.presentPageForTheme(page, themeId) };
  }

  /** The seller editor's actual working copy — `draft.sections` plus enough context (`lastPublishedAt`) to show a "you have unpublished changes" state. Mirrors `StoreThemeService#getDraft`'s shape/purpose. */
  async getDraft(storeId: string, sellerId: string, pageId: string, installedThemeId?: string) {
    const page = await this.findOwnedPage(storeId, sellerId, pageId);
    const themeId = await this.resolveInstalledThemeId(storeId, installedThemeId);
    const current = await this.presentPageForTheme(page, themeId);
    return {
      success: true,
      data: {
        sections: current.draft.sections,
        lastPublishedAt: current.lastPublishedAt,
      },
    };
  }

  async createPage(storeId: string, sellerId: string, dto: CreatePageDto) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    if (RESERVED_CUSTOM_PAGE_SLUGS.includes(dto.slug)) {
      throw new BadRequestException(`"${dto.slug}" is a reserved page slug — choose another`);
    }
    const existing = await this.storePageModel.findOne({ storeId, slug: dto.slug, isDelete: false });
    if (existing) throw new ConflictException(`A page with slug "${dto.slug}" already exists`);

    const page = await this.storePageModel.create({
      storeId,
      type: 'custom',
      slug: dto.slug,
      title: dto.title,
      sections: [],
      draft: { sections: [] },
      status: 'draft',
    });
    return { success: true, message: 'Page created', data: page };
  }

  /**
   * Settings → Policies: one click makes the store's Privacy / Terms / Refund / Shipping page from a ready-made text,
   * published (the footer's "Policy links" switch shows it, no per-page footer flag needed). An existing page for that policy is returned untouched (never overwritten);
   * the seller then edits the text like any other page.
   */
  async createPolicyFromTemplate(storeId: string, sellerId: string, policyType: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    if (!(STORE_PAGE_POLICY_TYPES as readonly string[]).includes(policyType)) {
      throw new BadRequestException('Unknown policy type');
    }
    const type = policyType as StorePagePolicyType;
    const existing = await this.storePageModel.findOne({ storeId, policyType: type, isDelete: false });
    if (existing) return { success: true, message: 'This policy already exists', created: false, data: existing };

    const store: any = await this.storeModel.findOne({ _id: storeId }).select('name contactEmail').lean();
    const tpl = policyTemplate(type, { storeName: store?.name ?? '', contactEmail: store?.contactEmail ?? null });

    let slug = tpl.slug;
    for (let n = 2; RESERVED_CUSTOM_PAGE_SLUGS.includes(slug) || await this.storePageModel.findOne({ storeId, slug, isDelete: false }); n++) {
      slug = `${tpl.slug}-${n}`;
    }

    const created: any = await this.createPage(storeId, sellerId, { title: tpl.title, slug });
    const pageId = String(created.data._id);
    try {
      await this.updateSections(storeId, sellerId, pageId, {
        sections: [{
          type: 'rich_text' as SectionType,
          settings: { heading: tpl.title, alignment: 'left' },
          blocks: tpl.blocks.map(b => ({ type: b.type, settings: b.type === 'heading' ? { text: b.text, level: 'h2' } : { text: b.text } })),
        }],
      } as any);
      await this.publish(storeId, sellerId, pageId);
      const updated = await this.updatePage(storeId, sellerId, pageId, { policyType: type } as any);
      return { success: true, message: `${tpl.title} created`, created: true, data: updated.data };
    } catch (err) {
      // Never leave a half-made page behind: the next click would then create "…-2".
      await this.storePageModel.updateOne({ _id: pageId, storeId }, { $set: { isDelete: true } }).catch(() => {});
      throw err;
    }
  }

  /** A copy of a custom page: same layout (every theme's), content and SEO, saved as a draft with a fresh link,
   *  hidden from navigation/footer and untagged as a policy so it can't clash with the original. */
  async duplicatePage(storeId: string, sellerId: string, pageId: string) {
    const original: any = await this.findOwnedPage(storeId, sellerId, pageId);
    if (original.type !== 'custom') throw new BadRequestException('Only custom pages can be duplicated');
    const plain = JSON.parse(JSON.stringify(original.toObject ? original.toObject() : original));
    // New documents get new ids — drop every stored _id (page, sections, blocks, theme templates).
    const stripIds = (value: any): any => Array.isArray(value) ? value.map(stripIds)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([k]) => k !== '_id').map(([k, v]) => [k, stripIds(v)]))
      : value;

    const base = `${original.slug}-copy`.slice(0, 90);
    let slug = base;
    for (let n = 2; RESERVED_CUSTOM_PAGE_SLUGS.includes(slug) || await this.storePageModel.findOne({ storeId, slug, isDelete: false }); n++) {
      slug = `${base}-${n}`;
    }
    const seo = stripIds(plain.seo ?? {});
    delete seo.canonicalUrlOverride;

    const copy = await this.storePageModel.create({
      storeId,
      type: 'custom',
      slug,
      title: `${original.title} (copy)`.slice(0, 120),
      sections: stripIds(plain.sections ?? []),
      draft: stripIds(plain.draft ?? { sections: stripIds(plain.sections ?? []) }),
      themeTemplates: stripIds(plain.themeTemplates ?? []),
      seo,
      status: 'draft',
      showInNav: false,
      showInFooter: false,
      policyType: null,
    });
    return { success: true, message: 'Page duplicated', data: copy };
  }

  async updatePage(storeId: string, sellerId: string, pageId: string, dto: UpdatePageDto) {
    const page = await this.findOwnedPage(storeId, sellerId, pageId);
    if (dto.slug !== undefined && page.type === 'home') {
      throw new BadRequestException('The home page slug cannot be changed');
    }
    if (dto.slug !== undefined && dto.slug !== page.slug) {
      if (RESERVED_CUSTOM_PAGE_SLUGS.includes(dto.slug)) {
        throw new BadRequestException(`"${dto.slug}" is a reserved page slug — choose another`);
      }
      const conflict = await this.storePageModel.findOne({ storeId, slug: dto.slug, isDelete: false, _id: { $ne: pageId } });
      if (conflict) throw new ConflictException(`A page with slug "${dto.slug}" already exists`);
    }

    if (dto.requiresPlan !== undefined) {
      if (dto.requiresPlan !== null) {
        if (page.type !== 'custom') throw new BadRequestException('Only your own pages can be members-only, not the home page');
        if (dto.policyType || page.policyType) throw new BadRequestException('A policy page (privacy, terms, refund, shipping) must stay public');
        if (!this.membersGate) throw new BadRequestException('Members-only pages are not available');
        await this.membersGate.assertCanLockWith(storeId, dto.requiresPlan);
      }
    } else if (dto.policyType && page.requiresPlan) {
      throw new BadRequestException('A members-only page cannot be a policy page: make it public first');
    }

    if (dto.policyType !== undefined && dto.policyType !== null && dto.policyType !== page.policyType) {
      // Same "at most one" rule the schema's partial unique index also
      // enforces (belt-and-suspenders) — checked here first so a conflict
      // comes back as a clear 409 instead of a raw duplicate-key error.
      const conflict = await this.storePageModel.findOne({
        storeId, policyType: dto.policyType, isDelete: false, _id: { $ne: pageId },
      });
      if (conflict) {
        throw new ConflictException(`"${conflict.title}" is already this store's ${dto.policyType.replace(/_/g, ' ')} — untag it first`);
      }
    }

    const set: Record<string, unknown> = {};
    if (dto.title !== undefined) set.title = dto.title;
    if (dto.slug !== undefined) set.slug = dto.slug;
    if (dto.showInNav !== undefined) set.showInNav = dto.showInNav;
    if (dto.showInFooter !== undefined) set.showInFooter = dto.showInFooter;
    if (dto.policyType !== undefined) set.policyType = dto.policyType;
    if (dto.requiresPlan !== undefined) set.requiresPlan = dto.requiresPlan;
    if (dto.publishAt !== undefined) {
      if (dto.publishAt !== null && new Date(dto.publishAt).getTime() <= Date.now()) {
        throw new BadRequestException('Pick a publish time in the future');
      }
      set.publishAt = dto.publishAt === null ? null : new Date(dto.publishAt);
    }
    if (dto.seo?.metaTitle !== undefined) set['seo.metaTitle'] = dto.seo.metaTitle;
    // `metaDesc` is a deprecated write-compat alias — a caller still only
    // sending it (not yet updated to `metaDescription`) still lands in the
    // real, full-parity field, not just the legacy one, so read paths never
    // need to check both once anything has been saved through here again.
    if (dto.seo?.metaDescription !== undefined) set['seo.metaDescription'] = dto.seo.metaDescription;
    else if (dto.seo?.metaDesc !== undefined) set['seo.metaDescription'] = dto.seo.metaDesc;
    if (dto.seo?.metaDesc !== undefined) set['seo.metaDesc'] = dto.seo.metaDesc;
    if (dto.seo?.ogImage !== undefined) set['seo.ogImage'] = dto.seo.ogImage;
    if (dto.seo?.ogTitle !== undefined) set['seo.ogTitle'] = dto.seo.ogTitle;
    if (dto.seo?.ogDescription !== undefined) set['seo.ogDescription'] = dto.seo.ogDescription;
    if (dto.seo?.twitterCard !== undefined) set['seo.twitterCard'] = dto.seo.twitterCard;
    if (dto.seo?.canonicalUrlOverride !== undefined) set['seo.canonicalUrlOverride'] = dto.seo.canonicalUrlOverride;
    if (dto.seo?.noindex !== undefined) set['seo.noindex'] = dto.seo.noindex;
    if (dto.seo?.keywords !== undefined) set['seo.keywords'] = dto.seo.keywords;

    const updated = await this.storePageModel.findOneAndUpdate({ _id: pageId, storeId }, { $set: set }, { new: true });
    if (dto.slug !== undefined && dto.slug !== page.slug && page.type !== 'home') {
      await this.keepLinksWorkingAfterSlugChange(storeId, page.slug, dto.slug);
    }
    // Title / SEO / nav-footer visibility / slug all shape what a visitor (and
    // crawlers) see, so the storefront CDN must drop any cached copy of this
    // page and the published-pages list.
    StorefrontCachePurgeService.purge(storeId);
    return { success: true, message: 'Page updated', data: updated };
  }

  /** A renamed page must not break the old URL or the menus that point at it: add a 301 from the old
   *  path (re-pointing any earlier redirect that ended there) and move menu links to the new slug.
   *  Best-effort — the rename itself has already succeeded. */
  private async keepLinksWorkingAfterSlugChange(storeId: string, oldSlug: string, newSlug: string) {
    try {
      const { seoRedirectModel, menuModel } = this.databaseService.repositories;
      // The new URL must never redirect away (e.g. the page was renamed back to an earlier slug).
      await seoRedirectModel.deleteMany({ storeId, source: `/${newSlug}` });
      await seoRedirectModel.updateMany({ storeId, destination: `/${oldSlug}` }, { $set: { destination: `/${newSlug}` } });
      await seoRedirectModel.updateOne(
        { storeId, source: `/${oldSlug}` },
        { $set: { destination: `/${newSlug}`, statusCode: 301, isActive: true } },
        { upsert: true },
      );
      const retarget = (items: any[]): boolean => {
        let changed = false;
        for (const item of items ?? []) {
          if (item.linkType === 'page' && item.pageSlug === oldSlug) { item.pageSlug = newSlug; changed = true; }
          if (Array.isArray(item.children) && retarget(item.children)) changed = true;
        }
        return changed;
      };
      const menus = await menuModel.find({ storeId });
      for (const menu of menus as any[]) {
        const items = JSON.parse(JSON.stringify(menu.items ?? []));
        if (retarget(items)) await menuModel.updateOne({ _id: menu._id }, { $set: { items } });
      }
    } catch (err) {
      console.warn(`Page slug redirect/menu update failed for ${storeId}: ${(err as Error)?.message}`);
    }
  }

  /**
   * Writes to `draft.sections` only — this is the fix for the previously-real
   * bug where editing an already-published page changed what was live
   * immediately. A buyer never sees this until `publish()` is called.
   */
  async updateSections(storeId: string, sellerId: string, pageId: string, dto: UpdateSectionsDto, requestedThemeId?: string) {
    const page = await this.findOwnedPage(storeId, sellerId, pageId);
    this.contentVersioningService.assertDraftNotStale((page as any).updatedAt, dto.baseUpdatedAt);
    validateSections(dto.sections, ((page as any).draft?.sections ?? (page as any).sections ?? []).length);
    const installedThemeId = await this.resolveInstalledThemeId(storeId, requestedThemeId);
    const templatePage = await this.ensurePageThemeTemplate(page, installedThemeId);
    if (installedThemeId) {
      const theme = await this.storeThemeModel.findOne({ _id: installedThemeId, storeId }).select('themeDefinitionId').lean();
      assertThemeSupportsSections(dto.sections, theme?.themeDefinitionId);
    } else {
      const activeTheme = await this.storeThemeModel.findOne({ storeId, status: 'active' }).select('themeDefinitionId').lean();
      assertThemeSupportsSections(dto.sections, activeTheme?.themeDefinitionId);
    }
    // Phase 8 — the second, DB-aware half of app-block validation (is the
    // app installed for THIS store, is the section type actually
    // supported, do settings match the app's own schema).
    await this.appsService.assertBlocksAllowed(storeId, dto.sections);
    // Phase 9 — Dynamic Sources: only a custom page is one real, singular
    // resource a metafield value can attach to; the Home page has no such
    // "current resource" (same reasoning Search/Cart/Blog-Index templates
    // already have on the CollectionTemplate side — see
    // CollectionTemplateService's own resolveOwnerResource).
    await this.metafieldsService.assertDynamicSourceBindingsValid(storeId, page.type === 'custom' ? 'page' : null, dto.sections);
    const updated = installedThemeId
      ? await this.storePageModel.findOneAndUpdate(
          { _id: pageId, storeId, 'themeTemplates.installedThemeId': installedThemeId },
          { $set: { 'themeTemplates.$.draftSections': dto.sections } },
          { new: true },
        )
      : await this.storePageModel.findOneAndUpdate(
          { _id: pageId, storeId },
          { $set: { 'draft.sections': dto.sections } },
          { new: true },
        );
    return { success: true, message: 'Draft saved', data: await this.presentPageForTheme(updated ?? templatePage, installedThemeId) };
  }

  /** Copies `draft.sections` to live and records its rollback snapshot in one atomic update. */
  /** Cron: publish every page whose scheduled time has come (as its owner would). */
  async publishScheduledPages(): Promise<number> {
    const due = await this.storePageModel.find({ publishAt: { $ne: null, $lte: new Date() }, isDelete: false }).select('_id storeId').limit(200).lean();
    let n = 0;
    for (const p of due as any[]) {
      try {
        const store = await this.storeModel.findOne({ _id: p.storeId, isDelete: false }).select('sellerId').lean();
        if (store?.sellerId) { await this.publish(String(p.storeId), String(store.sellerId), String(p._id)); n++; }
      } catch (err) {
        console.warn(`Scheduled page publish failed for ${p._id}: ${(err as Error)?.message}`);
      } finally {
        await this.storePageModel.updateOne({ _id: p._id }, { $set: { publishAt: null } });
      }
    }
    return n;
  }

  async publish(storeId: string, sellerId: string, pageId: string, requestedThemeId?: string) {
    const page = await this.findOwnedPage(storeId, sellerId, pageId);
    const installedThemeId = await this.resolveInstalledThemeId(storeId, requestedThemeId);
    if (!installedThemeId) {
      const updated = await this.contentVersioningService.publishDraftWithVersion(
        this.storePageModel,
        { _id: pageId, storeId },
        { sections: '$draft.sections' },
        { status: 'published', lastPublishedAt: '$$NOW' },
        { sections: '$draft.sections', publishedAt: '$$NOW' },
      );
      if (!updated) throw new NotFoundException('Page could not be published because it no longer exists. Reload the page and try again.');
      return { success: true, message: 'Page published', data: updated };
    }

    await this.ensurePageThemeTemplate(page, installedThemeId);
    const theme = await this.storeThemeModel.findOne({ _id: installedThemeId, storeId }).select('status').lean();
    const versionId = new Types.ObjectId();
    const updated = await this.storePageModel.findOneAndUpdate(
      { _id: pageId, storeId, 'themeTemplates.installedThemeId': installedThemeId },
      [{ $set: {
        themeTemplates: { $map: {
          input: '$themeTemplates', as: 'template',
          in: { $cond: [
            { $eq: ['$$template.installedThemeId', installedThemeId] },
            { $mergeObjects: ['$$template', {
              sections: '$$template.draftSections',
              lastPublishedAt: '$$NOW',
              versions: { $slice: [
                { $concatArrays: [{ $ifNull: ['$$template.versions', []] }, [{
                  _id: versionId,
                  sections: '$$template.draftSections',
                  publishedAt: '$$NOW',
                }]] },
                -20,
              ] },
            }] },
            '$$template',
          ] },
        } },
        ...(theme?.status === 'active' ? { status: 'published' } : {}),
      } }],
      { new: true, updatePipeline: true },
    );
    if (!updated) throw new NotFoundException('Page template could not be published because it no longer exists. Reload the page and try again.');
    // Going live (themed path hand-rolls the atomic copy instead of going through
    // ContentVersioningService, so it must purge the storefront CDN cache
    // itself — otherwise the Vercel edge keeps serving the old rendered page
    // (with the previous sections inlined in the HTML) for up to 150s.
    StorefrontCachePurgeService.purge(storeId);
    const refreshed = await this.storePageModel.findOne({ _id: pageId, storeId, isDelete: false });
    return { success: true, message: 'Theme page template published', data: await this.presentPageForTheme(refreshed, installedThemeId) };
  }

  async listVersions(storeId: string, sellerId: string, pageId: string, requestedThemeId?: string) {
    const page = await this.findOwnedPage(storeId, sellerId, pageId);
    const installedThemeId = await this.resolveInstalledThemeId(storeId, requestedThemeId);
    if (installedThemeId) {
      const themed = await this.ensurePageThemeTemplate(page, installedThemeId);
      const plain = typeof themed?.toObject === 'function' ? themed.toObject() : themed;
      const versions = (plain.themeTemplates?.find((entry: any) => String(entry.installedThemeId) === installedThemeId)?.versions ?? []).slice().reverse();
      return { success: true, data: versions };
    }
    const versions = await this.contentVersioningService.listVersions(this.storePageModel, { _id: pageId, storeId });
    return { success: true, data: versions };
  }

  /** Restores a past version into the DRAFT slot only — the seller still has to explicitly Publish afterward, same as every other draft edit. */
  async restoreVersion(storeId: string, sellerId: string, pageId: string, versionId: string, requestedThemeId?: string) {
    const page = await this.findOwnedPage(storeId, sellerId, pageId);
    const installedThemeId = await this.resolveInstalledThemeId(storeId, requestedThemeId);
    if (installedThemeId) {
      const themed = await this.ensurePageThemeTemplate(page, installedThemeId);
      const plain = typeof themed?.toObject === 'function' ? themed.toObject() : themed;
      const version = plain.themeTemplates?.find((entry: any) => String(entry.installedThemeId) === installedThemeId)?.versions?.find((entry: any) => String(entry._id) === versionId);
      if (!version) throw new BadRequestException('Version not found');
      const updated = await this.storePageModel.findOneAndUpdate(
        { _id: pageId, storeId, 'themeTemplates.installedThemeId': installedThemeId },
        { $set: { 'themeTemplates.$.draftSections': version.sections } },
        { new: true },
      );
      return { success: true, message: 'Version restored to draft — review and publish to make it live.', data: await this.presentPageForTheme(updated, installedThemeId) };
    }
    const version = await this.contentVersioningService.findVersion(this.storePageModel, { _id: pageId, storeId }, versionId);
    if (!version) throw new BadRequestException('Version not found');
    const updated = await this.contentVersioningService.restoreVersionToDraft(this.storePageModel, { _id: pageId, storeId }, {
      'draft.sections': version.sections,
    });
    return { success: true, message: 'Version restored to draft — review and publish to make it live.', data: updated };
  }

  /** Only flips visibility — doesn't touch `sections`/`draft.sections`, so re-publishing later doesn't need the seller to redo anything. */
  async unpublish(storeId: string, sellerId: string, pageId: string) {
    await this.findOwnedPage(storeId, sellerId, pageId);
    const updated = await this.storePageModel.findOneAndUpdate({ _id: pageId, storeId }, { $set: { status: 'draft' } }, { new: true });
    // The page just went offline: the storefront CDN must drop any cached copy
    // (home page or a custom page) so visitors don't keep seeing it.
    StorefrontCachePurgeService.purge(storeId);
    return { success: true, message: 'Page unpublished', data: updated };
  }

  /** Safety-net "discard unsaved changes" — copies the live `sections` back over `draft.sections`, the mirror image of `publish()`'s copy direction. Never touches `status`. */
  async revertDraft(storeId: string, sellerId: string, pageId: string, requestedThemeId?: string) {
    const page = await this.findOwnedPage(storeId, sellerId, pageId);
    const installedThemeId = await this.resolveInstalledThemeId(storeId, requestedThemeId);
    if (installedThemeId) {
      await this.ensurePageThemeTemplate(page, installedThemeId);
      const updated = await this.storePageModel.findOneAndUpdate(
        { _id: pageId, storeId, 'themeTemplates.installedThemeId': installedThemeId },
        [{ $set: { themeTemplates: { $map: {
          input: '$themeTemplates', as: 'template',
          in: { $cond: [
            { $eq: ['$$template.installedThemeId', installedThemeId] },
            { $mergeObjects: ['$$template', { draftSections: '$$template.sections' }] },
            '$$template',
          ] },
        } } } }],
        { new: true, updatePipeline: true },
      );
      return { success: true, message: 'Draft reverted to the published version', data: await this.presentPageForTheme(updated, installedThemeId) };
    }
    const updated = await this.contentVersioningService.revertDraft(this.storePageModel, { _id: pageId, storeId }, {
      'draft.sections': '$sections',
    });
    return { success: true, message: 'Draft reverted to the published version', data: updated };
  }

  async deletePage(storeId: string, sellerId: string, pageId: string) {
    const page = await this.findOwnedPage(storeId, sellerId, pageId);
    if (page.type === 'home') throw new ForbiddenException('The home page cannot be deleted');
    await this.storePageModel.findOneAndUpdate({ _id: pageId, storeId }, { $set: { isDelete: true } });
    // Drop any cached storefront page (and the published-pages list) so the
    // deleted page stops appearing in navigation / direct visits at once.
    StorefrontCachePurgeService.purge(storeId);
    return { success: true, message: 'Page deleted' };
  }

  // ── Public ───────────────────────────────────────────────────────────────

  async getPublicHome(storeId: string, themeId?: string | null) {
    // Independent lookups: run together (one database round trip instead of two).
    const [installedThemeId, page] = await Promise.all([
      themeId ? Promise.resolve(themeId) : this.resolveInstalledThemeId(storeId),
      this.storePageModel.findOne({ storeId, type: 'home', status: 'published', isDelete: false }),
    ]);
    if (page) {
      const themed = await this.presentPageForTheme(page, installedThemeId);
      const { installedThemeId: _installedThemeId, ...publicPage } = themed as any;
      return { success: true, data: await this.withStoreSeo(storeId, stripUnpublished(publicPage)) };
    }
    // Defense-in-depth for stores created BEFORE the `ensureHomePage` fix
    // above (when new stores were seeded at status: 'draft'): rather than a
    // hard 404 that leaves the storefront blank forever, fall back to
    // whatever home-page content already exists — same graceful-fallback
    // shape `CollectionTemplateService` already uses for missing published
    // templates. This is a read-only display fallback; it does not silently
    // flip the stored doc to 'published' — the seller's own Publish action
    // in the Theme/Page editor remains the real, intentional publish step
    // for every page going forward.
    const anyHome = await this.storePageModel.findOne({ storeId, type: 'home', isDelete: false }).lean();
    // A home page without a published document must never render its draft to
    // anonymous visitors. Keep the public fallback on live content only; a
    // fresh starter layout is safer than exposing unpublished edits.
    const fallbackSections = anyHome?.sections?.length ? anyHome.sections : starterHomeSections();
    if (anyHome) {
      const themed = await this.presentPageForTheme({ ...anyHome, sections: fallbackSections }, installedThemeId);
      const { installedThemeId: _installedThemeId, ...publicPage } = themed as any;
      return { success: true, data: await this.withStoreSeo(storeId, stripUnpublished(publicPage)) };
    }
    throw new NotFoundException('This store has no home page yet');
  }

  /** The home page's own SEO is usually empty: the seller writes it under SEO -> Store SEO. Fill the gaps from there so the browser agrees with the server-rendered head (otherwise the page script replaces the seller's title with the store name). */
  private async withStoreSeo(storeId: string, page: any) {
    const store: any = await this.storeModel.findOne({ _id: storeId, isDelete: false }).select('seo').lean().catch(() => null);
    const own = page?.seo ?? {};
    const base = store?.seo ?? {};
    const pick = (a: any, b: any) => (typeof a === 'string' && a.trim() ? a : typeof b === 'string' && b.trim() ? b : undefined);
    return {
      ...page,
      seo: {
        ...own,
        metaTitle: pick(own.metaTitle, base.metaTitle),
        metaDescription: pick(own.metaDescription ?? own.metaDesc, base.metaDescription ?? base.metaDesc),
        ogImage: pick(own.ogImage, base.ogImage),
      },
    };
  }

  async getPublicPage(storeId: string, slug: string, locale?: string, viewer?: Viewer | null, themeId?: string | null) {
    const translated = translatedHandleClause(locale, slug);
    const [page, installedThemeId] = await Promise.all([
      this.storePageModel.findOne({ storeId, type: 'custom', status: 'published', isDelete: false, ...(translated ? { $or: [{ slug }, translated] } : { slug }) }),
      themeId ? Promise.resolve(themeId) : this.resolveInstalledThemeId(storeId),
    ]);
    if (!page) throw new NotFoundException('Page not found');
    if ((page as any).requiresPlan && this.membersGate) {
      const planId = String((page as any).requiresPlan);
      if (!(await this.membersGate.canView(storeId, planId, viewer))) {
        // The real content never leaves the server: a visitor gets a one-section notice made from a plain text block, which every theme can draw.
        const plan = await this.membersGate.plan(storeId, planId);
        return { success: true, data: lockedPage(page, plan) };
      }
    }
    const themed = await this.presentPageForTheme(page, installedThemeId);
    const { installedThemeId: _installedThemeId, ...publicPage } = themed as any;
    return { success: true, data: stripUnpublished(publicPage) };
  }

  async listPublicPages(storeId: string) {
    const pages = await this.storePageModel
      .find({ storeId, type: 'custom', status: 'published', isDelete: false })
      .select('slug title showInNav showInFooter policyType translations requiresPlan')
      .lean();
    // The plan id stays on the server: the storefront only needs to know that a page is for members (to show a lock).
    return { success: true, data: pages.map(({ requiresPlan, ...p }: any) => ({ ...p, membersOnly: !!requiresPlan })) };
  }
}

/** What a visitor who may not read a members-only page receives: the page's title and one plain notice, never its content. */
export function lockedPage(page: any, plan: { id: string; name: string } | null) {
  const planName = String(plan?.name ?? 'this membership').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return {
    _id: page._id, storeId: page.storeId, type: page.type, slug: page.slug, title: page.title, status: 'published',
    seo: { noindex: true, metaTitle: page.title, metaDescription: null },
    locked: true,
    lockedPlan: plan,
    sections: [{
      type: 'rich_text',
      settings: { heading: page.title, alignment: 'center' },
      blocks: [
        // "paragraph" is a block type every rich-text section accepts; its text is sanitised HTML, so the notice can carry the two links.
        { type: 'paragraph', settings: { text: `<p>This page is for members of <strong>${planName}</strong>.</p><p><a href="/memberships">Join to read it</a> &nbsp;·&nbsp; <a href="/login">Sign in</a> if you are already a member.</p>` } },
      ],
    }],
  };
}
