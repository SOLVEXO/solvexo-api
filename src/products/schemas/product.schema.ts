/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { attachResourceHooks, productUpdateMatters } from '../../common/resource-events';
import { Document } from 'mongoose';
import { SeoMeta, SeoMetaSchema } from '@/seo/schemas/seo-meta.schema';
import { Translation, TranslationSchema } from '@/common/schemas/translation.schema';

export type ProductDocument = Product & Document;

export enum ProductType {
  PHYSICAL = 'physical',
  DIGITAL = 'digital',
  EDUCATIONAL = 'educational',
}

export enum EducationLevel {
  PRESCHOOL             = 'preschool',
  PRIMARY_SCHOOL        = 'primary_school',
  MIDDLE_SCHOOL         = 'middle_school',
  SECONDARY_SCHOOL      = 'secondary_school',
  COLLEGE               = 'college',
  UNIVERSITY            = 'university',
  PROFESSIONAL_COURSES  = 'professional_courses',
  ISLAMIC_EDUCATION     = 'islamic_education',
  OTHER                 = 'other',
}

export enum LicenseType {
  PERSONAL = 'personal',                 // Personal Use Only
  SINGLE_CLASSROOM = 'single_classroom', // One teacher, one classroom
  SCHOOL = 'school',                     // Entire school building
  COMMERCIAL = 'commercial',             // Use in their business
}

export enum DownloadLimit {
  UNLIMITED = 'unlimited',
  ONE = '1',
  THREE = '3',
  FIVE = '5',
}

// ---- digital sub-schemas (sirf digital/educational ke liye) ----

@Schema({ _id: false })
export class DigitalFile {
  @Prop({ required: true })
  url: string;

  @Prop({ required: true })
  name: string;

  @Prop({ type: Number, default: null })
  size: number | null; // bytes

  @Prop({ type: String, default: null })
  mimeType: string | null;

  // ---- multi-file / versioning (all optional; old single-file products keep working) ----
  @Prop({ type: String, default: null })
  label: string | null;

  @Prop({ type: String, default: null })
  version: string | null;

  @Prop({ default: false })
  stampPdf: boolean;

  // AccessPlan id required to download this file (M5); null = anyone who bought it
  @Prop({ type: String, default: null })
  requiresPlan: string | null;

  // Video / audio that buyers can only PLAY in their library (no download button, no download link).
  @Prop({ default: false })
  streamOnly: boolean;

  // display order only; the array index is NEVER reordered (orders reference it)
  @Prop({ type: Number, default: 0 })
  position: number;

  // "removed" by the seller: hidden from new buyers but the index stays valid
  @Prop({ default: false })
  archived: boolean;

  // ---- versions (M4): the file above is always the LATEST; older ones live here ----
  @Prop({ type: Date, default: null })
  updatedAt: Date | null;

  @Prop({ type: String, default: null })
  changelog: string | null;

  @Prop({ type: [{ url: String, name: String, size: Number, mimeType: String, version: String, changelog: String, replacedAt: Date, _id: false }], default: [] })
  history: { url: string; name: string; size: number | null; mimeType: string | null; version: string | null; changelog: string | null; replacedAt: Date }[];
}
export const DigitalFileSchema = SchemaFactory.createForClass(DigitalFile);

@Schema({ _id: false })
export class DigitalPreview {
  @Prop({ default: false })
  enabled: boolean;

  // index into DigitalConfig.files — which uploaded file the preview is derived from
  @Prop({ type: Number, default: null })
  sourceFileIndex: number | null;

  // ── server-managed only (never set directly by the seller-facing request body) ──
  // PDFs/audio are stored as resource_type 'raw' (see UploadService.getResourceType),
  // but Cloudinary can only rasterize PDF pages / trim clips on 'image'/'video'
  // resource types. These two fields point at a lazily-created shadow copy of the
  // source asset under a transform-capable resource type, prepared once when the
  // seller enables preview (see ProductsService.prepareDigitalPreview). Stay null
  // for image/video source files, which are already transform-capable in place.
  @Prop({ type: String, default: null })
  previewSourcePublicId: string | null;

