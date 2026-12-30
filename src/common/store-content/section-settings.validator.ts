/* eslint-disable prettier/prettier */
import { BadRequestException } from '@nestjs/common';
import { validateContactFormSettings } from '../../store-contact/contact-form-fields.util';
import { validateReviewFields } from '../../rating/review-fields.util';
import { validateContactCardSettings, validateContactFormLook, validateInfoItemBlock } from './contact-card.validator';
import type { SectionType } from '../schemas/section.schema';
import { isAppBlockType } from './app-block.util';
import { blockDepth, countBlocks, walkBlocks } from './block-tree.util';
import { iconPath as assertIconPath } from '../icon-path.util';
import { assertContentItems } from './content-items.util';
import { STORE_DOCUMENT_CATEGORIES } from '../../documents/schemas/store-document.schema';
import type {
  AllowedBlockTypesMap,
  FeaturedProductsSectionSettings,
  ProductCatalogSectionSettings,
  FeaturedCategoryGridSectionSettings,
  VideoSectionSettings,
  MapSectionSettings,
  NewsletterSectionSettings,
  BlogPostsSectionSettings,
  HeroSectionSettings,
  RichTextSectionSettings,
  CollectionProductGridSectionSettings,
  FarmStorySectionSettings,
  DropCountdownSectionSettings,
  MetaobjectListSectionSettings,
} from './section-settings.types';
import { SHARE_NETWORKS } from './section-settings.types';

/**
 * Imperative per-type validation for seller-authored storefront content
 * (`Section.settings`/`Block.settings` on `StorePage`/`StoreTheme`, and later
 * `BlogPost.content` blocks). Mongoose keeps these fields loosely typed
 * (`Object`) so the shape can evolve without a migration; this is the one
 * place that actually enforces required keys, allow-lists, length caps, and —
 * the part that must never be skipped — link/image scheme sanitization.
 *
 * This matters more here than for admin-authored blobs (e.g.
 * `SeoLandingPage.content`) because these are seller-supplied and render on a
 * public page with zero platform chrome protecting it: an unvalidated `url`/
 * `imageUrl` field is a real XSS/open-redirect surface (`javascript:`,
 * `data:`, etc.), not just a data-quality concern.
 */

/** Shopify limits. Keep in sync with solvexo-web `features/seller/store/Dashboard/OnlineStore/builder/editorLimits.ts`. */
export const MAX_BLOCKS_PER_SECTION = 50;
/** Nested blocks: section > block > block > block. */
export const MAX_BLOCK_DEPTH = 3;
export const MAX_CHILD_BLOCKS = 20;
/** Which block types may hold children, and which child types each accepts. Kept equal to the web table of the same name. */
export const BLOCK_ALLOWED_CHILD_TYPES: Record<string, readonly string[]> = {
  group: ['group', 'layout_item', 'paragraph', 'heading', 'image', 'video', 'quote', 'list', 'divider'],
};
export const MAX_SECTIONS_PER_PAGE = 25;

/** Throws a friendly error when a page / template holds more sections than allowed. A page that already had more (saved
 *  under the old, higher limit) can still be saved as long as it does not grow, so existing stores are never locked out. */
export function assertSectionCount(count: number, previousCount = 0) {
  if (count > MAX_SECTIONS_PER_PAGE && count > previousCount) {
    throw new BadRequestException(`A page can have up to ${MAX_SECTIONS_PER_PAGE} sections`);
  }
}

/** Where the important part of an image sits — used as CSS `object-position` when the image has to be cropped. */
export const FOCAL_POINTS = ['top left', 'top', 'top right', 'left', 'center', 'right', 'bottom left', 'bottom', 'bottom right'] as const;
/** `default` = the section's own built-in ratio; `adapt` = show the whole image, no cropping. */
export const IMAGE_RATIOS = ['default', 'adapt', 'portrait', 'square', 'landscape'] as const;

function required(value: unknown, field: string): void {
  if (value === undefined || value === null || value === '') {
    throw new BadRequestException(`${field} is required`);
  }
}

/** An optional whole number (px) inside min..max. */
function assertWholeNumberInRange(value: unknown, min: number, max: number, field: string): void {
  if (value === undefined || value === null) return;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new BadRequestException(`${field} must be a whole number from ${min} to ${max}`);
  }
}

const PROMO_LAYOUTS = ['image-left', 'image-right', 'image-top', 'image-bottom', 'overlay'] as const;

/** Collection Columns: every size is a free whole number inside a wide range, every colour a #RRGGBB, every switch a boolean. */
const COLUMNS_NUMBERS: Record<string, [number, number]> = {
  columns: [1, 8], gap: [0, 200], rowGap: [0, 120], headingSize: [10, 120], headingGap: [0, 80], lineWidth: [0, 8], titleSize: [9, 48], priceSize: [9, 48],
  imageSize: [24, 320], imageRadius: [0, 200], titleLines: [1, 6], rowPadding: [0, 80], rowRadius: [0, 200], columnPadding: [0, 120], columnRadius: [0, 200], imageGap: [0, 60],
};
const COLUMNS_COLORS = ['headingColor', 'titleColor', 'priceColor', 'oldPriceColor', 'lineColor', 'dividerColor', 'rowBg', 'columnBg', 'badgeBg', 'badgeText', 'viewAllColor'];
const COLUMNS_FLAGS = ['showImage', 'showOldPrice', 'showBadge', 'showHeadingLine', 'rowDivider', 'columnBorder', 'showViewAll'];
const PRODUCT_SOURCES = ['collection', 'category', 'bestsellers', 'newArrivals', 'trending', 'onSale', 'manual'] as const;

function assertCollectionColumns(settings: Record<string, any>): void {
  for (const [k, [lo, hi]] of Object.entries(COLUMNS_NUMBERS)) assertWholeNumberInRange(settings[k], lo, hi, `settings.${k}`);
  for (const k of COLUMNS_COLORS) assertOptionalHex(settings[k], `settings.${k}`);
  for (const k of COLUMNS_FLAGS) {
    if (settings[k] !== undefined && typeof settings[k] !== 'boolean') throw new BadRequestException(`settings.${k} must be true or false`);
  }
  oneOf(settings.imagePosition, ['left', 'right', 'top'] as const, 'settings.imagePosition');
  oneOf(settings.align, ['left', 'center', 'right'] as const, 'settings.align');
  maxLen(settings.viewAllText, 40, 'settings.viewAllText');
}

function assertImageMosaic(settings: Record<string, any>): void {
  assertWholeNumberInRange(settings.columns, 1, 12, 'settings.columns');
  assertWholeNumberInRange(settings.mobileColumns, 1, 6, 'settings.mobileColumns');
  assertWholeNumberInRange(settings.gap, 0, 100, 'settings.gap');
  assertWholeNumberInRange(settings.rowHeight, 40, 1200, 'settings.rowHeight');
  assertWholeNumberInRange(settings.radius, 0, 200, 'settings.radius');
  oneOf(settings.fit, ['cover', 'contain'] as const, 'settings.fit');
  oneOf(settings.hover, ['none', 'zoom', 'dim'] as const, 'settings.hover');
  if (settings.fullWidth !== undefined && typeof settings.fullWidth !== 'boolean') throw new BadRequestException('settings.fullWidth must be true or false');
}

function assertMosaicImage(settings: Record<string, any>): void {
  if (settings.imageUrl) assertHttpsUrl(settings.imageUrl, 'imageUrl');
  assertLinkTarget(settings.link, 'link');
  assertWholeNumberInRange(settings.colSpan, 1, 12, 'colSpan');
  assertWholeNumberInRange(settings.rowSpan, 1, 12, 'rowSpan');
  maxLen(settings.alt, 150, 'alt');
  maxLen(settings.caption, 100, 'caption');
  oneOf(settings.focalPoint, FOCAL_POINTS, 'focalPoint');
}

/** A picked brand icon (name + saved SVG path) or an uploaded image: same three keys the footer's social links use, optionally prefixed. */
function assertPickedIcon(settings: Record<string, any>, prefix: '' | 'sep'): void {
  const key = (k: string) => (prefix ? prefix + k[0].toUpperCase() + k.slice(1) : k);
  const icon = settings[key('icon')];
  if (icon !== undefined && icon !== null && icon !== '' && !(typeof icon === 'string' && /^[a-z0-9-]{1,32}$/.test(icon))) {
    throw new BadRequestException(`${key('icon')} is not valid`);
  }
  assertIconPath(settings[key('iconPath')], key('iconPath'));
  const url = settings[key('iconUrl')];
  if (url) assertHttpsUrl(url, key('iconUrl'));
}

function assertCollectionColumn(settings: Record<string, any>): void {
  oneOf(settings.source, PRODUCT_SOURCES, 'source');
  for (const k of ['collectionId', 'categoryId'] as const) {
    if (settings[k] !== undefined && settings[k] !== null && typeof settings[k] !== 'string') throw new BadRequestException(`${k} must be text`);
  }
  if (settings.productIds !== undefined) {
    if (!Array.isArray(settings.productIds) || settings.productIds.length > 24 || settings.productIds.some((x: unknown) => typeof x !== 'string')) {
      throw new BadRequestException('productIds must be a list of up to 24 product ids');
    }
  }
  assertWholeNumberInRange(settings.limit, 1, 24, 'limit');
  maxLen(settings.heading, 80, 'heading');
  maxLen(settings.viewAllText, 40, 'viewAllText');
  assertOptionalHex(settings.bgColor, 'bgColor');
  assertOptionalHex(settings.headingColor, 'headingColor');
  if (settings.hideSoldOut !== undefined && typeof settings.hideSoldOut !== 'boolean') throw new BadRequestException('hideSoldOut must be true or false');
  if (settings.headingLinkOn !== undefined && typeof settings.headingLinkOn !== 'boolean') throw new BadRequestException('headingLinkOn must be true or false');
}

/** An optional #RRGGBB colour; empty means "use the theme's colour". */
function assertOptionalHex(value: unknown, field: string): void {
  if (value === undefined || value === null || value === '') return;
  if (typeof value !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(value)) throw new BadRequestException(`${field} must be a #RRGGBB colour`);
}

/** Grid columns: a whole number from 1 to 8 (the editor's Columns box). */
function assertColumns(value: unknown): void {
  if (value === undefined || value === null) return;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 8) {
    throw new BadRequestException('settings.columns must be a whole number from 1 to 8');
  }
}

export const TRUST_ICONS = ['truck', 'return', 'shield', 'lock', 'headset', 'award', 'gift', 'clock', 'leaf', 'heart', 'check', 'star'] as const;

// Sellers must not be stopped by tight text limits: every plain-text field gets at least this many characters (the request body cap still protects the server).
const MIN_TEXT_LIMIT = 1000;
function maxLen(value: unknown, max: number, field: string): void {
  if (max < MIN_TEXT_LIMIT && !/url|link|slug|anchor|color|colour|id$/i.test(field)) max = MIN_TEXT_LIMIT;
  if (typeof value === 'string' && value.length > max) {
    throw new BadRequestException(`${field} must be ${max} characters or fewer`);
  }
}

/** Seller rich text (paragraphs, headings, lists, links — stored as HTML by the editor, or older plain text). The storefront sanitises it
 *  again when it draws it; this is the save-time guard so an API call cannot store scripts, frames, forms or event handlers. */
function assertSafeRichText(value: unknown, field: string): void {
  if (value === undefined || value === null) return;
  if (typeof value !== 'string') throw new BadRequestException(`${field} must be text`);
  maxLen(value, 20000, field);
  if (/<\s*(script|iframe|object|embed|link|meta|base|form|style|svg)\b|\son[a-z]+\s*=|href\s*=\s*["']?\s*(javascript|data|vbscript)\s*:/i.test(value)) {
    throw new BadRequestException(`${field} cannot contain scripts, frames, forms, event handlers or unsafe links`);
  }
}

const FOOTER_COLUMN_BLOCKS = new Set(['footer_brand', 'footer_column', 'footer_text', 'footer_contact', 'footer_newsletter', 'footer_image', 'footer_app']);
const FOOTER_COLUMN_WIDTHS = ['auto', 'sixth', 'fifth', 'quarter', 'third', 'half', 'twothirds', 'threequarters', 'full'] as const;

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): void {
  if (value !== undefined && !allowed.includes(value as T)) {
    throw new BadRequestException(`${field} must be one of: ${allowed.join(', ')}`);
  }
}

/** Every image/external-link field on a seller storefront must be a real https:// URL from the real upload/authoring flow — this alone rules out `javascript:`/`data:`/relative-path injection. */
function assertHttpsUrl(value: unknown, field: string): void {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value)) {
    throw new BadRequestException(`${field} must be a valid https:// URL`);
  }
}

/** Optional play range + progress bar of a video: `<startKey>`/`<endKey>` in seconds (end after start), `<progressKey>` true/false. */
function assertVideoTrim(settings: Record<string, any>, where: string, startKey = 'videoStart', endKey = 'videoEnd', progressKey = 'showProgress'): void {
  for (const k of [startKey, endKey]) {
    const n = settings[k];
    if (n !== undefined && n !== null && n !== '' && (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 86400)) {
      throw new BadRequestException(`${where}: ${k} must be a number of seconds from 0 to 86400`);
    }
  }
  const s = settings[startKey], e = settings[endKey];
  if (typeof s === 'number' && typeof e === 'number' && e > 0 && e <= s) throw new BadRequestException(`${where}: ${endKey} must be later than ${startKey}`);
  if (settings[progressKey] !== undefined && typeof settings[progressKey] !== 'boolean') throw new BadRequestException(`${where}: ${progressKey} must be true or false`);
}

/** Look options of a BACKGROUND video (hero slide: prefix `video`, section background: prefix `backgroundVideo`). Empty = the default. */
function assertBackdropVideo(settings: Record<string, any>, prefix: string, where: string): void {
  for (const k of [`${prefix}Loop`, `${prefix}Autoplay`, `${prefix}Controls`]) {
    const v = settings[k];
    if (v !== undefined && v !== null && typeof v !== 'boolean') throw new BadRequestException(`${where}: ${k} must be true or false`);
  }
  const fit = settings[`${prefix}Fit`];
  if (fit !== undefined && fit !== null && fit !== '') oneOf(fit, ['cover', 'contain'] as const, `${where}.${prefix}Fit`);
}

