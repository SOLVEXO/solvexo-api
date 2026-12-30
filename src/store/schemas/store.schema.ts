/* eslint-disable prettier/prettier */
import '../../common/schema-types/minor-money';
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type StoreDocument = Store & Document;

export enum SellerType {
  CREATOR = 'creator',
  EDUCATOR = 'educator',
  RETAILER = 'retailer',
  BRAND_BUSINESS = 'brand_business',
  FREELANCER = 'freelancer',
  MIX = 'mix',
}

/** What kind of digital things the seller sells. Guidance only (setup tasks, Digital page tab order): never restricts anything. */
export enum DigitalKind {
  EBOOKS_PRINTABLES = 'ebooks_printables',
  TEMPLATES_DESIGN = 'templates_design',
  MEDIA = 'media',
  SOFTWARE = 'software',
  COURSES = 'courses',
  MEMBERSHIPS = 'memberships',
  KEYS_VOUCHERS = 'keys_vouchers',
}

export enum ProductType {
  PHYSICAL_PRODUCTS = 'physical_products',
  DIGITAL_DOWNLOADS = 'digital_downloads',
  EDUCATIONAL_RESOURCES = 'educational_resources',
  SERVICES_BOOKINGS = 'services_bookings',
  SUBSCRIPTIONS = 'subscriptions',
  IN_PERSON_POS = 'in_person_pos',
}

export enum StorePlan {
  STARTER = 'starter',
  BASIC = 'basic',
  PRO = 'pro',
  ENTERPRISE = 'enterprise',
}

export enum StoreTool {
  // physical
  INVENTORY_MANAGER = 'inventory_manager',
  SHIPPING_MANAGER = 'shipping_manager',
  // digital
  DIGITAL_DELIVERY = 'digital_delivery',
  // educational
  EDU_RESOURCE_TOOLS = 'edu_resource_tools',
  // services
  BOOKING_CALENDAR = 'booking_calendar',
  // subscriptions
  SUBSCRIPTIONS = 'subscriptions',
  // pos
  POS_REGISTER = 'pos_register',
  // universal (hamesha on)
  MARKETPLACE_LISTING = 'marketplace_listing',
}

// product type -> uske tools (universal yahan nahi)
export const PRODUCT_TYPE_TOOLS: Record<ProductType, StoreTool[]> = {
  [ProductType.PHYSICAL_PRODUCTS]:     [StoreTool.INVENTORY_MANAGER, StoreTool.SHIPPING_MANAGER],
  [ProductType.DIGITAL_DOWNLOADS]:     [StoreTool.DIGITAL_DELIVERY],
  [ProductType.EDUCATIONAL_RESOURCES]: [StoreTool.EDU_RESOURCE_TOOLS],
  [ProductType.SERVICES_BOOKINGS]:     [StoreTool.BOOKING_CALENDAR],
  [ProductType.SUBSCRIPTIONS]:         [StoreTool.SUBSCRIPTIONS],
  [ProductType.IN_PERSON_POS]:         [StoreTool.POS_REGISTER],
};

// ye dono har product type ke saath on rehte hain
export const UNIVERSAL_TOOLS: StoreTool[] = [
  StoreTool.MARKETPLACE_LISTING,
];

// selected product types se final tool list nikaalo
export function resolveTools(productTypes: ProductType[]): StoreTool[] {
  const tools = new Set<StoreTool>();
  for (const type of productTypes) {
    PRODUCT_TYPE_TOOLS[type]?.forEach((t) => tools.add(t));
  }
  UNIVERSAL_TOOLS.forEach((t) => tools.add(t));
  return [...tools];
}

@Schema({ _id: true })
export class Register {
  @Prop({ required: true })
  name: string;                 // "Register 1"

  @Prop({ type: Number, default: 100 })
  defaultFloatCash: number;     // shuruaati float

  // G1b: integer minor-unit twin of the default float (the store's baseCurrency exponent)
  @Prop({ type: 'MinorMoney' })
  defaultFloatCashMinor?: number;

  @Prop({ enum: ['active', 'inactive'], default: 'active' })
  status: string;

  // Which physical branch (StoreLocation) this register belongs to — null
  // means unassigned/legacy (predates multi-location POS), grouped under an
  // "Unassigned" bucket in per-location reports rather than requiring a migration.
  @Prop({ type: String, default: null })
  locationId: string | null;
}
export const RegisterSchema = SchemaFactory.createForClass(Register);
RegisterSchema.set('toJSON', { getters: true, virtuals: false });

@Schema({ _id: true })
export class Shift {
  @Prop({ required: true })
  name: string;                 // "Morning shift"

  @Prop({ required: true })
  startTime: string;            // "08:00"

  @Prop({ required: true })
  endTime: string;              // "16:00"

  @Prop({ type: [Number], default: [1, 2, 3, 4, 5] })
  daysOfWeek: number[];         // 0=Sun … 6=Sat

  @Prop({ enum: ['active', 'inactive'], default: 'active' })
  status: string;
}
export const ShiftSchema = SchemaFactory.createForClass(Shift);

// Store's own SEO embed — a superset of the shared `SeoMeta` shape (see
// seo/schemas/seo-meta.schema.ts) with two store-only additions: `checklist`
// (Technical Checklist — automated-check results merged with manual
// seller-ticked items at read time by StoreSeoService) and `pages` (per
// page-builder-page meta override, keyed by the page id already present in
// `builderConfig`). Deliberately a separate class rather than extending
// SeoMeta via inheritance — Mongoose subdocument inheritance has enough
// footguns that duplicating ~9 fields is the safer, more readable choice.
@Schema({ _id: false })
export class StoreSeoChecklistItem {
  @Prop({ required: true }) key: string; // e.g. 'https_enabled', 'sitemap_submitted'
  @Prop({ type: Boolean, default: false }) done: boolean;
  @Prop({ type: Date, default: null }) completedAt: Date | null;
}
export const StoreSeoChecklistItemSchema = SchemaFactory.createForClass(StoreSeoChecklistItem);

@Schema({ _id: false })
export class StoreSeo {
  @Prop({ type: String, default: null }) metaTitle: string | null;
  @Prop({ type: String, default: null }) metaDescription: string | null;
  @Prop({ type: String, default: null }) ogImage: string | null;
  @Prop({ type: String, default: null }) ogTitle: string | null;
  @Prop({ type: String, default: null }) ogDescription: string | null;
  @Prop({ type: String, enum: ['summary', 'summary_large_image'], default: 'summary_large_image' })
  twitterCard: string;
  @Prop({ type: String, default: null }) canonicalUrlOverride: string | null;
  @Prop({ type: Boolean, default: false }) noindex: boolean;
  @Prop({ type: [String], default: [] }) keywords: string[];
  @Prop({ type: Boolean, default: false }) aiGenerated: boolean;
  @Prop({ type: Date, default: null }) updatedAt: Date | null;

  @Prop({ type: [StoreSeoChecklistItemSchema], default: [] })
  checklist: StoreSeoChecklistItem[];

  // Record<pageId, seo-meta-shaped object>, stored as a plain Object since
  // builder-config page ids are frontend-generated and open-ended.
  @Prop({ type: Object, default: () => ({}) })
  pages: Record<string, {
    metaTitle?: string | null;
    metaDescription?: string | null;
    ogImage?: string | null;
    noindex?: boolean;
  }>;

  // A seller's own custom `robots.txt` body for their storefront (e.g.
  // blocking `/search` from being indexed, adding a crawl-delay). Null/empty
  // means "use the generated default" — see `StoreService.getPublicStoreRobotsTxt`.
  // Free text, not machine-validated beyond a length cap — a malformed line
  // only affects that seller's own store's crawling, never another store's.
  @Prop({ type: String, default: null, maxlength: 5000 })
  robotsTxtOverride: string | null;

