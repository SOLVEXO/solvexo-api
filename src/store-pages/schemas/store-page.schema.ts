/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import { Section, SectionSchema } from '../../common/schemas/section.schema';
import { Translation, TranslationSchema } from '@/common/schemas/translation.schema';

export type StorePageDocument = HydratedDocument<StorePage>;

export const STORE_PAGE_TYPES = ['home', 'custom'] as const;
export type StorePageType = (typeof STORE_PAGE_TYPES)[number];

export const STORE_PAGE_STATUSES = ['draft', 'published'] as const;
export type StorePageStatus = (typeof STORE_PAGE_STATUSES)[number];

// A page can optionally be tagged as one of these standard legal/policy
// roles — same "any custom page can BE the thing" pattern the rest of this
// schema already uses (a page becomes the home page via `type:'home'`, not a
// separate hardcoded home-page content system), so a "Privacy Policy" page
// is just a normal StorePage the seller writes with the real Page Sections
// editor, tagged so the storefront (footer, checkout) and the seller's Menu
// editor can identify and auto-surface it as such. At most one page per
// store may hold a given non-null value — enforced in
// `StorePagesService#updatePage`, not here (this schema has no DB access to
// check).
export const STORE_PAGE_POLICY_TYPES = ['privacy_policy', 'terms_of_service', 'refund_policy', 'shipping_policy'] as const;
export type StorePagePolicyType = (typeof STORE_PAGE_POLICY_TYPES)[number];

// Brought to parity with the shared `SeoMeta` shape (`Product.seo`/
// `Category.seo`) — previously just `{metaTitle, metaDesc}`, the only
// non-symmetric SEO shape in the app. `metaDesc` is kept, additive, as a
// deprecated read-fallback for one release (see `store-pages.service.ts`'s
// resolution helper) — new writes should target `metaDescription`.
@Schema({ _id: false })
export class StorePageSeo {
  @Prop({ type: String, default: null }) metaTitle: string | null;
  /** @deprecated superseded by `metaDescription` — kept as a read-fallback only. */
  @Prop({ type: String, default: null }) metaDesc: string | null;
  @Prop({ type: String, default: null }) metaDescription: string | null;
  @Prop({ type: String, default: null }) ogImage: string | null;
  @Prop({ type: String, default: null }) ogTitle: string | null;
  @Prop({ type: String, default: null }) ogDescription: string | null;
  @Prop({ type: String, enum: ['summary', 'summary_large_image'], default: 'summary_large_image' })
  twitterCard: string;
  @Prop({ type: String, default: null }) canonicalUrlOverride: string | null;
  @Prop({ type: Boolean, default: false }) noindex: boolean;
  @Prop({ type: [String], default: [] }) keywords: string[];
}
export const StorePageSeoSchema = SchemaFactory.createForClass(StorePageSeo);

// The draft/live split (same pattern as `StoreThemeDraft` in
// store-theme/schemas/store-theme.schema.ts) — every `updateSections` call
// now lands here first; only `publish()` copies `draft.sections` into the
// live `sections` field below. Before this, `updateSections` wrote directly
// into live `sections` regardless of `status`, so editing an
// already-published page changed what buyers saw immediately — this closes
// that gap. `_id: false` since this is always a singleton sub-object.
@Schema({ _id: false })
export class StorePageDraft {
  @Prop({ type: [SectionSchema], default: [] })
  sections: Section[];
}
export const StorePageDraftSchema = SchemaFactory.createForClass(StorePageDraft);

// A real, immutable snapshot of the live `sections` taken at the moment of
// every publish — same ContentVersioningService mechanism StoreTheme uses,
// not a second hand-rolled copy. `_id: true` so a specific version can be
// addressed for preview/restore.
@Schema({ _id: true, timestamps: false })
export class StorePageVersion {
  @Prop({ type: [SectionSchema], default: [] })
  sections: Section[];

  @Prop({ type: Date, required: true })
  publishedAt: Date;
}
export const StorePageVersionSchema = SchemaFactory.createForClass(StorePageVersion);

/** A page's layout belongs to an installed theme. Page metadata and its URL
 *  remain store-scoped, while these template arrays are isolated per theme
 *  instance just like Shopify theme templates. */
@Schema({ _id: false })
export class StorePageThemeTemplate {
  @Prop({ type: String, required: true })
  installedThemeId: string;