/** Shared by every block that can carry a video: an uploaded (Cloudinary) file OR a plain https link, a https cover image, and boolean play switches. */
function assertVideoSource(settings: Record<string, any>, where: string): void {
  if (settings.videoFileUrl) {
    if (typeof settings.videoFileUrl !== 'string' || !/^https:\/\/res\.cloudinary\.com\//i.test(settings.videoFileUrl)) {
      throw new BadRequestException(`${where}: videoFileUrl must be an uploaded video file`);
    }
  }
  if (settings.videoUrl) {
    if (typeof settings.videoUrl !== 'string' || !/^https:\/\/[^\s"'<>\\]+$/i.test(settings.videoUrl) || settings.videoUrl.length > 2000) {
      throw new BadRequestException(`${where}: videoUrl must be a valid https:// video link`);
    }
  }
  if (settings.coverImageUrl) assertHttpsUrl(settings.coverImageUrl, `${where}.coverImageUrl`);
  oneOf(settings.aspectRatio, ['16:9', '4:3', '1:1', '21:9', '9:16'] as const, `${where}.aspectRatio`);
  for (const k of ['autoplay', 'loop', 'muted', 'showControls'] as const) {
    if (settings[k] !== undefined && typeof settings[k] !== 'boolean') throw new BadRequestException(`${where}: ${k} must be true or false`);
  }
  // The same player look options on every place a video can sit (Video section, text/blog video, Free Layout item).
  oneOf(settings.width, ['narrow', 'standard', 'wide', 'full'] as const, `${where}.width`);
  if (settings.corners) oneOf(settings.corners, ['none', 'small', 'medium', 'large'] as const, `${where}.corners`);
  oneOf(settings.fit, ['cover', 'contain'] as const, `${where}.fit`);
  if (settings.cornersPx !== undefined && settings.cornersPx !== null && (typeof settings.cornersPx !== 'number' || !Number.isFinite(settings.cornersPx) || settings.cornersPx < 0 || settings.cornersPx > 500)) {
    throw new BadRequestException(`${where}: cornersPx must be a number from 0 to 500`);
  }
  assertVideoTrim(settings, where);
}

// 'category'/'collection' let a nav link, footer link, or hero/image-with-text
// CTA point at the store's own category-browse or collection-detail page —
// see the Store Builder plan's Phase 4. Shape-only validation here (is a real
// id string present); the SERVICE layer (store-theme.service.ts,
// store-pages.service.ts) is responsible for confirming the referenced
// category/collection actually belongs to this store before saving — this
// validator has no DB access and never invents ownership guarantees it can't
// actually check.
export const LINK_TYPES = ['home', 'page', 'blog', 'search', 'external', 'category', 'collection', 'product', 'cart', 'account', 'faqs', 'bookings', 'email', 'phone', 'document'] as const;
/** Menu items only: a label that opens its dropdown on hover and goes nowhere on click. */
export const NAV_LINK_TYPES = [...LINK_TYPES, 'none'] as const;

/** Dynamic Sources — a `paragraph` block can bind to a real metafield
 *  (resolved at render time against whichever product a Product Template's
 *  sections are currently rendering for) instead of a static `text` value,
 *  via two flat scalar fields (`dynamicSourceNamespace`/`dynamicSourceKey`)
 *  rather than one nested object — matches the schema-driven settings
 *  editor's flat field model. See `PublicMetafieldsController`'s own doc
 *  comment — the read side has existed since the metafields system was
 *  built; this is the first real consumer. Only checks "both set or both
 *  absent" — whether they actually match a real `MetafieldDefinition` is a
 *  render-time concern (a stale/renamed reference just resolves to nothing,
 *  same "never throws, never a broken section" convention as
 *  `Section.colorSchemeId`). */
function assertDynamicSource(namespace: unknown, key: unknown, field: string): void {
  const hasNamespace = namespace !== undefined && namespace !== null && namespace !== '';
  const hasKey = key !== undefined && key !== null && key !== '';
  if (hasNamespace !== hasKey) {
    throw new BadRequestException(`${field}Namespace and ${field}Key must both be set together, or both left blank`);
  }
}

/**
 * Phase 9 — Dynamic Sources. Every place in the schema a section/block
 * settings object carries a `dynamicSourceNamespace`/`dynamicSourceKey`
 * pair (bare, unprefixed — safe since each of these 3 lives in its own
 * settings object with no sibling bindable field, see each site's own
 * comment): the `rich_text` SECTION's own `heading`, and the `heading`/
 * `paragraph` BLOCK's own `text`. Walked once here (not per-caller) so the
 * DB-aware existence/type-compatibility check (`MetafieldsService.
 * assertDynamicSourceBindingsValid`, called right after this file's pure
 * validation, same two-layer pattern Phase 8's `AppsService.
 * assertBlocksAllowed` established for app blocks) has one real list of
 * every binding a save actually contains, instead of re-deriving it.
 */
export function collectDynamicSourceBindings(sections: { type: string; settings?: Record<string, any>; blocks?: { type: string; settings?: Record<string, any> }[] }[]): { namespace: string; key: string }[] {
  const out: { namespace: string; key: string }[] = [];
  const push = (settings: Record<string, any> | undefined) => {
    if (settings?.dynamicSourceNamespace && settings?.dynamicSourceKey) {
      out.push({ namespace: settings.dynamicSourceNamespace, key: settings.dynamicSourceKey });
    }
  };
  for (const section of sections) {
    push(section.settings);
    walkBlocks(section.blocks as any[] | undefined, (block) => push(block.settings));
  }
  return out;
}

/** "Make the whole image a link" (Image Banner, Image with Text, Multicolumn, Multirow): an on/off switch and where it goes. */
function assertImageLink(settings: Record<string, any>): void {
  if (settings.imageLinkOn !== undefined && typeof settings.imageLinkOn !== 'boolean') throw new BadRequestException('imageLinkOn must be true or false');
  assertLinkTarget(settings.imageLink, 'imageLink');
}

export function assertLinkTarget(link: unknown, field: string): void {
  if (link === undefined || link === null) return;
  if (typeof link !== 'object') throw new BadRequestException(`${field} is invalid`);
  const l = link as Record<string, unknown>;
  oneOf(l.linkType, LINK_TYPES, `${field}.linkType`);
  if (l.linkType === 'page') required(l.pageSlug, `${field}.pageSlug`);
  if (l.linkType === 'external') assertHttpsUrl(l.url, `${field}.url`);
  if (l.linkType === 'category') required(l.categoryId, `${field}.categoryId`);
  if (l.linkType === 'collection') required(l.collectionId, `${field}.collectionId`);
  if (l.linkType === 'product') required(l.productId, `${field}.productId`);
  if (l.linkType === 'document') required(l.documentId, `${field}.documentId`);
}

// ── Section-level settings ──────────────────────────────────────────────────

/** "Design & visibility" settings every section may carry (rendered by each
 *  theme's section wrapper): show-on, full width, background image + overlay,
 *  anchor id and section-scoped custom CSS. All optional. */
/** Seller overrides for a theme's own words (labels, button text). Blank = theme default. */
const COPY_OVERRIDE_LIMITS: Record<string, number> = {
  eyebrow: 500, viewAllLabel: 200, placeholder: 300, buttonLabel: 200, successMessage: 1000, endedText: 300,
  nameLabel: 200, emailLabel: 200, phoneLabel: 200, messageLabel: 200, directionsLabel: 200,
};
function validateCopyOverrides(settings: Record<string, any>, prefix: string): void {
  if (settings.showEyebrow !== undefined && typeof settings.showEyebrow !== 'boolean') {
    throw new BadRequestException(`${prefix}.showEyebrow must be true or false`);
  }
  for (const [key, max] of Object.entries(COPY_OVERRIDE_LIMITS)) {
    const v = settings[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') throw new BadRequestException(`${prefix}.${key} must be text`);
    maxLen(v, max, `${prefix}.${key}`);
  }
}

/** Design v2 (all optional): phone values, gradient/video background, text style, entrance animation, sticky, and the "show when" rules. */
const COUNTRY_LIST = /^[A-Za-z]{2}([\s,;]+[A-Za-z]{2})*[\s,;]*$/;
const LANGUAGE_LIST = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?([\s,;]+[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?)*[\s,;]*$/;
function validateSectionDesignV2(settings: Record<string, any>): void {
  const numberIn = (key: string, max: number, min = 0) => {
    const n = settings[key];
    if (n !== undefined && n !== null && (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max)) {
      throw new BadRequestException(`settings.${key} must be a number between ${min} and ${max}`);
    }
  };
  for (const key of ['spacingTopMobile', 'spacingBottomMobile']) numberIn(key, 160, -160); // margins: may be negative
  for (const key of ['paddingTopMobile', 'paddingBottomMobile']) numberIn(key, 160);
  numberIn('gradientAngle', 360);
  numberIn('animationDelay', 60000);
  numberIn('animationDuration', 60000, 20);
  numberIn('stickyOffset', 300);
  assertVideoTrim(settings, 'settings', 'backgroundVideoStart', 'backgroundVideoEnd', 'backgroundVideoProgress');
  assertBackdropVideo(settings, 'backgroundVideo', 'settings');

  const video = settings.backgroundVideoUrl;
  if (video !== undefined && video !== null && video !== '') {
    assertHttpsUrl(video, 'settings.backgroundVideoUrl');
    maxLen(video, 2000, 'settings.backgroundVideoUrl');
    // no spaces, quotes, brackets or backslashes: it is placed into a <video src>
    if (!/^https:\/\/[^\s"'<>()\\]+$/i.test(video)) throw new BadRequestException('settings.backgroundVideoUrl contains characters that are not allowed in a link');
  }

  const choice = <T extends string>(key: string, allowed: readonly T[]) => {
    if (settings[key] === null) return;
    oneOf(settings[key], allowed, `settings.${key}`);
  };
  choice('textAlign', ['default', 'left', 'center', 'right'] as const);
  choice('textAlignMobile', ['default', 'left', 'center', 'right'] as const);
  choice('headingWeight', ['default', 'normal', 'medium', 'semibold', 'bold', 'black'] as const);
  choice('headingCase', ['default', 'uppercase', 'lowercase', 'capitalize', 'sentence', 'none'] as const);
  choice('eyebrowCase', ['default', 'uppercase', 'lowercase', 'capitalize', 'none'] as const);
  choice('animation', ['none', 'fade', 'slide-up', 'slide-left', 'slide-right', 'zoom'] as const);
  choice('animationSpeed', ['fast', 'normal', 'slow'] as const);

  if (settings.sticky !== undefined && settings.sticky !== null && typeof settings.sticky !== 'boolean') {
    throw new BadRequestException('settings.sticky must be true or false');
  }
  assertShowWhenRules(settings, 'settings.');
}

/** "Show when" rules (signed-in state, schedule, countries, languages): shared by sections and navigation items. All optional. */
export function assertShowWhenRules(obj: Record<string, any>, prefix: string): void {
  if (obj.showTo !== null) oneOf(obj.showTo, ['all', 'guests', 'customers'] as const, `${prefix}showTo`);
  for (const key of ['showFrom', 'showUntil'] as const) {
    const v = obj[key];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v !== 'string' || v.length > 40 || Number.isNaN(Date.parse(v))) {
      throw new BadRequestException(`${prefix}${key} must be a valid date and time`);
    }
  }
  for (const key of ['showCountries', 'hideCountries'] as const) {
    const v = obj[key];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v !== 'string' || v.length > 200 || !COUNTRY_LIST.test(v)) {
      throw new BadRequestException(`${prefix}${key} must be two-letter country codes separated by commas (e.g. PK, AE)`);
    }
  }
  const langs = obj.showLanguages;
  if (langs !== undefined && langs !== null && langs !== '') {
    if (typeof langs !== 'string' || langs.length > 100 || !LANGUAGE_LIST.test(langs)) {
      throw new BadRequestException(`${prefix}showLanguages must be language codes separated by commas (e.g. en, ur)`);
    }
  }
}

/** Rule-based product lists ("Featured products" with source "rules"): tags, vendors, price range, type, stock, sale, sort. All optional;
 *  `hideSoldOut` also applies to every other source. The storefront turns these into the public products query, which re-checks them. */
export const PRODUCT_RULE_SORTS = ['newest', 'oldest', 'best_selling', 'trending', 'price_asc', 'price_desc', 'title_asc', 'title_desc', 'best_rated'] as const;
function validateProductRules(settings: Record<string, any>): void {
  for (const key of ['hideSoldOut', 'ruleOnSale'] as const) {
    const v = settings[key];
    if (v !== undefined && v !== null && typeof v !== 'boolean') throw new BadRequestException(`settings.${key} must be true or false`);
  }
  if (settings.ruleSort !== null) oneOf(settings.ruleSort, PRODUCT_RULE_SORTS, 'settings.ruleSort');
  if (settings.ruleType !== null) oneOf(settings.ruleType, ['all', 'physical', 'digital'] as const, 'settings.ruleType');
  if (settings.ruleStock !== null) oneOf(settings.ruleStock, ['any', 'in_stock'] as const, 'settings.ruleStock');
  for (const key of ['ruleTags', 'ruleVendors'] as const) {
    const v = settings[key];
    if (v === undefined || v === null) continue;
    if (!Array.isArray(v) || v.length > 20) throw new BadRequestException(`settings.${key} must be a list of at most 20 values`);
    for (const item of v) {
      if (typeof item !== 'string' || !item.trim() || item.length > 60 || /[<>,]/.test(item)) {
        throw new BadRequestException(`settings.${key}: each value must be 1-60 characters, without commas or < >`);
      }
    }
  }
  for (const key of ['rulePriceMin', 'rulePriceMax'] as const) {
    const v = settings[key];
    if (v !== undefined && v !== null && v !== '' && (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1_000_000_000)) {
      throw new BadRequestException(`settings.${key} must be a number from 0 to 1,000,000,000`);
    }
  }
  const min = settings.rulePriceMin;
  const max = settings.rulePriceMax;
  if (typeof min === 'number' && typeof max === 'number' && min > max) throw new BadRequestException('The lowest price can not be higher than the highest price');
}

function validateCommonSectionDesign(settings: Record<string, any>): void {
  validateCopyOverrides(settings, 'settings');
  oneOf(settings.visibility, ['all', 'desktop', 'mobile', 'tablet', 'large', 'mobile-tablet'] as const, 'settings.visibility');
  if (settings.fullWidth !== undefined && typeof settings.fullWidth !== 'boolean') {
    throw new BadRequestException('settings.fullWidth must be true or false');
  }
  if (settings.backgroundImageUrl !== undefined && settings.backgroundImageUrl !== null && settings.backgroundImageUrl !== '') {
    assertHttpsUrl(settings.backgroundImageUrl, 'settings.backgroundImageUrl');
    maxLen(settings.backgroundImageUrl, 2000, 'settings.backgroundImageUrl');
  }
  const overlay = settings.backgroundOverlay;
  if (overlay !== undefined && overlay !== null && (typeof overlay !== 'number' || !Number.isFinite(overlay) || overlay < 0 || overlay > 80)) {
    throw new BadRequestException('settings.backgroundOverlay must be a number between 0 and 80');
  }
  for (const key of ['sectionBgColor', 'borderColor', 'gradientFrom', 'gradientTo', 'textColor', 'headingColor', 'catalogLabelColor', 'catalogFilterColor', 'catalogCountColor', 'catalogNameColor', 'elBtnBg', 'elBtnColor'] as const) {
    const c = settings[key];
    if (c !== undefined && c !== null && c !== '' && (typeof c !== 'string' || !/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(c))) {
      throw new BadRequestException(`settings.${key} must be a colour like #AABBCC`);
    }
  }
  for (const [key, min, max] of [['eyebrowSize', 4, 400], ['eyebrowSizeMobile', 4, 400], ['eyebrowWeight', 100, 900], ['eyebrowSpacing', -10, 100], ['elHeadingSize', 4, 1000], ['elHeadingSizeMobile', 4, 1000], ['elTextSize', 4, 400], ['elTextSizeMobile', 4, 400], ['elBtnFontSize', 4, 200], ['elBtnHeight', 24, 120], ['elBtnWidth', 60, 700], ['elBtnRadius', 0, 100]] as const) {
    const n = settings[key];
    if (n !== undefined && n !== null && (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max)) {
      throw new BadRequestException(`settings.${key} must be a number between ${min} and ${max}`);
    }
  }
  if (settings.elBtnFull !== undefined && settings.elBtnFull !== null && typeof settings.elBtnFull !== 'boolean') {
    throw new BadRequestException('settings.elBtnFull must be true or false');
  }
  for (const [key, max] of [['borderWidth', 8], ['borderRadius', 80]] as const) {
    const n = settings[key];
    if (n !== undefined && n !== null && (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > max)) {
      throw new BadRequestException(`settings.${key} must be a number between 0 and ${max}`);
    }
  }
  oneOf(settings.shadow, ['none', 'soft', 'medium', 'strong'] as const, 'settings.shadow');
  validateSectionDesignV2(settings);
  if (settings.anchorId !== undefined && settings.anchorId !== null && settings.anchorId !== '') {
    if (typeof settings.anchorId !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(settings.anchorId.trim())) {
      throw new BadRequestException('settings.anchorId may only use letters, numbers, - and _ (max 40)');
    }
  }
  if (settings.customCss !== undefined && settings.customCss !== null && settings.customCss !== '') {
    if (typeof settings.customCss !== 'string') throw new BadRequestException('settings.customCss must be text');
    maxLen(settings.customCss, 5000, 'settings.customCss');
    // Same rule as the theme-wide custom CSS: nothing that leaves the <style> tag or runs script.
    if (/</.test(settings.customCss) || /javascript\s*:/i.test(settings.customCss) || /expression\s*\(/i.test(settings.customCss)) {
      throw new BadRequestException('settings.customCss: script or HTML is not allowed');
    }
  }
}

/**
 * Generic rules for fields a THEME declares (the backend does not know the theme's schema): simple key names, at most 60
 * fields, text <= 5000 chars, finite numbers, booleans, null, short lists of text, and small plain objects (links,
 * image focal points) up to 2 levels, whole payload <= 20 KB. Themes must render text as text (React escapes).
 */
const THEME_FIELD_KEY = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const THEME_ITEM_KEY = /^[a-z][a-z0-9_.-]{0,59}$/;

function isThemeFieldValue(v: unknown, depth: number): boolean {
  if (v === null || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'string') return v.length <= 5000;
  if (depth >= 2) return false;
  if (Array.isArray(v)) return v.length <= 50 && v.every(x => isThemeFieldValue(x, depth + 1));
  if (typeof v === 'object') {
    const entries = Object.entries(v as Record<string, unknown>);
    return entries.length <= 30 && entries.every(([k, x]) => THEME_FIELD_KEY.test(k) && isThemeFieldValue(x, depth + 1));
  }
  return false;
}

function validateThemeFields(settings: Record<string, any>, idKey: 'sectionKey' | 'blockKey', path: string): void {
  const id = settings[idKey];
  if (typeof id !== 'string' || !THEME_ITEM_KEY.test(id)) throw new BadRequestException(`${path}.${idKey} must be a short lowercase key`);
  const entries = Object.entries(settings).filter(([k]) => k !== idKey && k !== 'contentItems');
  if (entries.length > 60) throw new BadRequestException(`${path}: too many fields`);
  for (const [k, v] of entries) {
    if (!THEME_FIELD_KEY.test(k) && !k.startsWith('copy')) throw new BadRequestException(`${path}.${k}: invalid field name`);
    if (!isThemeFieldValue(v, 0)) throw new BadRequestException(`${path}.${k}: unsupported or too large value`);
  }
  if (JSON.stringify(settings).length > 20000) throw new BadRequestException(`${path}: too much content`);
}

export function validateSectionSettings(type: SectionType, settings: Record<string, any>): void {
  maxLen(settings.heading, 120, 'settings.heading');
  // Space above/below is a margin and may be negative (pulls the section closer); inner space (padding) cannot be.
  for (const key of ['spacingTop', 'spacingBottom', 'paddingTop', 'paddingBottom'] as const) {
    const value = settings[key];
    const min = key.startsWith('spacing') ? -160 : 0;
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > 160)) {
      throw new BadRequestException(`settings.${key} must be a number between ${min} and 160`);
    }
  }
  validateCommonSectionDesign(settings);
  validateTextStyle(settings.textStyle, 'settings.textStyle');
  validateTextStyle(settings.headingStyle, 'settings.headingStyle');
  validateCardLook(settings.cardLook, 'settings.cardLook');
  validateBadgeStyle(settings.eyebrowBadge, 'settings.eyebrowBadge');
  // Free content layer: any number of positioned items, on EVERY section type.
  assertContentItems(settings.contentItems, { assertLink: assertLinkTarget });

  switch (type) {
    case 'hero': {
      const s = settings as HeroSectionSettings;
      oneOf(s.heightPreset, ['small', 'medium', 'large', 'adapt', 'custom'] as const, 'settings.heightPreset');
      oneOf(s.mobileHeightPreset, ['same', 'small', 'medium', 'large', 'adapt', 'custom'] as const, 'settings.mobileHeightPreset');
      oneOf(s.imageFit, ['fill', 'whole'] as const, 'settings.imageFit');
      assertWholeNumberInRange(s.customHeight, 20, 5000, 'settings.customHeight');
      assertWholeNumberInRange(s.mobileCustomHeight, 20, 5000, 'settings.mobileCustomHeight');
      assertWholeNumberInRange(s.maxWidth, 320, 2400, 'settings.maxWidth');
      oneOf(s.bannerWidth, ['contained', 'full', 'screen'] as const, 'settings.bannerWidth');
      assertWholeNumberInRange(s.gapTop, 0, 200, 'settings.gapTop');
      assertWholeNumberInRange(s.gapSide, 0, 200, 'settings.gapSide');
      assertWholeNumberInRange(s.cornerRadius, 0, 80, 'settings.cornerRadius');
      oneOf(s.mobileTextLayout, ['overlay', 'below'] as const, 'settings.mobileTextLayout');
      oneOf(s.pagination, ['dots', 'counter', 'none'] as const, 'settings.pagination');
      oneOf(s.transition, ['slide', 'fade'] as const, 'settings.transition');
      oneOf((s as any).arrowStyle, ['circle', 'square', 'plain'] as const, 'settings.arrowStyle');
      oneOf((s as any).paginationPosition, ['auto', 'left', 'center', 'right'] as const, 'settings.paginationPosition');
      for (const key of ['autoplay', 'showArrows', 'showPauseButton', 'arrowsOnPhone', 'pauseOnHover'] as const) {
        if (s[key] !== undefined && typeof s[key] !== 'boolean') {
          throw new BadRequestException(`settings.${key} must be true or false`);
        }
      }
      if (s.autoplaySeconds !== undefined
        && (typeof s.autoplaySeconds !== 'number' || !Number.isFinite(s.autoplaySeconds) || s.autoplaySeconds < 1 || s.autoplaySeconds > 600)) {
        throw new BadRequestException('settings.autoplaySeconds must be a number between 1 and 600');
      }
      break;
    }
    case 'rich_text': {
      const s = settings as RichTextSectionSettings;
      oneOf(s.alignment, ['left', 'center', 'right'] as const, 'settings.alignment');
      // Dynamic Sources — the section's own heading can bind to a real
      // metafield too (a section SETTING, not a block one), same
      // presence-pairing check `paragraph`'s block-level binding already
      // uses. `settings.heading` itself stays optional either way (a
      // rich_text section's heading was always optional).
      assertDynamicSource(s.dynamicSourceNamespace, s.dynamicSourceKey, 'dynamicSource');
      break;
    }
    case 'featured_products': {
      const s = settings as FeaturedProductsSectionSettings;
      required(s.source, 'settings.source');
      oneOf(s.source, ['manual', 'category', 'collection', 'bestsellers', 'newArrivals', 'trending', 'pinned', 'onSale', 'rules'] as const, 'settings.source');
      validateProductRules(settings);
      // A category / collection source may be saved while the seller is still choosing (the editor
      // autosaves the moment the source changes): nothing picked yet = the section shows nothing on the store.
      // The seller can pick several; the older single `categoryId` / `collectionId` keeps working.
      for (const k of ['categoryIds', 'collectionIds'] as const) {
        const list = (settings as Record<string, unknown>)[k];
        if (list === undefined || list === null) continue;
        if (!Array.isArray(list) || list.some((id: unknown) => typeof id !== 'string')) {
          throw new BadRequestException(`settings.${k} must be a list of ids`);
        }
        if (list.length > 12) throw new BadRequestException(`settings.${k} cannot exceed 12 items`);
      }
      // Hand-picked (or the older pin list): an empty pick is allowed while the
      // seller is still choosing: the section then shows nothing on the storefront (never "all products").
      if (s.productIds !== undefined && s.productIds !== null) {
        if (!Array.isArray(s.productIds) || s.productIds.some((id: unknown) => typeof id !== 'string')) {
          throw new BadRequestException('settings.productIds must be a list of product ids');
        }
        if (s.productIds.length > 24) throw new BadRequestException('settings.productIds cannot exceed 24 products');
      }
      if (s.limit !== undefined && (typeof s.limit !== 'number' || s.limit < 1 || s.limit > 24)) {
        throw new BadRequestException('settings.limit must be between 1 and 24');
      }
      if (settings.sideBannerOn !== undefined && typeof settings.sideBannerOn !== 'boolean') throw new BadRequestException('settings.sideBannerOn must be true or false');
      if (settings.sideBannerImage) assertHttpsUrl(settings.sideBannerImage, 'settings.sideBannerImage');
      maxLen(settings.sideBannerHeading, 80, 'settings.sideBannerHeading');
      maxLen(settings.sideBannerButton, 40, 'settings.sideBannerButton');
      oneOf(settings.sideBannerPosition, ['left', 'right', 'top', 'bottom'] as const, 'settings.sideBannerPosition');
      assertLinkTarget(settings.sideBannerLink, 'settings.sideBannerLink');
      // Side banner, full control: every field is optional and an unset one keeps the original look.
      maxLen(settings.sideBannerEyebrow, 60, 'settings.sideBannerEyebrow');
      maxLen(settings.sideBannerText, 240, 'settings.sideBannerText');
      maxLen(settings.sideBannerButton2, 40, 'settings.sideBannerButton2');
      assertLinkTarget(settings.sideBannerLink2, 'settings.sideBannerLink2');
      assertWholeNumberInRange(settings.sideBannerSpan, 1, 6, 'settings.sideBannerSpan');
      oneOf(settings.sideBannerFit, ['full', 'fill'] as const, 'settings.sideBannerFit');
      if (settings.sideBannerImages !== undefined) {
        if (!Array.isArray(settings.sideBannerImages) || settings.sideBannerImages.length > 5) throw new BadRequestException('settings.sideBannerImages must be a list of up to 5 pictures');
        settings.sideBannerImages.forEach((u: unknown) => assertHttpsUrl(u, 'settings.sideBannerImages'));
      }
      oneOf(settings.sideBannerHeight, ['match', 'picture', 'custom'] as const, 'settings.sideBannerHeight');
      if (settings.sideBannerStickyText !== undefined && typeof settings.sideBannerStickyText !== 'boolean') throw new BadRequestException('settings.sideBannerStickyText must be true or false');
      assertWholeNumberInRange(settings.sideBannerHeightPx, 120, 1400, 'settings.sideBannerHeightPx');
      assertWholeNumberInRange(settings.sideBannerOverlay, 0, 90, 'settings.sideBannerOverlay');
      assertWholeNumberInRange(settings.sideBannerRadius, 0, 80, 'settings.sideBannerRadius');
      assertWholeNumberInRange(settings.sideBannerHeadingSize, 12, 96, 'settings.sideBannerHeadingSize');
      assertWholeNumberInRange(settings.sideBannerTextSize, 10, 40, 'settings.sideBannerTextSize');
      assertWholeNumberInRange(settings.sideBannerGap, 0, 120, 'settings.sideBannerGap');
      oneOf(settings.sideBannerAlign, ['left', 'center', 'right'] as const, 'settings.sideBannerAlign');
      oneOf(settings.sideBannerValign, ['top', 'center', 'bottom'] as const, 'settings.sideBannerValign');
      oneOf(settings.sideBannerButtonStyle, ['solid', 'outline', 'link'] as const, 'settings.sideBannerButtonStyle');
      oneOf(settings.sideBannerMobile, ['above', 'below', 'hide'] as const, 'settings.sideBannerMobile');
      if (settings.sideBannerWholeLink !== undefined && typeof settings.sideBannerWholeLink !== 'boolean') throw new BadRequestException('settings.sideBannerWholeLink must be true or false');
      assertOptionalHex(settings.sideBannerBg, 'sideBannerBg');
      assertOptionalHex(settings.sideBannerTextColor, 'sideBannerTextColor');
      assertOptionalHex(settings.sideBannerOverlayColor, 'sideBannerOverlayColor');
      assertOptionalHex(settings.sideBannerButtonBg, 'sideBannerButtonBg');
      assertOptionalHex(settings.sideBannerButtonText, 'sideBannerButtonText');
      assertColumns(s.columns);
      oneOf((s as any).tileStyle, ['card', 'simple'] as const, 'settings.tileStyle');
      oneOf((s as any).imageRatio, IMAGE_RATIOS, 'settings.imageRatio');
      oneOf((s as any).textAlign, ['left', 'center'] as const, 'settings.textAlign');
      if ((s as any).showArrows !== undefined && typeof (s as any).showArrows !== 'boolean') throw new BadRequestException('settings.showArrows must be true or false');
      break;
    }
    case 'product_catalog': {
      const s = settings as ProductCatalogSectionSettings;
      oneOf(s.defaultSort, ['newest', 'price_asc', 'price_desc', 'best_rated', 'best_selling'] as const, 'settings.defaultSort');
      assertColumns(s.columns);
      if (s.showFilters !== undefined && typeof s.showFilters !== 'boolean') {
        throw new BadRequestException('settings.showFilters must be a boolean');
      }
      // Optional merchandising filter — at most one of the two (a catalog
      // scoped to both a category AND a collection at once isn't a
      // meaningful combination in this builder, and would silently mean
      // "intersection" to the reader when nothing computes that).
      if (s.categoryId !== undefined && typeof s.categoryId !== 'string') {
        throw new BadRequestException('settings.categoryId must be a string');
      }
      if (s.collectionId !== undefined && typeof s.collectionId !== 'string') {
        throw new BadRequestException('settings.collectionId must be a string');
      }
      if (s.categoryId && s.collectionId) {
        throw new BadRequestException('settings.categoryId and settings.collectionId cannot both be set');
      }
      break;
    }
    case 'featured_category_grid': {
      const s = settings as FeaturedCategoryGridSectionSettings;
      // Empty is allowed (a freshly added section, Shopify-style); it renders nothing until filled.
      if (s.categoryIds !== undefined && !Array.isArray(s.categoryIds)) {
        throw new BadRequestException('settings.categoryIds must be a list');
      }
      if (!Array.isArray(s.categoryIds)) s.categoryIds = [];
      if (s.categoryIds.length > 12) throw new BadRequestException('settings.categoryIds cannot exceed 12 categories');
      // Optional per-card choices (own title / photo / link). Anything the seller leaves out falls back to the category itself.
      const tiles = (s as { tiles?: unknown }).tiles;
      if (tiles !== undefined && tiles !== null) {
        if (!Array.isArray(tiles) || tiles.length > 12) throw new BadRequestException('settings.tiles must be a list of up to 12 cards');
        tiles.forEach((raw: unknown, i: number) => {
          if (!raw || typeof raw !== 'object') throw new BadRequestException(`settings.tiles[${i}] is invalid`);
          const t = raw as Record<string, unknown>;
          if (typeof t.categoryId !== 'string' || !t.categoryId) throw new BadRequestException(`settings.tiles[${i}].categoryId is required`);
          if (t.title !== undefined && t.title !== null) maxLen(t.title, 80, `settings.tiles[${i}].title`);
          if (t.imageUrl !== undefined && t.imageUrl !== null && t.imageUrl !== '') assertHttpsUrl(t.imageUrl, `settings.tiles[${i}].imageUrl`);
          assertLinkTarget(t.link, `settings.tiles[${i}].link`);
        });
      }
      assertColumns(s.columns);
      oneOf(s.imageRatio, IMAGE_RATIOS, 'settings.imageRatio');
      break;
    }
    case 'trust_badges':
      break; // content lives entirely in trust_badge_item blocks
    case 'blog_posts': {
      const s = settings as BlogPostsSectionSettings;
      if (s.limit !== undefined && (typeof s.limit !== 'number' || s.limit < 1 || s.limit > 12)) {
        throw new BadRequestException('settings.limit must be between 1 and 12');
      }
      oneOf(s.imageRatio, IMAGE_RATIOS, 'settings.imageRatio');
      break;
    }
    case 'newsletter': {
      const s = settings as NewsletterSectionSettings;
      maxLen(s.subtext, 200, 'settings.subtext');
      break;
    }
    case 'metaobject_list': {
      const s = settings as MetaobjectListSectionSettings;
      required(s.metaobjectType, 'settings.metaobjectType');
      break;
    }
    case 'video': {
      const s = settings as VideoSectionSettings;
      // Either an uploaded file (our own Cloudinary-hosted https URL) or a YouTube/Vimeo link.
      if (s.videoFileUrl) {
        if (typeof s.videoFileUrl !== 'string' || !/^https:\/\/res\.cloudinary\.com\//i.test(s.videoFileUrl)) {
          throw new BadRequestException('settings.videoFileUrl must be an uploaded video file');
        }
      } else if (s.videoUrl) {
        // Empty is allowed (a freshly added section); it renders nothing until a video is set.
        // Any https link: YouTube/Vimeo play as an embed, anything else as a direct video file.
        if (typeof s.videoUrl !== 'string' || !/^https:\/\/[^\s]+$/i.test(s.videoUrl)) {
          throw new BadRequestException('settings.videoUrl must be a valid https:// video link, or upload a video file');
        }
      }
      oneOf(s.aspectRatio, ['16:9', '4:3', '1:1', '21:9', '9:16'] as const, 'settings.aspectRatio');
      oneOf(s.width, ['narrow', 'standard', 'wide', 'full'] as const, 'settings.width');
      if (s.corners) oneOf(s.corners, ['none', 'small', 'medium', 'large'] as const, 'settings.corners');
      if (s.cornersPx !== undefined && s.cornersPx !== null && (typeof s.cornersPx !== 'number' || !Number.isFinite(s.cornersPx) || s.cornersPx < 0 || s.cornersPx > 500)) throw new BadRequestException('settings.cornersPx must be a number from 0 to 500');
      oneOf(s.fit, ['cover', 'contain'] as const, 'settings.fit');
      if (s.coverImageUrl) assertHttpsUrl(s.coverImageUrl, 'settings.coverImageUrl');
      for (const k of ['autoplay', 'loop', 'muted', 'showControls'] as const) {
        if (s[k] !== undefined && typeof s[k] !== 'boolean') throw new BadRequestException(`settings.${k} must be true or false`);
      }
      maxLen(s.caption, 200, 'settings.caption');
      assertVideoTrim(settings, 'settings');
      break;
    }
    case 'map': {
      const s = settings as MapSectionSettings;
      // Empty is allowed (a freshly added section); it renders nothing until an address or embed link is set.
      maxLen(s.address, 300, 'settings.address');
      if (s.embedUrl !== undefined && s.embedUrl !== null && s.embedUrl !== '') {
        if (typeof s.embedUrl !== 'string') throw new BadRequestException('settings.embedUrl must be text');
        // The seller may paste Google's whole <iframe> code: keep only its src, so nothing else can ever be stored.
        const fromIframe = /<iframe\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/i.exec(s.embedUrl);
        const src = (fromIframe ? fromIframe[1] : s.embedUrl).trim().replace(/&amp;/g, '&');
        if (src.length > 2000 || !/^https:\/\/www\.google\.com\/maps\/embed\?[^\s"'<>]+$/i.test(src)) {
          throw new BadRequestException('The embed code must come from Google Maps: open the place, then Share, then Embed a map, then Copy HTML');
        }
        s.embedUrl = src;
      }
      if (s.zoom !== undefined && (typeof s.zoom !== 'number' || !Number.isInteger(s.zoom) || s.zoom < 3 || s.zoom > 20)) {
        throw new BadRequestException('settings.zoom must be a whole number from 3 to 20');
      }
      oneOf(s.mapType, ['roadmap', 'satellite'] as const, 'settings.mapType');
      oneOf(s.width, ['narrow', 'standard', 'wide', 'full'] as const, 'settings.width');
      if (s.corners) oneOf(s.corners, ['none', 'small', 'medium', 'large'] as const, 'settings.corners');
      if (s.cornersPx !== undefined && s.cornersPx !== null && (typeof s.cornersPx !== 'number' || !Number.isFinite(s.cornersPx) || s.cornersPx < 0 || s.cornersPx > 500)) throw new BadRequestException('settings.cornersPx must be a number from 0 to 500');
      assertWholeNumberInRange(s.height, 150, 1000, 'settings.height');
      assertWholeNumberInRange(s.heightMobile, 150, 800, 'settings.heightMobile');
      oneOf(s.cardPosition, ['none', 'overlay-left', 'overlay-right', 'below', 'beside-left', 'beside-right'] as const, 'settings.cardPosition');
      maxLen(s.cardTitle, 80, 'settings.cardTitle');
      maxLen(s.cardText, 400, 'settings.cardText');
      maxLen(s.phone, 40, 'settings.phone');
      maxLen(s.email, 120, 'settings.email');
      maxLen(s.hours, 200, 'settings.hours');
      maxLen(s.directionsLabel, 40, 'settings.directionsLabel');
      maxLen(s.caption, 200, 'settings.caption');
      for (const k of ['grayscale', 'border', 'showDirections'] as const) {
        if (s[k] !== undefined && typeof s[k] !== 'boolean') throw new BadRequestException(`settings.${k} must be true or false`);
      }
      break;
    }
    case 'image_with_text':
      break;
    case 'testimonials': {
      oneOf(settings.layout, ['grid', 'carousel'] as const, 'settings.layout');
      if (settings.columns !== undefined) assertColumns(settings.columns);
      oneOf(settings.textAlign, ['left', 'center', 'right'] as const, 'settings.textAlign');
      oneOf(settings.imagePosition, ['top', 'left', 'right', 'bottom', 'none'] as const, 'settings.imagePosition');
      oneOf(settings.pagination, ['dots', 'none'] as const, 'settings.pagination');
      oneOf(settings.transition, ['slide', 'fade'] as const, 'settings.transition');
      if (settings.autoplaySeconds !== undefined && (!Number.isInteger(settings.autoplaySeconds) || settings.autoplaySeconds < 1 || settings.autoplaySeconds > 600)) {
        throw new BadRequestException('settings.autoplaySeconds must be a whole number from 1 to 600');
      }
      break;
    }
    case 'faq':
      // Questions from the section's blocks, or the store's own FAQ list.
      oneOf(settings.source, ['blocks', 'store'] as const, 'settings.source');
      break;
    case 'documents_grid': {
      // The store's Documents library. `category` empty = every category.
      if (settings.category !== undefined && settings.category !== '') {
        oneOf(settings.category, STORE_DOCUMENT_CATEGORIES as unknown as string[], 'settings.category');
      }
      assertColumns(settings.columns);
      break;
    }
    case 'feature_list':
    case 'team_grid':
    case 'stats_counter':
    case 'store_locations':
      break; // content lives entirely in blocks, no section-level settings beyond heading
    case 'gallery_grid': {
      assertColumns(settings.columns);
      oneOf(settings.imageRatio, IMAGE_RATIOS, 'settings.imageRatio');
      break;
    }
    case 'layout_grid': {
      assertColumns(settings.columns);
      if (settings.template !== undefined && settings.template !== null) oneOf(settings.template, ['equal', '1-2', '2-1', '1-2-1', '1-3', '3-1', '2-1-1', '1-1-2'] as const, 'settings.template');
      if (settings.gap !== undefined && (typeof settings.gap !== 'number' || settings.gap < 0 || settings.gap > 120)) throw new BadRequestException('settings.gap must be between 0 and 120');
      if (settings.verticalAlign !== undefined && settings.verticalAlign !== null) oneOf(settings.verticalAlign, ['start', 'center', 'end', 'stretch'] as const, 'settings.verticalAlign');
      if (settings.textTone !== undefined && settings.textTone !== null) oneOf(settings.textTone, ['auto', 'light', 'dark'] as const, 'settings.textTone');
      if (settings.maxWidth !== undefined && settings.maxWidth !== null && (typeof settings.maxWidth !== 'number' || settings.maxWidth < 320 || settings.maxWidth > 2400)) throw new BadRequestException('settings.maxWidth must be between 320 and 2400');
      break;
    }
    case 'hero_split': {
      assertWholeNumberInRange(settings.sideWidth, 15, 60, 'settings.sideWidth');
      assertWholeNumberInRange(settings.sideCount, 1, 3, 'settings.sideCount');
      assertWholeNumberInRange(settings.gap, 0, 80, 'settings.gap');
      assertWholeNumberInRange(settings.height, 200, 900, 'settings.height');
      assertWholeNumberInRange(settings.mobileHeight, 160, 700, 'settings.mobileHeight');
      assertWholeNumberInRange(settings.radius, 0, 60, 'settings.radius');
      assertWholeNumberInRange(settings.maxWidth, 320, 2400, 'settings.maxWidth');
      oneOf(settings.sideLayout, ['stack', 'row'] as const, 'settings.sideLayout');
      oneOf(settings.pagination, ['dots', 'counter', 'none'] as const, 'settings.pagination');
      oneOf(settings.bannerWidth, ['contained', 'full', 'screen'] as const, 'settings.bannerWidth');
      oneOf(settings.imageFit, ['fill', 'whole'] as const, 'settings.imageFit');
      oneOf(settings.transition, ['slide', 'fade'] as const, 'settings.transition');
      oneOf(settings.arrowStyle, ['circle', 'square', 'plain'] as const, 'settings.arrowStyle');
      oneOf(settings.paginationPosition, ['auto', 'left', 'center', 'right'] as const, 'settings.paginationPosition');
      assertWholeNumberInRange(settings.gapTop, 0, 200, 'settings.gapTop');
      assertWholeNumberInRange(settings.gapSide, 0, 200, 'settings.gapSide');
      oneOf(settings.heightPreset, ['adapt', 'small', 'medium', 'large', 'custom'] as const, 'settings.heightPreset');
      oneOf(settings.mobileHeightPreset, ['same', 'adapt', 'small', 'medium', 'large', 'custom'] as const, 'settings.mobileHeightPreset');
      oneOf(settings.mobileTextLayout, ['overlay', 'below'] as const, 'settings.mobileTextLayout');
      assertWholeNumberInRange(settings.customHeight, 150, 1400, 'settings.customHeight');
      assertWholeNumberInRange(settings.mobileCustomHeight, 120, 1000, 'settings.mobileCustomHeight');
      for (const key of ['autoplay', 'showArrows', 'sideSlider', 'stackOnMobile', 'pauseOnHover', 'showPauseButton', 'arrowsOnPhone'] as const) {
        if (settings[key] !== undefined && typeof settings[key] !== 'boolean') throw new BadRequestException(`settings.${key} must be true or false`);
      }
      if (settings.autoplaySeconds !== undefined && (typeof settings.autoplaySeconds !== 'number' || settings.autoplaySeconds < 1 || settings.autoplaySeconds > 600)) {
        throw new BadRequestException('settings.autoplaySeconds must be a number between 1 and 600');
      }
      break;
    }
    case 'related_products': {
      oneOf(settings.source, ['related', 'complementary', 'category', 'collection', 'manual'] as const, 'settings.source');
      if (settings.productIds !== undefined) {
        if (!Array.isArray(settings.productIds) || settings.productIds.length > 24 || settings.productIds.some((x: unknown) => typeof x !== 'string')) {
          throw new BadRequestException('settings.productIds must be a list of up to 24 product ids');
        }
      }
      // Nothing picked yet is allowed (the editor autosaves while the seller is choosing): the section then shows nothing.
      for (const k of ['categoryIds', 'collectionIds'] as const) {
        const list = settings[k];
        if (list === undefined || list === null) continue;
        if (!Array.isArray(list) || list.some((id: unknown) => typeof id !== 'string')) throw new BadRequestException(`settings.${k} must be a list of ids`);
        if (list.length > 12) throw new BadRequestException(`settings.${k} cannot exceed 12 items`);
      }
      assertColumns(settings.columns);
      const limit = settings.limit;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 2 || limit > 12)) {
        throw new BadRequestException('settings.limit must be a whole number from 2 to 12');
      }
      break;
    }
    case 'booking': {
      maxLen(settings.intro, 300, 'settings.intro');
      maxLen(settings.buttonLabel, 30, 'settings.buttonLabel');
      oneOf(settings.layout, ['grid', 'list', 'banner', 'quick'] as const, 'settings.layout');
      if (settings.limit !== undefined && (!Number.isInteger(settings.limit) || settings.limit < 1 || settings.limit > 12)) {
        throw new BadRequestException('settings.limit must be a whole number from 1 to 12');
      }
      if (settings.serviceIds !== undefined) {
        if (!Array.isArray(settings.serviceIds) || settings.serviceIds.length > 12 || settings.serviceIds.some((x: unknown) => typeof x !== 'string' || !/^[a-f0-9]{24}$/i.test(x))) {
          throw new BadRequestException('settings.serviceIds must be up to 12 service ids');
        }
      }
      for (const k of ['showPrice', 'showDuration'] as const) {
        if (settings[k] !== undefined && typeof settings[k] !== 'boolean') throw new BadRequestException(`settings.${k} must be true or false`);
      }
      break;
    }
    case 'contact_form': {
      maxLen(settings.intro, 300, 'settings.intro');
      maxLen(settings.buttonLabel, 30, 'settings.buttonLabel');
      maxLen(settings.successMessage, 200, 'settings.successMessage');
      if (settings.showPhone !== undefined && typeof settings.showPhone !== 'boolean') {
        throw new BadRequestException('settings.showPhone must be true or false');
      }
      validateContactFormSettings(settings);
      validateContactCardSettings(settings);
      validateContactFormLook(settings);
      break;
    }
    case 'review_form':
      maxLen(settings.intro, 300, 'settings.intro');
      if (settings.fields !== undefined) validateReviewFields(settings.fields);
      break;
    case 'customer_reviews': {
      oneOf(settings.source, ['selected', 'all'] as const, 'settings.source');
      oneOf(settings.kind, ['all', 'store', 'product'] as const, 'settings.kind');
      oneOf(settings.layout, ['grid', 'list'] as const, 'settings.layout');
      if (settings.minRating !== undefined && (!Number.isInteger(settings.minRating) || settings.minRating < 1 || settings.minRating > 5)) {
        throw new BadRequestException('settings.minRating must be a whole number from 1 to 5');
      }
      if (settings.limit !== undefined && (!Number.isInteger(settings.limit) || settings.limit < 1 || settings.limit > 24)) {
        throw new BadRequestException('settings.limit must be a whole number from 1 to 24');
      }
      for (const k of ['showSummary', 'showVerified', 'showProduct', 'showDate', 'showReply'] as const) {
        if (settings[k] !== undefined && typeof settings[k] !== 'boolean') throw new BadRequestException(`settings.${k} must be true or false`);
      }
      break;
    }
    case 'contact_info':
      validateContactCardSettings(settings);
      break;
    case 'divider':
      oneOf(settings.style, ['line', 'space'] as const, 'settings.style');
      if (settings.height !== undefined && (typeof settings.height !== 'number' || settings.height < 0 || settings.height > 160)) {
        throw new BadRequestException('settings.height must be a number between 0 and 160');
      }
      break;
    case 'multirow':
      oneOf(settings.imageRatio, IMAGE_RATIOS, 'settings.imageRatio');
      if (settings.alternate !== undefined && typeof settings.alternate !== 'boolean') throw new BadRequestException('settings.alternate must be true or false');
      break;
    case 'collage':
      oneOf(settings.layout, ['left', 'right'] as const, 'settings.layout');
      break;
    case 'featured_product':
      if (settings.productIds !== undefined && settings.productIds !== null
        && (!Array.isArray(settings.productIds) || settings.productIds.length > 1 || settings.productIds.some((id: unknown) => typeof id !== 'string'))) {
        throw new BadRequestException('settings.productIds must hold at most one product id');
      }
      maxLen(settings.buttonLabel, 30, 'settings.buttonLabel');
      break;
    case 'spotlight_product': {
      if (settings.productIds !== undefined && settings.productIds !== null
        && (!Array.isArray(settings.productIds) || settings.productIds.length > 1 || settings.productIds.some((id: unknown) => typeof id !== 'string'))) {
        throw new BadRequestException('settings.productIds must hold at most one product id');
      }
      for (const [k, lim] of [['heading', 120], ['description', 600], ['buttonLabel', 30], ['secondButtonLabel', 30], ['priceNote', 40], ['footnote', 160], ['stickerText', 12], ['stickerRingText', 60]] as const) maxLen(settings[k], lim, `settings.${k}`);
      if (settings.secondButtonLink) assertLinkTarget(settings.secondButtonLink, 'settings.secondButtonLink');
      assertOptionalImageUrl(settings.imageUrl, 'settings.imageUrl');
      const nums: Record<string, [number, number]> = { cardTilt: [-30, 30], cardShadowX: [-60, 60], cardShadowY: [-60, 60], cardRadius: [0, 80], cardBorderWidth: [0, 12], stickerSize: [40, 300], stickerRotate: [-180, 180], tileColumns: [1, 4] };
      for (const [k, [lo, hi]] of Object.entries(nums)) {
        const v = settings[k];
        if (v !== undefined && v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi)) throw new BadRequestException(`settings.${k} must be a number between ${lo} and ${hi}`);
      }
      for (const k of ['cardBg', 'cardShadowColor', 'cardBorderColor', 'stickerBg', 'stickerColor']) {
        const v = settings[k];
        if (v !== undefined && v !== null && (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v))) throw new BadRequestException(`settings.${k} must be a colour like #112233`);
      }
      for (const k of ['straightenOnHover', 'stickerSpin', 'showCaption', 'showDescription', 'showPrice']) {
        if (settings[k] !== undefined && settings[k] !== null && typeof settings[k] !== 'boolean') throw new BadRequestException(`settings.${k} must be true or false`);
      }
      if (settings.stickerPosition !== undefined && settings.stickerPosition !== null) oneOf(settings.stickerPosition, ['top-right', 'top-left', 'bottom-right', 'bottom-left'] as const, 'settings.stickerPosition');
      if (settings.photoSide !== undefined && settings.photoSide !== null) oneOf(settings.photoSide, ['left', 'right'] as const, 'settings.photoSide');
      break;
    }
    case 'collection_banner':
      if (settings.collectionId !== undefined && settings.collectionId !== null && typeof settings.collectionId !== 'string') {
        throw new BadRequestException('settings.collectionId must be text');
      }
      for (const k of ['showImage', 'showDescription'] as const) {
        if (settings[k] !== undefined && typeof settings[k] !== 'boolean') throw new BadRequestException(`settings.${k} must be true or false`);
      }
      break;
    case 'recently_viewed':
      if (settings.limit !== undefined && (!Number.isInteger(settings.limit) || settings.limit < 2 || settings.limit > 12)) {
        throw new BadRequestException('settings.limit must be a whole number from 2 to 12');
      }
      assertColumns(settings.columns);
      break;
    case 'collection_list': {
      assertColumns(settings.columns);
      const limit = settings.limit;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 24)) {
        throw new BadRequestException('settings.limit must be a whole number from 1 to 24');
      }
      oneOf(settings.imageRatio, IMAGE_RATIOS, 'settings.imageRatio');
      oneOf(settings.layout, ['grid', 'carousel'] as const, 'settings.layout');
      oneOf(settings.tileStyle, ['card', 'simple'] as const, 'settings.tileStyle');
      oneOf(settings.imageShape, ['theme', 'rounded', 'circle'] as const, 'settings.imageShape');
      oneOf(settings.textAlign, ['left', 'center'] as const, 'settings.textAlign');
      oneOf(settings.cardStyle, ['none', 'bordered', 'filled'] as const, 'settings.cardStyle');
      oneOf(settings.buttonStyle, ['solid', 'outline', 'link'] as const, 'settings.buttonStyle');
      if (settings.showDescription !== undefined && typeof settings.showDescription !== 'boolean') {
        throw new BadRequestException('settings.showDescription must be true or false');
      }
      oneOf(settings.clickAction, ['link', 'show_products'] as const, 'settings.clickAction');
      if (settings.showSubtotal !== undefined && typeof settings.showSubtotal !== 'boolean') {
        throw new BadRequestException('settings.showSubtotal must be true or false');
      }
      maxLen(settings.addAllLabel, 60, 'settings.addAllLabel');
      assertWholeNumberInRange(settings.productColumns, 1, 8, 'settings.productColumns');
      break;
    }
    case 'multicolumn': {
      assertColumns(settings.columns);
      oneOf(settings.textAlign, ['left', 'center'] as const, 'settings.textAlign');
      oneOf(settings.imageRatio, IMAGE_RATIOS, 'settings.imageRatio');
      break;
    }
    case 'promo_cards': {
      assertWholeNumberInRange(settings.columns, 1, 12, 'settings.columns');
      oneOf(settings.display, ['grid', 'slider'] as const, 'settings.display');
      oneOf(settings.layout, PROMO_LAYOUTS, 'settings.layout');
      assertWholeNumberInRange(settings.cardHeight, 0, 2000, 'settings.cardHeight');
      assertWholeNumberInRange(settings.imageWidth, 10, 90, 'settings.imageWidth');
      assertWholeNumberInRange(settings.gap, 0, 200, 'settings.gap');
      assertWholeNumberInRange(settings.radius, 0, 200, 'settings.radius');
      assertWholeNumberInRange(settings.padding, 0, 200, 'settings.padding');
      oneOf(settings.contentAlign, ['left', 'center', 'right'] as const, 'settings.contentAlign');
      oneOf(settings.contentPosition, ['top', 'center', 'bottom', 'spread'] as const, 'settings.contentPosition');
      assertWholeNumberInRange(settings.headingSize, 10, 160, 'settings.headingSize');
      assertWholeNumberInRange(settings.bodySize, 9, 48, 'settings.bodySize');
      break;
    }
    case 'collection_columns':
      assertCollectionColumns(settings);
      break;
    case 'product_tabs':
      assertColumns(settings.columns);
      assertWholeNumberInRange(settings.limit, 1, 24, 'settings.limit');
      oneOf(settings.tabStyle, ['pills', 'underline'] as const, 'settings.tabStyle');
      oneOf(settings.tabAlign, ['left', 'center', 'right'] as const, 'settings.tabAlign');
      break;
    case 'image_mosaic':
      assertImageMosaic(settings);
      break;
    case 'logo_list': {
      const h = settings.logoHeight;
      if (h !== undefined && (typeof h !== 'number' || !Number.isFinite(h) || h < 24 || h > 120)) {
        throw new BadRequestException('settings.logoHeight must be a number between 24 and 120');
      }
      if (settings.grayscale !== undefined && typeof settings.grayscale !== 'boolean') {
        throw new BadRequestException('settings.grayscale must be true or false');
      }
      // Brand List look (all optional; unset = the theme's own default)
      oneOf(settings.layout, ['theme', 'row', 'grid', 'marquee'] as const, 'settings.layout');
      oneOf(settings.align, ['theme', 'left', 'center', 'right'] as const, 'settings.align');
      oneOf(settings.cellBg, ['theme', 'transparent', 'white', 'dark', 'custom'] as const, 'settings.cellBg');
      oneOf(settings.hover, ['colour', 'zoom', 'lift', 'none'] as const, 'settings.hover');
      oneOf(settings.gridStyle, ['theme', 'lines', 'spaced'] as const, 'settings.gridStyle');
      oneOf(settings.direction, ['left', 'right'] as const, 'settings.direction');
      assertWholeNumberInRange(settings.columns, 2, 8, 'settings.columns');
      assertWholeNumberInRange(settings.logoWidth, 40, 400, 'settings.logoWidth');
      assertWholeNumberInRange(settings.gap, 0, 120, 'settings.gap');
      assertWholeNumberInRange(settings.cellRadius, 0, 80, 'settings.cellRadius');
      assertWholeNumberInRange(settings.opacity, 20, 100, 'settings.opacity');
      assertWholeNumberInRange(settings.speedSeconds, 5, 240, 'settings.speedSeconds');
      if (settings.cellColor !== undefined && settings.cellColor !== null && settings.cellColor !== '' && !/^#[0-9a-fA-F]{6}$/.test(String(settings.cellColor))) {
        throw new BadRequestException('settings.cellColor must be a #RRGGBB colour');
      }
      for (const k of ['cellBorder', 'cardShadow', 'pauseOnHover'] as const) {
        if (settings[k] !== undefined && typeof settings[k] !== 'boolean') throw new BadRequestException(`settings.${k} must be true or false`);
      }
      break;
    }
    case 'marquee': {
      oneOf(settings.speed, ['slow', 'medium', 'fast'] as const, 'settings.speed');
      if (settings.speedSeconds !== undefined && settings.speedSeconds !== null && (typeof settings.speedSeconds !== 'number' || !Number.isFinite(settings.speedSeconds) || settings.speedSeconds < 1 || settings.speedSeconds > 3600)) {
        throw new BadRequestException('settings.speedSeconds must be a number from 1 to 3600');
      }
      oneOf(settings.direction, ['left', 'right'] as const, 'settings.direction');
      oneOf(settings.fontSize, ['small', 'medium', 'large'] as const, 'settings.fontSize');
      if (settings.fontSizePx !== undefined && settings.fontSizePx !== null && (!Number.isFinite(settings.fontSizePx) || settings.fontSizePx < 1 || settings.fontSizePx > 2000)) {
        throw new BadRequestException('settings.fontSizePx must be a number from 1 to 2000');
      }
      if (settings.pauseOnHover !== undefined && typeof settings.pauseOnHover !== 'boolean') {
        throw new BadRequestException('settings.pauseOnHover must be true or false');
      }
      oneOf(settings.separator, ['dot', 'icon', 'none'] as const, 'settings.separator');
      oneOf(settings.itemIconPosition, ['before', 'after'] as const, 'settings.itemIconPosition');
      assertWholeNumberInRange(settings.separatorSize, 6, 300, 'settings.separatorSize');
      assertWholeNumberInRange(settings.itemGap, 0, 400, 'settings.itemGap');
      assertWholeNumberInRange(settings.itemIconSize, 8, 300, 'settings.itemIconSize');
      assertOptionalHex(settings.separatorColor, 'separatorColor');
      assertOptionalHex(settings.itemIconColor, 'itemIconColor');
      assertPickedIcon(settings, 'sep');
      break;
    }
    case 'custom_html': {
      if (settings.html !== undefined && typeof settings.html !== 'string') {
        throw new BadRequestException('settings.html must be text');
      }
      maxLen(settings.html, 20000, 'settings.html');
      // Defence in depth — the storefront sanitizes again at render time.
      if (typeof settings.html === 'string' && /<\s*(script|iframe|object|embed|link|meta|base|form)\b|\son[a-z]+\s*=|javascript\s*:/i.test(settings.html)) {
        throw new BadRequestException('Custom HTML cannot contain scripts, iframes, forms, event handlers or javascript: links');
      }
      break;
    }
    case 'image_banner': {
      assertImageLink(settings);
      if (settings.imageUrl) assertHttpsUrl(settings.imageUrl, 'settings.imageUrl');
      oneOf(settings.focalPoint, FOCAL_POINTS, 'settings.focalPoint');
      maxLen(settings.subheading, 200, 'settings.subheading');
      maxLen(settings.eyebrow, 60, 'settings.eyebrow');
      maxLen(settings.ctaText, 40, 'settings.ctaText');
      assertLinkTarget(settings.ctaLink, 'settings.ctaLink');
      maxLen(settings.ctaText2, 40, 'settings.ctaText2');
      assertLinkTarget(settings.ctaLink2, 'settings.ctaLink2');
      oneOf(settings.heightPreset, ['small', 'medium', 'large', 'adapt', 'custom'] as const, 'settings.heightPreset');
      if (settings.customHeight !== undefined) assertWholeNumberInRange(settings.customHeight, 20, 5000, 'settings.customHeight');
      oneOf(settings.mobileHeightPreset, ['same', 'small', 'medium', 'large', 'custom'] as const, 'settings.mobileHeightPreset');
      if (settings.mobileCustomHeight !== undefined) assertWholeNumberInRange(settings.mobileCustomHeight, 20, 5000, 'settings.mobileCustomHeight');
      oneOf(settings.contentAlign, ['left', 'center', 'right'] as const, 'settings.contentAlign');
      oneOf(settings.contentPosition, ['top', 'middle', 'bottom'] as const, 'settings.contentPosition');
      oneOf(settings.contentWidth, ['narrow', 'normal', 'wide'] as const, 'settings.contentWidth');
      const o = settings.overlayOpacity;
      if (o !== undefined && (typeof o !== 'number' || !Number.isFinite(o) || o < 0 || o > 80)) {
        throw new BadRequestException('settings.overlayOpacity must be a number between 0 and 80');
      }
      if (settings.textColor !== undefined && settings.textColor !== '' && !/^#[0-9a-f]{3,8}$/i.test(settings.textColor)) {
        throw new BadRequestException('settings.textColor must be a hex colour');
      }
      break;
    }
    case 'collection_product_grid':
    case 'category_product_grid': {
      const s = settings as CollectionProductGridSectionSettings;
      oneOf(s.defaultSort, ['newest', 'price_asc', 'price_desc', 'best_rated', 'best_selling'] as const, 'settings.defaultSort');
      assertColumns(s.columns);
      if (s.showFilters !== undefined && typeof s.showFilters !== 'boolean') {
        throw new BadRequestException('settings.showFilters must be a boolean');
      }
      break;
    }
    case 'editorial_lookbook':
    case 'craft_process':
    case 'tech_specs_compare':
    case 'soft_gallery':
      break; // content lives entirely in blocks, no section-level settings beyond heading
    case 'farm_story': {
      const s = settings as FarmStorySectionSettings;
      maxLen(s.subheading, 200, 'settings.subheading');
      if (s.imageUrl !== undefined) assertHttpsUrl(s.imageUrl, 'settings.imageUrl');
      break;
    }
    case 'drop_countdown': {
      const s = settings as DropCountdownSectionSettings;
      maxLen(s.subheading, 200, 'settings.subheading');
      maxLen(s.ctaText, 40, 'settings.ctaText');
      assertLinkTarget(s.ctaLink, 'settings.ctaLink');
      break;
    }
    case 'theme_section':
      validateThemeFields(settings, 'sectionKey', 'settings');
      break;
    case 'product_main':
    case 'search_results':
    case 'cart_items':
    case 'cart_summary':
    case 'blog_post_list':
    case 'article_content':
    case 'page_content':
    case 'chrome_bar':
      break; // core/locked sections — no section-level settings, see SECTION_TYPES's comment
    case 'saved_section': {
      // Only a pointer: the content lives in the saved-sections library (the entry's own settings are checked when it is saved).
      const id = settings.savedSectionId;
      if (typeof id !== 'string' || !/^[a-f0-9]{24}$/i.test(id)) throw new BadRequestException('settings.savedSectionId must be the id of a saved section');
      break;
    }
    default: {
      // Exhaustiveness guard: if a new SectionType is ever added to
      // SECTION_TYPES without a case above, `type` here is no longer `never`
      // and this line fails to compile — the old hand-maintained switch had
      // no such safety net, so a new type could silently skip validation.
      const _exhaustive: never = type;
      throw new BadRequestException(`Unhandled section type: ${_exhaustive as string}`);
    }
  }
}