  // Google site-verification token (the `content` of the verification meta tag), rendered into this store's <head>
  // for Google Merchant Center / Search Console. Only the token is stored, never markup.
  @Prop({ type: String, default: null, maxlength: 200 })
  googleSiteVerification: string | null;
}
export const StoreSeoSchema = SchemaFactory.createForClass(StoreSeo);

export const STORE_ANNOUNCEMENT_TYPES = ['info', 'sale', 'coupon', 'warning', 'shipping', 'holiday'] as const;
export type StoreAnnouncementType = (typeof STORE_ANNOUNCEMENT_TYPES)[number];

// Seller-controlled dismissible bar on their own storefront — distinct from the
// admin-managed platform-wide `Announcement` (admin-announcements module),
// which now reaches sellers as real per-store Notifications, not a banner.
@Schema({ _id: false })
export class StoreAnnouncementBar {
  @Prop({ type: String, default: null }) message: string | null;
  @Prop({ type: String, enum: STORE_ANNOUNCEMENT_TYPES, default: 'info' })
  type: StoreAnnouncementType;
  @Prop({ type: String, default: null }) ctaLabel: string | null;
  @Prop({ type: String, default: null }) ctaLink: string | null;
  @Prop({ type: Boolean, default: false }) isActive: boolean;
  @Prop({ type: Date, default: null }) startAt: Date | null;
  @Prop({ type: Date, default: null }) endAt: Date | null;
  // Optional extra rotating messages (the fields above are message #1). Every field defaults to the
  // old single-message bar: below the header, closable, left-aligned, the type's own colours.
  @Prop({ type: Boolean, default: false }) messageHidden: boolean;
  @Prop({ type: String, default: null }) couponCode: string | null;
  @Prop({ type: String, default: null }) messageIcon: string | null; // look of the FIRST message; the others carry their own icon/bg/fg
  @Prop({ type: String, default: null }) messageBg: string | null;
  @Prop({ type: String, default: null }) messageFg: string | null;
  @Prop({ type: [{ _id: false, message: String, ctaLabel: { type: String, default: null }, ctaLink: { type: String, default: null }, hidden: { type: Boolean, default: false }, couponCode: { type: String, default: null }, icon: { type: String, default: null }, bg: { type: String, default: null }, fg: { type: String, default: null } }], default: [] })
  moreMessages: { message: string; ctaLabel: string | null; ctaLink: string | null; hidden?: boolean; couponCode?: string | null; icon?: string | null; bg?: string | null; fg?: string | null }[];
  // Design (all optional; missing = the original look).
  @Prop({ type: String, enum: ['slide', 'fade', 'marquee'], default: 'slide' }) animation: 'slide' | 'fade' | 'marquee';
  @Prop({ type: String, enum: ['slow', 'normal', 'fast'], default: 'normal' }) marqueeSpeed: 'slow' | 'normal' | 'fast';
  @Prop({ type: Number, default: null }) marqueeSeconds: number | null;
  @Prop({ type: Number, default: null }) fontSizePx: number | null;
  @Prop({ type: String, default: null }) bgColor2: string | null;   // gradient end colour
  @Prop({ type: String, enum: ['sm', 'md', 'lg'], default: 'sm' }) fontSize: 'sm' | 'md' | 'lg';
  @Prop({ type: Boolean, default: false }) uppercase: boolean;
  @Prop({ type: Boolean, default: false }) bold: boolean;
  @Prop({ type: Boolean, default: true }) showIcon: boolean;
  @Prop({ type: String, enum: ['all', 'mobile', 'desktop'], default: 'all' }) device: 'all' | 'mobile' | 'desktop';
  @Prop({ type: String, enum: ['forever', 'day', 'session'], default: 'forever' }) dismissFor: 'forever' | 'day' | 'session';
  @Prop({ type: Date, default: null }) countdownEndAt: Date | null;
  @Prop({ type: String, default: null }) preset: string | null;
  @Prop({ type: String, enum: ['underline', 'button'], default: 'underline' }) linkStyle: 'underline' | 'button';
  @Prop({ type: String, enum: ['sm', 'md', 'lg'], default: 'md' }) barHeight: 'sm' | 'md' | 'lg';
  @Prop({ type: String, enum: ['all', 'home'], default: 'all' }) showOn: 'all' | 'home';
  @Prop({ type: String, default: null }) borderColor: string | null;
  @Prop({ type: Number, default: 5 }) rotateSeconds: number;
  @Prop({ type: Boolean, default: true }) closable: boolean;
  @Prop({ type: String, default: null }) bgColor: string | null;
  @Prop({ type: String, default: null }) textColor: string | null;
  @Prop({ type: String, enum: ['above', 'below'], default: 'below' }) placement: 'above' | 'below';
  @Prop({ type: String, enum: ['left', 'center'], default: 'left' }) align: 'left' | 'center';
}
export const StoreAnnouncementBarSchema = SchemaFactory.createForClass(StoreAnnouncementBar);

// Solvexo's own single POS app (Android, for now — already built and
// published). Unlike the white-label StoreAppRequest below, there's nothing
// to build per seller and nothing for our backend to gate: POS is a paid
// Google Play listing, so Google Play collects payment directly when a
// merchant installs it. The dashboard only ever shows a QR/link to that
// listing (see StoreService.getPosAppInfo) — no PaymentIntent, no per-store
// "enabled" flag, nothing tracked here.

// ── Seller business verification (KYC-style Leads review) ──────────────────
// Three genuinely separate concepts, each its own field — never collapsed
// into one status string (see verification-requirements.config.ts for why):
//   Store.status          — marketplace listing lifecycle (is it live?)
//   Store.verificationStatus — where the KYC review itself stands
//   Store.verificationLevel  — which requirement set applies (server-derived
//                              from businessType, never client-supplied)
export const BUSINESS_TYPES = ['individual', 'company', 'partnership'] as const;
export type BusinessType = (typeof BUSINESS_TYPES)[number];

export const ID_DOCUMENT_TYPES = ['cnic', 'passport', 'national_id'] as const;
export type IdDocumentType = (typeof ID_DOCUMENT_TYPES)[number];

// `needs_info` — an admin asked the seller for more information (see
// AdminMarketplaceService.requestInfo); the seller can edit again and
// resubmits, which moves it back to `pending`.
export const VERIFICATION_STATUSES = ['not_started', 'pending', 'under_review', 'needs_info', 'verified', 'rejected'] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

export const VERIFICATION_LEVELS = ['basic', 'business', 'enhanced'] as const;
export type VerificationLevel = (typeof VERIFICATION_LEVELS)[number];

// Valid forward transitions — a rejected submission must go back through
// `pending` (resubmit) rather than jumping straight to `verified`, and a
// fresh store can't be marked `verified` without ever having submitted.
const VERIFICATION_TRANSITIONS: Record<VerificationStatus, VerificationStatus[]> = {
  not_started: ['pending'],
  pending: ['under_review', 'verified', 'rejected', 'needs_info'],
  under_review: ['verified', 'rejected', 'needs_info'],
  needs_info: ['pending'],
  verified: [],
  rejected: ['pending'],
};
export function assertValidVerificationTransition(from: VerificationStatus, to: VerificationStatus) {
  if (from === to) return; // idempotent no-ops (e.g. marking under_review twice) are fine
  if (!VERIFICATION_TRANSITIONS[from]?.includes(to)) {
    throw new Error(`Invalid verification transition: ${from} -> ${to}`);
  }
}

