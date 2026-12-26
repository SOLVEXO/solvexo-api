/* eslint-disable prettier/prettier */
import type { SectionType } from '../schemas/section.schema';
import type { ContentItem } from './content-items.util';

/**
 * The typed contract for every `Section.settings`/`Block.settings` shape
 * this app actually has, mirrored field-for-field from the runtime checks in
 * `section-settings.validator.ts` — this file doesn't invent new shapes, it
 * gives the ones already enforced there a real static type so callers get
 * autocomplete/compile-time safety instead of `Record<string, any>`.
 *
 * `Section.settings`/`Block.settings` stay `Record<string, any>` at the
 * Mongoose/DTO layer (settings genuinely arrive as untrusted network JSON —
 * that's what the validator's job is), so these types are a documentary/
 * call-site contract, not a replacement for runtime validation. The one
 * place this DOES buy a real compile-time guarantee is exhaustiveness: see
 * `validateSectionSettings`'s `never`-typed default case, which fails to
 * compile the moment a new `SectionType` is added to `SECTION_TYPES` without
 * a matching branch here and in the validator.
 *
 * Frontend note: `solvexo/src/api/services/sectionSettingsTypes.ts` mirrors
 * this file's shapes for the same reason on the client side. The two repos
 * have no shared-package/codegen link today, so they're kept in sync by hand
 * — a real limitation, not a hidden one (flagged in the Phase 0 report).
 */

export interface BaseSectionSettings {
  heading?: string;
  /** Free content layer (every section): any number of positioned
   *  headings / paragraphs / buttons / images, each with its own anchor. */
  contentItems?: ContentItem[];
  /** Optional section-level spacing, in CSS pixels. Omitted values preserve
   *  each theme's existing layout; accepted range is 0–160. */
  spacingTop?: number;
  spacingBottom?: number;
  /** Inner space: replaces the section's own top/bottom padding, inside its background (0–160). */
  paddingTop?: number;
  paddingBottom?: number;
  /** "Design & visibility" (every section): see `validateCommonSectionDesign`. */
  visibility?: 'all' | 'desktop' | 'mobile';
  fullWidth?: boolean;
  backgroundImageUrl?: string | null;
  backgroundOverlay?: number | null;
  anchorId?: string | null;
  customCss?: string | null;
  /** Section look: own background colour, border, rounded corners and shadow (see `validateCommonSectionDesign`). */
  sectionBgColor?: string | null;
  borderWidth?: number | null;
  borderColor?: string | null;
  borderRadius?: number | null;
  shadow?: 'none' | 'soft' | 'medium' | 'strong';
  /** Design v2: phone-only spacing, gradient / video background, text style, entrance animation, sticky and "show when" rules. */
  spacingTopMobile?: number | null;
  spacingBottomMobile?: number | null;
  paddingTopMobile?: number | null;
  paddingBottomMobile?: number | null;
  gradientFrom?: string | null;
  gradientTo?: string | null;
  gradientAngle?: number | null;
  backgroundVideoUrl?: string | null;
  /** Seconds the background video starts / stops at (0 or absent = whole video) and whether a thin progress bar is drawn. */
  backgroundVideoStart?: number | null;
  backgroundVideoEnd?: number | null;
  backgroundVideoProgress?: boolean;
  textAlign?: 'default' | 'left' | 'center' | 'right';
  textAlignMobile?: 'default' | 'left' | 'center' | 'right';
  textColor?: string | null;
  headingColor?: string | null;
  /** Product-grid sections: colour of the small label above the heading, the filter/sort buttons, the product count and the product names on the cards. */
  /** "Elements" design group, every section: size of the section's own headings / paragraphs and look of its buttons. Empty = the theme's own look. */
  elHeadingSize?: number | null;
  elHeadingSizeMobile?: number | null;
  elTextSize?: number | null;
  elTextSizeMobile?: number | null;
  elBtnBg?: string | null;
  elBtnColor?: string | null;
  elBtnFontSize?: number | null;
  elBtnHeight?: number | null;
  elBtnWidth?: number | null;
  elBtnFull?: boolean | null;
  elBtnRadius?: number | null;
  catalogLabelColor?: string | null;
  eyebrowSize?: number | null;
  eyebrowSizeMobile?: number | null;
  eyebrowWeight?: number | null;
  eyebrowSpacing?: number | null;
  eyebrowCase?: 'default' | 'uppercase' | 'lowercase' | 'capitalize' | 'none' | null;
  catalogFilterColor?: string | null;
  catalogCountColor?: string | null;
  catalogNameColor?: string | null;
  headingWeight?: 'default' | 'normal' | 'medium' | 'semibold' | 'bold' | 'black';
  headingCase?: 'default' | 'uppercase' | 'lowercase' | 'capitalize' | 'sentence' | 'none';
  animation?: 'none' | 'fade' | 'slide-up' | 'slide-left' | 'slide-right' | 'zoom';
  animationSpeed?: 'fast' | 'normal' | 'slow';
  animationDelay?: number | null;
  sticky?: boolean;
  stickyOffset?: number | null;
  showTo?: 'all' | 'guests' | 'customers';
  showFrom?: string | null;
  showUntil?: string | null;
  showCountries?: string | null;
  hideCountries?: string | null;
  showLanguages?: string | null;
}

/** Shared by any block/section CTA — a nav link, footer link, or hero/image-with-text button. */
export interface LinkTarget {
  linkType: 'home' | 'page' | 'blog' | 'external' | 'category' | 'collection';
  pageSlug?: string;
  url?: string;
  categoryId?: string;
  collectionId?: string;
}

// ── Section settings, one per `SectionType` ─────────────────────────────────