// ── Text styling (shared by block Style and the section `textStyle`); keep equal to web `storefront-themes/textStyle.ts` ──
const TEXT_STYLE_NUMS: Record<string, [number, number]> = { textSize: [1, 2000], textSizeMobile: [1, 2000], italic: [0, 60], letterSpacing: [-50, 500], lineHeight: [0, 20], wordSpacing: [-50, 500], decorationThickness: [0, 50], underlineOffset: [-20, 100], textShadowX: [-200, 200], textShadowY: [-200, 200], textShadowBlur: [0, 400], textStrokeWidth: [0, 50], textGradAngle: [0, 360], textOpacity: [0, 100], textIndent: [-500, 1000] };
const TEXT_STYLE_ENUMS: Record<string, string[]> = { textTransform: ['none', 'uppercase', 'lowercase', 'capitalize'], textDecoration: ['none', 'underline', 'line-through', 'overline', 'underline line-through'], decorationStyle: ['solid', 'dotted', 'dashed', 'wavy', 'double'], textWrap: ['balance', 'pretty', 'nowrap'] };
const TEXT_STYLE_COLORS = ['decorationColor', 'textShadowColor', 'textStrokeColor', 'textGradFrom', 'textGradTo'];
const FONT_FAMILY_RE = /^[A-Za-z0-9][A-Za-z0-9 \-]{0,59}$/;
function isTextStyleKey(k: string): boolean {
  return k in TEXT_STYLE_NUMS || k in TEXT_STYLE_ENUMS || TEXT_STYLE_COLORS.includes(k) || k === 'fontFamily' || k === 'smallCaps' || k === 'fontWeight';
}
function checkTextStyleValue(k: string, v: unknown, path: string): void {
  if (TEXT_STYLE_NUMS[k]) {
    const [lo, hi] = TEXT_STYLE_NUMS[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new BadRequestException(`${path}.${k} must be a number between ${lo} and ${hi}`);
  } else if (TEXT_STYLE_ENUMS[k]) {
    if (typeof v !== 'string' || !TEXT_STYLE_ENUMS[k].includes(v)) throw new BadRequestException(`${path}.${k} is not a valid choice`);
  } else if (TEXT_STYLE_COLORS.includes(k)) {
    if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v)) throw new BadRequestException(`${path}.${k} must be a colour like #112233`);
  } else if (k === 'fontFamily') {
    if (typeof v !== 'string' || !FONT_FAMILY_RE.test(v)) throw new BadRequestException(`${path}.fontFamily must be a font name (letters, numbers, spaces and hyphens)`);
  } else if (k === 'smallCaps') {
    if (typeof v !== 'boolean') throw new BadRequestException(`${path}.smallCaps must be true or false`);
  } else if (k === 'fontWeight') {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 1 || v > 1000) throw new BadRequestException(`${path}.fontWeight must be a number from 1 to 1000`);
  }
}
/** Section-level text style (settings.textStyle): the same keys as the block Style text options. */
function validateTextStyle(style: unknown, path: string): void {
  if (style === undefined || style === null) return;
  if (typeof style !== 'object' || Array.isArray(style)) throw new BadRequestException(`${path} must be an object`);
  for (const [k, v] of Object.entries(style as Record<string, unknown>)) {
    if (!isTextStyleKey(k)) throw new BadRequestException(`${path}.${k} is not a known text style option`);
    checkTextStyleValue(k, v, path);
  }
}