// businessType determines the applicable level today — 'enhanced' is
// architecturally supported (see verification-requirements.config.ts) but
// nothing in Solvexo's real business rules assigns it yet, so it's never
// auto-selected. This is a pure function of server-known data, never a
// client-supplied value, per the "backend is the source of truth" rule.
export function determineVerificationLevel(businessType: BusinessType | null): VerificationLevel {
  return businessType === 'company' || businessType === 'partnership' ? 'business' : 'basic';
}

// One row per uploaded document. `publicId`/`resourceType` (never a bare
// `url`) is deliberate — these are sensitive documents (ID, tax certs), so
// they're stored via UploadService.uploadPrivateFile (Cloudinary `type:
// 'private'`), which returns no directly-usable URL at all. Viewing one
// always goes through UploadService.generateSignedUrl at request time
// (short-lived, admin/owner-only) — never a permanent public URL.
export const VERIFICATION_DOCUMENT_TYPES = [
  'business_registration', // Business registration/license
  'tax_registration',      // Tax/NTN registration certificate
  'address_proof',         // Proof of business address
  'owner_id',              // Government ID/passport/CNIC of the owner or authorized rep
  'authorization_proof',   // Authorization/ownership proof (e.g. rep isn't the owner)
  'brand_authorization',   // Brand owner's authorization / distributor letter (sells branded goods)
  'product_licence',       // Regulated-product licence (DRAP / PFA / PTA etc.)
] as const;
export type VerificationDocumentType = (typeof VERIFICATION_DOCUMENT_TYPES)[number];

@Schema({ _id: false })
export class VerificationDocument {
  @Prop({ type: String, enum: VERIFICATION_DOCUMENT_TYPES, required: true })
  type: VerificationDocumentType;
  @Prop({ required: true }) publicId: string;
  @Prop({ type: String, default: 'raw' }) resourceType: string;
  @Prop({ required: true }) fileName: string;
  @Prop({ type: Date, default: () => new Date() }) uploadedAt: Date;
}
export const VerificationDocumentSchema = SchemaFactory.createForClass(VerificationDocument);

// Audit trail — every submit/resubmit/under-review/approve/reject event,
// surfaced to both the seller (their own timeline) and admin (review
// history) rather than only existing in the general ActivityLog stream.
@Schema({ _id: false })
export class VerificationHistoryEntry {
  @Prop({ required: true }) action: string; // 'submitted' | 'resubmitted' | 'under_review' | 'approved' | 'rejected' | 'info_requested' | 'ntn_checked' | 'payout_hold' | 'payout_release' | 'reminder_sent'
  @Prop({ type: String, default: null }) note: string | null;
  @Prop({ type: String, default: null }) actorId: string | null;
  @Prop({ type: String, enum: ['seller', 'admin'], default: 'seller' }) actorRole: string;
  @Prop({ type: Date, default: () => new Date() }) at: Date;
}
export const VerificationHistoryEntrySchema = SchemaFactory.createForClass(VerificationHistoryEntry);

// The seller's declaration at submit time ("what I entered is true, Solvexo may store and review my documents").
// Kept with the version of the wording they agreed to, so a later change of the text never rewrites the record.
@Schema({ _id: false })
export class VerificationConsent {
  @Prop({ type: Date, required: true }) acceptedAt: Date;
  @Prop({ type: String, required: true }) version: string;
  @Prop({ type: String, default: null }) ip: string | null;
  @Prop({ type: String, default: null }) userAgent: string | null;
}
export const VerificationConsentSchema = SchemaFactory.createForClass(VerificationConsent);

// A VERIFIED seller cannot edit their details in place (the badge would then vouch for data nobody reviewed). They send
// a change request instead: the new values + files wait here while the live details stay as they are; an admin approves
// (values are applied) or rejects (nothing changes). Only the latest request is kept; the trail is in `history`.
export const VERIFICATION_CHANGE_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type VerificationChangeStatus = (typeof VERIFICATION_CHANGE_STATUSES)[number];

@Schema({ _id: false })
export class VerificationChangeRequest {
  @Prop({ type: String, enum: VERIFICATION_CHANGE_STATUSES, default: 'pending' }) status: VerificationChangeStatus;
  /** Only the keys that differ from the live details: legalBusinessName, registrationNumber, taxId, strn, cnicNumber, businessAddress, authorizedContact{}. */
  @Prop({ type: Object, default: {} }) fields: Record<string, unknown>;
  /** New files (a type here replaces the live file of that type once approved). */
  @Prop({ type: [VerificationDocumentSchema], default: [] }) documents: VerificationDocument[];
  @Prop({ type: String, default: null }) sellerNote: string | null;
  @Prop({ type: Date, default: () => new Date() }) requestedAt: Date;
  @Prop({ type: VerificationConsentSchema, default: null }) consent: VerificationConsent | null;
  @Prop({ type: Date, default: null }) reviewedAt: Date | null;
  @Prop({ type: String, default: null }) reviewedBy: string | null;
  @Prop({ type: String, default: null }) rejectionReason: string | null;
}
export const VerificationChangeRequestSchema = SchemaFactory.createForClass(VerificationChangeRequest);

// Company / partnership: the owner, director or partner behind the business (the person whose ID the registration points to).
@Schema({ _id: false })
export class VerificationDirector {
  @Prop({ type: String, default: null }) name: string | null;
  /** PK: CNIC (normalised `12345-1234567-1`). Other countries: free text (Emirates ID / national ID / passport number). */
  @Prop({ type: String, default: null }) idNumber: string | null;
}
export const VerificationDirectorSchema = SchemaFactory.createForClass(VerificationDirector);

@Schema({ _id: false })
export class AuthorizedContact {
  @Prop({ type: String, default: null }) name: string | null;
  @Prop({ type: String, default: null }) designation: string | null;
  @Prop({ type: String, default: null }) email: string | null;
  @Prop({ type: String, default: null }) phone: string | null;
}
export const AuthorizedContactSchema = SchemaFactory.createForClass(AuthorizedContact);

// ── Products & services questionnaire (seller-editable) ──
export const SOURCING_TYPES = ['manufacturer', 'reseller', 'importer', 'dropshipper'] as const;
export const REGULATED_CATEGORIES = ['cosmetics', 'medicines', 'food', 'mobile_phones'] as const;
export const PREMISES_TYPES = ['shop', 'warehouse', 'home'] as const;
export const YEARS_SELLING = ['lt_6m', '6m_1y', '1_3y', 'gt_3y'] as const;
export const DISPATCH_TIMES = ['same_day', '1_2_days', '3_plus_days'] as const;
export const RETURN_POLICIES = ['7_day_returns', 'exchange_only', 'no_returns'] as const;
export const MONTHLY_ORDERS = ['lt_50', '50_300', 'gt_300'] as const;
export const NTN_CHECK_RESULTS = ['active', 'not_found', 'inactive'] as const;
export type NtnCheckResult = (typeof NTN_CHECK_RESULTS)[number];

