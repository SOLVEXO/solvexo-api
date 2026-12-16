import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '../database/databaseservice';
import { verifyStoreOwnershipStrict } from '../common/store-ownership.util';
import { filterSectionsToTheme } from '../common/store-content/theme-section-capabilities';

/**
 * Switching theme keeps what the seller WROTE (logos, menus, links, texts, page and product layouts) and
 * leaves what the theme DESIGNS (colours come from the Brand Kit, shapes, fonts, header/footer layout style,
 * `themeSettings`) to the new theme. Works between any two installed themes, in both directions.
 * Live header/footer content goes to the target's live copy; its draft gets the source's unpublished edits where there are real ones (see draftOverLive). Page and product layouts bring their unpublished draft too (an empty draft follows what is live).
 * Nothing of the source theme is touched; the target's previous content is kept as a version so it can be restored.
 */

/** Header fields that hold seller content, not theme design. */
export const HEADER_CONTENT_KEYS = [
  'logoSource', 'customLogoUrl', 'transparentLogoUrl', 'logoTone', 'transparentLogoTone', 'logoLink', 'blocks', 'sections', 'menuId',
  'shopMenuLabel', 'blogLinkLabel', 'includePagesInNav', 'showDefaultBlogLink', 'showShopMenu',
  'showSearch', 'showAccount', 'showWishlist', 'showCart',
  'ctaLabel', 'ctaLink', 'topBarEnabled', 'topBarText', 'topBarPhone', 'topBarEmail', 'topBarItems',
] as const;

/** Footer fields that hold seller content, not theme design. */
export const FOOTER_CONTENT_KEYS = [
  'blocks', 'sections', 'menuId', 'logoSource', 'logoUrl', 'logoLink',
  'showNewsletter', 'newsletterHeading', 'newsletterText',
  'showDefaultColumns', 'shopColumnHeading', 'accountColumnHeading', 'blogLinkLabel',
  'showPolicyLinks', 'blockLayout',
] as const;

export interface CarryResult {
  header: boolean;
  footer: boolean;
  pages: number;
  templates: number;
  /** Sections the new theme has no renderer for (they stay in the source theme). */
  skippedSections: number;
}

type AnySection = { type: string; settings?: Record<string, any>; blocks?: any[] } & Record<string, any>;

/** Sections the target theme can show: platform sections it accepts, plus only its OWN theme-defined ones. */
export function carrySections(sections: AnySection[] | undefined | null, targetThemeId: string): { kept: AnySection[]; skipped: number } {
  const list = Array.isArray(sections) ? sections : [];
  // Another theme's own sections travel too: the storefront draws them through the target theme's matching section.
  const kept = filterSectionsToTheme(list, targetThemeId);
  return { kept, skipped: list.length - kept.length };
}

const pick = (src: Record<string, any> | undefined | null, keys: readonly string[]) => {
  const out: Record<string, any> = {};
  for (const k of keys) if (src && src[k] !== undefined) out[k] = src[k];
  return out;
};

const isEmptyValue = (v: unknown) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && !Array.isArray(v) && v !== null && Object.keys(v as object).length === 0);

/** Unpublished header/footer edits: a draft value that is filled in and differs from live is real work in progress; an empty or identical one just follows live (a never-edited draft holds schema defaults, which must not wipe real content). */
export function draftOverLive(live: Record<string, any> | undefined | null, draft: Record<string, any> | undefined | null, keys: readonly string[]) {
  const out: Record<string, any> = {};
  for (const k of keys) {
    const lv = live?.[k];
    const dv = draft?.[k];
    if (dv === undefined) { if (lv !== undefined) out[k] = lv; continue; }
    out[k] = isEmptyValue(dv) || JSON.stringify(dv) === JSON.stringify(lv) ? lv : dv;
    if (out[k] === undefined) delete out[k];
  }
  return out;
}

@Injectable()
export class ThemeContentCarryService {
  constructor(private readonly databaseService: DatabaseService) {}

  private get themeModel() { return this.databaseService.repositories.storeThemeModel; }
  private get pageModel() { return this.databaseService.repositories.storePageModel; }
  private get templateModel() { return this.databaseService.repositories.collectionTemplateModel; }
  private get storeModel() { return this.databaseService.repositories.storeModel; }