// ── Cards look (section `cardLook`); keep equal to web `storefront-themes/cardLook.ts` ──
const CARD_LOOK_NUMS: Record<string, [number, number]> = { borderWidth: [0, 20], radius: [0, 200], shadowX: [-100, 100], shadowY: [-100, 100], shadowBlur: [0, 200], rotate: [-45, 45], padding: [0, 80] };
const CARD_LOOK_COLORS = ['bg', 'borderColor', 'shadowColor'];
const CARD_LOOK_HOVERS = ['none', 'lift', 'straighten', 'zoom', 'glow'];
export function validateCardLook(look: unknown, path: string): void {
  if (look === undefined || look === null) return;
  if (typeof look !== 'object' || Array.isArray(look)) throw new BadRequestException(`${path} must be an object`);
  for (const [k, v] of Object.entries(look as Record<string, unknown>)) {
    if (CARD_LOOK_NUMS[k]) {
      const [lo, hi] = CARD_LOOK_NUMS[k];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new BadRequestException(`${path}.${k} must be a number from ${lo} to ${hi}`);
    } else if (CARD_LOOK_COLORS.includes(k)) {
      if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v)) throw new BadRequestException(`${path}.${k} must be a colour like #112233`);
    } else if (k === 'hover') {
      if (typeof v !== 'string' || !CARD_LOOK_HOVERS.includes(v)) throw new BadRequestException(`${path}.hover is not a known option`);
    } else throw new BadRequestException(`${path}.${k} is not a known card option`);
  }
}