export interface HeroSectionSettings extends BaseSectionSettings {
  /** `adapt` = every slide takes its image's own height (nothing is cropped). */
  heightPreset?: 'small' | 'medium' | 'large' | 'adapt' | 'custom';
  /** Height on phones; absent / `same` = follow `heightPreset`. */
  mobileHeightPreset?: 'same' | 'small' | 'medium' | 'large' | 'adapt' | 'custom';
  /** `fill` crops the picture to the slide; `whole` shows all of it (the rest is a soft blur of the same picture). */
  imageFit?: 'fill' | 'whole';
  /** The seller's own slide height in px (150 to 1400) when the height is `custom`; the phone one falls back to this. */
  customHeight?: number;
  mobileCustomHeight?: number;
  /** Optional max width of the whole slideshow in px (320 to 2400); absent = the theme's page width. */
  maxWidth?: number;
  /** Banner frame: `contained` (theme page width), `full` (edge to edge) or `screen` (no gaps at all). */
  bannerWidth?: 'contained' | 'full' | 'screen';
  /** Gap above / at the sides of the banner in px (0 to 200); absent = the theme's own gap. */
  gapTop?: number;
  gapSide?: number;
  /** Banner corner radius in px (0 to 80); absent = the theme's own. */
  cornerRadius?: number;
  /** Phones: put the slide text over the image (default) or in its own area below it. */
  mobileTextLayout?: 'overlay' | 'below';
  /** Slideshow behaviour (Shopify parity). Absent = autoplay on, 5 s, no arrows, no pause button, dots, slide. */
  autoplay?: boolean;
  autoplaySeconds?: number;
  showArrows?: boolean;
  showPauseButton?: boolean;
  pagination?: 'dots' | 'counter' | 'none';
  transition?: 'slide' | 'fade';
}
/** Dynamic Sources — the section's own `heading` (inherited from
 *  `BaseSectionSettings`) can bind to a real metafield the same way a
 *  `paragraph`/`heading` BLOCK's `text` can. */
export interface RichTextSectionSettings extends BaseSectionSettings {
  alignment?: 'left' | 'center' | 'right';
  dynamicSourceNamespace?: string;
  dynamicSourceKey?: string;
}
export interface FeaturedProductsSectionSettings extends BaseSectionSettings {
  source: 'manual' | 'category' | 'collection' | 'bestsellers' | 'newArrivals' | 'trending' | 'pinned' | 'onSale' | 'rules';
  categoryId?: string;
  collectionId?: string;
  /** Several categories / collections (up to 12). The single `categoryId` / `collectionId` above is the older form and still works. */
  categoryIds?: string[];
  collectionIds?: string[];
  /** Source "rules": products that match ALL of these (all optional). Tags / vendors: any-of within the list. Prices are in the store's currency. */
  ruleTags?: string[];
  ruleVendors?: string[];
  rulePriceMin?: number | null;
  rulePriceMax?: number | null;
  ruleType?: 'all' | 'physical' | 'digital';
  ruleStock?: 'any' | 'in_stock';
  ruleOnSale?: boolean;
  ruleSort?: 'newest' | 'oldest' | 'best_selling' | 'trending' | 'price_asc' | 'price_desc' | 'title_asc' | 'title_desc' | 'best_rated';
  /** Any source: leave out products that can not be bought right now. */
  hideSoldOut?: boolean;
  /** Required, 1-24 items, only when `source === 'manual'`. */
  productIds?: string[];
  /** 1-24. */
  limit?: number;
  columns?: 2 | 3 | 4;
}
export interface ProductCatalogSectionSettings extends BaseSectionSettings {
  defaultSort?: 'newest' | 'price_asc' | 'price_desc' | 'best_rated' | 'best_selling';
  columns?: 2 | 3 | 4;
  /** At most one of categoryId/collectionId may be set. */
  categoryId?: string;
  collectionId?: string;
  showFilters?: boolean;
}
// eslint-disable-next-line @typescript-eslint/no-empty-object-pattern, @typescript-eslint/no-empty-interface
export interface ImageWithTextSectionSettings extends BaseSectionSettings {}
export interface TestimonialsSectionSettings extends BaseSectionSettings {
  /** How testimonials are laid out. `grid` = static cards; `carousel` = auto-rotating slides. */
  layout?: 'grid' | 'carousel';
  /** Grid columns (desktop). Carousel ignores this. */
  columns?: number;
  /** Text alignment inside each card. */
  textAlign?: 'left' | 'center' | 'right';
  /** Where the avatar/photo sits relative to the quote text. */
  imagePosition?: 'top' | 'left' | 'right' | 'bottom' | 'none';
  /** Carousel-only: auto-rotate slides. */
  autoplay?: boolean;
  /** Seconds between carousel slides. */
  autoplaySeconds?: number;
  /** Carousel-only: show prev/next arrows. */
  showArrows?: boolean;
  /** Carousel-only: pagination style. */
  pagination?: 'dots' | 'none';
  /** Carousel-only: transition style. */
  transition?: 'slide' | 'fade';
}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface FaqSectionSettings extends BaseSectionSettings {}
/** The store's Documents library as cards (Online Store -> Documents). */
export interface DocumentsGridSectionSettings extends BaseSectionSettings {
  /** Empty = every category. */
  category?: string;
  columns?: number;
  showDescription?: boolean;
}

/** A Google map. The seller gives an address (or pastes Google's "Embed a map" code); sizes, corners and the info card are theirs. */
export interface MapSectionSettings extends BaseSectionSettings {
  /** What the map shows, e.g. "Shahzaib Center, Urdu Bazar, Karachi". Used when `embedUrl` is empty. */
  address?: string;
  /** Google's "Embed a map" src (or the whole <iframe> code, reduced to its src on save). Only www.google.com/maps/embed links. */
  embedUrl?: string;
  zoom?: number;
  mapType?: 'roadmap' | 'satellite';
  width?: 'narrow' | 'standard' | 'wide' | 'full';
  /** Pixels, desktop / phone. */
  height?: number;
  heightMobile?: number;
  corners?: 'none' | 'small' | 'medium' | 'large';
  cornersPx?: number;
  grayscale?: boolean;
  border?: boolean;
  /** Where the info card sits; `none` hides it. */
  cardPosition?: 'none' | 'overlay-left' | 'overlay-right' | 'below' | 'beside-left' | 'beside-right';
  cardTitle?: string;
  cardText?: string;
  phone?: string;
  email?: string;
  hours?: string;
  directionsLabel?: string;
  showDirections?: boolean;
  caption?: string;
}