@Schema({ _id: false })
export class BusinessProfile {
  @Prop({ type: String, enum: SOURCING_TYPES, default: null }) sourcing: string | null;
  @Prop({ type: Boolean, default: null }) sellsBrandedGoods: boolean | null;
  @Prop({ type: [String], default: [] }) regulatedCategories: string[];
  @Prop({ type: String, enum: PREMISES_TYPES, default: null }) premises: string | null;
  @Prop({ type: String, enum: YEARS_SELLING, default: null }) yearsSelling: string | null;
  @Prop({ type: [String], default: [] }) otherChannels: string[];
  @Prop({ type: [String], default: [] }) couriers: string[];
  @Prop({ type: String, enum: DISPATCH_TIMES, default: null }) dispatchTime: string | null;
  @Prop({ type: String, enum: RETURN_POLICIES, default: null }) returnPolicy: string | null;
  @Prop({ type: String, enum: MONTHLY_ORDERS, default: null }) monthlyOrders: string | null;
  @Prop({ type: Boolean, default: null }) bankAccountInOwnName: boolean | null;
  // Pakistan: "Are you registered for sales tax?" — a "yes" makes the STRN required (see verification-requirements.config.ts).
  @Prop({ type: Boolean, default: null }) salesTaxRegistered: boolean | null;
}
export const BusinessProfileSchema = SchemaFactory.createForClass(BusinessProfile);

// Admin-only: result of an admin manually checking the NTN on FBR's portal.
@Schema({ _id: false })
export class NtnCheck {
  @Prop({ type: Date, default: null }) checkedAt: Date | null;
  @Prop({ type: String, default: null }) checkedBy: string | null;
  @Prop({ type: String, enum: NTN_CHECK_RESULTS, default: null }) result: NtnCheckResult | null;
}
export const NtnCheckSchema = SchemaFactory.createForClass(NtnCheck);

@Schema({ _id: false })
export class PayoutHold {
  @Prop({ type: Boolean, default: false }) active: boolean;
  @Prop({ type: String, default: null }) reason: string | null;
  @Prop({ type: String, default: null }) by: string | null;
  @Prop({ type: Date, default: () => new Date() }) at: Date;
}
export const PayoutHoldSchema = SchemaFactory.createForClass(PayoutHold);

@Schema({ _id: false })
export class SellerVerification {
  // NOT here — `businessType` lives on `Store` itself (top-level, see
  // below), alongside `country`/`verificationLevel`/`verificationStatus`.
  // Those four are the classification/state fields requirement-calculation
  // and admin-list views need cheaply; everything below is the actual
  // sensitive submission data, which is why this whole subdocument stays
  // `select: false` on the parent Store schema.
  @Prop({ type: String, default: null }) legalBusinessName: string | null;
  @Prop({ type: String, default: null }) registrationNumber: string | null;
  @Prop({ type: String, default: null }) taxId: string | null;
  @Prop({ type: String, default: null }) businessAddress: string | null;
  @Prop({ type: String, enum: ID_DOCUMENT_TYPES, default: null }) idDocumentType: IdDocumentType | null;
  // PK: the owner's CNIC, stored normalized `12345-1234567-1`. Other countries:
  // the number of the ID document picked in `idDocumentType` (free text).
  @Prop({ type: String, default: null }) cnicNumber: string | null;
  // PK sales-tax registration number — optional.
  @Prop({ type: String, default: null }) strn: string | null;
  // Admin-only (never accepted from the seller PATCH).
  @Prop({ type: NtnCheckSchema, default: null }) ntnCheck: NtnCheck | null;
  @Prop({ type: BusinessProfileSchema, default: () => ({}) }) businessProfile: BusinessProfile;
  @Prop({ type: AuthorizedContactSchema, default: () => ({}) }) authorizedContact: AuthorizedContact;
  // Required for a company or partnership (see verification-requirements.config.ts).
  @Prop({ type: VerificationDirectorSchema, default: () => ({}) }) director: VerificationDirector;
  @Prop({ type: [VerificationDocumentSchema], default: [] }) documents: VerificationDocument[];
  @Prop({ type: [VerificationHistoryEntrySchema], default: [] }) history: VerificationHistoryEntry[];
  // Flips true the first time the seller submits (vs. still drafting during
  // onboarding) — lets the admin Leads list distinguish "seller hasn't
  // finished yet" from "ready to review" without inspecting every field.
  @Prop({ type: Boolean, default: false }) submitted: boolean;
  // Latest declaration (set on every submit / resubmit). Null on submissions made before the declaration existed.
  @Prop({ type: VerificationConsentSchema, default: null }) consent: VerificationConsent | null;
  // The latest change request of a verified seller (see VerificationChangeRequest). Null = never asked.
  @Prop({ type: VerificationChangeRequestSchema, default: null }) change: VerificationChangeRequest | null;
  // Set when the retention period of a CLOSED store ended and its identity data + files were erased (see KycRetentionService).
  @Prop({ type: Date, default: null }) purgedAt: Date | null;
}
export const SellerVerificationSchema = SchemaFactory.createForClass(SellerVerification);
// Required-document/field calculation lives in verification-requirements.config.ts
// (centralized, country + businessType + level aware) — not here.

@Schema({ timestamps: true })
export class Store {
  @Prop({ required: true })
  sellerId: string;

  @Prop({ required: true })
  name: string;

  @Prop({ type: String, unique: true })
  slug: string;

  /** G5.2.0b (reserved, not used yet): a per-store receipt origin for white-label domains. Null = RECEIPT_PUBLIC_URL / API_PUBLIC_URL. */
  @Prop({ type: String, default: null })
  receiptBaseUrl: string | null;

  @Prop({ type: String, default: null })
  logo: string | null;

  // The currency this seller prices their products in — chosen once at
  // store creation (StoreService.createStore), suggested from the seller's
  // detected country but never forced. Locked immutable the moment this
  // store has its first product (enforced in service layer, not here) to
  // prevent a price number silently being reinterpreted under a different
  // currency later. Nullable at the schema level only so pre-existing
  // stores (created before this field existed) remain readable/writable —
  // the one-time backfill sets them all to 'PKR' (Solvexo was Pakistan-only
  // until this field was introduced).
  @Prop({ type: String, default: null })
  baseCurrency: string | null;

  // Store time zone (IANA, e.g. "Asia/Karachi") — Shopify's Settings > General > Time zone. Analytics days,
  // "today" and chart buckets follow it. Null = derived from `country` (see resolveStoreTimeZone), else UTC.
  @Prop({ type: String, default: null })
  timezone: string | null;

  // How prices read on the storefront (Shopify: currency formatting): symbol only ("Rs 1,200"), ISO code only ("PKR 1,200") or both.
  @Prop({ type: String, enum: ['symbol', 'code', 'symbol_code'], default: 'symbol' })
  currencyDisplay: 'symbol' | 'code' | 'symbol_code';

  // Store's default (published) language — Shopify Settings > Languages > Default. Storefront text, emails and
  // SEO fall back to it; other languages come from Markets. Lowercase code such as 'en' or 'ur'.
  @Prop({ type: String, default: 'en' })
  defaultLanguage: string;

  // "Markets" — which of the platform's `SUPPORTED_CURRENCIES` a buyer may
  // actually check out in on THIS store (real, seller-configurable, distinct
  // from `baseCurrency` which is what the seller is paid/priced in and
  // never changes). Defaults to every supported currency so a pre-existing
  // store's checkout behavior is byte-identical to before this field
  // existed. Deliberately NOT a list of countries/regions/shipping-tax
  // rules — that would need a much larger, disconnected subsystem (per-
  // region shipping/tax) that doesn't exist in this codebase; this is
  // honestly scoped to the one thing the existing FX/checkout-currency
  // pipeline can actually support today: which currencies this store's
  // buyers can pay in.
  @Prop({ type: [String], default: null })
  enabledCurrencies: string[] | null;

  @Prop({ type: String, default: null })
  categoryId!: string | null;

  @Prop({ type: String, default: null })
  description!: string | null;