// ── Badge look (section `eyebrowBadge` and the Free Layout `badge` item); keep equal to web `storefront-themes/badgeStyle.ts` ──
const BADGE_NUMS: Record<string, [number, number]> = { radius: [0, 999], tilt: [-180, 180], padX: [0, 200], padY: [0, 100], borderWidth: [0, 20], bgAngle: [0, 360], shadowX: [-100, 100], shadowY: [-100, 100], shadowBlur: [0, 200], gap: [0, 60], badgeOpacity: [0, 100] };
const BADGE_ENUMS: Record<string, string[]> = { borderStyle: ['solid', 'dashed', 'dotted', 'double'], align: ['left', 'center', 'right'], iconPosition: ['before', 'after'], position: ['above', 'below', 'left', 'right'] };
const BADGE_COLORS = ['bg', 'bgTo', 'color', 'borderColor', 'shadowColor'];
export function validateBadgeStyle(badge: unknown, path: string): void {
  if (badge === undefined || badge === null) return;
  if (typeof badge !== 'object' || Array.isArray(badge)) throw new BadRequestException(`${path} must be an object`);
  for (const [k, v] of Object.entries(badge as Record<string, unknown>)) {
    if (BADGE_NUMS[k]) {
      const [lo, hi] = BADGE_NUMS[k];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new BadRequestException(`${path}.${k} must be a number between ${lo} and ${hi}`);
    } else if (BADGE_ENUMS[k]) {
      if (typeof v !== 'string' || !BADGE_ENUMS[k].includes(v)) throw new BadRequestException(`${path}.${k} is not a valid choice`);
    } else if (BADGE_COLORS.includes(k)) {
      if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v)) throw new BadRequestException(`${path}.${k} must be a colour like #112233`);
    } else if (k === 'icon') {
      if (typeof v !== 'string' || v.length > 12) throw new BadRequestException(`${path}.icon must be at most 12 characters`);
    } else if (isTextStyleKey(k)) {
      checkTextStyleValue(k, v, path);
    } else throw new BadRequestException(`${path}.${k} is not a known badge option`);
  }
}

// ── Block-level settings (context = the block's `type` string) ─────────────