export interface VideoSectionSettings extends BaseSectionSettings {
  /** Must be a youtube.com/youtu.be/vimeo.com https:// link. */
  videoUrl?: string;
  /** Alternative to `videoUrl`: an uploaded (Cloudinary-hosted) video file. */
  videoFileUrl?: string;
  aspectRatio?: '16:9' | '4:3' | '1:1' | '21:9' | '9:16';
  width?: 'narrow' | 'standard' | 'wide' | 'full';
  corners?: 'none' | 'small' | 'medium' | 'large';
  cornersPx?: number;
  fit?: 'cover' | 'contain';
  coverImageUrl?: string;
  autoplay?: boolean;
  loop?: boolean;
  muted?: boolean;
  showControls?: boolean;
  caption?: string;
}
export interface FeaturedCategoryGridSectionSettings extends BaseSectionSettings {
  /** Required, 1-12 items. */
  categoryIds: string[];
  /** Optional per-card choices: the card's own title, photo and link (blank = the category's own). */
  tiles?: Array<{ categoryId: string; title?: string; imageUrl?: string; link?: Record<string, unknown> }>;
  columns?: 2 | 3 | 4;
  /** Absent / `default` = square tiles. */
  imageRatio?: 'default' | 'adapt' | 'portrait' | 'square' | 'landscape';
}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface TrustBadgesSectionSettings extends BaseSectionSettings {}
/** Latest posts from the store's default blog. */
export interface BlogPostsSectionSettings extends BaseSectionSettings {
  /** 1-12, default 3. */
  limit?: number;
  /** Absent / `default` = 4:3 covers. */
  imageRatio?: 'default' | 'adapt' | 'portrait' | 'square' | 'landscape';
}
export interface NewsletterSectionSettings extends BaseSectionSettings {
  subtext?: string;
}
/** Lists every real entry of one seller-defined Metaobject type (see
 *  `metaobjects/`) — `metaobjectType` is the definition's stable `type`
 *  slug, not its Mongo `_id` (matches how the public entries-by-type route
 *  is keyed). */
export interface MetaobjectListSectionSettings extends BaseSectionSettings {
  metaobjectType: string;
}
/** No `collectionId`/`heading` here (unlike `ProductCatalogSectionSettings`) — this section is contextual, always the collection the visitor is currently on. See `SECTION_TYPES`'s comment for why it's excluded from the general "Add Section" picker. */
export interface CollectionProductGridSectionSettings {
  defaultSort?: 'newest' | 'price_asc' | 'price_desc' | 'best_rated' | 'best_selling';
  columns?: number;
  showFilters?: boolean;
}

// ── Theme-exclusive sections ─────────────────────────────────────────────
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface EditorialLookbookSectionSettings extends BaseSectionSettings {}
export interface FarmStorySectionSettings extends BaseSectionSettings {
  subheading?: string;
  imageUrl?: string;
}
export interface DropCountdownSectionSettings extends BaseSectionSettings {
  subheading?: string;
  /** ISO date/time string — a countdown target, not validated against any particular format beyond being a string (an unparseable value just renders as "Dropped!" client-side). */
  targetDate?: string;
  ctaText?: string;
  ctaLink?: LinkTarget;
}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface CraftProcessSectionSettings extends BaseSectionSettings {}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface TechSpecsCompareSectionSettings extends BaseSectionSettings {}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface SoftGallerySectionSettings extends BaseSectionSettings {}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface FeatureListSectionSettings extends BaseSectionSettings {}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface TeamGridSectionSettings extends BaseSectionSettings {}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface StatsCounterSectionSettings extends BaseSectionSettings {}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface GalleryGridSectionSettings extends BaseSectionSettings {
  /** Images per row on desktop (phones show 2). */
  columns?: 2 | 3 | 4 | 5;
  imageRatio?: 'default' | 'adapt' | 'portrait' | 'square' | 'landscape';
}
export interface CollectionListSectionSettings extends BaseSectionSettings {
  columns?: 2 | 3 | 4;
  /** How many collections to show (1-24). */
  limit?: number;
  imageRatio?: 'default' | 'adapt' | 'portrait' | 'square' | 'landscape';
  /** theme = the theme's own corners (default) / rounded / circle (round photo). */
  imageShape?: 'theme' | 'rounded' | 'circle';
  showDescription?: boolean;
  /** Card around each tile: none (default) / thin border / filled background. */
  cardStyle?: 'none' | 'bordered' | 'filled';
  /** Look of each tile's button (only tiles that have button text show one). */
  buttonStyle?: 'solid' | 'outline' | 'link';
  /** link = a tile opens its collection page (default). show_products = a tile shows that collection's products under the grid, with an "Add all to cart" button. */
  clickAction?: 'link' | 'show_products';
  /** show_products only: print the total price of the shown products. Default on. */
  showSubtotal?: boolean;
  /** show_products only: own text for the add-all button (empty = "Add all N to cart"). */
  addAllLabel?: string;
  /** show_products only: product columns (1-8). */
  productColumns?: number;
}
export interface StoreLocationsSectionSettings extends BaseSectionSettings {}
export interface RelatedProductsSectionSettings extends BaseSectionSettings {
  /** Where the products come from. Omitted = 'related' (older sections keep working unchanged).
   *  related = same category as the viewed product · complementary = picked on each product's own page ·
   *  category / collection / manual = the same fixed list on every product page. */
  source?: 'related' | 'complementary' | 'category' | 'collection' | 'manual';
  categoryId?: string;
  collectionId?: string;
  /** 1-24, only when `source === 'manual'`. */
  productIds?: string[];
  columns?: 2 | 3 | 4;
  /** How many related products (2-12). */
  limit?: number;
}
export interface ReviewFormSectionSettings extends BaseSectionSettings {
  /** Text under the heading. What the form asks is the seller's "Review form" setting (Reviews page), not this section. */
  intro?: string;
}
export interface CustomerReviewsSectionSettings extends BaseSectionSettings {
  /** 'selected' = only reviews the seller switched on ("Show on website"), 'all' = every approved review. */
  source?: 'selected' | 'all';
  kind?: 'all' | 'store' | 'product';
  minRating?: number;
  limit?: number;
  layout?: 'grid' | 'list';
  showSummary?: boolean;
  showVerified?: boolean;
  showProduct?: boolean;
  showDate?: boolean;
  showReply?: boolean;
}
export interface BookingSectionSettings extends BaseSectionSettings {
  intro?: string;
  /** How the services are laid out; each theme draws every one of them in its own style. */
  layout?: 'grid' | 'list' | 'banner' | 'quick';
  /** Services to show (empty = all active ones, up to `limit`). */
  serviceIds?: string[];
  limit?: number;
  buttonLabel?: string;
  showPrice?: boolean;
  showDuration?: boolean;
}
/** The info card (address / phone / email / hours / social icons). Every look key is optional: missing = the theme's own look. */
export interface ContactCardSettings {
  cardHeading?: string;
  cardText?: string;
  /** Small label above the card heading / above the form heading; colour for both. */
  cardEyebrow?: string;
  formEyebrow?: string;
  formHeading?: string;
  eyebrowColor?: string;
  showSocial?: boolean;
  showIcons?: boolean;
  socialShape?: 'circle' | 'rounded' | 'plain';
  socialColor?: 'brand' | 'custom' | null;
  socialCustomColor?: string;
  socialFilled?: boolean;
  /** Width and height of one social button in px (24-72). */
  socialSize?: number;
  iconColor?: string;
  cardBg?: string;
  cardTextColor?: string;
  cardBorderColor?: string;
  cardBorderWidth?: number;
  cardRadius?: number;
  cardPadding?: number;
  cardHeadingSize?: number;
  cardShadow?: 'none' | 'soft' | 'strong';
}
export interface ContactInfoSectionSettings extends BaseSectionSettings, ContactCardSettings {}
export interface InfoItemBlockSettings {
  kind: 'address' | 'phone' | 'email' | 'hours' | 'website' | 'custom';
  label?: string;
  value: string;
}
export interface ContactFormSectionSettings extends BaseSectionSettings, ContactCardSettings {
  /** Show the info card beside the form (its lines are this section's `info_item` blocks). */
  showInfo?: boolean;
  infoPosition?: 'left' | 'right';
  /** Width of the info card as a percent of the row (25-60). */
  infoWidth?: number;
  layoutGap?: number;
  formBg?: string;
  formBorderColor?: string;
  formBorderWidth?: number;
  formRadius?: number;
  formPadding?: number;
  fieldBg?: string;
  fieldBorderColor?: string;
  fieldRadius?: number;
  labelColor?: string;
  labelSize?: number;
  buttonBg?: string;
  buttonColor?: string;
  buttonRadius?: number;
  buttonFull?: boolean;
  /** A line of text above the form. */
  intro?: string;
  buttonLabel?: string;
  successMessage?: string;
  showPhone?: boolean;
  /** The seller-built field list (see store-contact/contact-form-fields.util.ts). Missing = the old fixed form. */
  fields?: unknown[];
  /** Shown in the inbox so answers of different forms can be told apart. */
  formName?: string;
  /** 'message' (default) shows successMessage; 'redirect' sends the visitor to redirectUrl. */
  successAction?: 'message' | 'redirect';
  redirectUrl?: string;
  /** 'inline' (default) draws the form on the page; 'popup' shows a button that opens it in a dialog. */
  display?: 'inline' | 'popup';
  popupButtonLabel?: string;
  /** Up to 5 addresses (comma / line separated) that get an email with every answer. */
  notifyEmails?: string;
  autoReplyEnabled?: boolean;
  autoReplySubject?: string;
  autoReplyBody?: string;
}