  // ── Store Settings identity fields (Phase 7) — short marketing line,
  // buyer-facing contact info. Additive, optional, no migration needed.
  @Prop({ type: String, default: null })
  tagline!: string | null;
  @Prop({ type: String, default: null })
  contactEmail!: string | null;
  @Prop({ type: String, default: null })
  contactPhone!: string | null;
  // The postal address printed in the footer of every marketing email (CAN-SPAM / GDPR style rules ask for one). Typed by the
  // seller in Settings → General; deliberately NOT the private business address collected for seller verification.
  @Prop({ type: String, default: null, maxlength: 300 })
  mailingAddress!: string | null;

  // Was a hardcoded module constant (10) in InventoryService — every store
  // saw the exact same low-stock cutoff regardless of what "low" actually
  // means for their catalog (a seller selling single handmade pieces vs. one
  // selling bulk commodity stock have very different real thresholds).
  @Prop({ type: Number, default: 10, min: 1 })
  lowStockThreshold!: number;

  // Cart upsell block (merchandising/): null = off. Written only via PUT api/merchandising/:storeId/cart-upsell.
  @Prop({ type: Object, default: null })
  cartUpsell!: { enabled: boolean; title: string; maxItems: number; mode: string } | null;

  // Pakistani courier booking defaults (integrations/couriers/): pickup + return address, preferred courier, default
  // parcel weight. Written ONLY through PUT api/store/:storeId/integrations/couriers/settings (validated there) —
  // never by the generic update-store route.
  @Prop({ type: Object, default: null })
  courierSettings!: {
    defaultProvider: string | null;
    defaultWeightKg: number;
    pickup: { name: string; phone: string; email?: string; address: string; city: string; addressCode?: string } | null;
    returnAddress: { name: string; phone: string; email?: string; address: string; city: string; addressCode?: string } | null;
  } | null;

  // Real Staff RBAC (see StaffMember/ApprovalRequest schemas) — a staff
  // member WITHOUT `inventory.approve` who submits a stock adjustment at or
  // above this quantity, or with reason 'damaged'/'write_off' (any
  // quantity), gets a pending ApprovalRequest instead of an immediate
  // mutation. Owner default is a reasonable "don't queue small counts,
  // do queue anything that could materially misstate stock/valuation"
  // threshold — editable per store from the Staff tab.
  @Prop({ type: Number, default: 20, min: 1 })
  staffApprovalThreshold!: number;

  // A deliberately simple flat-rate tax — the DEFAULT rate for any order
  // whose destination doesn't match one of `taxRegions` below (or when the
  // store has no regions configured at all — every pre-existing store's
  // exact prior behavior). 0 = no tax charged. Real per-country/state rates
  // (`taxRegions`) or a live TaxJar quote (see TaxService) both take
  // priority over this when they apply — see CheckoutService.createCheckout's
  // tax-computation comment for the full precedence order.
  @Prop({ type: Number, default: 0, min: 0, max: 100 })
  taxRate!: number;

  // Manual, Shopify-"Tax regions"-style per-destination rates — a seller
  // without a TaxJar account can still charge a DIFFERENT rate per country
  // (and, optionally, per state/province within it) instead of one single
  // flat number for every buyer everywhere. `state: null` matches every
  // state/province within that country. Checked before `taxRate` at
  // checkout, in country+state → country-only → `taxRate` priority order.
  // `country` is the same ISO-3166 alpha-2 code `Address.country` stores
  // (e.g. 'US', 'PK', 'GB') — matched case-insensitively.
  // `pricesIncludeTax` (Shopify "Include sales tax in product price and shipping rate", per country): true/false
  // overrides the store-wide `taxPricesIncludeTax` for buyers in this region; null/absent = follow the store setting.
  @Prop({
    type: [{ country: { type: String, required: true }, state: { type: String, default: null }, rate: { type: Number, required: true, min: 0, max: 100 }, pricesIncludeTax: { type: Boolean, default: null }, _id: false }],
    default: [],
  })
  taxRegions: { country: string; state: string | null; rate: number; pricesIncludeTax?: boolean | null }[];

  // Shopify "Include tax in all prices": product prices (and shipping rates) already contain tax, so checkout
  // EXTRACTS the tax from the price instead of adding it on top. Default false (prices exclude tax).
  @Prop({ type: Boolean, default: false })
  taxPricesIncludeTax!: boolean;

  /** Charge the buyer country's standard VAT on digital goods sold into the EU / UK (the seller registers and files). */
  @Prop({ type: Boolean, default: false })
  digitalEuVat!: boolean;

  // Shopify "Tax overrides": a different rate for products in given collections / categories (optionally only
  // for one country/state). Most specific override wins; an override beats the region/flat rate.
  @Prop({
    type: [{
      id: { type: String, required: true }, name: { type: String, default: '' },
      country: { type: String, default: null }, state: { type: String, default: null },
      rate: { type: Number, required: true, min: 0, max: 100 },
      collectionIds: { type: [String], default: [] }, categoryIds: { type: [String], default: [] }, _id: false,
    }],
    default: [],
  })
  taxOverrides: { id: string; name: string; country: string | null; state: string | null; rate: number; collectionIds: string[]; categoryIds: string[] }[];

  // Shopify "Charge tax on shipping rates": when true, the shipping fee is part of the taxable
  // base (same rate that applies to the items). Default false = prior behaviour (shipping untaxed).
  @Prop({ type: Boolean, default: false })
  taxShipping!: boolean;

  // The seller's own tax registration number as their government calls it (NTN/STRN in Pakistan, TRN, VAT number,
  // GSTIN...). Printed on the invoice; never shown on the public storefront.
  @Prop({ type: String, default: '' })
  taxId!: string;

  // Shopify "I don't collect tax": false = this seller is not tax-registered, so checkout charges NO tax on their
  // items or shipping (rates below stay saved). Default true = every existing store behaves exactly as before.
  @Prop({ type: Boolean, default: true })
  taxRegistered!: boolean;

  // Store-wide quantity offer ("any 2 items = 5% off"). A product's own offer wins over it. Empty collectionIds = every product.
  @Prop({
    type: {
      enabled: { type: Boolean, default: false },
      collectionIds: { type: [String], default: [] },
      tiers: { type: [{ qty: Number, label: String, type: { type: String }, value: Number, _id: false }], default: [] },
    },
    _id: false,
    default: () => ({ enabled: false, collectionIds: [], tiers: [] }),
  })
  quantityOffers!: { enabled: boolean; collectionIds: string[]; tiers: { qty: number; label: string; type: 'percent' | 'fixed'; value: number }[] };

  // Digital downloads: what happens when one customer downloads from many distinct IPs in 24h.
  @Prop({ type: String, enum: ['off', 'soft-flag', 'block'], default: 'soft-flag' })
  digitalAbuseMode!: string;

  // Owner setting: staff of this store are expected to use two-factor sign-in (staff login answers `twoFactorSetupRequired` until they do).
  @Prop({ type: Boolean, default: false })
  requireStaffTwoFactor!: boolean;

  // When the policy was switched on, and how many days staff get to set it up before admin routes are refused (0 = at once).
  @Prop({ type: Date, default: null })
  requireStaffTwoFactorSince!: Date | null;

  @Prop({ type: Number, default: 7, min: 0, max: 30 })
  staffTwoFactorGraceDays!: number;

  // Set by a platform admin (abuse / piracy handling): stops downloads, course media and license validation for the store.
  @Prop({ type: Boolean, default: false })
  digitalDisabled!: boolean;

  @Prop({ type: String, default: null })
  digitalDisabledReason!: string | null;

  // sha256 of the license API token (the token itself is shown once, never stored)
  @Prop({ type: String, default: null, select: false, index: true })
  licenseApiTokenHash!: string | null;

  // Shopify international checkout notice: "Duties and import taxes are not included — you may be charged on
  // delivery" shown to buyers whose shipping country differs from the store country. Default on.
  @Prop({ type: Boolean, default: true })
  showDutiesNotice!: boolean;