const BLOCK_STYLE_NUMS: Record<string, [number, number]> = { marginTop: [-200, 300], marginBottom: [-200, 300], marginLeft: [-200, 300], marginRight: [-200, 300], paddingTop: [0, 300], paddingBottom: [0, 300], paddingLeft: [0, 300], paddingRight: [0, 300], borderWidth: [0, 12], borderRadius: [0, 200], rotate: [-180, 180], hardShadowX: [-100, 100], hardShadowY: [-100, 100], opacity: [0, 100], maxWidth: [40, 2000], fontSize: [1, 2000], fontSizeMobile: [1, 2000], animationDelay: [0, 60000], animationDuration: [20, 60000], loopSeconds: [0.1, 600] };
const BLOCK_STYLE_ENUMS: Record<string, string[]> = { textAlign: ['left', 'center', 'right', 'justify'], shadow: ['soft', 'medium', 'strong'], align: ['center', 'right'], hover: ['lift', 'zoom', 'fade', 'shadow', 'tilt', 'glow', 'straighten'], animation: ['fade', 'slide-up', 'slide-left', 'slide-right', 'zoom', 'slide-down', 'zoom-out', 'blur', 'rotate', 'flip', 'bounce', 'wipe'], animationSpeed: ['fast', 'normal', 'slow', 'very-slow'], animationEase: ['smooth', 'ease-out', 'bouncy', 'linear'], loop: ['float', 'pulse', 'spin', 'shake'], visibility: ['desktop', 'mobile'] };
const BLOCK_STYLE_COLORS = ['textColor', 'backgroundColor', 'borderColor', 'hardShadowColor'];
/** No-code block Style (settings.style): numbers in range, enums from a list, colours as #rrggbb; anything else is refused. */
export function validateBlockStyle(style: unknown): void {
  if (style === undefined || style === null) return;
  if (typeof style !== 'object' || Array.isArray(style)) throw new BadRequestException('settings.style must be an object');
  for (const [k, v] of Object.entries(style as Record<string, unknown>)) {
    if (k === 'fontWeight') {
      // an older named weight or any number 1-1000
      if (!(typeof v === 'number' ? Number.isFinite(v) && v >= 1 && v <= 1000 : typeof v === 'string' && ['normal', 'medium', 'semibold', 'bold', 'black'].includes(v))) throw new BadRequestException('settings.style.fontWeight must be a number from 1 to 1000');
    } else if (isTextStyleKey(k)) {
      checkTextStyleValue(k, v, 'settings.style');
    } else if (BLOCK_STYLE_NUMS[k]) {
      const [lo, hi] = BLOCK_STYLE_NUMS[k];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new BadRequestException(`settings.style.${k} must be a number between ${lo} and ${hi}`);
    } else if (BLOCK_STYLE_ENUMS[k]) {
      if (typeof v !== 'string' || !BLOCK_STYLE_ENUMS[k].includes(v)) throw new BadRequestException(`settings.style.${k} is not a valid choice`);
    } else if (BLOCK_STYLE_COLORS.includes(k)) {
      if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v)) throw new BadRequestException(`settings.style.${k} must be a colour like #112233`);
    } else throw new BadRequestException(`settings.style.${k} is not a known style option`);
  }
}

/** Blocks that already had their own string `settings.style` choice before the generic block Style object existed; their case below validates it. */
const BLOCKS_WITH_OWN_STYLE = new Set(['list', 'product_trust_badges']);