  @Prop({ type: String, enum: ['image', 'video'], default: null })
  previewSourceResourceType: 'image' | 'video' | null;

  // The file the preview was made from: a replaced file (new version) must be prepared again.
  @Prop({ type: String, default: null })
  previewSourceFileUrl: string | null;

  /** PDF pages a visitor sees (1-10); null = the platform default. */
  @Prop({ type: Number, default: null })
  pageCount: number | null;

  /** Written across the preview; null = the store's name. */
  @Prop({ type: String, default: null })
  watermarkText: string | null;
}
export const DigitalPreviewSchema = SchemaFactory.createForClass(DigitalPreview);

@Schema({ _id: false })
export class DigitalConfig {
  @Prop({ type: [DigitalFileSchema], default: [] })
  files: DigitalFile[];

  @Prop({ type: String, enum: Object.values(DownloadLimit), default: DownloadLimit.UNLIMITED })
  downloadLimit: DownloadLimit;

  @Prop({ type: Number, default: null })
  linkExpiryDays: number | null; // null = never expires

  @Prop({ default: false })
  pdfStampingEnabled: boolean;

  /** Quantity = number of licences (e.g. one per teacher); the stamp and the product page say so. */
  @Prop({ type: Boolean, default: false })
  multiLicense: boolean;

  @Prop({ type: String, enum: Object.values(LicenseType), default: LicenseType.PERSONAL })
  licenseType: LicenseType;

  @Prop({ type: String, default: null })
  buyerDeliveryMessage: string | null;

  @Prop({ type: DigitalPreviewSchema, default: () => ({}) })
  preview: DigitalPreview;

  // Links the paid buyer sees in the library (private community / Discord / WhatsApp / Notion / video page). https only.
  @Prop({ type: [{ _id: false, label: String, url: String, position: { type: Number, default: 0 } }], default: [] })
  accessLinks: { label: string; url: string; position: number }[];

  // Sell from a stock of pre-loaded keys (game keys, voucher codes, serials): one key per order, claimed atomically.
  @Prop({ type: { enabled: { type: Boolean, default: false } }, _id: false, default: () => ({ enabled: false }) })
  keyStock: { enabled: boolean };

  // "Only N copies will be sold" (Payhip / Sellfy "limited releases"). null = unlimited. Copies sold are counted from the orders.
  @Prop({ type: Number, default: null })
  copiesLimit: number | null;

  // Gift card product (Shopify): each unit bought issues one card worth the variant's price, once the order is paid.
  @Prop({ type: { enabled: { type: Boolean, default: false } }, _id: false, default: () => ({ enabled: false }) })
  giftCard?: { enabled: boolean };

  // Digital bundle: buying THIS product also gives the buyer access to each listed digital product of the same store.
  @Prop({ type: [String], default: [] })
  bundleProductIds: string[];

  // "Sell as event ticket": every unit bought becomes a ticket with its own QR code (venue staff check it in once).
  @Prop({ type: { enabled: { type: Boolean, default: false }, startsAt: { type: Date, default: null }, venue: { type: String, default: '' }, seatSections: { type: [{ id: String, name: String, rows: Number, seatsPerRow: Number, price: { type: Number, default: null }, _id: false }], default: [] } }, _id: false, default: () => ({ enabled: false, startsAt: null, venue: '', seatSections: [] }) })
  ticket: { enabled: boolean; startsAt: Date | null; venue: string; seatSections: { id: string; name: string; rows: number; seatsPerRow: number; price?: number | null }[] };

  // per-sale license keys (M7)
  @Prop({ type: { enabled: { type: Boolean, default: false }, activationLimit: { type: Number, default: 1 } }, _id: false, default: () => ({ enabled: false, activationLimit: 1 }) })
  licenseKeys: { enabled: boolean; activationLimit: number };
}
export const DigitalConfigSchema = SchemaFactory.createForClass(DigitalConfig);