  /** What `carry` WOULD copy, without writing anything: lets the seller see the effect before switching theme. */
  async preview(storeId: string, sellerId: string, targetId: string, fromId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const target: any = await this.themeModel.findOne({ _id: targetId, storeId }).lean();
    if (!target) throw new NotFoundException('Installed theme not found');
    const source: any = fromId
      ? await this.themeModel.findOne({ _id: fromId, storeId }).lean()
      : await this.themeModel.findOne({ storeId, status: 'active', _id: { $ne: targetId } }).lean();
    if (!source) throw new BadRequestException('Choose the theme to copy your content from');
    if (String(source._id) === String(target._id)) throw new BadRequestException('Pick a different theme to copy from');

    const sId = String(source._id);
    const tId = String(target._id);
    const count = (a: unknown) => (Array.isArray(a) ? a.length : 0);
    const out = {
      header: Object.keys(pick(source.header ?? {}, HEADER_CONTENT_KEYS)).length > 0,
      footer: Object.keys(pick(source.footer ?? {}, FOOTER_CONTENT_KEYS)).length > 0,
      pages: 0, templates: 0, sections: 0,
      /** Pages / templates this theme already has its own content for: that content is replaced (a restorable version is kept). */
      replacesPages: 0, replacesTemplates: 0,
      /** True when the theme being left has no content of its own, so the new theme would just start from its defaults. */
      sourceIsEmpty: false,
    };
    const pages: any[] = await this.pageModel.find({ storeId, isDelete: false }).lean();
    for (const page of pages) {
      const srcT = page.themeTemplates?.find((t: any) => String(t.installedThemeId) === sId);
      const live = srcT ? srcT.sections : page.sections;
      out.pages++;
      out.sections += count(live);
      const existing = page.themeTemplates?.find((t: any) => String(t.installedThemeId) === tId);
      if (existing && count(existing.sections) > 0) out.replacesPages++;
    }
    const srcTemplates: any[] = await this.templateModel.find({ storeId, installedThemeId: sId }).lean();
    for (const tpl of srcTemplates) {
      out.templates++;
      out.sections += count(tpl.sections);
      const existing: any = await this.templateModel.findOne({ storeId, installedThemeId: tId, resourceType: tpl.resourceType, templateKey: tpl.templateKey }).lean();
      if (existing && count(existing.sections) > 0) out.replacesTemplates++;
    }
    out.sourceIsEmpty = !out.header && !out.footer && out.sections === 0;
    return { success: true, data: out };
  }