export function validateBlockSettings(blockType: string, settings: Record<string, any>): void {
  if (!BLOCKS_WITH_OWN_STYLE.has(blockType)) validateBlockStyle(settings.style);
  validateCopyOverrides(settings, 'settings');
  if (FOOTER_COLUMN_BLOCKS.has(blockType) && settings.width !== null) oneOf(settings.width, FOOTER_COLUMN_WIDTHS, 'width');
  if (FOOTER_COLUMN_BLOCKS.has(blockType)) {
    if (settings.row !== undefined && settings.row !== null && !(Number.isInteger(settings.row) && (settings.row as number) >= 1 && (settings.row as number) <= 6)) throw new BadRequestException('row must be a whole number from 1 to 6');
    if (settings.valign !== undefined && settings.valign !== null) oneOf(settings.valign, ['start', 'center', 'end'] as const, 'valign');
  }
  switch (blockType) {
    // Header/footer blocks (StoreTheme)
    case 'nav_link':
      required(settings.label, 'label');
      maxLen(settings.label, 40, 'label');
      required(settings.linkType, 'linkType');
      oneOf(settings.linkType, NAV_LINK_TYPES, 'linkType');
      if (settings.linkType === 'page') required(settings.pageSlug, 'pageSlug');
      if (settings.linkType === 'external') assertHttpsUrl(settings.url, 'url');
      if (settings.linkType === 'category') required(settings.categoryId, 'categoryId');
      if (settings.linkType === 'collection') required(settings.collectionId, 'collectionId');
      if (settings.linkType === 'product') required(settings.productId, 'productId');
      if (settings.linkType === 'document') required(settings.documentId, 'documentId');
      assertLinkContact(settings, '');
      if (settings.highlight !== undefined && typeof settings.highlight !== 'boolean') {
        throw new BadRequestException('highlight must be a boolean');
      }
      oneOf(settings.menuStyle, NAV_MENU_STYLES, 'menuStyle');
      assertOptionalImageUrl(settings.imageUrl, 'imageUrl');
      assertNavExtras(settings, '', true);
      validateNavChildren(settings, 1);
      break;
    case 'footer_column':
      required(settings.heading, 'heading');
      maxLen(settings.heading, 60, 'heading');
      if (!Array.isArray(settings.links)) throw new BadRequestException('links must be an array');
      if (settings.links.length > 10) throw new BadRequestException('links cannot exceed 10 per column');
      for (const link of settings.links) validateBlockSettings('nav_link', link);
      break;
    case 'social_link': {
      required(settings.platform, 'platform');
      const KNOWN_PLATFORMS = ['facebook', 'instagram', 'x', 'tiktok', 'youtube', 'linkedin', 'whatsapp'] as const;
      // `custom` = any other site: the seller picks its icon (a brand from the icon library saved as SVG path data, or an uploaded image).
      const custom = settings.platform === 'custom';
      if (custom) {
        maxLen(settings.label, 40, 'label');
        if (settings.icon !== undefined && settings.icon !== '' && !(typeof settings.icon === 'string' && /^[a-z0-9-]{1,32}$/.test(settings.icon))) {
          throw new BadRequestException('icon is not valid');
        }
        const path = assertIconPath(settings.iconPath, 'iconPath');
        if (settings.iconUrl) assertHttpsUrl(settings.iconUrl, 'iconUrl');
        if (typeof settings.url === 'string' && settings.url.trim() !== '' && !path && !settings.iconUrl) {
          throw new BadRequestException('Pick an icon (or upload one) for this link');
        }
      } else {
        oneOf(settings.platform, KNOWN_PLATFORMS, 'platform');
      }
      // An empty link is allowed (the storefront simply hides that icon). WhatsApp may hold a phone number.
      if (typeof settings.url === 'string' && settings.url.trim() !== '') {
        const typed = settings.url.trim();
        // A custom link must be a full https:// address: there is no platform to build a link from a username or a bare domain.
        if (custom) { assertHttpsUrl(typed, 'url'); break; }
        if (settings.platform === 'whatsapp' && /^\+?[\d\s\-()]{7,20}$/.test(typed)) break;
        // Also accepted (the storefront turns them into https links): `instagram.com/store` and a plain `@username`.
        if (/^(www\.)?(instagram\.com|facebook\.com|fb\.com|fb\.me|x\.com|twitter\.com|tiktok\.com|youtube\.com|youtu\.be|linkedin\.com|wa\.me|linktr\.ee)\/\S*$/i.test(typed)) break;
        if (settings.platform !== 'whatsapp' && /^@?[A-Za-z0-9._-]{1,60}$/.test(typed)) break;
        assertHttpsUrl(settings.url, 'url');
      }
      break;
    }
    case 'copyright_text':
      required(settings.text, 'text');
      maxLen(settings.text, 200, 'text');
      break;
    case 'footer_text':
      required(settings.text, 'text');
      maxLen(settings.heading, 60, 'heading');
      maxLen(settings.text, 600, 'text');
      break;
    case 'footer_brand':
      maxLen(settings.text, 600, 'text');
      for (const k of ['showTagline', 'showSocial']) {
        if (settings[k] !== undefined && typeof settings[k] !== 'boolean') throw new BadRequestException(`${k} must be true or false`);
      }
      break;
    case 'footer_newsletter':
      maxLen(settings.heading, 60, 'heading');
      maxLen(settings.text, 160, 'text');
      break;
    case 'footer_app':
      maxLen(settings.heading, 60, 'heading');
      for (const k of ['iosUrl', 'androidUrl', 'qrUrl']) { if (settings[k]) assertHttpsUrl(settings[k], k); }
      maxLen(settings.qrLabel, 60, 'qrLabel');
      if (settings.showQr !== undefined && !['yes', 'no'].includes(settings.showQr)) throw new BadRequestException('showQr must be yes or no');
      if (settings.badgeTone !== undefined && !['black', 'white'].includes(settings.badgeTone)) throw new BadRequestException('badgeTone must be black or white');
      break;
    case 'footer_image':
      assertHttpsUrl(settings.imageUrl, 'imageUrl');
      maxLen(settings.heading, 60, 'heading');
      maxLen(settings.alt, 120, 'alt');
      assertLinkTarget(settings.link, 'link');
      // `width` is the column width (a preset string); the image's own pixel width is `imageWidth`.
      if (settings.imageWidth !== undefined && settings.imageWidth !== null
        && (typeof settings.imageWidth !== 'number' || settings.imageWidth < 40 || settings.imageWidth > 400)) {
        throw new BadRequestException('imageWidth must be a number from 40 to 400');
      }
      break;
    case 'footer_contact': {
      maxLen(settings.email, 120, 'email');
      maxLen(settings.phone, 40, 'phone');
      maxLen(settings.address, 240, 'address');
      maxLen(settings.hours, 160, 'hours');
      for (const k of ['email', 'phone', 'address', 'hours']) {
        if (settings[k] !== undefined && settings[k] !== null && typeof settings[k] !== 'string') throw new BadRequestException(`${k} must be text`);
      }
      if (!['email', 'phone', 'address', 'hours'].some(k => typeof settings[k] === 'string' && settings[k].trim())) {
        throw new BadRequestException('Add at least one contact detail');
      }
      if (settings.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(settings.email)) throw new BadRequestException('email is not a valid address');
      break;
    }
    case 'footer_payment_icons':
      if (!Array.isArray(settings.icons)) throw new BadRequestException('icons must be an array');
      if (settings.icons.length > 12) throw new BadRequestException('icons cannot exceed 12');
      for (const icon of settings.icons) oneOf(icon, PAYMENT_ICONS, 'icons[]');
      break;

    // hero section blocks
    case 'hero_slide':
      // A slide the seller has just added has no picture yet (editor autosave): empty is fine, anything else must be https.
      if (settings.imageUrl !== '') assertHttpsUrl(settings.imageUrl, 'imageUrl');
      if (settings.imageRatio != null && !(typeof settings.imageRatio === 'number' && settings.imageRatio > 0.2 && settings.imageRatio < 8)) throw new BadRequestException('imageRatio must be a number between 0.2 and 8');
      for (const k of ['videoUrl', 'mobileVideoUrl'] as const) {
        if (settings[k]) {
          assertHttpsUrl(settings[k], k);
          maxLen(settings[k], 2000, k);
          if (!/^https:\/\/[^\s"'<>()\\]+$/i.test(settings[k])) throw new BadRequestException(`${k} contains characters that are not allowed in a link`);
        }
      }
      assertVideoTrim(settings, 'hero_slide', 'videoStart', 'videoEnd', 'videoProgress');
      assertBackdropVideo(settings, 'video', 'hero_slide');
      maxLen(settings.heading, 100, 'heading');
      maxLen(settings.subheading, 200, 'subheading');
      maxLen(settings.ctaText, 40, 'ctaText');
      assertLinkTarget(settings.ctaLink, 'ctaLink');
      if (settings.slideLinkOn !== undefined && typeof settings.slideLinkOn !== 'boolean') throw new BadRequestException('slideLinkOn must be true or false');
      assertLinkTarget(settings.slideLink, 'slideLink');
      oneOf(settings.focalPoint, FOCAL_POINTS, 'focalPoint');
      oneOf(settings.contentAlign, ['left', 'center', 'right'] as const, 'contentAlign');
      oneOf(settings.contentPosition, ['top', 'middle', 'bottom'] as const, 'contentPosition');
      oneOf(settings.contentWidth, ['narrow', 'normal', 'wide'] as const, 'contentWidth');
      if (settings.overlayOpacity !== undefined && settings.overlayOpacity !== null
        && (typeof settings.overlayOpacity !== 'number' || !Number.isFinite(settings.overlayOpacity) || settings.overlayOpacity < 0 || settings.overlayOpacity > 80)) {
        throw new BadRequestException('overlayOpacity must be a number between 0 and 80');
      }
      if (settings.textColor !== undefined && settings.textColor !== null && settings.textColor !== ''
        && (typeof settings.textColor !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(settings.textColor))) {
        throw new BadRequestException('textColor must be a #RRGGBB colour');
      }
      break;

    // rich_text / blog content blocks
    case 'paragraph': {
      // Dynamic Sources: a paragraph bound to a metafield doesn't need its
      // own static text — the real value is resolved at render time instead.
      const boundToMetafield = !!settings.dynamicSourceNamespace && !!settings.dynamicSourceKey;
      if (!boundToMetafield) required(settings.text, 'text');
      assertSafeRichText(settings.text, 'text');
      assertDynamicSource(settings.dynamicSourceNamespace, settings.dynamicSourceKey, 'dynamicSource');
      break;
    }
    case 'heading': {
      // Dynamic Sources — same optional-when-bound convention as `paragraph`.
      const boundToMetafield = !!settings.dynamicSourceNamespace && !!settings.dynamicSourceKey;
      if (!boundToMetafield) required(settings.text, 'text');
      maxLen(settings.text, 150, 'text');
      oneOf(settings.level, ['h2', 'h3', 'h4'] as const, 'level');
      assertDynamicSource(settings.dynamicSourceNamespace, settings.dynamicSourceKey, 'dynamicSource');
      break;
    }
    case 'image':
      assertHttpsUrl(settings.imageUrl, 'imageUrl');
      maxLen(settings.caption, 200, 'caption');
      maxLen(settings.alt, 150, 'alt');
      break;
    case 'quote':
      required(settings.text, 'text');
      maxLen(settings.text, 500, 'text');
      maxLen(settings.author, 100, 'author');
      break;
    case 'list':
      if (!Array.isArray(settings.items) || settings.items.length === 0 || settings.items.length > 20) {
        throw new BadRequestException('items must be an array of 1-20 strings');
      }
      for (const item of settings.items) maxLen(item, 200, 'items[]');
      oneOf(settings.style, ['bullet', 'numbered'] as const, 'style');
      break;
    case 'divider':
      break;
    // blog / rich_text video block
    case 'video':
      assertVideoSource(settings, 'video');
      maxLen(settings.caption, 200, 'caption');
      break;

    // image_with_text section blocks
    case 'image_text_pair':
      assertImageLink(settings);
      assertHttpsUrl(settings.imageUrl, 'imageUrl');
      maxLen(settings.heading, 120, 'heading');
      assertSafeRichText(settings.body, 'body');
      maxLen(settings.ctaText, 40, 'ctaText');
      assertLinkTarget(settings.ctaLink, 'ctaLink');
      oneOf(settings.imagePosition, ['left', 'right'] as const, 'imagePosition');
      oneOf(settings.imageRatio, IMAGE_RATIOS, 'imageRatio');
      oneOf(settings.focalPoint, FOCAL_POINTS, 'focalPoint');
      break;

    // testimonials section blocks
    case 'testimonial':
      required(settings.quote, 'quote');
      maxLen(settings.quote, 500, 'quote');
      required(settings.authorName, 'authorName');
      maxLen(settings.authorName, 100, 'authorName');
      maxLen(settings.authorRole, 100, 'authorRole');
      maxLen(settings.title, 120, 'title');
      maxLen(settings.subtitle, 120, 'subtitle');
      maxLen(settings.description, 1000, 'description');
      if (settings.avatarUrl !== undefined) assertHttpsUrl(settings.avatarUrl, 'avatarUrl');
      if (settings.rating !== undefined && (typeof settings.rating !== 'number' || settings.rating < 1 || settings.rating > 5)) {
        throw new BadRequestException('rating must be between 1 and 5');
      }
      break;

    // faq section blocks
    case 'faq_item':
      required(settings.question, 'question');
      maxLen(settings.question, 200, 'question');
      required(settings.answer, 'answer');
      maxLen(settings.answer, 2000, 'answer');
      break;

    // trust_badges section blocks
    case 'trust_badge_item':
      required(settings.icon, 'icon');
      oneOf(settings.icon, ['truck', 'shield', 'refresh', 'headset', 'lock'] as const, 'icon');
      required(settings.text, 'text');
      maxLen(settings.text, 80, 'text');
      break;

    // editorial_lookbook / soft_gallery section blocks
    case 'lookbook_item':
    case 'gallery_item':
      assertHttpsUrl(settings.imageUrl, 'imageUrl');
      maxLen(settings.caption, 150, 'caption');
      break;

    // farm_story section blocks
    case 'farm_story_step':
      required(settings.icon, 'icon');
      oneOf(settings.icon, ['sprout', 'leaf', 'truck', 'heart', 'sun'] as const, 'icon');
      required(settings.title, 'title');
      maxLen(settings.title, 60, 'title');
      required(settings.body, 'body');
      maxLen(settings.body, 300, 'body');
      break;

    // craft_process section blocks
    case 'craft_process_step':
      required(settings.title, 'title');
      maxLen(settings.title, 60, 'title');
      required(settings.body, 'body');
      maxLen(settings.body, 300, 'body');
      break;

    // tech_specs_compare section blocks
    case 'spec_row':
      required(settings.label, 'label');
      maxLen(settings.label, 60, 'label');
      required(settings.value, 'value');
      maxLen(settings.value, 120, 'value');
      break;

    // feature_list section blocks
    case 'feature_item':
      required(settings.icon, 'icon');
      maxLen(settings.icon, 40, 'icon');
      required(settings.title, 'title');
      maxLen(settings.title, 80, 'title');
      required(settings.description, 'description');
      maxLen(settings.description, 300, 'description');
      break;

    // team_grid section blocks
    case 'team_member':
      required(settings.name, 'name');
      maxLen(settings.name, 80, 'name');
      required(settings.role, 'role');
      maxLen(settings.role, 80, 'role');
      maxLen(settings.bio, 300, 'bio');
      if (settings.imageUrl) assertHttpsUrl(settings.imageUrl, 'imageUrl');
      break;

    // stats_counter section blocks
    case 'stat_item':
      required(settings.value, 'value');
      maxLen(settings.value, 20, 'value');
      required(settings.label, 'label');
      maxLen(settings.label, 60, 'label');
      break;

    // spotlight_product section blocks
    case 'spotlight_tile':
      required(settings.value, 'value');
      maxLen(settings.value, 30, 'value');
      maxLen(settings.label, 60, 'label');
      for (const k of ['bg', 'color']) {
        const v = settings[k];
        if (v !== undefined && v !== null && (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v))) throw new BadRequestException(`${k} must be a colour like #112233`);
      }
      break;

    // gallery_grid section blocks
    case 'gallery_image':
      assertHttpsUrl(settings.imageUrl, 'imageUrl');
      maxLen(settings.alt, 150, 'alt');
      maxLen(settings.caption, 200, 'caption');
      if (settings.link) assertLinkTarget(settings.link, 'link');
      break;

    // Container block (nested blocks): layout only, its children are validated by validateBlockTree.
    case 'group':
      if (settings.direction != null) oneOf(settings.direction, ['row', 'column'] as const, 'direction');
      if (settings.align != null) oneOf(settings.align, ['start', 'center', 'end', 'stretch'] as const, 'align');
      if (settings.justify != null) oneOf(settings.justify, ['start', 'center', 'end', 'between'] as const, 'justify');
      if (settings.width != null) oneOf(settings.width, ['auto', 'full', 'half', 'third', 'twothirds', 'quarter'] as const, 'width');
      if (settings.gap != null) assertWholeNumberInRange(settings.gap, 0, 120, 'gap');
      if (settings.wrap != null && typeof settings.wrap !== 'boolean') throw new BadRequestException('wrap must be true or false');
      break;

    // layout_grid section blocks (free layout: an item sits in a column)
    case 'layout_item':
      oneOf(settings.kind, ['heading', 'text', 'button', 'image', 'video', 'badge', 'spacer', 'divider'] as const, 'kind');
      validateBadgeStyle(settings.badge, 'settings.badge');
      assertVideoSource(settings, 'layout_item');
      if (settings.column !== undefined && (!Number.isInteger(settings.column) || settings.column < 1 || settings.column > 8)) throw new BadRequestException('column must be 1 to 8');
      maxLen(settings.text, 5000, 'text');
      maxLen(settings.alt, 150, 'alt');
      maxLen(settings.buttonLabel, 40, 'buttonLabel');
      if (settings.imageUrl) assertHttpsUrl(settings.imageUrl, 'imageUrl');
      if (settings.link) assertLinkTarget(settings.link, 'link');
      if (settings.buttonStyle !== undefined && settings.buttonStyle !== null) oneOf(settings.buttonStyle, ['solid', 'outline', 'light', 'link'] as const, 'buttonStyle');
      if (settings.headingTag !== undefined && settings.headingTag !== null) oneOf(settings.headingTag, ['h1', 'h2', 'h3', 'h4'] as const, 'headingTag');
      if (settings.height !== undefined && (typeof settings.height !== 'number' || settings.height < 0 || settings.height > 600)) throw new BadRequestException('height must be 0 to 600');
      break;

    // store_locations section blocks
    case 'location_item':
      required(settings.name, 'name');
      maxLen(settings.name, 80, 'name');
      maxLen(settings.address, 240, 'address');
      maxLen(settings.phone, 40, 'phone');
      maxLen(settings.email, 120, 'email');
      maxLen(settings.hours, 160, 'hours');
      if (settings.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(settings.email)) throw new BadRequestException('email is not a valid address');
      if (settings.mapUrl) { assertHttpsUrl(settings.mapUrl, 'mapUrl'); maxLen(settings.mapUrl, 500, 'mapUrl'); }
      break;

    // contact_info / contact_form info card lines
    case 'info_item':
      validateInfoItemBlock(settings);
      break;

    // multicolumn section blocks
    case 'multicolumn_column':
      assertImageLink(settings);
      if (settings.imageUrl) assertHttpsUrl(settings.imageUrl, 'imageUrl');
      maxLen(settings.heading, 120, 'heading');
      assertSafeRichText(settings.body, 'body');
      maxLen(settings.ctaText, 40, 'ctaText');
      assertLinkTarget(settings.ctaLink, 'ctaLink');
      break;

    // promo_cards section blocks (free-form cards with their own layout and colours)
    case 'promo_card':
      oneOf(settings.slot, ['auto', '1', '2', '3'] as const, 'slot');
      assertImageLink(settings);
      if (settings.imageUrl) assertHttpsUrl(settings.imageUrl, 'imageUrl');
      if (settings.layout !== undefined && settings.layout !== '') oneOf(settings.layout, PROMO_LAYOUTS, 'layout');
      maxLen(settings.eyebrow, 60, 'eyebrow');
      maxLen(settings.heading, 120, 'heading');
      maxLen(settings.body, 600, 'body');
      for (const k of ['ctaText', 'cta2Text'] as const) maxLen(settings[k], 40, k);
      assertLinkTarget(settings.ctaLink, 'ctaLink');
      assertLinkTarget(settings.cta2Link, 'cta2Link');
      oneOf(settings.ctaStyle, ['solid', 'outline', 'link'] as const, 'ctaStyle');
      oneOf(settings.cta2Style, ['solid', 'outline', 'link'] as const, 'cta2Style');
      for (const k of ['bgColor', 'textColor', 'buttonBg', 'buttonText'] as const) assertOptionalHex(settings[k], k);
      assertWholeNumberInRange(settings.overlayOpacity, 0, 100, 'overlayOpacity');
      assertWholeNumberInRange(settings.colSpan, 1, 12, 'colSpan');
      assertWholeNumberInRange(settings.cardHeight, 0, 2000, 'cardHeight');
      oneOf(settings.imageFit, ['cover', 'contain'] as const, 'imageFit');
      oneOf(settings.focalPoint, FOCAL_POINTS, 'focalPoint');
      break;

    // image_mosaic section blocks
    case 'mosaic_image':
      assertMosaicImage(settings);
      break;

    // collection_columns section blocks (one column = one product source)
    case 'collection_column':
      assertCollectionColumn(settings);
      break;

    // collection_list section blocks (hand-picked tiles)
    case 'collection_item':
      if (settings.collectionId !== undefined && settings.collectionId !== null && typeof settings.collectionId !== 'string') {
        throw new BadRequestException('collectionId must be text');
      }
      if (settings.categoryId !== undefined && settings.categoryId !== null && typeof settings.categoryId !== 'string') {
        throw new BadRequestException('categoryId must be text');
      }
      if (settings.imageUrl) assertHttpsUrl(settings.imageUrl, 'imageUrl');
      maxLen(settings.title, 120, 'title');
      maxLen(settings.description, 400, 'description');
      maxLen(settings.icon, 30, 'icon');
      maxLen(settings.ctaText, 40, 'ctaText');
      assertLinkTarget(settings.ctaLink, 'ctaLink');
      assertLinkTarget(settings.tileLink, 'tileLink');
      break;

    // logo_list section blocks
    case 'logo_item':
      assertHttpsUrl(settings.imageUrl, 'imageUrl');
      maxLen(settings.alt, 120, 'alt');
      assertLinkTarget(settings.link, 'link');
      break;

    // marquee section blocks
    case 'marquee_item':
      assertPickedIcon(settings, '');
      // An item may be only an icon / image (a logo strip): text is required only when there is no icon at all.
      if (!(settings.iconUrl || settings.iconPath || settings.icon)) required(settings.text, 'text');
      maxLen(settings.text, 120, 'text');
      assertLinkTarget(settings.link, 'link');
      break;

    // product_main's 7 fixed blocks (Phase 4) — no settings, purely
    // enable/disable + reorder of an already-real, already-rendered piece
    // of the product page. See `core-sections.util.ts`.
    case 'multirow_row':
      assertImageLink(settings);
      if (settings.imageUrl) assertHttpsUrl(settings.imageUrl, 'imageUrl');
      maxLen(settings.heading, 120, 'heading');
      assertSafeRichText(settings.body, 'body');
      maxLen(settings.ctaText, 40, 'ctaText');
      assertLinkTarget(settings.ctaLink, 'ctaLink');
      break;
    case 'collage_item':
      assertHttpsUrl(settings.imageUrl, 'imageUrl');
      maxLen(settings.heading, 80, 'heading');
      assertLinkTarget(settings.link, 'link');
      break;
    case 'product_variant_picker':
      // pills = buttons; swatches = colour circles (only for colour-like options); images = a picture tile per value (when every value has one)
      oneOf(settings.pickerStyle, ['pills', 'dropdown', 'swatches', 'images'] as const, 'settings.pickerStyle');
      oneOf(settings.swatchShape, ['circle', 'square'] as const, 'settings.swatchShape');
      oneOf(settings.swatchSize, ['sm', 'md', 'lg'] as const, 'settings.swatchSize');
      if (settings.swatchPx !== undefined && settings.swatchPx !== null && (typeof settings.swatchPx !== 'number' || !Number.isFinite(settings.swatchPx) || settings.swatchPx < 8 || settings.swatchPx > 300)) throw new BadRequestException('settings.swatchPx must be a number from 8 to 300');
      break;
    // Blocks a seller adds to Main Product (Shopify Dawn): plain text only.
    case 'product_buy_now':
      maxLen(settings.label, 40, 'settings.label');
      break;
    case 'product_collapsible_tab':
      required(settings.title, 'settings.title');
      maxLen(settings.title, 80, 'settings.title');
      maxLen(settings.content, 5000, 'settings.content');
      if (settings.openByDefault !== undefined && typeof settings.openByDefault !== 'boolean') {
        throw new BadRequestException('settings.openByDefault must be true or false');
      }
      if (settings.showAsTab !== undefined && typeof settings.showAsTab !== 'boolean') {
        throw new BadRequestException('settings.showAsTab must be true or false');
      }
      break;
    case 'product_size_chart':
      maxLen(settings.label, 40, 'settings.label');
      maxLen(settings.title, 80, 'settings.title');
      maxLen(settings.content, 5000, 'settings.content');
      if (settings.imageUrl) assertHttpsUrl(settings.imageUrl, 'settings.imageUrl');
      break;
    case 'product_pickup':
      maxLen(settings.heading, 60, 'settings.heading');
      break;
    case 'product_preview':
      maxLen(settings.heading, 80, 'settings.heading');
      maxLen(settings.label, 60, 'settings.label');
      if (settings.open !== undefined && typeof settings.open !== 'boolean') {
        throw new BadRequestException('settings.open must be true or false');
      }
      break;
    case 'product_text':
      maxLen(settings.text, 1000, 'settings.text');
      oneOf(settings.size, ['small', 'medium', 'large'] as const, 'settings.size');
      if (settings.sizePx !== undefined && settings.sizePx !== null && (typeof settings.sizePx !== 'number' || !Number.isFinite(settings.sizePx) || settings.sizePx < 1 || settings.sizePx > 1000)) {
        throw new BadRequestException('settings.sizePx must be a number from 1 to 1000');
      }
      break;
    case 'product_buy_buttons':
      for (const k of ['addToCartLabel', 'soldOutLabel', 'preorderLabel', 'addedLabel'] as const) maxLen(settings[k], 30, `settings.${k}`);
      break;
    case 'product_description':
      maxLen(settings.heading, 40, 'settings.heading');
      break;
    case 'product_media':
      oneOf(settings.layout, ['thumbs_left', 'thumbs_bottom', 'grid', 'stacked'] as const, 'settings.layout');
      oneOf(settings.aspect, ['portrait', 'square', 'landscape', 'natural'] as const, 'settings.aspect');
      if (settings.zoom !== undefined && typeof settings.zoom !== 'boolean') throw new BadRequestException('settings.zoom must be true or false');
      break;
    case 'product_questions':
      maxLen(settings.heading, 60, 'settings.heading');
      maxLen(settings.askLabel, 60, 'settings.askLabel');
      maxLen(settings.buttonLabel, 30, 'settings.buttonLabel');
      for (const k of ['buttonColor', 'buttonTextColor']) {
        const v = (settings as Record<string, unknown>)[k];
        if (v !== undefined && v !== null && v !== '' && (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v))) throw new BadRequestException(`settings.${k} must be a colour like #AABBCC`);
      }
      if (settings.showForm !== undefined && typeof settings.showForm !== 'boolean') throw new BadRequestException('settings.showForm must be true or false');
      break;
    case 'product_frequently_bought':
      maxLen(settings.heading, 60, 'settings.heading');
      maxLen(settings.buttonLabel, 30, 'settings.buttonLabel');
      if (settings.maxItems !== undefined && (typeof settings.maxItems !== 'number' || !Number.isInteger(settings.maxItems) || settings.maxItems < 1 || settings.maxItems > 3)) throw new BadRequestException('settings.maxItems must be a whole number from 1 to 3');
      break;
    case 'product_trust_badges': {
      maxLen(settings.heading, 60, 'settings.heading');
      oneOf(settings.layout, ['row', 'column', 'grid'] as const, 'settings.layout');
      oneOf(settings.style, ['plain', 'boxed'] as const, 'settings.style');
      if (settings.items !== undefined) {
        if (!Array.isArray(settings.items) || settings.items.length > 6) throw new BadRequestException('settings.items must be a list of at most 6 badges');
        settings.items.forEach((it: any, i: number) => {
          if (!it || typeof it !== 'object') throw new BadRequestException(`settings.items[${i}] must be an object`);
          oneOf(it.icon, TRUST_ICONS, `settings.items[${i}].icon`);
          maxLen(it.title, 40, `settings.items[${i}].title`);
          maxLen(it.text, 120, `settings.items[${i}].text`);
        });
      }
      break;
    }
    case 'product_title':
    case 'product_price':
    case 'product_quantity':
    case 'product_rating':
    case 'product_sku':
    case 'product_wishlist':
      break;
    case 'product_specs':
      if (settings.showAsTab !== undefined && typeof settings.showAsTab !== 'boolean') throw new BadRequestException('settings.showAsTab must be true or false');
      maxLen(settings.title, 40, 'settings.title');
      oneOf(settings.tableStyle, ['lines', 'striped', 'boxed'] as const, 'settings.tableStyle');
      break;
    case 'product_share':
      for (const n of SHARE_NETWORKS) oneOf(settings[n], ['show', 'hide'] as const, `settings.${n}`);
      maxLen(settings.customLinks, 2000, 'settings.customLinks');
      if (typeof settings.customLinks === 'string') {
        const lines = settings.customLinks.split(/\r?\n/).filter((l) => l.trim());
        if (lines.length > 10) throw new BadRequestException('settings.customLinks allows up to 10 links');
        for (const line of lines) {
          const i = line.indexOf('|');
          const tpl = line.slice(i + 1).trim();
          if (i < 1 || !line.slice(0, i).trim() || line.slice(0, i).trim().length > 30 || !/^https:\/\//i.test(tpl) || !tpl.includes('{url}') || tpl.length > 500) {
            throw new BadRequestException('Each share link must look like: Name | https://site.com/share?u={url}');
          }
        }
      }
      break;

    case 'theme_block':
      validateThemeFields(settings, 'blockKey', 'settings');
      break;

    default:
      throw new BadRequestException(`Unknown block type: ${blockType}`);
  }
}