  @Prop({ type: [SectionSchema], default: [] })
  sections: Section[];

  @Prop({ type: [SectionSchema], default: [] })
  draftSections: Section[];

  @Prop({ type: Date, default: null })
  lastPublishedAt: Date | null;

  @Prop({ type: [StorePageVersionSchema], default: [] })
  versions: StorePageVersion[];
}
export const StorePageThemeTemplateSchema = SchemaFactory.createForClass(StorePageThemeTemplate);

// A seller-composed page (the storefront home page, or an arbitrary custom
// page like "About Us"). Exactly one `type:'home'` doc exists per store, with
// a fixed empty-string slug, served at the bare `/:slug` route. Custom pages
// get a seller-chosen slug and are always served under `/:slug/pages/:slug`
// — that prefix is what keeps a custom page's slug from ever colliding with
// the separate `/:slug/blog` route, so no reserved-word list is needed here.
@Schema({ timestamps: true })
export class StorePage {
  _id: string;

  @Prop({ required: true, index: true })
  storeId: string;

  @Prop({ type: String, enum: STORE_PAGE_TYPES, required: true })
  type: StorePageType;

  @Prop({ type: String, required: true })
  slug: string;

  @Prop({ type: String, required: true })
  title: string;

  // Embedded, array index = display order — the whole page is authored and
  // saved as one atomic unit from the builder, so a reorder is a single
  // `$set` of the whole array, not a per-document `order` field to reindex.
  // This is the LIVE/PUBLISHED copy — read by the public storefront exactly
  // as before `draft` existed. Sellers now edit `draft.sections`; only
  // `publish()` copies it here.
  @Prop({ type: [SectionSchema], default: [] })
  sections: Section[];

  // Defaults to a copy of the live `sections` at read time for any page that
  // predates this field (see `StorePagesService`'s backfill), never left
  // empty.
  @Prop({ type: StorePageDraftSchema, default: () => ({}) })
  draft: StorePageDraft;

  @Prop({ type: Date, default: null })
  lastPublishedAt: Date | null;

  /** Shopify "Visibility → set visible date": a hidden page that goes live
   *  (publishes its draft) on its own at this time. Null = no schedule. */
  @Prop({ type: Date, default: null, index: true })
  publishAt: Date | null;

  @Prop({ type: [StorePageVersionSchema], default: [] })
  versions: StorePageVersion[];

  // Legacy `sections`/`draft.sections` remain as the migration source for
  // existing stores. All new page-layout reads and writes use this array.
  @Prop({ type: [StorePageThemeTemplateSchema], default: [] })
  themeTemplates: StorePageThemeTemplate[];

  @Prop({ type: StorePageSeoSchema, default: () => ({}) })
  seo: StorePageSeo;

  @Prop({ type: String, enum: STORE_PAGE_STATUSES, default: 'draft' })
  status: StorePageStatus;

  @Prop({ type: Boolean, default: false })
  showInNav: boolean;

  @Prop({ type: Boolean, default: false })
  showInFooter: boolean;

  @Prop({ type: String, enum: STORE_PAGE_POLICY_TYPES, default: null })
  policyType: StorePagePolicyType | null;

  // "Members only": the id of an AccessPlan of this store. Only people with a live membership of that plan (or a higher tier) get the
  // page content; everyone else gets a short "join to read" notice. null = public. Custom pages only (never the home page or a policy page).
  @Prop({ type: String, default: null })
  requiresPlan: string | null;

  // Translations for multi-language support. Map of locale -> Translation.
  @Prop({ type: Map, of: TranslationSchema, default: {} })
  translations: Map<string, Translation>;

  @Prop({ type: Boolean, default: false })
  isDelete: boolean;

  createdAt?: Date;
  updatedAt?: Date;
}

export const StorePageSchema = SchemaFactory.createForClass(StorePage);

StorePageSchema.index({ storeId: 1, slug: 1 }, { unique: true, partialFilterExpression: { isDelete: false } });
StorePageSchema.index({ storeId: 1, type: 1 });
// Belt-and-suspenders alongside the service-layer check in `updatePage` —
// at most one non-deleted page per store may hold a given `policyType`.
StorePageSchema.index(
  { storeId: 1, policyType: 1 },
  { unique: true, partialFilterExpression: { isDelete: false, policyType: { $type: 'string' } } },
);