  // Tip options at checkout: up to three percentages, plus the buyer's own amount.
  @Prop({ type: Object, default: null })
  tipping!: { enabled: boolean; presets: number[] } | null;

  @Prop({
    type: String,
    enum: Object.values(SellerType),
    default: null,
  })
  sellerType!: SellerType | null;

  /** Set on the example stores Super Admin builds (`demo-stores`), e.g. 'skin-clinic'; null for real stores. */
  @Prop({ type: String, default: null })
  demoKind!: string | null;

  @Prop({
    type: [String],
    enum: Object.values(ProductType),
    default: [],
  })
  productTypes!: ProductType[];

  @Prop({
    type: [String],
    enum: Object.values(StoreTool),
    default: [],
  })
  enabledTools!: StoreTool[];

  // Which digital things the seller sells (ebooks, courses, software, ...): drives setup guidance and the Digital page tab order.
  @Prop({
    type: [String],
    enum: Object.values(DigitalKind),
    default: [],
  })
  digitalKinds!: DigitalKind[];

  @Prop({
    type: String,
    // Denormalised cache kept in sync from SellerPlatformSubscription (see platform-plans/store-plan-sync.util.ts).
    // Includes the current catalog keys ('grow'/'advanced') besides the legacy StorePlan values.
    enum: [...Object.values(StorePlan), 'grow', 'advanced'],
    default: StorePlan.STARTER,
  })
  plan!: StorePlan | 'grow' | 'advanced';

  @Prop({ type: Number, default: 100 })
  aiCredits!: number;

  @Prop({ type: [RegisterSchema], default: [] })
  registers: Register[];

  @Prop({ type: [ShiftSchema], default: [] })
  shifts: Shift[];

  @Prop({ type: Object, default: null })
  builderConfig: Record<string, any> | null;

  // Real, dedicated brand-asset override — a store's `logo` is often a wide
  // rectangular wordmark, which renders poorly shrunk into a 16-32px browser
  // tab icon. Null (the pre-existing-store-safe default) falls back to
  // `logo`, then to the platform default, exactly matching the storefront's
  // behavior before this field existed — see `StorefrontLayout.tsx`'s
  // `useStorefrontFavicon`. Not the same concept as `logo`
  // (storefront-visible brand imagery) — this is chrome-only, never rendered
  // inside the page itself.
  @Prop({ type: String, default: null })
  faviconUrl: string | null;

  // Checkout branding shown on every theme's checkout pages (validated by store/checkout-branding.util.ts).
  @Prop({ type: { _id: false, logoUrl: { type: String, default: null }, accentColor: { type: String, default: null }, footerLinks: { type: [{ _id: false, label: String, url: String }], default: [] } }, default: null })
  checkoutBranding: { logoUrl: string | null; accentColor: string | null; footerLinks: { label: string; url: string }[] } | null;

  // Store-level Brand Kit — the seller's own brand colors, deliberately NOT
  // inside any one `StoreTheme` instance so they survive installing /
  // activating / applying a different theme. When `locked`, every theme
  // install/activate/apply overlays these onto the new theme's colors (see
  // `StoreThemeService.overlayBrandKit`). null = the seller never set one.
  @Prop({ type: Object, default: null })
  brandKit: {
    primaryColor: string;
    accentColor: string;
    bgColor: string | null;
    textColor: string | null;
    saleColor: string | null;
    locked: boolean;
    /** Fonts, shape, buttons, extra colour roles and the starting preset: see `UpdateBrandKitDto`. Missing = the theme keeps its own. */
    [extra: string]: string | boolean | null | undefined;
  } | null;

  // The last few Brand Kits this store saved before the current one (newest last), so the seller can go back. Capped at 10; not loaded unless asked for.
  @Prop({ type: [Object], default: [], select: false })
  brandKitHistory: { savedAt: Date; kit: Record<string, any> }[];

  // Platform-plan-gated features (see EntitlementsService) — dedicated fields
  // rather than buried inside the opaque `builderConfig` blob, so backend
  // enforcement doesn't depend on parsing arbitrary frontend-owned JSON.
  @Prop({ type: String, default: null })
  customDomain: string | null;

  // 'unverified' whenever `customDomain` is first set or changed — flips to
  // 'verified' only once `StoreService.verifyCustomDomain` confirms the
  // domain's own DNS actually CNAMEs to our platform target (see
  // `CUSTOM_DOMAIN_CNAME_TARGET`). Public storefront resolution by domain
  // (`getPublicStoreByDomain`) only ever matches a 'verified' domain, so an
  // unverified/unproven claim can never serve as a live storefront.
  @Prop({ type: String, enum: ['unverified', 'verified'], default: 'unverified' })
  customDomainStatus: 'unverified' | 'verified';

  // Shopify "Domains": every domain connected to this store (see CustomDomainsService). `customDomain` /
  // `customDomainStatus` above are a MIRROR of the primary custom domain.
  @Prop({ type: [Object], default: [] })
  customDomains: Array<{
    domain: string; status: 'unverified' | 'verified'; sslStatus: 'none' | 'pending' | 'active' | 'failed';
    addedAt: Date; verifiedAt: Date | null; lastCheckedAt: Date | null; dnsError: string | null;
  }>;

  // The domain customers are sent to (a verified entry of `customDomains`); null = the free <slug>.solvexo.store.
  // Every other domain redirects to it.
  @Prop({ type: String, default: null })
  primaryDomain: string | null;

  @Prop({ type: Boolean, default: false })
  whiteLabelEnabled: boolean;

  // Real Shopify-style storefront access gate — deliberately independent of
  // `status` above (a marketplace-listing/admin-review concept): a seller
  // can gate their own already-active store's subdomain while building it
  // out, or announce an upcoming relaunch, without touching admin review at
  // all. `'public'` (default) is byte-identical to every store's behavior
  // before this field existed. Enforced by `StorefrontLayout.tsx` gating the
  // storefront's OWN chrome/routes client-side — a disclosed scope boundary
  // (same category as this file's own Custom Domain comment above): the
  // underlying public product/category APIs are not separately locked down,
  // since this is a "hide the storefront from ordinary visitors" gate, not
  // a security boundary for the data itself.
  /** A developer's free test store (see DevelopmentStoresService): always password-protected, never billed, never live. */
  @Prop({ type: Boolean, default: false, index: true })
  isDevelopment: boolean;

  @Prop({ type: String, enum: ['public', 'password', 'coming_soon'], default: 'public' })
  privacyMode: 'public' | 'password' | 'coming_soon';

  /** The seller's own words on the password / coming-soon page; empty = the theme's standard line. */
  @Prop({ type: String, default: null, maxlength: 500 })
  passwordMessage: string | null;

  // bcrypt hash only — the plaintext password is never persisted. `select:
  // false` so it never rides along on a public store fetch; only
  // `StoreService.verifyStorePassword` opts in via `.select('+storePasswordHash')`.
  // Kept around even after switching back to 'public' so re-enabling
  // password mode later doesn't force the seller to re-type it.
  @Prop({ type: String, default: null, select: false })
  storePasswordHash: string | null;

  @Prop({ type: Number, default: 0 })
  followersCount: number;

  // Persisted rollup from Rating docs (storeId-scoped) — recalculated by
  // RatingService.recalcStoreRating(), same pattern as Product.averageRating.
  @Prop({ type: Number, default: 0 })
  averageRating: number;

  @Prop({ type: Number, default: 0 })
  reviewCount: number;