const NAV_MENU_STYLES = ['dropdown', 'mega'] as const;
/** How a mega panel lays out its links: balanced columns, or grouped under A-Z letters. */
const NAV_MEGA_LAYOUTS = ['default', 'columns', 'az', 'grid', 'sidebar'] as const;
/** Where a mega panel's links come from: the seller's own list, or filled automatically from the catalog. */
const NAV_MEGA_SOURCES = ['none', 'collections', 'vendors', 'categories'] as const;
const MAX_MEGA_PROMOS = 12;
const PAYMENT_ICONS = ['visa', 'mastercard', 'amex', 'paypal', 'applepay', 'googlepay', 'jazzcash', 'easypaisa', 'cod'] as const;

/** email / phone links keep their value in `url`; every link may ask to open in a new tab. */
function assertLinkContact(link: Record<string, any>, prefix: string): void {
  if (link?.linkType === 'email') {
    required(link.url, `${prefix}url`);
    if (typeof link.url !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(link.url) || link.url.length > 120) {
      throw new BadRequestException(`${prefix}url must be a valid email address`);
    }
  }
  if (link?.linkType === 'phone') {
    required(link.url, `${prefix}url`);
    if (typeof link.url !== 'string' || !/^\+?[\d\s().-]{5,25}$/.test(link.url)) {
      throw new BadRequestException(`${prefix}url must be a valid phone number`);
    }
  }
  if (link?.newTab !== undefined && link.newTab !== null && typeof link.newTab !== 'boolean') {
    throw new BadRequestException(`${prefix}newTab must be a boolean`);
  }
}

/** Menu tile images are optional (the seller can clear one: '' / null) but, when present, must be a real https:// URL. */
function assertOptionalImageUrl(value: unknown, field: string): void {
  if (value === undefined || value === null || value === '') return;
  assertHttpsUrl(value, field);
  maxLen(value, 2048, field);
}

/** Navigation item extras: a badge ("New", "Sale"), show-when rules, and (top level only) mega-panel columns and promo cards. */
const PROMO_KEYS = new Set(['imageUrl', 'title', 'text', 'buttonLabel', 'badge', 'link', 'bgColor', 'textColor', 'buttonBg', 'buttonText', 'badgeBg', 'badgeText', 'align', 'fill']);
const PROMO_COLOR_KEYS = ['bgColor', 'textColor', 'buttonBg', 'buttonText', 'badgeBg', 'badgeText'] as const;
const MEGA_PANEL_COLOR_KEYS = ['megaPanelBg', 'megaPanelBorder', 'megaPanelText'] as const;
const HEX6_NAV = /^#[0-9a-fA-F]{6}$/;
const NAV_PROMO_SIDES = ['auto', 'left', 'right', 'top', 'bottom'] as const;
function assertNavExtras(item: Record<string, any>, prefix: string, topLevel: boolean): void {
  const badge = item.badge;
  if (badge !== undefined && badge !== null && badge !== '') {
    if (typeof badge !== 'string' || badge.length > 40 || /[<>]/.test(badge)) throw new BadRequestException(`${prefix}badge can be at most 40 characters, without < or >`);
  }
  const color = item.badgeColor;
  if (color !== undefined && color !== null && color !== '' && (typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color))) {
    throw new BadRequestException(`${prefix}badgeColor must be a colour like #AABBCC`);
  }
  assertShowWhenRules(item, prefix);
  if (!topLevel && item.megaSource !== undefined && item.megaSource !== null && !(NAV_MEGA_SOURCES as readonly string[]).includes(item.megaSource)) {
    throw new BadRequestException(`${prefix}megaSource must be one of: ${NAV_MEGA_SOURCES.join(', ')}`);
  }
  if (!topLevel) {
    if (item.megaColumns !== undefined || item.megaLayout !== undefined || item.megaMaxHeight !== undefined || item.megaWidth !== undefined || item.megaPromoSide !== undefined || item.megaHeading !== undefined || item.megaFooterLabel !== undefined || item.megaFooterLink !== undefined || item.megaViewAll !== undefined || item.megaPanelBg || item.megaPanelBorder || item.megaPanelText || item.megaPanelRadius || (Array.isArray(item.megaPromos) && item.megaPromos.length)) throw new BadRequestException(`${prefix}mega menu options belong to the top-level item`);
    return;
  }
  const cols = item.megaColumns;
  if (cols !== undefined && cols !== null && (typeof cols !== 'number' || !Number.isInteger(cols) || cols < 0 || cols > 8)) {
    throw new BadRequestException('megaColumns must be a whole number from 0 (automatic) to 8');
  }
  if (item.megaLayout !== undefined && item.megaLayout !== null && !(NAV_MEGA_LAYOUTS as readonly string[]).includes(item.megaLayout)) {
    throw new BadRequestException(`megaLayout must be one of: ${NAV_MEGA_LAYOUTS.join(', ')}`);
  }
  if (item.megaSource !== undefined && item.megaSource !== null && !(NAV_MEGA_SOURCES as readonly string[]).includes(item.megaSource)) {
    throw new BadRequestException(`megaSource must be one of: ${NAV_MEGA_SOURCES.join(', ')}`);
  }
  if (item.megaPromoSide !== undefined && item.megaPromoSide !== null && !(NAV_PROMO_SIDES as readonly string[]).includes(item.megaPromoSide)) {
    throw new BadRequestException(`megaPromoSide must be one of: ${NAV_PROMO_SIDES.join(', ')}`);
  }
  const mh = item.megaMaxHeight;
  if (mh !== undefined && mh !== null && (typeof mh !== 'number' || !Number.isInteger(mh) || (mh !== 0 && (mh < 100 || mh > 2000)))) {
    throw new BadRequestException('megaMaxHeight must be 0 (automatic) or a whole number of pixels from 100 to 2000');
  }
  const mw = item.megaWidth;
  if (mw !== undefined && mw !== null && (typeof mw !== 'number' || !Number.isInteger(mw) || (mw !== 0 && (mw < 300 || mw > 2400)))) {
    throw new BadRequestException('megaWidth must be 0 (the theme\'s own) or a whole number of pixels from 300 to 2400');
  }
  if (item.megaViewAll !== undefined && item.megaViewAll !== null && typeof item.megaViewAll !== 'boolean') throw new BadRequestException('megaViewAll must be a boolean');
  for (const k of MEGA_PANEL_COLOR_KEYS) {
    const v = item[k];
    if (v !== undefined && v !== null && v !== '' && (typeof v !== 'string' || !HEX6_NAV.test(v))) throw new BadRequestException(`${k} must be a colour like #AABBCC`);
  }
  const mr = item.megaPanelRadius;
  if (mr !== undefined && mr !== null && (typeof mr !== 'number' || !Number.isInteger(mr) || mr < 0 || mr > 48)) {
    throw new BadRequestException('megaPanelRadius must be a whole number of pixels from 0 to 48');
  }
  for (const [k, max] of [['megaHeading', 120], ['megaFooterLabel', 120]] as const) {
    const v = item[k];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v !== 'string' || v.length > max || /[<>]/.test(v)) throw new BadRequestException(`${k} can be at most ${max} characters, without < or >`);
  }
  assertLinkTarget(item.megaFooterLink, 'megaFooterLink');
  if (item.megaFooterLink) assertLinkContact(item.megaFooterLink, 'megaFooterLink.');
  const promos = item.megaPromos;
  if (promos === undefined || promos === null) return;
  if (!Array.isArray(promos) || promos.length > MAX_MEGA_PROMOS) throw new BadRequestException(`A mega menu can have at most ${MAX_MEGA_PROMOS} promo cards`);
  promos.forEach((p: any, i: number) => {
    const at = `megaPromos[${i}]`;
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new BadRequestException(`${at} is invalid`);
    for (const k of Object.keys(p)) if (!PROMO_KEYS.has(k)) throw new BadRequestException(`${at}.${k} is not a promo card field`);
    assertOptionalImageUrl(p.imageUrl, `${at}.imageUrl`);
    for (const [k, max] of [['title', 300], ['text', 500], ['buttonLabel', 200], ['badge', 30]] as const) {
      const v = p[k];
      if (v === undefined || v === null || v === '') continue;
      if (typeof v !== 'string' || v.length > max || /[<>]/.test(v)) throw new BadRequestException(`${at}.${k} can be at most ${max} characters, without < or >`);
    }
    for (const k of PROMO_COLOR_KEYS) {
      const v = p[k];
      if (v !== undefined && v !== null && v !== '' && (typeof v !== 'string' || !HEX6_NAV.test(v))) throw new BadRequestException(`${at}.${k} must be a colour like #AABBCC`);
    }
    if (p.align !== undefined && p.align !== null && p.align !== '' && p.align !== 'left' && p.align !== 'center') throw new BadRequestException(`${at}.align must be left or center`);
    if (p.fill !== undefined && p.fill !== null && typeof p.fill !== 'boolean') throw new BadRequestException(`${at}.fill must be a boolean`);
    if (!p.imageUrl && !p.title) throw new BadRequestException(`${at} needs a picture or a title`);
    assertLinkTarget(p.link, `${at}.link`);
    if (p.link) assertLinkContact(p.link, `${at}.link.`);
  });
}

function validateNavChildren(item: Record<string, any>, depth: number): void {
  if (item.children === undefined) return;
  if (!Array.isArray(item.children)) throw new BadRequestException('children must be an array');
  if (depth >= 3 && item.children.length) throw new BadRequestException('Navigation menus cannot exceed 3 levels');
  for (const child of item.children) {
    required(child?.label, 'children[].label');
    maxLen(child?.label, 40, 'children[].label');
    required(child?.linkType, 'children[].linkType');
    oneOf(child?.linkType, NAV_LINK_TYPES, 'children[].linkType');
    if (child?.linkType === 'page') required(child?.pageSlug, 'children[].pageSlug');
    if (child?.linkType === 'external') assertHttpsUrl(child?.url, 'children[].url');
    if (child?.linkType === 'category') required(child?.categoryId, 'children[].categoryId');
    if (child?.linkType === 'collection') required(child?.collectionId, 'children[].collectionId');
    if (child?.linkType === 'product') required(child?.productId, 'children[].productId');
    assertLinkContact(child, 'children[].');
    assertOptionalImageUrl(child?.imageUrl, 'children[].imageUrl');
    assertNavExtras(child, 'children[].', false);
    if (child?.children !== undefined) validateNavChildren(child, depth + 1);
  }
}

// ── Header/footer block-array validation (StoreTheme header/footer, and the
// ThemeDefinition catalog's own header/footer, which must satisfy the exact
// same rule) — shared here rather than duplicated/cross-imported between
// `store-theme` and `theme-catalog`. ─────────────────────────────────────

export const HEADER_ALLOWED_BLOCK_TYPES = ['nav_link'];
export const FOOTER_ALLOWED_BLOCK_TYPES = ['footer_column', 'social_link', 'copyright_text', 'footer_text', 'footer_contact', 'footer_payment_icons',
  'footer_brand', 'footer_newsletter', 'footer_image', 'footer_app'];

export function validateBlocks(blocks: { type: string; settings: Record<string, any> }[], allowed: readonly string[], max: number): void {
  if (blocks.length > max) throw new BadRequestException(`Cannot have more than ${max} items`);
  for (const block of blocks) {
    if (!allowed.includes(block.type)) throw new BadRequestException(`Block type "${block.type}" is not allowed here`);
    validateBlockSettings(block.type, block.settings ?? {});
  }
}

/** Validates every block in an array against the given expected type(s) —
 *  used when a section type only accepts one specific block type.
 *
 *  Phase 8 — `allowAppBlocks` (default false, so every pre-existing call
 *  site is unaffected) lets an app-provided block (`Block.type` shaped
 *  `app:<appId>:<blockKey>`, see `app-block.util.ts`) through this
 *  first-party check untouched — it's validated separately, WITH real
 *  database access (is the app installed for this store? is this section
 *  type actually in that app's own supported list?), by
 *  `AppsService.assertBlocksAllowed`, called from the same service right
 *  after this function — this file stays a pure, DB-free validator, same
 *  as before this feature existed. */
export function validateBlocksOfType(blocks: { type: string; settings: Record<string, any>; blocks?: any[] | null }[], allowedTypes: readonly string[], allowAppBlocks = false): void {
  // The cap counts every block in the tree, so nesting can never make a section bigger than a flat one could be.
  if (countBlocks(blocks) > MAX_BLOCKS_PER_SECTION) {
    throw new BadRequestException(`A section can have up to ${MAX_BLOCKS_PER_SECTION} blocks`);
  }
  if (blockDepth(blocks) > MAX_BLOCK_DEPTH) {
    throw new BadRequestException(`Blocks can be nested up to ${MAX_BLOCK_DEPTH} levels deep`);
  }
  for (const block of blocks) {
    if (allowAppBlocks && isAppBlockType(block.type)) continue;
    if (!allowedTypes.includes(block.type)) {
      throw new BadRequestException(`Block type "${block.type}" is not allowed in this section`);
    }
    validateBlockSettings(block.type, block.settings ?? {});
    validateChildBlocks(block);
  }
}

/** Children of a block (nested blocks): only container types may have them, each child type must be allowed there, at most 20 per container. */
function validateChildBlocks(block: { type: string; blocks?: any[] | null }): void {
  const kids = block.blocks;
  if (kids == null) return;
  if (!Array.isArray(kids)) throw new BadRequestException('blocks must be an array');
  if (kids.length === 0) return;
  const allowed = BLOCK_ALLOWED_CHILD_TYPES[block.type];
  if (!allowed) throw new BadRequestException(`Block type "${block.type}" cannot hold other blocks`);
  if (kids.length > MAX_CHILD_BLOCKS) throw new BadRequestException(`A block can hold up to ${MAX_CHILD_BLOCKS} blocks`);
  for (const child of kids) {
    if (!child || typeof child.type !== 'string') throw new BadRequestException('Every nested block needs a type');
    if (!allowed.includes(child.type)) throw new BadRequestException(`Block type "${child.type}" is not allowed inside "${block.type}"`);
    if (child.settings != null && (typeof child.settings !== 'object' || Array.isArray(child.settings))) throw new BadRequestException('settings must be an object');
    validateBlockSettings(child.type, child.settings ?? {});
    validateChildBlocks(child);
  }
}

/** Maps a section type to the block type(s) its `blocks` array is allowed to contain — empty array means the section takes no blocks. Typed against `BlockType` (not `string`) so a typo'd or retired block-type name here is a compile error, not a silent runtime gap. */
export const SECTION_ALLOWED_BLOCK_TYPES: AllowedBlockTypesMap = {
  saved_section: [],
  hero: ['hero_slide'],
  rich_text: ['paragraph', 'heading', 'image', 'video', 'quote', 'list', 'divider', 'group'],
  featured_products: [],
  product_catalog: [],
  image_with_text: ['image_text_pair'],
  testimonials: ['testimonial'],
  faq: ['faq_item'],
  video: [],
  map: [],
  documents_grid: [],
  featured_category_grid: [],
  trust_badges: ['trust_badge_item'],
  newsletter: [],
  blog_posts: [],
  metaobject_list: [],
  collection_product_grid: [],
  category_product_grid: [],
  editorial_lookbook: ['lookbook_item'],
  farm_story: ['farm_story_step'],
  drop_countdown: [],
  craft_process: ['craft_process_step'],
  tech_specs_compare: ['spec_row'],
  soft_gallery: ['gallery_item'],
  feature_list: ['feature_item'],
  team_grid: ['team_member'],
  stats_counter: ['stat_item'],
  spotlight_product: ['spotlight_tile'],
  gallery_grid: ['gallery_image'],
  layout_grid: ['layout_item', 'group'],
  hero_split: ['hero_slide', 'promo_card'],
  multicolumn: ['multicolumn_column'],
  promo_cards: ['promo_card'],
  collection_columns: ['collection_column'],
  product_tabs: ['collection_column'],
  image_mosaic: ['mosaic_image'],
  logo_list: ['logo_item'],
  marquee: ['marquee_item'],
  custom_html: [],
  image_banner: [],
  collection_list: ['collection_item'],
  divider: [],
  multirow: ['multirow_row'],
  collage: ['collage_item'],
  featured_product: [],
  collection_banner: [],
  recently_viewed: [],
  store_locations: ['location_item'],
  contact_form: ['info_item', 'social_link'],
  contact_info: ['info_item', 'social_link'],
  review_form: [],
  customer_reviews: [],
  booking: [],
  related_products: [],
  product_main: ['product_media', 'product_title', 'product_price', 'product_variant_picker', 'product_quantity', 'product_buy_buttons', 'product_description', 'product_rating', 'product_sku', 'product_wishlist', 'product_share', 'product_specs', 'product_buy_now', 'product_collapsible_tab', 'product_size_chart', 'product_text', 'product_pickup', 'product_trust_badges', 'product_questions', 'product_frequently_bought', 'product_preview'],
  search_results: [],
  cart_items: [],
  cart_summary: [],
  blog_post_list: [],
  article_content: [],
  page_content: [],
  chrome_bar: [],
  theme_section: ['theme_block'],
};