// ── Shopify-parity section library ──────────────────────────────────────────
export interface MulticolumnSectionSettings extends BaseSectionSettings {
  /** Columns per row on desktop (phones always stack). */
  columns?: 1 | 2 | 3 | 4;
  textAlign?: 'left' | 'center';
  imageRatio?: 'default' | 'adapt' | 'portrait' | 'square' | 'landscape';
}
/** "Promo cards": a row of free-form cards (image + text panel) where every card can have its own layout and colours. */
export type PromoCardLayout = 'image-left' | 'image-right' | 'image-top' | 'image-bottom' | 'overlay';
export interface PromoCardsSectionSettings extends BaseSectionSettings {
  /** Grid columns on desktop, 1-12 (cards can span several). */
  columns?: number;
  /** `grid` (default) wraps cards into rows; `slider` keeps them in one horizontal swipe/scroll row. */
  display?: 'grid' | 'slider';
  layout?: PromoCardLayout;
  /** Card height in px, 0 or empty = fit the content. */
  cardHeight?: number;
  /** Share of the card the image takes in the side-by-side layouts, 10-90. */
  imageWidth?: number;
  /** Space between cards in px. */
  gap?: number;
  /** Corner radius in px; empty = the theme's own. */
  radius?: number | null;
  /** Space inside the text panel in px; empty = automatic. */
  padding?: number | null;
  contentAlign?: 'left' | 'center' | 'right';
  contentPosition?: 'top' | 'center' | 'bottom' | 'spread';
  headingSize?: number;
  bodySize?: number;
}
/** "Collection columns": side-by-side columns, each listing one source's products as compact rows (photo, name, price). Every size/colour is the seller's. */
export type CollectionColumnsSectionSettings = BaseSectionSettings & { [key: string]: unknown };
export type ProductTabsSectionSettings = BaseSectionSettings & { [key: string]: unknown };
export type CollectionColumnBlockSettings = { [key: string]: unknown };
/** "Image mosaic": a free grid of images; each image has its own link and can span several columns/rows. */
export type ImageMosaicSectionSettings = BaseSectionSettings & { [key: string]: unknown };
export type MosaicImageBlockSettings = { [key: string]: unknown };
export interface PromoCardBlockSettings {
  imageUrl?: string;
  imageLinkOn?: boolean;
  imageLink?: LinkTarget;
  /** Empty = follow the section's layout. */
  layout?: PromoCardLayout | '';
  /** How many grid columns this card takes (1-12). */
  colSpan?: number;
  /** This card's own height in px; empty = the section's. */
  cardHeight?: number | null;
  eyebrow?: string;
  heading?: string;
  body?: string;
  ctaText?: string;
  ctaLink?: LinkTarget;
  ctaStyle?: 'solid' | 'outline' | 'link';
  cta2Text?: string;
  cta2Link?: LinkTarget;
  cta2Style?: 'solid' | 'outline' | 'link';
  bgColor?: string;
  textColor?: string;
  buttonBg?: string;
  buttonText?: string;
  overlayOpacity?: number;
  imageFit?: 'cover' | 'contain';
  focalPoint?: string;
}
export interface LogoListSectionSettings extends BaseSectionSettings {
  /** Logo height in px, 24-120. */
  logoHeight?: number;
  grayscale?: boolean;
  layout?: 'theme' | 'row' | 'grid' | 'marquee';
  columns?: number;
  logoWidth?: number;
  gap?: number;
  align?: 'theme' | 'left' | 'center' | 'right';
  cellBg?: 'theme' | 'transparent' | 'white' | 'dark' | 'custom';
  cellColor?: string;
  cellBorder?: boolean;
  cellRadius?: number;
  cardShadow?: boolean;
  gridStyle?: 'theme' | 'lines' | 'spaced';
  opacity?: number;
  hover?: 'colour' | 'zoom' | 'lift' | 'none';
  speedSeconds?: number;
  direction?: 'left' | 'right';
  pauseOnHover?: boolean;
}
export interface MarqueeSectionSettings extends BaseSectionSettings {
  speed?: 'slow' | 'medium' | 'fast';
  direction?: 'left' | 'right';
  pauseOnHover?: boolean;
  /** What sits between two messages: the small dot (default), a picked icon / uploaded image (sepIcon*), or nothing. */
  separator?: 'dot' | 'icon' | 'none';
  sepIcon?: string;
  sepIconPath?: string;
  sepIconUrl?: string;
  separatorSize?: number;
  separatorColor?: string;
  /** Space between a message and the separator (px). */
  itemGap?: number;
  itemIconPosition?: 'before' | 'after';
  itemIconSize?: number;
  itemIconColor?: string;
}
export interface CustomHtmlSectionSettings extends BaseSectionSettings {
  /** Seller HTML, sanitized again at render time (no scripts, no event handlers, no javascript: URLs). */
  html?: string;
}
export interface ImageBannerSectionSettings extends BaseSectionSettings {
  imageUrl?: string;
  focalPoint?: string;
  subheading?: string;
  ctaText?: string;
  ctaLink?: LinkTarget;
  heightPreset?: 'small' | 'medium' | 'large' | 'adapt';
  contentAlign?: 'left' | 'center' | 'right';
  contentPosition?: 'top' | 'middle' | 'bottom';
  overlayOpacity?: number;
  textColor?: string;
}
export interface MulticolumnColumnBlockSettings {
  imageUrl?: string;
  heading?: string;
  body?: string;
  ctaText?: string;
  ctaLink?: LinkTarget;
}
export interface LogoItemBlockSettings {
  imageUrl: string;
  alt?: string;
  link?: LinkTarget;
}
export interface MarqueeItemBlockSettings {
  text: string;
  link?: LinkTarget;
  /** Optional icon (name + saved SVG path) or uploaded image shown beside the text. */
  icon?: string;
  iconPath?: string;
  iconUrl?: string;
}