// ---- main product ----

@Schema({ timestamps: true })
export class Product {

  @Prop({ required: true })
  sellerId: string;

  @Prop({ required: true })
  storeId: string;

  @Prop({ required: true })
  name: string;

  // Uniqueness is enforced per-store (see the compound index below), not
  // globally — a bare `unique: true` here used to mean two unrelated
  // sellers naming a product the same common thing ("T-Shirt") collided
  // with EACH OTHER, and a soft-deleted product's slug stayed permanently
  // squatted platform-wide forever. Found as a real bug during the Catalog
  // audit; every other per-store slug in this codebase (Collection, Blog,
  // StorePage) already scopes this way.
  @Prop({ type: String })
  slug: string;

  /** The seller chose this URL handle themselves (Search engine listing): renaming the product no longer regenerates it. */
  @Prop({ type: Boolean, default: false })
  slugCustom: boolean;

  @Prop({ type: String, default: '' })
  description: string;

  /** One or two lines shown under the price. */
  @Prop({ type: String, default: '' })
  shortDescription: string;

  /** Extra tabs next to Description (title + content). */
  @Prop({ type: [{ _id: false, title: String, content: String }], default: [] })
  tabs: { title: string; content: string }[];

  /** Size chart (physical products): a small table shown in a pop-up on the product page. */
  @Prop({ type: Object, default: undefined })
  sizeChart?: { title: string; unit?: 'cm' | 'in' | 'mixed'; columns: string[]; rows: { label: string; values: string[] }[]; note?: string };

  /** Seller-chosen swatch colours for option values (Shopify: the colour entry behind a Color value), e.g. { option: 'Color', value: 'Royal Green', color: '#1b5e20' }. */
  @Prop({ type: [{ _id: false, option: String, value: String, color: String }], default: [] })
  optionSwatches: { option: string; value: string; color: string }[];

  /** Preferred supplier (a Supplier of the same store): reorder suggestions group by it. Never sent to shoppers. */
  @Prop({ type: String, default: null })
  supplierId: string | null;

  @Prop({ type: String, enum: Object.values(ProductType), required: true })
  productType: ProductType;

  // hamesha 'physical' ya 'digital' — educational bhi digital count hota hai
  @Prop({ type: String, enum: ['physical', 'digital'], required: true })
  type: string;

  @Prop({ type: String, required: true })
  categoryId: string;

  // Product bundles: when true this product's own variant holds no stock; selling it sells `bundleComponents`.
  @Prop({ type: Boolean, default: false })
  isBundle: boolean;

  @Prop({ type: [{ _id: false, productId: String, variantId: String, quantity: Number, name: { type: String, default: null } }], default: [] })
  bundleComponents: { productId: string; variantId: string; quantity: number; name?: string | null }[];

  // Manual recommendations (Search & Discovery parity): ordered product ids, same store, max 12 each.
  @Prop({ type: [String], default: [] })
  relatedProductIds: string[];

  /** Related products: 'ahead' = the seller's picks first, then automatic ones; 'manual' = only the picks. */
  @Prop({ type: String, enum: ['ahead', 'manual'], default: 'ahead' })
  relatedMode: string;

  @Prop({ type: String, default: null })
  subCategoryId: string | null;

  // sirf productType === 'educational' ke liye — controlled Tier-1 taxonomy (9 values)
  @Prop({ type: String, enum: Object.values(EducationLevel), default: null })
  educationLevel: EducationLevel | null;

  // sirf educationLevel === 'other' ke liye — seller ka raw free-text label
  @Prop({ type: String, default: null })
  customLevel: string | null;

  // customLevel se derive hota hai (regex + alias lookup) — sirf grouping/filtering ke liye,
  // buyer ko raw nahi dikhaya jata (see EducationLevelService.normalizeCustomLevel)
  @Prop({ type: String, default: null })
  normalizedCustomLevel: string | null;