  // Marketplace LISTING lifecycle only — deliberately independent of
  // verification (see VerificationStatus below). New stores start 'pending'
  // (a Lead) and an admin must approve them via
  // AdminMarketplaceService.approveLead before they flip to 'active'; today
  // that admin action happens to move both this field and
  // `verificationStatus` together (Solvexo has one review action, not two),
  // but they remain separate fields so that's a business-process fact, not
  // a schema constraint. Every public/browse route already filters
  // `status: 'active'` (see StoreService.getStoreBySlug/discoverStores/
  // etc.), so anything else is automatically excluded from the marketplace
  // with no extra filtering needed. The seller's own dashboard
  // (getMyStores/getStoreById) does NOT filter by status, so the seller can
  // still see and prep their store while it's awaiting review.
  @Prop({ enum: ['pending', 'active', 'rejected', 'suspended'], default: 'pending' })
  status: string;

  // Shopify "Customer accounts": 'optional' = guests can check out without an account (default, like Shopify),
  // 'required' = buyers must sign in / register before checking out.
  @Prop({ type: String, enum: ['optional', 'required'], default: 'optional' })
  customerAccounts: 'optional' | 'required';

  // Shopify "Checkout > Customer information": how each optional address field behaves at checkout.
  // Keys: phone, addressLine2, city, state, zipCode; values 'required' | 'optional' | 'hidden'. Missing key = theme default.
  @Prop({ type: Object, default: null })
  checkoutForm: Record<string, 'required' | 'optional' | 'hidden'> | null;

  // Seller's own wording for the address fields (phone, addressLine2, city, state, zipCode) and up to 5 extra checkout questions.
  @Prop({ type: Object, default: null })
  checkoutLabels: Record<string, string> | null;

  // Seller's own message on the order confirmation (thank-you) page.
  @Prop({ type: String, default: '', maxlength: 500 })
  checkoutThankYou: string;

  // Cart page extras: a free-shipping progress bar (amount in the store currency) and a short message under the Checkout button.
  @Prop({ type: Object, default: null })
  cartSettings: { freeShippingAbove?: number | null; message?: string } | null;

  @Prop({ type: [Object], default: [] })
  checkoutFields: Array<{ id: string; label: string; type: 'text' | 'select' | 'checkbox'; options: string[]; required: boolean }>;

  // Wholesale-only store: only approved B2B company buyers may add to cart or check out (enforced on the server; the
  // storefront also hides prices and buy buttons from everyone else). Retail stores leave this off.
  @Prop({ type: Boolean, default: false })
  wholesaleOnly: boolean;

  // Stripe Connect (Express) account that receives THIS store's card payments — one per store, like each
  // Shopify store's own Shopify Payments account. Replaces the old per-seller account (Seller.stripeConnect*,
  // kept only as the migration source). The id is `select: false` so no public store read can ever leak it —
  // StripeConnectService reads it with an explicit `+stripeConnectedAccountId`.
  @Prop({ type: String, default: null, select: false })
  stripeConnectedAccountId: string | null;

  @Prop({ type: String, enum: ['not_connected', 'pending', 'active', 'restricted'], default: 'not_connected' })
  stripeConnectStatus: 'not_connected' | 'pending' | 'active' | 'restricted';

  @Prop({ type: Boolean, default: false })
  stripeConnectChargesEnabled: boolean;

  @Prop({ type: Boolean, default: false })
  stripeConnectPayoutsEnabled: boolean;

  // Set by AdminMarketplaceService.rejectLead — shown back to the seller so
  // a rejection isn't a silent dead end.
  @Prop({ type: String, default: null })
  rejectionReason: string | null;

  @Prop({ type: Date, default: null })
  reviewedAt: Date | null;

  // ── Verification classification/state — top-level (not `select: false`):
  // none of these four are sensitive on their own (no tax IDs, no document
  // refs), and `resolveSellerDestinationRemote`, the admin Leads list, and
  // requirement calculation all need them cheaply without opting into the
  // sensitive `verification` blob below. ──

  // Where the seller says they operate (ISO-3166 alpha-2) — drives requirement calculation
  // (see verification-requirements.config.ts), the default time zone AND which payment providers the store may
  // use (integrations/payment-availability.util.ts, Shopify-style: by store country). Collected at store creation.
  // Null = never chosen (older stores): payment availability then falls back to the pricing currency
  // (PKR = Pakistan, USD = United States) and verification falls back to Pakistan, as it always did.
  @Prop({ type: String, default: null })
  country: string | null;

  @Prop({ type: String, enum: BUSINESS_TYPES, default: null })
  businessType: BusinessType | null;

  // Server-derived from `businessType` via `determineVerificationLevel` —
  // never accepted from the client. Recomputed every time businessType is
  // saved (see StoreService.updateVerification).
  @Prop({ type: String, enum: VERIFICATION_LEVELS, default: null })
  verificationLevel: VerificationLevel | null;

  // The KYC review's own state — independent of `status` above. See
  // `assertValidVerificationTransition` for the allowed transitions.
  @Prop({ type: String, enum: VERIFICATION_STATUSES, default: 'not_started' })
  verificationStatus: VerificationStatus;

  // Business verification (KYC-style) — deliberately `select: false` so it
  // never rides along on any public/storefront/product query by accident;
  // only the seller's own verification endpoints and the admin Leads detail
  // endpoint opt in via `.select('+verification')`. Contains sensitive
  // fields (tax id, ID document refs) that must never reach a public API
  // response.
  @Prop({ type: SellerVerificationSchema, default: () => ({}), select: false })
  verification: SellerVerification;

  // admin-granted badges, e.g. ['top_seller', 'verified', 'featured', 'verified_educator']
  @Prop({ type: [String], default: [] })
  badges: string[];

  // ── Seller trust (see src/seller-trust/) ──
  // Message from the admin's last "ask for more info" — shown on the seller's
  // verification page while `verificationStatus` is 'needs_info'.
  @Prop({ type: String, default: null })
  infoRequestMessage: string | null;

  // When the seller last submitted/resubmitted (sort key for the admin queue).
  @Prop({ type: Date, default: null })
  verificationSubmittedAt: Date | null;

  // Deadline to be verified by — derived from the platform's
  // sellerTrust.enforcementStartedAt/graceDays (see verificationDeadline()).
  // Null = enforcement not started.
  @Prop({ type: Date, default: null })
  verificationDueAt: Date | null;

  // Denormalized "trust-limited" flag: hidden from cross-store marketplace
  // discovery (never from the store's own storefront). Kept in sync by
  // SellerTrustService (verification changes, enforcement start, cron).
  @Prop({ type: Boolean, default: false })
  marketplaceHidden: boolean;

  // Admin-only risk assessment — `select: false` so it never reaches the
  // seller's own store reads (see computeStoreRisk()).
  @Prop({ type: String, enum: ['low', 'medium', 'high'], default: 'low', select: false })
  riskLevel: 'low' | 'medium' | 'high';

  @Prop({ type: [{ code: String, label: String, severity: String, _id: false }], default: [], select: false })
  riskReasons: { code: string; label: string; severity: 'info' | 'medium' | 'high' }[];

  @Prop({ type: Date, default: null, select: false })
  riskUpdatedAt: Date | null;

  // Manual admin payout hold — blocks seller withdrawals and scheduled payouts.
  @Prop({ type: PayoutHoldSchema, default: null })
  payoutHold: { active: boolean; reason: string | null; by: string | null; at: Date } | null;

  // Rate limit for admin verification reminders (one per store per 24h).
  @Prop({ type: Date, default: null })
  lastTrustReminderAt: Date | null;

  // When the seller's account was closed (set by the account purge): the retention period of the verification files counts from here.
  @Prop({ type: Date, default: null })
  verificationClosedAt: Date | null;