// ── Core/locked sections (Phase 4) — see `SECTION_TYPES`'s own comment.
// No section-level settings for any of these; `product_main`'s real content
// is entirely its 7 fixed blocks (below). ──────────────────────────────────
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface ProductMainSectionSettings {}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface SearchResultsSectionSettings {}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface CartItemsSectionSettings {}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface CartSummarySectionSettings {}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface BlogPostListSectionSettings {}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface ArticleContentSectionSettings {}
export interface PageContentSectionSettings {}
export interface ChromeBarSectionSettings {}

// Compile-time-only helper — `T`'s keys must cover every member of `K` (extra
// keys on `T` are still allowed; TS's structural typing can't cheaply forbid
// those without losing the specific per-key value types, and the real risk
// here is a MISSING key, not an extra one). Used below so deleting/renaming a
// `SectionType`/`BlockType` without updating its settings map is a compile
// error, not a silent runtime gap.
type RequireAllKeys<K extends string, T extends Record<K, unknown>> = T;

/** One entry per `SectionType` (see `section.schema.ts#SECTION_TYPES`) — a missing key here is a compile error, which is what keeps this map honest as section types are added. */
export type SectionSettingsMap = RequireAllKeys<SectionType, {
  hero: HeroSectionSettings;
  rich_text: RichTextSectionSettings;
  featured_products: FeaturedProductsSectionSettings;
  product_catalog: ProductCatalogSectionSettings;
  image_with_text: ImageWithTextSectionSettings;
  testimonials: TestimonialsSectionSettings;
  faq: FaqSectionSettings;
  video: VideoSectionSettings;
  map: MapSectionSettings;
  documents_grid: DocumentsGridSectionSettings;
  featured_category_grid: FeaturedCategoryGridSectionSettings;
  trust_badges: TrustBadgesSectionSettings;
  newsletter: NewsletterSectionSettings;
  blog_posts: BlogPostsSectionSettings;
  metaobject_list: MetaobjectListSectionSettings;
  collection_product_grid: CollectionProductGridSectionSettings;
  category_product_grid: CollectionProductGridSectionSettings;
  editorial_lookbook: EditorialLookbookSectionSettings;
  farm_story: FarmStorySectionSettings;
  drop_countdown: DropCountdownSectionSettings;
  craft_process: CraftProcessSectionSettings;
  tech_specs_compare: TechSpecsCompareSectionSettings;
  soft_gallery: SoftGallerySectionSettings;
  feature_list: FeatureListSectionSettings;
  team_grid: TeamGridSectionSettings;
  stats_counter: StatsCounterSectionSettings;
  gallery_grid: GalleryGridSectionSettings;
  spotlight_product: BaseSectionSettings & Record<string, unknown>;
  layout_grid: BaseSectionSettings & { columns?: number; template?: string; gap?: number; verticalAlign?: string; stackOnMobile?: boolean; maxWidth?: number };
  hero_split: BaseSectionSettings & { sideWidth?: number; sideCount?: number; sideLayout?: string; gap?: number; height?: number; mobileHeight?: number; radius?: number; maxWidth?: number; autoplay?: boolean; autoplaySeconds?: number; showArrows?: boolean; pagination?: string; sideSlider?: boolean; stackOnMobile?: boolean; bannerWidth?: string; gapTop?: number; gapSide?: number; imageFit?: string; transition?: string; arrowStyle?: string; arrowsOnPhone?: boolean; paginationPosition?: string; pauseOnHover?: boolean; showPauseButton?: boolean; heightPreset?: string; customHeight?: number; mobileHeightPreset?: string; mobileCustomHeight?: number; mobileTextLayout?: string };
  multicolumn: MulticolumnSectionSettings;
  promo_cards: PromoCardsSectionSettings;
  collection_columns: CollectionColumnsSectionSettings;
  product_tabs: ProductTabsSectionSettings;
  image_mosaic: ImageMosaicSectionSettings;
  logo_list: LogoListSectionSettings;
  marquee: MarqueeSectionSettings;
  custom_html: CustomHtmlSectionSettings;
  image_banner: ImageBannerSectionSettings;
  collection_list: CollectionListSectionSettings;
  divider: BaseSectionSettings & { style?: 'line' | 'space'; height?: number };
  multirow: BaseSectionSettings & { imageRatio?: string; alternate?: boolean };
  collage: BaseSectionSettings & { layout?: 'left' | 'right' };
  featured_product: BaseSectionSettings & { productIds?: string[]; buttonLabel?: string };
  collection_banner: BaseSectionSettings & { collectionId?: string | null; showImage?: boolean; showDescription?: boolean };
  recently_viewed: BaseSectionSettings & { limit?: number; columns?: number };
  store_locations: StoreLocationsSectionSettings;
  contact_form: ContactFormSectionSettings;
  contact_info: ContactInfoSectionSettings;
  booking: BookingSectionSettings;
  review_form: ReviewFormSectionSettings;
  customer_reviews: CustomerReviewsSectionSettings;
  related_products: RelatedProductsSectionSettings;
  product_main: ProductMainSectionSettings;
  search_results: SearchResultsSectionSettings;
  cart_items: CartItemsSectionSettings;
  cart_summary: CartSummarySectionSettings;
  blog_post_list: BlogPostListSectionSettings;
  article_content: ArticleContentSectionSettings;
  page_content: PageContentSectionSettings;
  chrome_bar: ChromeBarSectionSettings;
  theme_section: ThemeSectionSettings;
  saved_section: SavedSectionSettings;
}>;