  // product gallery / cover images (dono type ke liye)
  @Prop({ type: [String], default: [] })
  images: string[];

  // Alt text per gallery image (by URL). Empty = the storefront falls back to the product name.
  @Prop({ type: [{ _id: false, url: String, alt: String }], default: [] })
  imageAlts: { url: string; alt: string }[];

  // Optional product video shown in the storefront gallery: an uploaded file (Cloudinary) or a YouTube / Vimeo link.
  @Prop({ type: String, default: '' })
  videoUrl: string;

  // More videos after the first one (up to 5), shown in the gallery after the photos. The first video is still `videoUrl`.
  @Prop({ type: [String], default: [] })
  moreVideos: string[];

  // true = the video is the first item of the gallery (the cover stays the first image).
  @Prop({ type: Boolean, default: false })
  videoFirst: boolean;

  @Prop({ type: [String], default: [] })
  tags: string[];

  // Shopify "Publishing": sales channels this product is NOT published to. Empty = published everywhere (the default).
  @Prop({ type: [String], default: [] })
  hiddenChannels: string[];

  // Selling options: brand label, order quantity rules, pre-order.
  @Prop({ type: String, default: '', trim: true, maxlength: 100 })
  vendor: string;

  /** The seller's own product type ("Shirt", "Sofa"); not the physical / digital `productType`. */
  @Prop({ type: String, default: '', trim: true, maxlength: 100 })
  merchantType: string;

  // Optional label the seller puts on this product's card ("New", "Grade-3", "Bestseller"). Empty = no badge.
  @Prop({ type: String, default: '', trim: true, maxlength: 30 })
  cardBadgeText: string;

  // A preset key (accent | dark | green | red | blue | amber) or a #RRGGBB colour. Empty = the theme's accent.
  @Prop({ type: String, default: '', trim: true, maxlength: 20 })
  cardBadgeColor: string;

  // "Members only": the id of an AccessPlan of this store. Only buyers with a live membership of that plan (or a higher tier) can add it to the
  // cart or check out; everyone can still see it. null = sold to everyone.
  @Prop({ type: String, default: null })
  requiresPlan: string | null;

  // "Let buyers name their price" (digital products only). The listed price is the suggested price; minPrice may be 0.
  @Prop({ type: { enabled: { type: Boolean, default: false }, minPrice: { type: Number, default: 0, min: 0 } }, _id: false, default: () => ({ enabled: false, minPrice: 0 }) })
  payWhatYouWant: { enabled: boolean; minPrice: number };

  // Quantity offers ("2 pcs = 5% off"): this product's own tiers. Empty = the store-wide rule (Store.quantityOffers) may apply.
  @Prop({ type: [{ qty: Number, label: String, type: { type: String }, value: Number, _id: false }], default: [] })
  quantityOffers: { qty: number; label: string; type: 'percent' | 'fixed'; value: number }[];

  @Prop({ type: Number, default: 1 })
  orderMinQuantity: number;

  @Prop({ type: Number, default: null })
  orderMaxQuantity: number | null;

  @Prop({ type: Number, default: 1 })
  orderQuantityStep: number;

  @Prop({ type: { enabled: { type: Boolean, default: false }, availableOn: { type: Date, default: null } }, _id: false, default: () => ({ enabled: false, availableOn: null }) })
  preorder: { enabled: boolean; availableOn: Date | null };

  // Shopify shipping profile (ShippingProfile._id). null/absent = the store's implicit General profile.
  @Prop({ type: String, default: null })
  shippingProfileId: string | null;

  // digital/educational config — physical pe null rahega
  @Prop({ type: DigitalConfigSchema, default: null })
  digital: DigitalConfig | null;

  // analytics
  @Prop({ default: 0 })
  viewCount: number;

  @Prop({ default: 0 })
  wishlistCount: number;

  @Prop({ default: 0 })
  purchaseCount: number;

  @Prop({ default: 0 })
  averageRating: number;

  @Prop({ default: 0 })
  ratingSum: number;