  // The latest AUTOMATIC verification reminder (see SellerTrustReminderService): which stage ('d14' | 'd7' | 'd3' | 'd1' |
  // 'limited'), for which deadline, and when. A stage is never sent twice for the same deadline; a moved deadline starts over.
  @Prop({ type: Object, default: null })
  trustAutoReminder: { stage: string; forDueAt: Date; at: Date } | null;

  @Prop({ default: false })
  isDelete: boolean;

  // Per-seller Cash-on-Delivery opt-out (see PaymentService.codPayment) —
  // sellers uncomfortable with COD's non-payment/return risk can disable it
  // for their own store. No platform-wide order-value ceiling — COD is
  // available for any amount as long as the store allows it.
  @Prop({ type: Boolean, default: true })
  codEnabled: boolean;

  // Shopify's real "Payment capture method" setting — mirrors its two
  // most-used options ("Automatically at checkout" / "Manually") out of its
  // four. 'automatic' (default — every existing store's unchanged behavior)
  // charges the buyer's card the instant checkout succeeds, same as today.
  // 'manual' authorizes the card (holds funds, doesn't take them) and lets
  // the seller review the order before actually charging it via a real
  // Stripe capture call — see PaymentService.initiatePayment (capture_method
  // on the PaymentIntent) and OrdersService.captureOrderPayment. Only takes
  // effect for a single-store checkout — same simplification
  // `getEligibleConnectAccountForStore` already uses, since Stripe's
  // capture_method is set once per PaymentIntent, not per line item.
  @Prop({ type: String, enum: ['automatic', 'manual'], default: 'automatic' })
  paymentCaptureMethod: string;

  // Real Shopify-equivalent "customize your dashboard metrics" — which
  // metric cards the seller's own Store Dashboard shows, and in what order.
  // `null`/empty (every pre-existing store) means "show the default set"
  // (see DASHBOARD_METRIC_CATALOG's `default` flag in
  // store-dashboard-metrics.const.ts, the single source of truth both this
  // backend and the frontend picker read from) — never hand-guessed here.
  @Prop({ type: [String], default: null })
  dashboardMetrics: string[] | null;

  // Colour theme of the seller dashboard sidebar (picked from the palette
  // shortcut in the sidebar). `null` = the default "Carbon" look every store
  // had before this existed. See sidebar-theme.const.ts.
  @Prop({ type: Object, default: null })
  sidebarTheme: { preset: string; bg?: string; accent?: string } | null;

  // Opt-in per-store review moderation gate — off by default so every
  // existing store keeps today's behavior (a review publishes the instant
  // it's submitted). A seller who turns this on gets a real approve/reject
  // queue instead (see `RatingService.addReview`/`getStoreReviews`).
  @Prop({ type: Boolean, default: false })
  reviewModerationEnabled: boolean;

  @Prop({ type: StoreSeoSchema, default: () => ({}) })
  seo: StoreSeo;

  // "Manual Pin"/"Seller Featured" collapsed into one mechanism — an ordered
  // list of product ids a seller pins to the top of their storefront. Capped
  // at read-time via PlatformConfig.placementLimits.storeFeaturedProducts.
  @Prop({ type: [String], default: [] })
  pinnedProductIds: string[];

  @Prop({ type: StoreAnnouncementBarSchema, default: () => ({}) })
  announcementBar: StoreAnnouncementBar;

  // Unpublished edit of the announcement bar (same shape as `announcementBar`, validated on save).
  // Never read by the storefront; it becomes `announcementBar` when the seller publishes.
  @Prop({ type: Object, default: null })
  announcementBarDraft: Record<string, unknown> | null;

  // Real Shopify-style "Customer Privacy" — a cookie-consent banner that
  // gates tracking-pixel script injection (see `StorefrontLayout.tsx`'s
  // pixel-loading effect) until a visitor accepts, plus a CCPA-style
  // disclosure link. Off by default — every pre-existing store keeps
  // today's behavior (pixels load unconditionally) until a seller opts in,
  // matching this app's convention of never inventing a compliance
  // requirement for a seller that hasn't asked for one (see `taxRate`'s own
  // "not a tax-compliance engine" disclaimer for the same reasoning).
  @Prop({ type: Boolean, default: false })
  cookieBannerEnabled: boolean;

  @Prop({ type: String, default: null })
  cookieBannerMessage: string | null;

  @Prop({ type: Boolean, default: false })
  showDoNotSellLink: boolean;

  // Real Shopify-style region scoping for the cookie banner — 'all' shows it
  // to every visitor (default, matches how it behaved before this field
  // existed); 'eu_uk_only' only shows it to a visitor whose IP resolves to
  // an EU member state or the UK (see `isEuOrUkCountry()` in
  // store.service.ts), same real-region gate Shopify's own cookie-banner
  // "regions with consent laws" option uses.
  @Prop({ type: String, enum: ['all', 'eu_uk_only'], default: 'all' })
  cookieBannerRegionMode: 'all' | 'eu_uk_only';

  // Real Shopify-style cookie-banner appearance controls — purely cosmetic,
  // no effect on consent/enforcement logic. 'bottom_bar' (default) is the
  // full-width bar every pre-existing store already renders; 'bottom_corner'
  // is a compact floating card. 'dark' (default) matches the original
  // fixed look; 'light'/'brand' let a seller match their own storefront.
  @Prop({ type: String, enum: ['bottom_bar', 'bottom_corner'], default: 'bottom_bar' })
  cookieBannerPosition: 'bottom_bar' | 'bottom_corner';

  @Prop({ type: String, enum: ['dark', 'light', 'brand'], default: 'dark' })
  cookieBannerColorMode: 'dark' | 'light' | 'brand';

  // Floating contact bar (call / WhatsApp / social icons) shown on every theme; validated by floating-contact.util.ts.
  @Prop({ type: Object, default: null })
  floatingContact?: Record<string, unknown> | null;

  // Real Shopify "Data sale opt-out requests" — a visitor submits their
  // email via the storefront's "Do Not Sell My Personal Information" dialog
  // (see the theme footers), the seller reviews/marks it
  // resolved from the Privacy settings tab. An embedded array (not a
  // separate collection) since real submission volume is genuinely tiny —
  // most stores will never receive one.
  @Prop({
    type: [{ email: String, status: { type: String, enum: ['pending', 'completed'], default: 'pending' }, createdAt: { type: Date, default: Date.now } }],
    default: [],
  })
  privacyRequests: { _id?: string; email: string; status: 'pending' | 'completed'; createdAt: Date }[];
}

export const StoreSchema = SchemaFactory.createForClass(Store);

StoreSchema.index({ sellerId: 1 });
// slug index is declared once, unique, on the @Prop above (a second non-unique {slug:1} used the same index name and made the build fail)
StoreSchema.index({ name: 1 });
StoreSchema.index({ sellerType: 1 });
StoreSchema.index({ averageRating: -1 });
StoreSchema.index({ followersCount: -1 });

// One verified-or-pending custom domain can only ever belong to ONE live store (the read-then-write check in
// StoreService.setCustomDomain races; this unique partial index is the real guard). NOTE: if two live stores already
// share a domain the index cannot build — de-duplicate them first.
StoreSchema.index({ customDomain: 1 }, { unique: true, partialFilterExpression: { customDomain: { $type: 'string' }, isDelete: false } });
// Same guarantee for every domain in the multi-domain list (multikey unique across stores).
StoreSchema.index({ 'customDomains.domain': 1 }, { unique: true, partialFilterExpression: { isDelete: false, 'customDomains.domain': { $type: 'string' } } });