// ── Block settings, one per block `type` string ─────────────────────────────
// `Block.type` stays a plain, non-enum-locked string at the schema level
// (see block.schema.ts) since the valid set differs by parent context
// (header vs. footer vs. hero vs. rich_text, etc.) — `BLOCK_TYPES` here is
// the full catalog across every context, for validator typing only.

/** Nested dropdown link. Runtime validation caps navigation at three levels
 *  (Shopify-style) and eight items per dropdown. */
export interface NavLinkChildSettings extends LinkTarget {
  label: string;
  /** Optional mega-panel tile image (https). */
  imageUrl?: string | null;
  /** This column fills itself from the catalog instead of its own links. */
  megaSource?: 'none' | 'collections' | 'vendors' | 'categories';
  children?: NavLinkChildSettings[];
}
export interface NavLinkBlockSettings extends LinkTarget {
  label: string;
  highlight?: boolean;
  /** Top-level items only: how the children are presented. Defaults to `dropdown`. */
  menuStyle?: 'dropdown' | 'mega';
  /** Mega only: balanced columns (default) or A-Z letter groups. */
  megaLayout?: 'columns' | 'az' | 'grid' | 'sidebar';
  /** Mega only: fill the panel automatically from the catalog (the seller's own children are then ignored). */
  megaSource?: 'none' | 'collections' | 'vendors' | 'categories';
  /** Mega only: panel max height in px (0 / absent = the theme's own). */
  megaMaxHeight?: number;
  /** Mega only: panel width in px (0 / absent = the theme's own). */
  megaWidth?: number;
  /** Mega only: heading above the links (empty = the item's own name), and an own bottom link (text + target). */
  /** Mega only: which side the promo cards sit on (auto = the theme's own). */
  megaPromoSide?: 'auto' | 'left' | 'right' | 'top' | 'bottom';
  megaHeading?: string;
  megaFooterLabel?: string;
  megaFooterLink?: Record<string, any> | null;
  /** Mega only: the panel's own look (#RRGGBB; empty = the theme's own) and corner radius in px. */
  megaPanelBg?: string;
  megaPanelBorder?: string;
  megaPanelText?: string;
  megaPanelRadius?: number;
  /** Mega only: a "View all" link at the end of the panel. */
  megaViewAll?: boolean;
  imageUrl?: string | null;
  /** Nested dropdown support, capped at three levels by the runtime validator. */
  children?: NavLinkChildSettings[];
}
export interface FooterColumnBlockSettings {
  heading: string;
  links: NavLinkBlockSettings[];
}
export interface SocialLinkBlockSettings {
  /** `custom` = any other site: it carries its own icon (`iconPath` or `iconUrl`) and a `label`. */
  platform: 'facebook' | 'instagram' | 'x' | 'tiktok' | 'youtube' | 'linkedin' | 'whatsapp' | 'custom';
  url: string;
  /** `custom` only: the icon's name (e.g. 'snapchat'), its SVG path data, or an uploaded image, and a display name. */
  icon?: string;
  iconPath?: string;
  iconUrl?: string;
  label?: string;
}
export interface CopyrightTextBlockSettings {
  text: string;
}
export interface HeroSlideBlockSettings {
  imageUrl: string;
  heading?: string;
  subheading?: string;
  ctaText?: string;
  ctaLink?: LinkTarget;
  /** Which part of the image stays visible when it is cropped. Absent = center. */
  focalPoint?: 'top left' | 'top' | 'top right' | 'left' | 'center' | 'right' | 'bottom left' | 'bottom' | 'bottom right';
  contentAlign?: 'left' | 'center' | 'right';
  /** 0–80 (%). Absent = the theme's own default overlay. */
  overlayOpacity?: number;
  /** #RRGGBB; absent/empty = theme colour. */
  textColor?: string;
}
/** Dynamic Sources — when both `dynamicSourceNamespace`/`dynamicSourceKey`
 *  are set, `text` is optional (the real value is resolved at render time
 *  from the viewed resource's own metafield instead) and, if present, only
 *  used as an editor-preview fallback. Two flat scalar fields (not one
 *  nested object) to match the schema-driven settings editor's flat
 *  `Record<string, any>` field model — see `sectionRegistry.ts`'s
 *  `BLOCK_SCHEMAS.paragraph`. See `assertDynamicSource` in
 *  `section-settings.validator.ts`. */