  @Prop({ default: 0 })
  totalRatings: number;

  @Prop({ type: Date, default: null })
  lastViewedAt: Date | null;

  @Prop({ type: Date, default: null })
  lastPurchasedAt: Date | null;

  @Prop({ type: Date, default: null })
  lastWishlistedAt: Date | null;

  @Prop({ enum: ['active', 'inactive', 'draft', 'scheduled'], default: 'draft' })
  status: string;

  // Which of this store's own Product alternate templates
  // (`collection-template` module, `resourceType:'product'`) this product's
  // detail page renders its SURROUNDING sections through — e.g. `'default'`
  // vs a seller-created `'minimal'` or `'featured'` template. The
  // commerce-critical core (gallery, variant/qty/add-to-cart) is fixed
  // chrome outside this system regardless of `templateKey` — see
  // `StorefrontProductPage`. Falls back to `'default'` if the referenced
  // template was since deleted.
  @Prop({ type: String, default: 'default' })
  templateKey: string;

  // Shopify's "Complementary products": products the seller hand-picks to go
  // WITH this one (e.g. a belt for trousers). Rendered by a Related Products
  // section whose source is "complementary". Same store only, max 10, never
  // itself — validated in `editProduct`.
  @Prop({ type: [String], default: [] })
  complementaryProductIds: string[];

  @Prop({ type: Date, default: null })
  scheduledAt: Date | null;

  // early_access plan benefit — non-subscribers can't see this product until this passes
  @Prop({ type: Date, default: null })
  earlyAccessUntil: Date | null;

  @Prop({ default: false })
  isListedOnSolvexo: boolean;

  // admin marketplace-management toggle — highlights the listing on the
  // marketplace homepage, separate from seller-controlled fields above
  @Prop({ default: false })
  isFeatured: boolean;

  // Translations for multi-language support. Map of locale -> Translation.
  // e.g., { "ur": { locale: "ur", title: "پروڈکٹ نام", ... } }
  @Prop({ type: Map, of: TranslationSchema, default: {} })
  translations: Map<string, Translation>;

  @Prop({ default: false })
  isDelete: boolean;

  // SEO overrides — see seo/schemas/seo-meta.schema.ts. Absent/empty until a
  // seller edits it; falls back to
  // category → store → global template via SeoResolutionService.
  @Prop({ type: SeoMetaSchema, default: () => ({}) })
  seo: SeoMeta;
}

export const ProductSchema = SchemaFactory.createForClass(Product);

ProductSchema.index({ sellerId: 1 });
ProductSchema.index({ storeId: 1 });
ProductSchema.index({ storeId: 1, shippingProfileId: 1 });
// Real per-store uniqueness — replaces the old bare `slug: { unique: true }`
// field-level index (see that field's own doc comment). Partial-filtered on
// isDelete so a deleted product never permanently squats its slug.
ProductSchema.index({ storeId: 1, slug: 1 }, { unique: true, partialFilterExpression: { isDelete: false } });
ProductSchema.index({ name: 1 });
ProductSchema.index({ categoryId: 1 });
// Per-store category product counts (category tree) — keeps that aggregate on an index.
ProductSchema.index({ storeId: 1, status: 1, isDelete: 1, categoryId: 1 });
ProductSchema.index({ productType: 1 });
ProductSchema.index({ educationLevel: 1 });
ProductSchema.index({ normalizedCustomLevel: 1 });
ProductSchema.index({ type: 1 });
ProductSchema.index({ purchaseCount: -1 });
ProductSchema.index({ viewCount: -1 });
ProductSchema.index({ tags: 1 });
ProductSchema.index({ storeId: 1, vendor: 1 });
ProductSchema.index({ status: 1 });
ProductSchema.index({ scheduledAt: 1 });

// Merchant webhooks: every real product write (not view/rating counters) is signalled (common/resource-events.ts).
attachResourceHooks(ProductSchema, 'product', { matters: productUpdateMatters });