  async carry(storeId: string, sellerId: string, targetId: string, fromId?: string) {
    await verifyStoreOwnershipStrict(this.storeModel, storeId, sellerId);
    const target: any = await this.themeModel.findOne({ _id: targetId, storeId }).lean();
    if (!target) throw new NotFoundException('Installed theme not found');
    const source: any = fromId
      ? await this.themeModel.findOne({ _id: fromId, storeId }).lean()
      : await this.themeModel.findOne({ storeId, status: 'active', _id: { $ne: targetId } }).lean();
    if (!source) throw new BadRequestException('Choose the theme to copy your content from');
    if (String(source._id) === String(target._id)) throw new BadRequestException('Pick a different theme to copy from');
    if (!target.themeDefinitionId) throw new BadRequestException('The installed theme has no registered section capabilities');

    const result: CarryResult = { header: false, footer: false, pages: 0, templates: 0, skippedSections: 0 };
    const now = new Date();
    const srcLive = { header: source.header ?? {}, footer: source.footer ?? {} };

    // Header + footer content (live and draft), after keeping the target's current look as a restorable version.
    const $set: Record<string, any> = {};
    for (const [k, v] of Object.entries(pick(srcLive.header, HEADER_CONTENT_KEYS))) $set[`header.${k}`] = v;
    for (const [k, v] of Object.entries(draftOverLive(srcLive.header, source.draft?.header, HEADER_CONTENT_KEYS))) $set[`draft.header.${k}`] = v;
    for (const [k, v] of Object.entries(pick(srcLive.footer, FOOTER_CONTENT_KEYS))) $set[`footer.${k}`] = v;
    for (const [k, v] of Object.entries(draftOverLive(srcLive.footer, source.draft?.footer, FOOTER_CONTENT_KEYS))) $set[`draft.footer.${k}`] = v;
    // The store-identity banner (logo, name, rating toggles on the home page) is content too.
    if (source.identityBanner && Object.keys(source.identityBanner).length) { $set['identityBanner'] = source.identityBanner; $set['draft.identityBanner'] = source.identityBanner; }
    if (Object.keys($set).length) {
      await this.themeModel.updateOne({ _id: target._id }, {
        $set,
        $push: { versions: { $each: [{
          theme: target.theme, header: target.header, footer: target.footer, identityBanner: target.identityBanner,
          baseThemeId: target.baseThemeId ?? null, themeDefinitionId: target.themeDefinitionId, publishedAt: now,
        }], $slice: -20 } },
      });
      result.header = Object.keys(pick(srcLive.header, HEADER_CONTENT_KEYS)).length > 0;
      result.footer = Object.keys(pick(srcLive.footer, FOOTER_CONTENT_KEYS)).length > 0;
    }

    // Page layouts: home + every custom page.
    const sId = String(source._id);
    const tId = String(target._id);
    const pages: any[] = await this.pageModel.find({ storeId, isDelete: false }).lean();
    for (const page of pages) {
      const srcT = page.themeTemplates?.find((t: any) => String(t.installedThemeId) === sId);
      // A theme that never had its own copy shows the page's legacy sections.
      const liveRaw = srcT ? srcT.sections : page.sections;
      const live = carrySections(liveRaw, target.themeDefinitionId);
      // Unpublished page edits travel too; a page whose draft is empty simply follows what is live.
      const draftSrc = Array.isArray(srcT?.draftSections) && srcT.draftSections.length ? srcT.draftSections : liveRaw;
      const draft = carrySections(draftSrc, target.themeDefinitionId);
      result.skippedSections += Math.max(live.skipped, draft.skipped);
      const existing = page.themeTemplates?.find((t: any) => String(t.installedThemeId) === tId);
      if (existing) {
        const upd: any = { $set: { 'themeTemplates.$.sections': live.kept, 'themeTemplates.$.draftSections': draft.kept, 'themeTemplates.$.lastPublishedAt': srcT?.lastPublishedAt ?? page.lastPublishedAt ?? now } };
        if (Array.isArray(existing.sections) && existing.sections.length) {
          upd.$push = { 'themeTemplates.$.versions': { $each: [{ sections: existing.sections, publishedAt: now }], $slice: -20 } };
        }
        await this.pageModel.updateOne({ _id: page._id, storeId, 'themeTemplates.installedThemeId': tId }, upd);
      } else {
        await this.pageModel.updateOne(
          { _id: page._id, storeId, 'themeTemplates.installedThemeId': { $ne: tId } },
          { $push: { themeTemplates: { installedThemeId: tId, sections: live.kept, draftSections: draft.kept, lastPublishedAt: srcT?.lastPublishedAt ?? page.lastPublishedAt ?? null, versions: [] } } },
        );
      }
      result.pages++;
    }

    // Product / collection / customer-page templates.
    const srcTemplates: any[] = await this.templateModel.find({ storeId, installedThemeId: sId }).lean();
    for (const tpl of srcTemplates) {
      const live = carrySections(tpl.sections, target.themeDefinitionId);
      const draftSrc = Array.isArray(tpl.draft?.sections) && tpl.draft.sections.length ? tpl.draft.sections : tpl.sections;
      const draft = carrySections(draftSrc, target.themeDefinitionId);
      result.skippedSections += Math.max(live.skipped, draft.skipped);
      const filter = { storeId, installedThemeId: tId, resourceType: tpl.resourceType, templateKey: tpl.templateKey };
      const existing: any = await this.templateModel.findOne(filter).lean();
      if (existing) {
        const upd: any = { $set: { sections: live.kept, 'draft.sections': draft.kept, lastPublishedAt: tpl.lastPublishedAt ?? now, status: tpl.status } };
        if (Array.isArray(existing.sections) && existing.sections.length) {
          upd.$push = { versions: { $each: [{ sections: existing.sections, publishedAt: now }], $slice: -20 } };
        }
        await this.templateModel.updateOne({ _id: existing._id }, upd);
      } else {
        await this.templateModel.create({
          ...filter, name: tpl.name, isDefault: tpl.isDefault, sections: live.kept as any[], draft: { ...(tpl.draft ?? {}), sections: draft.kept as any[] },
          lastPublishedAt: tpl.lastPublishedAt ?? null, status: tpl.status, versions: [],
        });
      }
      result.templates++;
    }

    return { success: true, message: 'Your content was copied to this theme', data: result };
  }
}