export interface ParagraphBlockSettings {
  text?: string;
  dynamicSourceNamespace?: string;
  dynamicSourceKey?: string;
}
/** Dynamic Sources — same optional-when-bound convention as `ParagraphBlockSettings` above. */
export interface HeadingBlockSettings {
  text?: string;
  level?: 'h2' | 'h3' | 'h4';
  dynamicSourceNamespace?: string;
  dynamicSourceKey?: string;
}
/** Blog / rich-text video block: an uploaded file or a https link, with optional cover, ratio and play switches. */
export interface VideoBlockSettings {
  videoUrl?: string;
  videoFileUrl?: string;
  coverImageUrl?: string;
  aspectRatio?: '16:9' | '4:3' | '1:1' | '21:9' | '9:16';
  autoplay?: boolean;
  loop?: boolean;
  caption?: string;
}

export interface ImageBlockSettings {
  imageUrl: string;
  caption?: string;
  alt?: string;
}
export interface QuoteBlockSettings {
  text: string;
  author?: string;
}
export interface ListBlockSettings {
  items: string[];
  style?: 'bullet' | 'numbered';
}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface DividerBlockSettings {}
export interface ImageTextPairBlockSettings {
  imageUrl: string;
  heading?: string;
  body?: string;
  ctaText?: string;
  ctaLink?: LinkTarget;
  imagePosition?: 'left' | 'right';
  /** Absent / `default` = the theme's built-in 4:3; `adapt` = whole image, no crop. */
  imageRatio?: 'default' | 'adapt' | 'portrait' | 'square' | 'landscape';
  focalPoint?: HeroSlideBlockSettings['focalPoint'];
}
export interface TestimonialBlockSettings {
  quote: string;
  authorName: string;
  authorRole?: string;
  avatarUrl?: string;
  /** 1-5. */
  rating?: number;
  /** Optional short subtitle shown under the author (e.g. a tagline). */
  subtitle?: string;
  /** Optional longer description shown below the quote. */
  description?: string;
  /** Optional title/headline shown above the quote. */
  title?: string;
}
export interface FaqItemBlockSettings {
  question: string;
  answer: string;
}
export interface TrustBadgeItemBlockSettings {
  icon: 'truck' | 'shield' | 'refresh' | 'headset' | 'lock';
  text: string;
}

// ── Theme-exclusive section blocks ───────────────────────────────────────
export interface LookbookItemBlockSettings {
  imageUrl: string;
  caption?: string;
}
export interface FarmStoryStepBlockSettings {
  icon: 'sprout' | 'leaf' | 'truck' | 'heart' | 'sun';
  title: string;
  body: string;
}
export interface CraftProcessStepBlockSettings {
  title: string;
  body: string;
}
export interface SpecRowBlockSettings {
  label: string;
  value: string;
}
export interface GalleryItemBlockSettings {
  imageUrl: string;
  caption?: string;
}

// ── feature_list / team_grid / stats_counter / gallery_grid section blocks ──
export interface FeatureItemBlockSettings {
  icon: string;
  title: string;
  description: string;
}
export interface TeamMemberBlockSettings {
  name: string;
  role: string;
  bio?: string;
  imageUrl?: string;
}
export interface StatItemBlockSettings {
  value: string;
  label: string;
}
export interface GalleryImageBlockSettings {
  imageUrl: string;
  alt?: string;
  link?: LinkTarget;
}
export interface LocationItemBlockSettings {
  name: string;
  address?: string;
  phone?: string;
  email?: string;
  hours?: string;
  /** A Google/Apple Maps link (https). */
  mapUrl?: string;
}

// ── `product_main`'s 7 fixed blocks (Phase 4) — no settings beyond the
// generic `label`/`enabled` every block already carries; each just marks
// which real, already-rendered piece of `FashionProductPage` (gallery,
// title, price, variant picker, quantity, buy buttons, description) this
// entry represents, so a merchant can hide/reorder it. See
// `collection-template/core-sections.util.ts`. ──────────────────────────────
/** How the product photos are laid out. Thumbnails left (default) or below the photo, or every photo shown big (grid / stacked). */
export interface ProductMediaBlockSettings {
  layout?: 'thumbs_left' | 'thumbs_bottom' | 'grid' | 'stacked';
  aspect?: 'portrait' | 'square' | 'landscape' | 'natural';
  zoom?: boolean;
}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface ProductTitleBlockSettings {}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface ProductPriceBlockSettings {}
export interface ProductVariantPickerBlockSettings {
  pickerStyle?: 'pills' | 'dropdown' | 'swatches' | 'images';
  swatchShape?: 'circle' | 'square';
  swatchSize?: 'sm' | 'md' | 'lg';
}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface ProductQuantityBlockSettings {}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface ProductBuyButtonsBlockSettings {}
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface ProductDescriptionBlockSettings {}

/** Which networks the product Share popup offers; a missing key follows the theme settings. */
export const SHARE_NETWORKS = ['facebook', 'x', 'pinterest', 'whatsapp', 'email', 'linkedin', 'telegram'] as const;
export type ProductShareBlockSettings = { [K in (typeof SHARE_NETWORKS)[number]]?: 'show' | 'hide' } & { customLinks?: string };

/** A section/block declared by the active theme's manifest: `sectionKey`/`blockKey` name it, the remaining keys are its fields (validated generically, see validateThemeFields). */
export interface ThemeSectionSettings { sectionKey: string; [field: string]: unknown }

/** A pointer to one entry of the store's saved-sections library. */
export interface SavedSectionSettings { savedSectionId: string }
export interface ThemeBlockSettings { blockKey: string; [field: string]: unknown }

/** One hand-picked tile of a Collection List. Every field is optional: a picked collection supplies name/description/image/link, anything typed here wins over it. */
export interface CollectionItemBlockSettings {
  collectionId?: string;
  title?: string;
  description?: string;
  imageUrl?: string;
  /** Key of a built-in icon shown above the title when there is no image. */
  icon?: string;
  ctaText?: string;
  ctaLink?: LinkTarget;
}

export const BLOCK_TYPES = [
  'nav_link',
  'footer_column',
  'social_link',
  'copyright_text',
  'hero_slide',
  'paragraph',
  'heading',
  'image',
  'quote',
  'list',
  'divider',
  'video',
  'image_text_pair',
  'testimonial',
  'faq_item',
  'trust_badge_item',
  'lookbook_item',
  'farm_story_step',
  'craft_process_step',
  'spec_row',
  'gallery_item',
  'feature_item',
  'team_member',
  'stat_item',
  'gallery_image',
  'layout_item',
  // Container block: holds child blocks (nested blocks). Layout only.
  'group',
  'spotlight_tile',
  'multirow_row',
  'collage_item',
  'multicolumn_column',
  'promo_card',
  'collection_column',
  'mosaic_image',
  'logo_item',
  'marquee_item',
  'collection_item',
  'location_item',
  'info_item',
  'product_media',
  'product_title',
  'product_price',
  'product_variant_picker',
  'product_quantity',
  'product_buy_buttons',
  'product_description',
  'product_rating',
  'product_sku',
  'product_wishlist',
  'product_share',
  'product_specs',
  'product_buy_now',
  'product_collapsible_tab',
  'product_size_chart',
  'product_text',
  'product_pickup',
  'product_trust_badges',
  'product_questions',
  'product_frequently_bought',
  'product_preview',
  'theme_block',
] as const;
export type BlockType = (typeof BLOCK_TYPES)[number];

/** One entry per `BlockType` — same exhaustiveness guarantee as `SectionSettingsMap`. */
export type BlockSettingsMap = RequireAllKeys<BlockType, {
  nav_link: NavLinkBlockSettings;
  footer_column: FooterColumnBlockSettings;
  social_link: SocialLinkBlockSettings;
  copyright_text: CopyrightTextBlockSettings;
  hero_slide: HeroSlideBlockSettings;
  paragraph: ParagraphBlockSettings;
  heading: HeadingBlockSettings;
  image: ImageBlockSettings;
  video: VideoBlockSettings;
  quote: QuoteBlockSettings;
  list: ListBlockSettings;
  divider: DividerBlockSettings;
  image_text_pair: ImageTextPairBlockSettings;
  testimonial: TestimonialBlockSettings;
  faq_item: FaqItemBlockSettings;
  trust_badge_item: TrustBadgeItemBlockSettings;
  lookbook_item: LookbookItemBlockSettings;
  farm_story_step: FarmStoryStepBlockSettings;
  craft_process_step: CraftProcessStepBlockSettings;
  spec_row: SpecRowBlockSettings;
  gallery_item: GalleryItemBlockSettings;
  feature_item: FeatureItemBlockSettings;
  team_member: TeamMemberBlockSettings;
  stat_item: StatItemBlockSettings;
  gallery_image: GalleryImageBlockSettings;
  spotlight_tile: { value?: string; label?: string; bg?: string; color?: string };
  group: { direction?: string; gap?: number; align?: string; justify?: string; wrap?: boolean; width?: string };
  layout_item: { kind: string; column?: number; text?: string; imageUrl?: string; alt?: string; link?: LinkTarget; buttonLabel?: string; buttonStyle?: string; headingTag?: string; height?: number; badge?: Record<string, unknown> };
  multirow_row: { imageUrl?: string; heading?: string; body?: string; ctaText?: string; ctaLink?: LinkTarget; focalPoint?: unknown };
  collage_item: { imageUrl: string; heading?: string; link?: LinkTarget };
  multicolumn_column: MulticolumnColumnBlockSettings;
  promo_card: PromoCardBlockSettings;
  collection_column: CollectionColumnBlockSettings;
  mosaic_image: MosaicImageBlockSettings;
  logo_item: LogoItemBlockSettings;
  marquee_item: MarqueeItemBlockSettings;
  collection_item: CollectionItemBlockSettings;
  location_item: LocationItemBlockSettings;
  info_item: InfoItemBlockSettings;
  product_media: ProductMediaBlockSettings;
  product_title: ProductTitleBlockSettings;
  product_price: ProductPriceBlockSettings;
  product_variant_picker: ProductVariantPickerBlockSettings;
  product_quantity: ProductQuantityBlockSettings;
  product_buy_buttons: ProductBuyButtonsBlockSettings;
  product_description: ProductDescriptionBlockSettings;
  product_rating: ProductDescriptionBlockSettings;
  product_sku: ProductDescriptionBlockSettings;
  product_wishlist: ProductDescriptionBlockSettings;
  product_share: ProductShareBlockSettings;
  product_specs: ProductDescriptionBlockSettings;
  product_buy_now: { label?: string };
  product_collapsible_tab: { title: string; content?: string; openByDefault?: boolean; showAsTab?: boolean };
  product_size_chart: { label?: string; title?: string; content?: string; imageUrl?: string };
  product_text: { text?: string; size?: 'small' | 'medium' | 'large' };
  product_pickup: { heading?: string };
  product_preview: { heading?: string; label?: string; open?: boolean };
  product_questions: { heading?: string; showForm?: boolean };
  product_frequently_bought: { heading?: string; maxItems?: number; buttonLabel?: string };
  product_trust_badges: { heading?: string; layout?: 'row' | 'column' | 'grid'; style?: 'plain' | 'boxed'; items?: { icon?: string; title?: string; text?: string }[] };
  theme_block: ThemeBlockSettings;
}>;

/** `SECTION_ALLOWED_BLOCK_TYPES`'s values are typed against this so a typo'd or retired block-type string in that map is a compile error, not a silent runtime gap. */
export type AllowedBlockTypesMap = Record<SectionType, readonly BlockType[]>;
