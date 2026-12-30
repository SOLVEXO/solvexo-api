/* eslint-disable prettier/prettier */
import { seedNewStorePosDefaults } from '../pos/pos-new-store-defaults';
import { cleanTippingSettings } from '../common/tipping.util';
import { sanitizeFieldDefs, sanitizeLabels } from '../checkout/checkout-custom-fields.util';
import { buyerEmail } from '@/common/buyer-email.util';
import { publicDigitalView } from '../products/digital-input.util';
import { omitCostPrice } from '../common/product-cost-visibility.util';
import { loadOfferContext, tiersForProduct } from '../common/quantity-offers.loader';
import { maxSavePct } from '../common/quantity-offers.util';
import { StorefrontCachePurgeService } from '@/storefront/storefront-cache-purge.service';
import { compileSegmentFilter, normalizeSegmentFilter, type CompiledSegment } from '../customer-segments/segment-filter.util';
import { normalizeFloatingContact } from './floating-contact.util';
import {
  Injectable,
  Optional,
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { SearchDiscoveryService } from '../search-discovery/search-discovery.service';
import { fieldValues, groupValues, soldOutLast, sortValues } from '../search-discovery/search-discovery.util';
import { cleanCheckoutBranding } from './checkout-branding.util';
import { availableStock, AVAILABLE_STOCK_EXPR } from '@/common/stock-availability.util';
import { importCustomersCsv } from './customer-bulk-import';
import { isSupportedLanguage } from '@/common/supported-languages.const';
import { ConfigService } from '@nestjs/config';
import { isValidObjectId, type Model } from 'mongoose';
import { InjectModel } from '@nestjs/mongoose';
import { DigitalKeyStock, type DigitalKeyStockDocument } from '../licenses/key-stock.schema';
import { copiesLeft } from '../common/digital-copies.util';
import { listRegisteredCustomerIds, isRegisteredStoreCustomer, toObjectIds } from './store-customer-identity';
import { promises as dns } from 'dns';
import * as bcrypt from 'bcrypt';
import { StorefrontAccessService } from '../storefront/storefront-access.service';
import { pickPublicStoreFields } from './public-store-fields.util';
import { DatabaseService } from '@/database/databaseservice';
import {
  SellerType, ProductType, resolveTools,
  BUSINESS_TYPES, ID_DOCUMENT_TYPES, VERIFICATION_DOCUMENT_TYPES,
  determineVerificationLevel, assertValidVerificationTransition,
  type BusinessType, type VerificationDocumentType, type VerificationDocument,
  type VerificationStatus,
} from './schemas/store.schema';
import { buildTrafficSetup } from './traffic-setup';
import { buildSellerPersonalization, SELLER_PROFILES, CAPABILITIES, DEFAULT_DIGITAL_KINDS, normalizeDigitalKinds } from './seller-personalization';
import { ProductType as CatalogProductType } from '../products/schemas/product.schema';
import { getVerificationRequirements, isFieldSatisfied, VERIFICATION_DECLARATION_VERSION } from './verification-requirements.config';
import type { RequirementOptions } from './verification-requirements.config';
import { CHANGE_SCALAR_FIELDS, CHANGE_CONTACT_FIELDS, CHANGE_DIRECTOR_FIELDS, mergeVerificationChange, describeChange } from './verification-change.util';
import { VERIFICATION_LIMITS } from './dto/update-verification.dto';
import { normalizeCnic, normalizeNtn, CNIC_FORMAT_MESSAGE, NTN_FORMAT_MESSAGE } from './verification-validators';
import {
  SOURCING_TYPES, REGULATED_CATEGORIES, PREMISES_TYPES, YEARS_SELLING, DISPATCH_TIMES, RETURN_POLICIES, MONTHLY_ORDERS,
} from './schemas/store.schema';
import { SellerTrustService } from '../seller-trust/seller-trust.service';
import { resolveCountryFromIp } from '@/common/geo-locate.util';
import { currencyForCountry } from '@/common/country-currency.const';
import { UploadService } from '@/upload/upload.service';
import { isOwnKycPublicId, KYC_DOCUMENT_RESOURCE_TYPES } from '@/upload/upload-file-validation';
import { ActivityLogService } from '@/activity-log/activity-log.service';
import { diffFields } from '@/activity-log/activity-log-format.util';
import { UpdateStoreCustomerDto } from './dto/update-store-customer.dto';
import { EntitlementsService, trimToMarketsLimit } from '@/platform-plans/entitlements.service';
import { SellerPlatformSubscriptionsService } from '@/platform-plans/seller-platform-subscriptions.service';
import { AiCreditsService } from '@/platform-plans/ai-credits.service';
import { NotificationsService } from '@/notifications/notifications.service';
import { NOTIFICATION_TYPES } from '@/notifications/notification.types';
import { RedisService } from '@/redis/redis.service';
import { MarketingService } from '@/marketing/marketing.service';
import { AdminConfigService } from '@/admin-config/admin-config.service';
import { StoreThemeService } from '../store-theme/store-theme.service';
import { StorePagesService } from '../store-pages/store-pages.service';
import { CollectionsService } from '../collections/collections.service';
import { DASHBOARD_METRIC_IDS } from './store-dashboard-metrics.const';
import { SIDEBAR_THEME_PRESETS, HEX_COLOR, type StoredSidebarTheme } from './sidebar-theme.const';
import { setMarketingConsent } from '../newsletter/newsletter-consent.util';
import { parseTaxOverrides } from '../tax/tax-rules.util';
import { isValidTaxId } from '../platform-tax/platform-tax.util';
import { isValidTimeZone } from '../analytics/utils/analytics-date.util';
import { resolveStoreCountry } from '../integrations/payment-availability.util';
import { ExchangeRateService } from '../exchange-rate/exchange-rate.service';
import { MarketPricingService } from '../markets/market-pricing.service';
import { browseDisplayPrice, compareCheapestVariant, priceInRange, type BrowsePriceContext } from '../markets/browse-price.util';
import { SUB_ORDER_SPEND_EXPR } from './customer-spend.util';
import { checkRobotsTxt } from '@/seo/robots-txt.util';

// Real EU member states + UK (retains UK GDPR post-Brexit, same as Shopify's
// own "regions with consent laws" cookie-banner scoping) — a plain, explicit
// list rather than trusting a third-party geoip package's own `eu` flag
// semantics, so this stays easy to audit/update.
const EU_UK_COUNTRIES = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR',
  'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK',
  'SI', 'ES', 'SE', 'GB',
]);

function isEuOrUkCountry(countryCode: string | null): boolean {
  return !!countryCode && EU_UK_COUNTRIES.has(countryCode);
}

// Store slugs render at the site root (`solvexo.store/:slug`) — these are the
// frontend's top-level static route segments (router/index.tsx), reserved so
// a store can never claim a URL that collides with a real app page.
const RESERVED_STORE_SLUGS = new Set([
  'pricing', 'sellers', 'faq', 'privacy-policy', 'terms-of-service', 'cookie-policy',
  'contact-us', 'account', 'marketplace', 'cart', 'checkout', 'order-success',
  'educationmarketplace', 'education', 'product', 'maintenance', 'login', 'register', 'onboard',
  'forgot-password', 'verify-otp', 'new-password', 'seller', 'admin', 'store',
  // Subdomains the platform itself answers on: a store with one of these names could never be opened.
  'www', 'api', 'superadmin', 'stores', 'staging',
]);

// Verification data is seller-editable only before review or after the admin sent it back.
const EDITABLE_VERIFICATION_STATUSES: VerificationStatus[] = ['not_started', 'rejected', 'needs_info'];

// The CNAME target every seller's domain points at — defined with the rest of the domain logic in custom-domains.service.ts.
export { CUSTOM_DOMAIN_CNAME_TARGET } from './custom-domains.service';

@Injectable()
export class StoreService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly activityLogService: ActivityLogService,
    private readonly entitlementsService: EntitlementsService,
    private readonly sellerPlatformSubscriptionsService: SellerPlatformSubscriptionsService,
    private readonly aiCreditsService: AiCreditsService,
    private readonly notificationsService: NotificationsService,
    private readonly redisService: RedisService,
    private readonly marketingService: MarketingService,
    private readonly adminConfigService: AdminConfigService,
    private readonly uploadService: UploadService,
    private readonly storeThemeService: StoreThemeService,
    private readonly storePagesService: StorePagesService,
    private readonly storefrontAccess: StorefrontAccessService,
    private readonly collectionsService: CollectionsService,
    private readonly configService: ConfigService,
    private readonly exchangeRateService: ExchangeRateService,
    private readonly marketPricingService: MarketPricingService,
    @Optional() private readonly searchDiscovery?: SearchDiscoveryService,
    @Optional() private readonly sellerTrust?: SellerTrustService,
    // Read-only: the shop list needs "does this key-stock product still have an unsold key".
    @Optional() @InjectModel(DigitalKeyStock.name) private readonly keyStockModel?: Model<DigitalKeyStockDocument>,
  ) {}

  /** Thin passthrough — AdminConfigService is already injected here for
   *  `createStore`/`updateStore`'s own currency validation; the public
   *  controller route reuses this rather than adding a second cross-module
   *  injection just for a read. */
  async getEnabledCurrencies() {
    return this.adminConfigService.getEnabledCurrencies();
  }

  /**
   * IP-detected country + a suggested currency for Onboarding's currency
   * step — a suggestion only, never enforced (the seller can always pick
   * differently; `createStore`'s own validation is the only real gate).
   * `suggestedCurrency` is null (not a fabricated fallback) whenever the
   * country's natural currency either isn't known (see COUNTRY_TO_CURRENCY)
   * or isn't currently admin-enabled on this platform — never suggests a
   * currency the seller couldn't actually pick.
   */
  async getSuggestedLocation(ip: string | undefined) {
    const country = resolveCountryFromIp(ip);
    if (!country) return { success: true, data: { country: null, suggestedCurrency: null } };
    const natural = currencyForCountry(country);
    if (!natural) return { success: true, data: { country, suggestedCurrency: null } };
    const enabled = await this.adminConfigService.getEnabledCurrencies();
    const suggestedCurrency = enabled.some((c) => c.code === natural) ? natural : null;
    return { success: true, data: { country, suggestedCurrency } };
  }

  /** Same IP→country→currency suggestion as `getSuggestedLocation`, but for
   *  a real buyer landing on ONE store's own subdomain — the suggestion must
   *  also respect that store's own "Markets" restriction (Store.enabledCurrencies,
   *  null/empty = every platform-enabled currency), never just the platform-
   *  wide list alone, or a buyer could get suggested a currency this specific
   *  store never agreed to accept. Public (no auth) — a storefront visitor is
   *  usually not logged in yet when this fires. */
  async getSuggestedLocationForStore(storeId: string, ip: string | undefined) {
    const country = resolveCountryFromIp(ip);
    if (!country) return { success: true, data: { country: null, suggestedCurrency: null } };
    const natural = currencyForCountry(country);
    if (!natural) return { success: true, data: { country, suggestedCurrency: null } };

    const store = await this.databaseService.repositories.storeModel
      .findById(storeId)
      .select('enabledCurrencies')
      .lean();
    if (!store) return { success: true, data: { country, suggestedCurrency: null } };

    const platformEnabled = await this.adminConfigService.getEnabledCurrencies();
    const platformAllows = platformEnabled.some((c) => c.code === natural);
    const storeAllows = !store.enabledCurrencies || store.enabledCurrencies.length === 0
      || store.enabledCurrencies.includes(natural as any);

    const suggestedCurrency = platformAllows && storeAllows ? natural : null;
    return { success: true, data: { country, suggestedCurrency } };
  }

  private generateSlug(name: string): string {
    const slug = name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    // A name written only in Urdu, Arabic etc. leaves nothing usable as a web address: give it a neutral one.
    return slug || `store-${Math.random().toString(36).slice(2, 8)}`;
  }

  async createStore(sellerId: string, body: any) {
    const { name, logo, description, sellerType, productTypes, baseCurrency, platformPlanId } = body;
    const digitalKinds = body.digitalKinds === undefined ? [] : normalizeDigitalKinds(body.digitalKinds);

    if (!name) throw new BadRequestException('Store name is required');

    // Store country (Shopify reads it from the store address): decides which payment providers the store can use.
    // Optional only so older clients keep working; the onboarding form always sends it.
    const countryInput = body.country == null || body.country === '' ? null : String(body.country).trim().toUpperCase();
    if (countryInput !== null && !/^[A-Z]{2}$/.test(countryInput)) {
      throw new BadRequestException('country must be a 2-letter country code (e.g. PK, US)');
    }

    // Pricing currency is chosen once, here, and is locked forever the
    // moment this store has its first product (see ProductVariantsService/
    // ProductsService, which stamp every new variant's currency from this
    // field rather than letting it be picked per-product) — this is what
    // prevents a seller's price number from ever being silently
    // reinterpreted under a different currency later. The frontend
    // onboarding flow suggests a default from the seller's detected
    // country, but never forces it — this validation only enforces that
    // whatever was chosen has a real, admin-vetted exchange rate today
    // (AdminConfigService.getEnabledCurrencies — the dynamic Markets list,
    // not the old fixed `SUPPORTED_CURRENCIES` array, which is retired as
    // an enforcement mechanism).
    const enabledCurrencies = await this.adminConfigService.getEnabledCurrencies();
    if (!baseCurrency || !enabledCurrencies.some((c) => c.code === baseCurrency)) {
      throw new BadRequestException(
        `baseCurrency is required and must be one of: ${enabledCurrencies.map((c) => c.code).join(', ')}`,
      );
    }

    if (sellerType && !Object.values(SellerType).includes(sellerType)) {
      throw new BadRequestException('Invalid sellerType');
    }

    if (productTypes && Array.isArray(productTypes)) {
      const validTypes = Object.values(ProductType);
      for (const pt of productTypes) {
        if (!validTypes.includes(pt)) {
          throw new BadRequestException(`Invalid productType: ${pt}`);
        }
      }
    }

    // ✅ multiple stores allowed — koi "already have a store" check nahi

    const baseSlug = this.generateSlug(name);
    let slug = baseSlug;
    let count = 1;

    while (
      RESERVED_STORE_SLUGS.has(slug) ||
      (await this.databaseService.repositories.storeModel.findOne({ slug }))
    ) {
      slug = `${baseSlug}-${count}`;
      count++;
    }

    const finalProductTypes = productTypes ?? [];

    // Self-serve activation, unconditional. Used to require a card on file
    // (Seller.hasPlatformPaymentMethod) as a proxy for "nothing left for an
    // admin to gate" — but the trial-based billing model (see
    // SellerPlatformSubscriptionsService.ensureDefaultSubscription) needs NO
    // card to start a store's trial at all, matching Shopify's own signup
    // (a store exists and is usable immediately, entirely independent of
    // billing state). Flip this back to the hasPlatformPaymentMethod check
    // to reinstate the old gate — the admin Leads/pending-review queue and
    // its whole pipeline are untouched, just unreferenced by default now.
    const selfServeActivation = true;

    const store = await this.databaseService.repositories.storeModel.create({
      sellerId,
      name,
      slug,
      logo: logo ?? null,
      description: description ?? null,
      sellerType: sellerType ?? null,
      digitalKinds,
      productTypes: finalProductTypes,
      enabledTools: resolveTools(finalProductTypes),
      baseCurrency,
      country: countryInput,
      // Shopify-style "Markets" default: a NEW store only accepts its own
      // currency until the seller explicitly opts into more via Store
      // Settings — previously this was left `null` (every supported
      // currency silently accepted), which let a buyer complete a USD
      // store's checkout in PKR (or vice versa) without the seller ever
      // choosing that. Existing pre-existing stores are untouched (their
      // `enabledCurrencies` stays whatever it already was) — this only
      // changes the default for a store created from today onward.
      enabledCurrencies: [baseCurrency],
      status: selfServeActivation ? 'active' : 'pending',
      ...(selfServeActivation ? { reviewedAt: new Date() } : {}),
    });

    // ✅ seller pe sirf onboarded mark — storeId nahi rakhte (source of truth = Store.sellerId)
    // onboardingDraft cleared too — nothing left to resume once the store is real.
    await this.databaseService.repositories.sellerModel.findByIdAndUpdate(sellerId, {
      isOnboarded: true,
      onboardingDraft: null,
    });

    // Every store always has exactly one platform-plan subscription — new
    // stores start a no-card-required trial on the seller's OWN plan choice
    // (see ensureDefaultSubscription), never a permanent free plan.
    await this.sellerPlatformSubscriptionsService.ensureDefaultSubscription(store._id.toString(), sellerId, platformPlanId);

    // Every store gets its own storefront chrome (theme/header/footer) and a
    // home page seeded at creation time, not lazily on first public visit —
    // lazy-on-a-public-GET would let two simultaneous buyer visits race on
    // creating the same home page. Both calls are idempotent upserts.
    // Seller trust: once enforcement has started a new store is limited until verified (no grace period).
    await this.sellerTrust?.onStoreCreated(store._id.toString(), (store as any).createdAt ?? new Date());

    await seedNewStorePosDefaults(this.databaseService.repositories, store._id.toString()); // new stores lock the till when the app goes to the background; existing stores unchanged
    await this.storeThemeService.ensureDefaultTheme(store._id.toString());
    await this.storePagesService.ensureHomePage(store._id.toString());

    this.notificationsService.notifyAdmins({
      type: NOTIFICATION_TYPES.ADMIN_NEW_STORE,
      title: 'New store created',
      body: `"${name}" was just created${selfServeActivation ? '' : ' and is waiting for review'}.`,
      data: { storeId: store._id.toString(), link: '/admin/clients' },
    }).catch(() => {});

    return {
      success: true,
      message: 'Store created successfully',
      data: store,
    };
  }

  // ── Seller business verification (Leads review) ──────────────────────────
  // Store.status (marketplace listing) and Store.verificationStatus (KYC
  // review) are deliberately separate fields — see store.schema.ts. Every
  // method below reads/writes `verificationStatus`, never `status`, except
  // where a comment explicitly says otherwise (only admin approve/reject
  // ever touches both, because Solvexo has one review action, not two).

  private async findOwnedStoreOrThrow(sellerId: string, storeId: string, opts?: { withVerification?: boolean }) {
    const query = this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (opts?.withVerification) query.select('+verification');
    const store = await query;
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('Unauthorized');
    return store;
  }

  /** Static seller-type defaults + what is really shipped — onboarding reads this before any store exists. */
  getSellerProfiles() {
    return {
      success: true,
      data: {
        profiles: Object.fromEntries(Object.entries(SELLER_PROFILES).map(([id, p]) => [id, { defaultProductTypes: p.defaultProductTypes, defaultDigitalKinds: DEFAULT_DIGITAL_KINDS[id as SellerType] ?? [] }])),
        capabilities: CAPABILITIES,
      },
    };
  }

  /** Per-store personalization: seller type + selling categories + real counts from the store's own data. Owner-scoped. */
  async getSellerPersonalization(sellerId: string, storeId: string) {
    const store = await this.findOwnedStoreOrThrow(sellerId, storeId);
    const { productModel, supplierModel, bookableServiceModel } = this.databaseService.repositories;
    const [physicalProducts, digitalProducts, suppliers, licenseProducts, keyStockProducts, services] = await Promise.all([
      productModel.countDocuments({ storeId, isDelete: false, productType: CatalogProductType.PHYSICAL }),
      productModel.countDocuments({ storeId, isDelete: false, productType: { $in: [CatalogProductType.DIGITAL, CatalogProductType.EDUCATIONAL] } }),
      supplierModel.countDocuments({ storeId, isDelete: false, status: 'active' }),
      productModel.countDocuments({ storeId, isDelete: false, type: 'digital', 'digital.licenseKeys.enabled': true }),
      productModel.countDocuments({ storeId, isDelete: false, type: 'digital', 'digital.keyStock.enabled': true }),
      bookableServiceModel.countDocuments({ storeId, isDelete: false, status: 'active' }),
    ]);
    return { success: true, data: buildSellerPersonalization(store, { physicalProducts, digitalProducts, suppliers, licenseProducts, keyStockProducts, services }) };
  }

  /** "Get traffic" setup steps for the dashboard Setup Guide. Owner-scoped; each step's done-state is a real read of the
   *  store's own data (see traffic-setup.ts). A read that fails counts as "not done", never as done. */
  async getTrafficSetup(sellerId: string, storeId: string) {
    const store = await this.findOwnedStoreOrThrow(sellerId, storeId);
    const r = this.databaseService.repositories;
    const safe = async <T>(p: Promise<T>, fallback: T): Promise<T> => { try { return await p; } catch { return fallback; } };
    const [gsc, pixels, form, subscribers, campaignsSent, coupons, autoDiscounts, notif] = await Promise.all([
      safe(r.seoIntegrationModel.countDocuments({ scope: 'store', storeId, provider: 'gsc', status: 'connected' }), 0),
      safe(r.trackingPixelSettingsModel.findOne({ storeId, isDelete: { $ne: true } }).lean(), null),
      safe(r.signupFormModel.findOne({ storeId }).select('enabled').lean(), null),
      safe(r.newsletterSubscriberModel.countDocuments({ storeId, isActive: true }), 0),
      safe(r.emailCampaignModel.countDocuments({ storeId, status: 'sent' }), 0),
      safe(r.couponModel.countDocuments({ storeId, isActive: true, isDelete: { $ne: true } }), 0),
      safe(r.automaticDiscountModel.countDocuments({ storeId, isActive: true, isDelete: { $ne: true } }), 0),
      safe(r.storeNotificationSettingsModel.findOne({ storeId }).select('events').lean(), null),
    ]);
    const px: any = pixels;
    const seo: any = (store as any).seo;
    const data = buildTrafficSetup({
      seoWritten: !!(seo?.metaTitle?.trim?.() || seo?.metaDescription?.trim?.()),
      searchConsoleConnected: gsc > 0,
      pixelConfigured: !!(px && (px.facebookPixelId || px.googleAnalyticsId || px.googleAdsId || px.tiktokPixelId)),
      signupFormOn: (form as any)?.enabled === true,
      subscribers,
      campaignsSent,
      activeDiscounts: coupons + autoDiscounts,
      // review_request is OFF unless the seller switched it on (defaultEnabled:false in the email catalog).
      reviewEmailsOn: (notif as any)?.events?.review_request?.enabled === true,
    });
    return { success: true, data };
  }

  /** Documents are stored as Cloudinary private-type publicIds (never a bare
   *  URL) — a signed, short-lived URL is generated fresh on every read so a
   *  sensitive document (ID, tax cert) is never permanently link-shareable. */
  private signedDocumentUrl(d: VerificationDocument) {
    // Cloudinary's signed download API: the expiry is ENFORCED (≤ 5 min), the link is for viewing (inline) and works for any file name.
    // (The older `generateSignedUrl` produced a delivery URL that never expired and failed for a file name with an extension.)
    return this.uploadService.generateExpiringPrivateUrl(d.publicId, d.resourceType, 300, { inline: true });
  }

  /** The admin switches that change what a seller must submit (never throws: on a settings failure the defaults apply). */
  private async requirementOptions(): Promise<RequirementOptions> {
    try {
      const settings = await this.sellerTrust?.getSettings();
      return { requireStrnForPk: settings?.requireStrnForPk === true };
    } catch {
      return {};
    }
  }

  /** THE evaluation used by getVerification (seller view), getLeadDetail
   *  (admin view — see AdminMarketplaceService), and submitVerification
   *  (the actual security gate) — one calculation, three consumers. Renders
   *  the FULL checklist (required + optional), each entry tagged with its
   *  current state, instead of just the list of what's missing, so the UI
   *  never has to re-derive "why is this shown" logic of its own. */
  private evaluateVerification(store: any, options?: RequirementOptions) {
    const v = store.verification ?? {};
    const level = store.verificationLevel ?? determineVerificationLevel(store.businessType ?? null);
    const req = getVerificationRequirements(store.country ?? 'PK', store.businessType ?? null, level, v.businessProfile ?? null, options);

    const missingFields = req.requiredFields.filter((path) => !isFieldSatisfied(v, path));
    // PK identifiers saved before format validation existed count as missing until corrected.
    if ((store.country ?? 'PK').toUpperCase() === 'PK') {
      if (isFieldSatisfied(v, 'taxId') && !normalizeNtn(v.taxId) && !missingFields.includes('taxId')) missingFields.push('taxId');
      if (isFieldSatisfied(v, 'cnicNumber') && !normalizeCnic(v.cnicNumber) && !missingFields.includes('cnicNumber')) missingFields.push('cnicNumber');
    }

    const uploadedByType = new Map<string, VerificationDocument>((v.documents ?? []).map((d: VerificationDocument) => [d.type, d]));
    const allDocTypes = [...new Set([...req.requiredDocuments, ...req.optionalDocuments])];
    const documents = allDocTypes.map((type) => {
      const uploaded = uploadedByType.get(type);
      const required = req.requiredDocuments.includes(type);
      return {
        type,
        required,
        state: uploaded ? 'uploaded' : (required ? 'missing' : 'not_required'),
        fileName: uploaded?.fileName ?? null,
        uploadedAt: uploaded?.uploadedAt ?? null,
        viewUrl: uploaded ? this.signedDocumentUrl(uploaded) : null,
      };
    });
    const missingDocuments = req.requiredDocuments.filter((t) => !uploadedByType.has(t));

    return {
      requirements: req,
      missingFields,
      missingDocuments,
      documents,
      canSubmit: missingFields.length === 0 && missingDocuments.length === 0,
    };
  }

  async getVerification(sellerId: string, storeId: string) {
    const store = await this.findOwnedStoreOrThrow(sellerId, storeId, { withVerification: true });
    const v: any = store.verification ?? {};
    const evaluation = this.evaluateVerification(store, await this.requirementOptions());
    const deadline = this.sellerTrust
      ? await this.sellerTrust.deadlineFor(store as any)
      : { dueAt: null, limited: false, enforcementStarted: false };

    return {
      success: true,
      data: {
        country: store.country ?? 'PK',
        businessType: store.businessType ?? null,
        verificationLevel: evaluation.requirements.verificationLevel,
        verificationStatus: store.verificationStatus ?? 'not_started',
        legalBusinessName: v.legalBusinessName ?? null,
        registrationNumber: v.registrationNumber ?? null,
        taxId: v.taxId ?? null,
        businessAddress: v.businessAddress ?? null,
        idDocumentType: v.idDocumentType ?? null,
        authorizedContact: v.authorizedContact ?? null,
        director: v.director ?? null,
        cnicNumber: v.cnicNumber ?? null,
        strn: v.strn ?? null,
        businessProfile: this.shapeBusinessProfile(v.businessProfile),
        documents: evaluation.documents,
        requirements: evaluation.requirements,
        missingFields: evaluation.missingFields,
        missingDocuments: evaluation.missingDocuments,
        canSubmit: evaluation.canSubmit,
        history: v.history ?? [],
        // A verified seller's waiting / decided change request (see requestVerificationChange); null when none.
        change: this.shapeVerificationChange(v.change),
        storeStatus: store.status,
        rejectionReason: store.rejectionReason ?? null,
        // Set while verificationStatus is 'needs_info' — the admin's question.
        infoRequestMessage: store.verificationStatus === 'needs_info' ? ((store as any).infoRequestMessage ?? null) : null,
        badges: store.badges ?? [],
        deadline,
      },
    };
  }

  /** Live preview — "what would I need to submit if I picked this country /
   *  business type?" — called as the seller fills in Business Info, before
   *  anything is saved. Falls back to the store's currently-persisted
   *  values when a param is omitted, so it also works as "what applies to
   *  me right now". Never trusts these query params for anything other
   *  than this preview — the actual gate (submitVerification) always
   *  recomputes from persisted data, never from a request param. */
  async getVerificationRequirements(sellerId: string, storeId: string, query: { country?: string; businessType?: string }) {
    const store = await this.findOwnedStoreOrThrow(sellerId, storeId);

    const businessType = (query.businessType as BusinessType) ?? store.businessType ?? null;
    if (businessType && !BUSINESS_TYPES.includes(businessType)) {
      throw new BadRequestException('Invalid businessType');
    }
    const country = query.country ?? store.country ?? 'PK';
    const level = determineVerificationLevel(businessType);

    return { success: true, data: getVerificationRequirements(country, businessType, level, null, await this.requirementOptions()) };
  }

  /** Same preview, but usable BEFORE a store exists — onboarding doesn't
   *  create the store until the final submit step, so there's no storeId to
   *  scope `getVerificationRequirements` (above) to yet. Pure function of
   *  country+businessType, no DB read at all — no ownership check needed. */
  async previewVerificationRequirementsStandalone(query: { country?: string; businessType?: string }) {
    const businessType = (query.businessType as BusinessType) ?? null;
    if (businessType && !BUSINESS_TYPES.includes(businessType)) {
      throw new BadRequestException('Invalid businessType');
    }
    const country = query.country ?? 'PK';
    const level = determineVerificationLevel(businessType);
    return { success: true, data: getVerificationRequirements(country, businessType, level, null, await this.requirementOptions()) };
  }

  /** Validates a new store country (ISO alpha-2) and returns it normalised. The country decides which payment
   *  providers the store can use, so it cannot move while a payment provider or Stripe account is connected. */
  private async validateCountryChange(storeId: string, store: { country?: string | null; baseCurrency?: string | null }, input: unknown): Promise<string> {
    const nextCountry = String(input ?? '').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(nextCountry)) throw new BadRequestException('country must be a 2-letter country code (e.g. PK, US)');
    if (nextCountry !== resolveStoreCountry(store)) {
      const [connectedGateway, stripeRow] = await Promise.all([
        this.databaseService.repositories.storeIntegrationModel.exists({ storeId, type: 'payment', status: 'connected' }),
        this.databaseService.repositories.storeModel.findById(storeId).select('+stripeConnectedAccountId').lean(),
      ]);
      if (connectedGateway || (stripeRow as any)?.stripeConnectedAccountId) {
        throw new BadRequestException('Disconnect your payment providers before changing the store country.');
      }
    }
    return nextCountry;
  }

  /** Draft-save — usable while verification is `not_started` (first pass)
   *  or `rejected` (fixing up before resubmitting). Locked once it's
   *  `pending`/`under_review`/`verified` so submitted data can't shift
   *  mid-review — this is a `verificationStatus` check, not `status`, so
   *  editing verification never depends on the store's marketplace state. */
  async updateVerification(sellerId: string, storeId: string, body: {
    country?: string;
    businessType?: BusinessType;
    legalBusinessName?: string;
    registrationNumber?: string;
    taxId?: string | null;
    businessAddress?: string;
    idDocumentType?: string;
    authorizedContact?: { name?: string; designation?: string; email?: string; phone?: string };
    director?: { name?: string; idNumber?: string };
    documents?: { type: VerificationDocumentType; publicId: string; resourceType?: string; fileName: string }[];
    cnicNumber?: string | null;
    strn?: string | null;
    businessProfile?: Record<string, unknown>;
  }) {
    const store = await this.findOwnedStoreOrThrow(sellerId, storeId, { withVerification: true });
    const verificationStatus: VerificationStatus = store.verificationStatus ?? 'not_started';
    if (!EDITABLE_VERIFICATION_STATUSES.includes(verificationStatus)) {
      throw new BadRequestException('Verification details can no longer be edited once submitted for review');
    }

    if (body.businessType && !BUSINESS_TYPES.includes(body.businessType)) {
      throw new BadRequestException('Invalid businessType');
    }
    if (body.idDocumentType && !ID_DOCUMENT_TYPES.includes(body.idDocumentType as any)) {
      throw new BadRequestException('Invalid idDocumentType');
    }
    if (body.documents) {
      for (const d of body.documents) {
        if (!VERIFICATION_DOCUMENT_TYPES.includes(d.type)) throw new BadRequestException(`Invalid document type: ${d.type}`);
        // The file must be one this seller uploaded for verification — never someone else's or another private file.
        if (!isOwnKycPublicId(d.publicId, sellerId)) throw new BadRequestException('Invalid document: upload the file again.');
        if (d.resourceType !== undefined && !KYC_DOCUMENT_RESOURCE_TYPES.includes(d.resourceType)) throw new BadRequestException('Invalid document type.');
      }
    }

    // `store.verification` is a live Mongoose subdocument instance, not a
    // plain object — spreading it directly also captures Mongoose's own
    // internal bookkeeping properties (`_doc`, `$__`, `$__parent`) as
    // enumerable own-properties, and casting that polluted shape back
    // against the schema for `$set` silently falls back to the stale
    // internal `_doc` snapshot, discarding every field set below even
    // though the write reports success. `.toObject()` gives a genuinely
    // clean plain-object snapshot of just the real field values.
    const current: any = (store.verification as any)?.toObject?.() ?? store.verification ?? {};
    const next: Record<string, unknown> = { ...current };
    const replacedDocuments: VerificationDocument[] = [];
    // PK formats are validated (and normalized) against the country the store will have after this save.
    const effectiveCountry = String(body.country ?? store.country ?? 'PK').trim().toUpperCase();
    const isPk = effectiveCountry === 'PK';
    const blank = (x: unknown) => x === null || (typeof x === 'string' && x.trim() === '');
    if (body.legalBusinessName !== undefined) next.legalBusinessName = body.legalBusinessName;
    if (body.registrationNumber !== undefined) next.registrationNumber = body.registrationNumber;
    if (body.taxId !== undefined) {
      if (blank(body.taxId)) next.taxId = null;
      else if (isPk) {
        const ntn = normalizeNtn(body.taxId);
        if (!ntn) throw new BadRequestException(NTN_FORMAT_MESSAGE);
        next.taxId = ntn;
      } else next.taxId = String(body.taxId).trim().slice(0, 50);
    }
    if (body.cnicNumber !== undefined) {
      if (blank(body.cnicNumber)) next.cnicNumber = null;
      else if (isPk) {
        const cnic = normalizeCnic(body.cnicNumber);
        if (!cnic) throw new BadRequestException(CNIC_FORMAT_MESSAGE);
        next.cnicNumber = cnic;
      } else next.cnicNumber = String(body.cnicNumber).trim().slice(0, 50);
    }
    if (body.strn !== undefined) next.strn = blank(body.strn) ? null : String(body.strn).trim().slice(0, 30);
    if (body.businessProfile !== undefined) {
      next.businessProfile = { ...(current.businessProfile ?? {}), ...this.parseBusinessProfile(body.businessProfile) };
    }
    if (body.businessAddress !== undefined) next.businessAddress = body.businessAddress;
    if (body.idDocumentType !== undefined) next.idDocumentType = body.idDocumentType;
    if (body.authorizedContact !== undefined) {
      // Only the four known keys are kept — any extra property a client sends is dropped.
      const ac: Record<string, unknown> = body.authorizedContact ?? {};
      const picked: Record<string, string> = {};
      for (const key of ['name', 'designation', 'email', 'phone']) {
        const value = ac[key];
        if (typeof value === 'string') picked[key] = value.trim();
      }
      next.authorizedContact = { ...(current.authorizedContact ?? {}), ...picked };
    }
    if (body.director !== undefined) {
      // Company / partnership: the person behind the business. A Pakistani ID number must be a valid CNIC (stored normalised).
      const dir: Record<string, unknown> = body.director ?? {};
      const pickedDir: Record<string, string | null> = {};
      if (typeof dir.name === 'string') pickedDir.name = dir.name.trim().slice(0, VERIFICATION_LIMITS.directorName) || null;
      if (typeof dir.idNumber === 'string') {
        const raw = dir.idNumber.trim();
        if (!raw) pickedDir.idNumber = null;
        else if (isPk) { const cnic = normalizeCnic(raw); if (!cnic) throw new BadRequestException(`Director ID: ${CNIC_FORMAT_MESSAGE}`); pickedDir.idNumber = cnic; }
        else pickedDir.idNumber = raw.slice(0, VERIFICATION_LIMITS.directorId);
      }
      next.director = { ...(current.director ?? {}), ...pickedDir };
    }
    if (body.documents !== undefined) {
      // Replace-by-type — re-uploading a document type overwrites the
      // previous one instead of accumulating duplicates. Nothing is ever
      // deleted just because a country/business-type change made a
      // previously-uploaded document no longer required (see section 12/13
      // of the spec this implements) — it simply stops appearing as
      // "required" in evaluateVerification's checklist.
      const byType = new Map<string, VerificationDocument>(
        (current.documents ?? []).map((d: VerificationDocument) => [d.type, d]),
      );
      for (const d of body.documents) {
        const old = byType.get(d.type);
        if (old && old.publicId !== d.publicId) replacedDocuments.push(old); // the replaced private file is removed after the new one is saved
        byType.set(d.type, { type: d.type, publicId: d.publicId, resourceType: d.resourceType ?? 'raw', fileName: d.fileName, uploadedAt: new Date() });
      }
      next.documents = [...byType.values()];
    }

    const update: Record<string, unknown> = { verification: next };
    // Country/businessType changes recompute the applicable level
    // server-side — never accepted as a client-supplied value.
    if (body.country !== undefined) {
      update.country = await this.validateCountryChange(storeId, store, body.country);
    }
    if (body.businessType !== undefined) {
      update.businessType = body.businessType;
      update.verificationLevel = determineVerificationLevel(body.businessType);
    }

    await this.databaseService.repositories.storeModel.findByIdAndUpdate(storeId, { $set: update });
    // seller verification documents only: delete the private file a re-upload replaced (best effort — a storage failure never fails the save)
    for (const old of replacedDocuments) await this.uploadService.deletePrivateFile(old.publicId, old.resourceType).catch(() => undefined);
    await this.sellerTrust?.recomputeStore(storeId);
    return { success: true, message: 'Verification details saved' };
  }

  /** Called once at the end of the onboarding Documents step (first-time
   *  submission) or from the standalone verification page (resubmission
   *  after rejection) — independently recomputes the requirement set from
   *  the store's CURRENTLY PERSISTED country/businessType/level (never a
   *  client-cached list) and rejects with a structured error naming exactly
   *  what's missing if anything is absent. This is the real security
   *  boundary — the frontend's own checklist is UX only. */
  async submitVerification(sellerId: string, storeId: string, consent?: { accepted: boolean; ip?: string; userAgent?: string }) {
    const store = await this.findOwnedStoreOrThrow(sellerId, storeId, { withVerification: true });
    const verificationStatus: VerificationStatus = store.verificationStatus ?? 'not_started';
    if (!EDITABLE_VERIFICATION_STATUSES.includes(verificationStatus)) {
      throw new BadRequestException('This store has already been submitted for review');
    }

    const evaluation = this.evaluateVerification(store, await this.requirementOptions());
    if (!evaluation.canSubmit) {
      throw new BadRequestException({
        message: 'Please complete every required field and document before submitting',
        missingFields: evaluation.missingFields,
        missingDocuments: evaluation.missingDocuments,
      });
    }

    // The seller must confirm the declaration on every submit / resubmit; the backend refuses without it.
    if (!consent?.accepted) {
      throw new BadRequestException('Please confirm the declaration before submitting.');
    }

    const nextStatus: VerificationStatus = 'pending';
    assertValidVerificationTransition(verificationStatus, nextStatus);

    const wasRejected = verificationStatus === 'rejected' || verificationStatus === 'needs_info';
    const acceptedAt = new Date();
    const historyEntry = {
      action: wasRejected ? 'resubmitted' : 'submitted',
      note: `Declaration accepted (version ${VERIFICATION_DECLARATION_VERSION})`,
      actorId: sellerId,
      actorRole: 'seller',
      at: new Date(),
    };

    await this.databaseService.repositories.storeModel.findByIdAndUpdate(storeId, {
      $set: {
        verificationStatus: nextStatus,
        rejectionReason: null,
        infoRequestMessage: null,
        verificationSubmittedAt: new Date(),
        'verification.submitted': true,
        'verification.consent': {
          acceptedAt, version: VERIFICATION_DECLARATION_VERSION,
          ip: consent.ip ? String(consent.ip).slice(0, 64) : null,
          userAgent: consent.userAgent ? String(consent.userAgent).slice(0, 300) : null,
        },
      },
      $push: { 'verification.history': historyEntry },
    });
    await this.sellerTrust?.recomputeStore(storeId);

    this.notificationsService.notifyAdmins({
      type: NOTIFICATION_TYPES.ADMIN_VERIFICATION_SUBMITTED,
      title: wasRejected ? 'Store verification resubmitted' : 'Store verification submitted',
      body: `"${(store as any).name ?? 'A store'}" ${wasRejected ? 'resubmitted' : 'submitted'} its business verification for review.`,
      data: { storeId, link: '/admin/clients' },
    }).catch(() => {});

    return { success: true, message: wasRejected ? 'Resubmitted for review' : 'Submitted for review' };
  }

  // ── Change request (a VERIFIED seller cannot edit in place — see VerificationChangeRequest) ──

  /** Evaluates the requirement checklist as if `verification` were the live data (used to vet a change before it is applied). */
  async evaluateWithVerification(store: any, verification: Record<string, any>) {
    return this.evaluateVerification(
      { country: store.country, businessType: store.businessType, verificationLevel: store.verificationLevel, verification },
      await this.requirementOptions(),
    );
  }

  /**
   * Would applying a change leave NEW required details empty? Only gaps the change itself creates count: a detail that was already
   * missing before (e.g. a director for a company verified before that was required) never blocks an unrelated change.
   */
  async evaluateChangeGaps(store: any, current: Record<string, any>, merged: Record<string, any>) {
    const [before, after] = await Promise.all([this.evaluateWithVerification(store, current), this.evaluateWithVerification(store, merged)]);
    const missingFields = after.missingFields.filter((f: string) => !before.missingFields.includes(f));
    const missingDocuments = after.missingDocuments.filter((d: string) => !(before.missingDocuments as string[]).includes(d));
    return { ok: missingFields.length === 0 && missingDocuments.length === 0, missingFields, missingDocuments };
  }

  /** Stable shape of a change request for the seller (no links) and for the admin (`withLinks`: expiring links to the new files). */
  shapeVerificationChange(change: any, withLinks = false) {
    if (!change || change.status === 'cancelled') return null;
    return {
      status: change.status,
      fields: change.fields ?? {},
      documents: (change.documents ?? []).map((d: VerificationDocument) => ({
        type: d.type, fileName: d.fileName, uploadedAt: d.uploadedAt, viewUrl: withLinks ? this.signedDocumentUrl(d) : null,
      })),
      sellerNote: change.sellerNote ?? null,
      requestedAt: change.requestedAt ?? null,
      reviewedAt: change.reviewedAt ?? null,
      rejectionReason: change.rejectionReason ?? null,
      consent: change.consent ? { acceptedAt: change.consent.acceptedAt, version: change.consent.version } : null,
    };
  }

  /**
   * A verified seller asks to change their details / files. Nothing live changes: the request waits for an admin.
   * Only values that really differ are kept, formats are checked like a normal save, new files must be this seller's own
   * uploads, the result must still satisfy every requirement, and the seller must accept the declaration again.
   */
  async requestVerificationChange(
    sellerId: string,
    storeId: string,
    body: {
      legalBusinessName?: string | null; registrationNumber?: string | null; taxId?: string | null; strn?: string | null;
      cnicNumber?: string | null; businessAddress?: string | null;
      authorizedContact?: { name?: string; designation?: string; email?: string; phone?: string };
      director?: { name?: string; idNumber?: string };
      documents?: { type: VerificationDocumentType; publicId: string; resourceType?: string; fileName: string }[];
      note?: string | null;
    },
    consent?: { accepted: boolean; ip?: string; userAgent?: string },
  ) {
    const store = await this.findOwnedStoreOrThrow(sellerId, storeId, { withVerification: true });
    if ((store.verificationStatus ?? 'not_started') !== 'verified') {
      throw new BadRequestException('Your details are not verified yet, so you can edit them directly. Change requests are for verified stores.');
    }
    if (!consent?.accepted) throw new BadRequestException('Please confirm the declaration before submitting.');

    const current: any = (store.verification as any)?.toObject?.() ?? store.verification ?? {};
    if (current.change?.status === 'pending') {
      throw new BadRequestException('You already have a change request waiting for review. Cancel it to send a new one.');
    }

    const isPk = String(store.country ?? 'PK').toUpperCase() === 'PK';
    const text = (raw: unknown, max: number): string | null => {
      if (raw === null || raw === undefined) return null;
      const s = String(raw).trim().slice(0, max);
      return s === '' ? null : s;
    };
    const L = VERIFICATION_LIMITS;
    const limits: Record<string, number> = {
      legalBusinessName: L.legalBusinessName, registrationNumber: L.registrationNumber, taxId: L.taxId,
      strn: L.strn, cnicNumber: L.idNumber, businessAddress: L.businessAddress,
    };

    const fields: Record<string, unknown> = {};
    for (const key of CHANGE_SCALAR_FIELDS) {
      if (body[key] === undefined) continue;
      let next = text(body[key], limits[key]);
      if (next && isPk && key === 'taxId') { next = normalizeNtn(next); if (!next) throw new BadRequestException(NTN_FORMAT_MESSAGE); }
      if (next && isPk && key === 'cnicNumber') { next = normalizeCnic(next); if (!next) throw new BadRequestException(CNIC_FORMAT_MESSAGE); }
      if (next !== (current[key] ?? null)) fields[key] = next;
    }
    const contact: Record<string, string> = {};
    for (const key of CHANGE_CONTACT_FIELDS) {
      const raw = body.authorizedContact?.[key];
      if (raw === undefined) continue;
      const next = String(raw ?? '').trim().slice(0, key === 'email' ? L.contactEmail : key === 'phone' ? L.contactPhone : L.contactName);
      if (next !== String(current.authorizedContact?.[key] ?? '')) contact[key] = next;
    }
    if (Object.keys(contact).length) fields.authorizedContact = contact;

    // Company / partnership: the director behind the business (same format rules as a normal save).
    const directorChange: Record<string, string | null> = {};
    for (const key of CHANGE_DIRECTOR_FIELDS) {
      const raw = body.director?.[key];
      if (raw === undefined) continue;
      let next = text(raw, key === 'name' ? L.directorName : L.directorId);
      if (next && isPk && key === 'idNumber') { next = normalizeCnic(next); if (!next) throw new BadRequestException(`Director ID: ${CNIC_FORMAT_MESSAGE}`); }
      if (next !== (current.director?.[key] ?? null)) directorChange[key] = next;
    }
    if (Object.keys(directorChange).length) fields.director = directorChange;

    const byType = new Map<string, VerificationDocument>();
    for (const d of body.documents ?? []) {
      if (!VERIFICATION_DOCUMENT_TYPES.includes(d.type)) throw new BadRequestException(`Invalid document type: ${d.type}`);
      if (!isOwnKycPublicId(d.publicId, sellerId)) throw new BadRequestException('Invalid document: upload the file again.');
      if (d.resourceType !== undefined && !KYC_DOCUMENT_RESOURCE_TYPES.includes(d.resourceType)) throw new BadRequestException('Invalid document type.');
      byType.set(d.type, { type: d.type, publicId: d.publicId, resourceType: d.resourceType ?? 'raw', fileName: String(d.fileName).slice(0, L.fileName), uploadedAt: new Date() });
    }
    const documents = [...byType.values()];

    if (!Object.keys(fields).length && !documents.length) throw new BadRequestException('You have not changed anything.');

    // The details must still be complete after the change (e.g. the seller cannot blank a required field).
    const { merged } = mergeVerificationChange(current, { fields, documents });
    const gaps = await this.evaluateChangeGaps(store, current, merged);
    if (!gaps.ok) {
      throw new BadRequestException({
        message: 'This change would leave required details empty',
        missingFields: gaps.missingFields,
        missingDocuments: gaps.missingDocuments,
      });
    }

    const now = new Date();
    await this.databaseService.repositories.storeModel.findByIdAndUpdate(storeId, {
      $set: {
        'verification.change': {
          status: 'pending', fields, documents,
          sellerNote: text(body.note, 500), requestedAt: now,
          consent: {
            acceptedAt: now, version: VERIFICATION_DECLARATION_VERSION,
            ip: consent.ip ? String(consent.ip).slice(0, 64) : null,
            userAgent: consent.userAgent ? String(consent.userAgent).slice(0, 300) : null,
          },
          reviewedAt: null, reviewedBy: null, rejectionReason: null,
        },
      },
      $push: { 'verification.history': { action: 'change_requested', note: describeChange({ fields, documents }).join(', '), actorId: sellerId, actorRole: 'seller', at: now } },
    });

    this.notificationsService.notifyAdmins({
      type: NOTIFICATION_TYPES.ADMIN_VERIFICATION_CHANGE_REQUESTED,
      title: 'Verified store asked to change its details',
      body: `"${(store as any).name ?? 'A store'}" sent a change request: ${describeChange({ fields, documents }).join(', ')}.`,
      data: { storeId, link: `/admin/seller-trust/${storeId}` },
    }).catch(() => {});

    return { success: true, message: 'Change request sent. Your current details stay in place until Solvexo approves it.' };
  }

  /** The seller withdraws a waiting change request; the files they uploaded for it are deleted. */
  async cancelVerificationChange(sellerId: string, storeId: string) {
    const store = await this.findOwnedStoreOrThrow(sellerId, storeId, { withVerification: true });
    const change: any = (store.verification as any)?.change;
    if (change?.status !== 'pending') throw new BadRequestException('There is no change request waiting for review.');
    const now = new Date();
    await this.databaseService.repositories.storeModel.findByIdAndUpdate(storeId, {
      $set: { 'verification.change.status': 'cancelled', 'verification.change.reviewedAt': now },
      $push: { 'verification.history': { action: 'change_cancelled', note: null, actorId: sellerId, actorRole: 'seller', at: now } },
    });
    for (const d of (change.documents ?? []) as VerificationDocument[]) {
      await this.uploadService.deletePrivateFile(d.publicId, d.resourceType).catch(() => undefined);
    }
    return { success: true, message: 'Change request cancelled' };
  }

  /** Validates the questionnaire part of a verification PATCH; only the keys sent are returned (partial update). */
  private parseBusinessProfile(input: unknown): Record<string, unknown> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('businessProfile must be an object');
    const b = input as Record<string, any>;
    const out: Record<string, unknown> = {};
    const oneOf = (key: string, allowed: readonly string[]) => {
      if (b[key] === undefined) return;
      if (b[key] === null || b[key] === '') { out[key] = null; return; }
      if (!allowed.includes(b[key])) throw new BadRequestException(`businessProfile.${key} must be one of: ${allowed.join(', ')}`);
      out[key] = b[key];
    };
    const bool = (key: string) => {
      if (b[key] === undefined) return;
      if (b[key] !== null && typeof b[key] !== 'boolean') throw new BadRequestException(`businessProfile.${key} must be true or false`);
      out[key] = b[key];
    };
    const list = (key: string, max: number, maxLen: number, allowed?: readonly string[]) => {
      if (b[key] === undefined) return;
      const arr = b[key] === null ? [] : b[key];
      if (!Array.isArray(arr) || arr.some((x) => typeof x !== 'string')) throw new BadRequestException(`businessProfile.${key} must be a list of text values`);
      const clean = [...new Set(arr.map((x: string) => x.trim()).filter(Boolean))];
      if (clean.length > max) throw new BadRequestException(`businessProfile.${key} can have at most ${max} entries`);
      if (clean.some((x) => x.length > maxLen)) throw new BadRequestException(`Each businessProfile.${key} entry must be at most ${maxLen} characters`);
      if (allowed && clean.some((x) => !allowed.includes(x))) throw new BadRequestException(`businessProfile.${key} values must be from: ${allowed.join(', ')}`);
      out[key] = clean;
    };
    oneOf('sourcing', SOURCING_TYPES);
    bool('sellsBrandedGoods');
    list('regulatedCategories', REGULATED_CATEGORIES.length, 50, REGULATED_CATEGORIES);
    oneOf('premises', PREMISES_TYPES);
    oneOf('yearsSelling', YEARS_SELLING);
    list('otherChannels', 5, 200);
    list('couriers', 5, 100);
    oneOf('dispatchTime', DISPATCH_TIMES);
    oneOf('returnPolicy', RETURN_POLICIES);
    oneOf('monthlyOrders', MONTHLY_ORDERS);
    bool('bankAccountInOwnName');
    bool('salesTaxRegistered');
    return out;
  }

  /** Stable response shape for the questionnaire (every key present, null when unanswered). */
  shapeBusinessProfile(p: any) {
    return {
      sourcing: p?.sourcing ?? null,
      sellsBrandedGoods: p?.sellsBrandedGoods ?? null,
      regulatedCategories: p?.regulatedCategories ?? [],
      premises: p?.premises ?? null,
      yearsSelling: p?.yearsSelling ?? null,
      otherChannels: p?.otherChannels ?? [],
      couriers: p?.couriers ?? [],
      dispatchTime: p?.dispatchTime ?? null,
      returnPolicy: p?.returnPolicy ?? null,
      monthlyOrders: p?.monthlyOrders ?? null,
      bankAccountInOwnName: p?.bankAccountInOwnName ?? null,
      salesTaxRegistered: p?.salesTaxRegistered ?? null,
    };
  }

  /** Admin-only variant of evaluateVerification — no seller-ownership check
   *  (the caller is AdminMarketplaceService, already gated to admins by its
   *  own controller). Reused so the admin Leads detail view and the
   *  seller's own verification page render the exact same checklist logic
   *  instead of two independent implementations drifting apart. */
  async getVerificationEvaluationForAdmin(storeId: string) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false }).select('+verification');
    if (!store) throw new NotFoundException('Store not found');
    return this.evaluateVerification(store, await this.requirementOptions());
  }

  /** KYC document upload — thin wrapper so the frontend can upload straight
   *  to Cloudinary private storage via the existing upload pipeline, then
   *  attach the returned publicId to this store's verification record in
   *  the same call (instead of two separate requests the seller could
   *  abandon halfway through). */
  async attachVerificationDocument(sellerId: string, storeId: string, type: string, doc: { publicId: string; resourceType: string; fileName: string }) {
    if (!VERIFICATION_DOCUMENT_TYPES.includes(type as VerificationDocumentType)) {
      throw new BadRequestException(`Invalid document type: ${type}`);
    }
    return this.updateVerification(sellerId, storeId, {
      documents: [{ type: type as VerificationDocumentType, ...doc }],
    });
  }

  /** Platform-plan-gated: only stores on a plan with `customDomainAllowed` may set a custom domain. */
  /** Seller-facing: switch the storefront gate mode and (only when moving
   *  into 'password' mode with a new password typed) set a fresh bcrypt
   *  hash. An empty/omitted `password` while already in 'password' mode
   *  keeps the existing hash — the seller isn't forced to retype it just to
   *  flip other settings. Switching away from 'password' leaves the hash in
   *  place (see the schema field's own doc comment) so re-enabling it later
   *  doesn't need a fresh password either, unless the seller explicitly
   *  types a new one. */
  async updateStorePrivacy(sellerId: string, storeId: string, body: { privacyMode: 'public' | 'password' | 'coming_soon'; password?: string; passwordMessage?: string }) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('Unauthorized');

    const { privacyMode, password, passwordMessage } = body;
    if ((store as any).isDevelopment && privacyMode !== 'password') {
      throw new BadRequestException('A development store always stays password-protected. You can change its password.');
    }
    if (!['public', 'password', 'coming_soon'].includes(privacyMode)) {
      throw new BadRequestException('Invalid privacy mode');
    }
    if (privacyMode === 'password') {
      if (password && password.trim()) {
        if (password.trim().length < 4) throw new BadRequestException('Password must be at least 4 characters');
        store.storePasswordHash = await bcrypt.hash(password.trim(), 10);
      } else {
        const existing = await this.databaseService.repositories.storeModel
          .findOne({ _id: storeId }).select('+storePasswordHash').lean();
        if (!existing?.storePasswordHash) throw new BadRequestException('Set a password to enable password protection');
      }
    }

    // ONE narrow write (never `store.save()`): a full document save re-validates EVERY embedded subdocument, so a single
    // legacy row anywhere in the store (e.g. a POS register written before `defaultFloatCashMinor` existed, or any other
    // field a later release added) makes this 500 for reasons that have nothing to do with the visibility change.
    await this.databaseService.repositories.storeModel.updateOne(
      { _id: storeId, sellerId },
      { $set: { privacyMode, ...(typeof passwordMessage === 'string' ? { passwordMessage: passwordMessage.trim().slice(0, 500) || null } : {}) } },
    );
    this.storefrontAccess.invalidate(storeId);

    this.activityLogService.log({
      storeId, category: 'settings', action: 'store_privacy_updated',
      description: `Storefront visibility set to "${privacyMode}"`,
      actorId: sellerId, actorRole: 'seller',
    });

    return { success: true, message: 'Storefront visibility updated', data: { privacyMode: store.privacyMode } };
  }

  /** Seller dashboard sidebar colour theme. `preset: 'carbon'` (the default) clears the field so the store is
   *  stored exactly like one that never picked a theme. `custom` needs both colours as #rrggbb. */
  async updateSidebarTheme(sellerId: string, storeId: string, body: { preset?: unknown; bg?: unknown; accent?: unknown }) {
    const preset = typeof body?.preset === 'string' ? body.preset : '';
    if (!(SIDEBAR_THEME_PRESETS as readonly string[]).includes(preset)) {
      throw new BadRequestException('Unknown sidebar theme');
    }
    let value: StoredSidebarTheme | null = null;
    if (preset === 'custom') {
      if (typeof body.bg !== 'string' || !HEX_COLOR.test(body.bg) || typeof body.accent !== 'string' || !HEX_COLOR.test(body.accent)) {
        throw new BadRequestException('A custom theme needs a background and an accent colour (#rrggbb)');
      }
      value = { preset: 'custom', bg: body.bg.toLowerCase(), accent: body.accent.toLowerCase() };
    } else if (preset !== 'carbon') {
      value = { preset: preset as StoredSidebarTheme['preset'] };
    }

    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false }).select('sellerId').lean();
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('Unauthorized');

    // One narrow write, never `store.save()` (see updateStorePrivacy).
    await this.databaseService.repositories.storeModel.updateOne({ _id: storeId, sellerId }, { $set: { sidebarTheme: value } });
    return { success: true, message: 'Sidebar theme updated', data: { sidebarTheme: value } };
  }

  /** Public — a storefront visitor submitting the password gate. Deliberately
   *  minimal (no lockout/attempt-counter): the storefront password gate is a
   *  visibility convenience, not an account-security boundary (see the
   *  schema field's own doc comment on why the underlying product APIs
   *  aren't separately locked down), so the same lighter posture applies
   *  here — `@Throttle` on the route is the real anti-bruteforce measure. */
  async verifyStorePassword(storeId: string, password: string) {
    const store = await this.databaseService.repositories.storeModel
      .findOne({ _id: storeId, isDelete: false }).select('+storePasswordHash').lean();
    if (!store) throw new NotFoundException('Store not found');
    if (store.privacyMode !== 'password' || !store.storePasswordHash) {
      return { success: true, data: { valid: true, token: null } };
    }
    const valid = typeof password === 'string' && password.length > 0 && password.length <= 200
      && await bcrypt.compare(password, store.storePasswordHash);
    // On success: short-lived signed token the storefront sends as `x-storefront-token` (see StorefrontAccessService).
    return { success: true, data: { valid, token: valid ? this.storefrontAccess.signToken(storeId) : null } };
  }

  /** Public — the real submit action behind the storefront's "Do Not Sell My
   *  Personal Information" dialog (real Shopify "data sale opt-out request"
   *  equivalent). Stored on the store itself (see `Store.privacyRequests`'s
   *  own doc comment for why an embedded array, not a new collection). */
  async submitPrivacyRequest(storeId: string, email: string) {
    const trimmed = (email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      throw new BadRequestException('A valid email is required');
    }
    // Narrow `$push` (same reason as updateStorePrivacy: a full `save()` fails on unrelated legacy subdocuments).
    await this.databaseService.repositories.storeModel.updateOne(
      { _id: storeId, isDelete: false },
      { $push: { privacyRequests: { email: trimmed, status: 'pending', createdAt: new Date() } as any } },
    );
    return { success: true, message: 'Your request has been submitted.' };
  }

  /** Seller-facing: mark a submitted "Do Not Sell" request as resolved. */
  async completePrivacyRequest(sellerId: string, storeId: string, requestId: string) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('Unauthorized');
    const request = (store.privacyRequests as any[]).find(r => r._id?.toString() === requestId);
    if (!request) throw new NotFoundException('Request not found');
    // Narrow positional `$set` (same reason as updateStorePrivacy: a full `save()` fails on unrelated legacy subdocuments).
    await this.databaseService.repositories.storeModel.updateOne(
      { _id: storeId, sellerId, 'privacyRequests._id': (request as any)._id },
      { $set: { 'privacyRequests.$.status': 'completed' } },
    );
    return { success: true, message: 'Marked complete', data: store.privacyRequests };
  }

  /** Seller-facing: set/clear this store's custom `robots.txt` body. An
   *  empty/whitespace-only value clears the override (falls back to the
   *  generated default — see `getPublicStoreRobotsTxt`). */
  async updateStoreRobotsTxt(sellerId: string, storeId: string, robotsTxtOverride: string | null) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('Unauthorized');

    // An empty value resets to the generated default; anything else must be a valid robots.txt (a typo is served to search engines as written).
    const checked = robotsTxtOverride === null || robotsTxtOverride === undefined || (typeof robotsTxtOverride === 'string' && !robotsTxtOverride.trim()) ? null : checkRobotsTxt(robotsTxtOverride);
    const trimmed = checked?.text ?? null;

    // Narrow `$set` (same reason as updateStorePrivacy: a full `save()` fails on unrelated legacy subdocuments).
    await this.databaseService.repositories.storeModel.updateOne(
      { _id: storeId, sellerId },
      { $set: { 'seo.robotsTxtOverride': trimmed } },
    );

    this.activityLogService.log({
      storeId, category: 'seo', action: 'store_robots_txt_updated',
      description: trimmed ? 'Custom robots.txt saved' : 'robots.txt reset to the generated default',
      actorId: sellerId, actorRole: 'seller',
    });

    return { success: true, message: 'robots.txt updated', data: { robotsTxtOverride: trimmed, warnings: checked?.warnings ?? [] } };
  }

  /** Public — the resolved `robots.txt` body for one store's storefront.
   *  Real, seller-editable per-store output (see `updateStoreRobotsTxt`), but
   *  see this method's own doc comment on the one disclosed gap: getting a
   *  crawler request for `<slug>.solvexo.store/robots.txt` (or a connected
   *  custom domain's) actually ROUTED to this endpoint depends on the
   *  platform's edge/reverse-proxy rewriting that bare path to here — the
   *  same category of real infra step already disclosed for Custom Domain
   *  TLS termination (see `verifyCustomDomain`'s doc comment) — this method
   *  itself is the complete, correct application-layer half of that. No
   *  per-store `sitemap.xml` exists yet either (the platform's sitemap
   *  system is still apex-domain-only — a separate, larger gap), so the
   *  generated default deliberately omits a `Sitemap:` directive rather than
   *  pointing at a URL that would 404. */
  async getPublicStoreRobotsTxt(storeId: string) {
    const store = await this.databaseService.repositories.storeModel
      .findOne({ _id: storeId, isDelete: false }).select('seo').lean();
    if (!store) throw new NotFoundException('Store not found');

    const override = (store as any).seo?.robotsTxtOverride?.trim();
    if (override) return override;

    // Sensible default: fully crawlable except the buyer's own account/cart/
    // checkout surfaces, which have no SEO value and shouldn't be indexed.
    return ['User-agent: *', 'Allow: /', 'Disallow: /account', 'Disallow: /cart', 'Disallow: /checkout'].join('\n') + '\n';
  }

  /**
   * Solvexo POS is a single, already-built Google Play listing (Android) —
   * a *paid* listing, so Google Play collects payment directly from the
   * merchant when they install it. There is nothing for our backend to
   * sell, gate, or track here: this just hands back each platform's real
   * store-listing URL so the dashboard can render it as a QR code/link.
   * Each is independently configured via its own env var so either can
   * change (or a real one appear for the first time) without a frontend
   * deploy — `ios: null` today because no real App Store listing exists
   * yet; set POS_APP_IOS_URL once one does and this starts returning it
   * with zero other code changes, same as Android already works.
   */
  getPosAppInfo() {
    return {
      success: true,
      data: {
        android: this.configService.get<string>('POS_APP_ANDROID_URL') ?? null,
        ios: this.configService.get<string>('POS_APP_IOS_URL') ?? null,
      },
    };
  }

  async updatePinnedProducts(sellerId: string, storeId: string, productIds: string[]) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('Unauthorized');

    const limit = await this.adminConfigService.getPlacementLimit('storeFeaturedProducts');
    // Narrow `$set` (same reason as updateStorePrivacy: a full `save()` fails on unrelated legacy subdocuments).
    await this.databaseService.repositories.storeModel.updateOne(
      { _id: storeId, sellerId },
      { $set: { pinnedProductIds: productIds.slice(0, limit) } },
    );

    this.activityLogService.log({
      storeId, category: 'marketing', action: 'pinned_products_updated',
      description: `Pinned products updated (${store.pinnedProductIds.length} product(s))`,
      actorId: sellerId, actorRole: 'seller',
    });

    return { success: true, message: 'Pinned products updated', data: { pinnedProductIds: store.pinnedProductIds } };
  }

  private async assertAnnouncementOwner(sellerId: string, storeId: string) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false }).select('sellerId').lean();
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('Unauthorized');
  }

  /** Saves straight to the live bar (older callers). It also drops any unpublished draft so a stale draft can never overwrite it later. */
  async updateAnnouncementBar(sellerId: string, storeId: string, body: any) {
    await this.assertAnnouncementOwner(sellerId, storeId);
    const bar = this.buildAnnouncementBar(body);
    // Narrow `$set` (same reason as updateStorePrivacy: a full `save()` fails on unrelated legacy subdocuments).
    await this.databaseService.repositories.storeModel.updateOne(
      { _id: storeId, sellerId },
      { $set: { announcementBar: bar, announcementBarDraft: null } },
    );

    this.activityLogService.log({
      storeId, category: 'marketing', action: 'announcement_bar_updated',
      description: bar.isActive ? 'Store announcement bar activated' : 'Store announcement bar updated',
      actorId: sellerId, actorRole: 'seller',
    });

    return { success: true, message: 'Announcement bar updated', data: bar };
  }

  /** The unpublished announcement bar, or null when there is none (the live bar is then the current one). */
  async getAnnouncementDraft(sellerId: string, storeId: string) {
    await this.assertAnnouncementOwner(sellerId, storeId);
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId }).select('announcementBarDraft').lean() as { announcementBarDraft?: unknown } | null;
    return { success: true, data: store?.announcementBarDraft ?? null };
  }

  /** Validates like the live save but stores the result as a draft: nothing changes on the storefront until it is published. */
  async saveAnnouncementDraft(sellerId: string, storeId: string, body: any) {
    await this.assertAnnouncementOwner(sellerId, storeId);
    const bar = this.buildAnnouncementBar(body);
    await this.databaseService.repositories.storeModel.updateOne(
      { _id: storeId, sellerId },
      { $set: { announcementBarDraft: bar } },
    );
    return { success: true, message: 'Announcement draft saved', data: bar };
  }

  /** Makes the draft the live bar. Does nothing (and says so) when there is no draft. */
  async publishAnnouncementDraft(sellerId: string, storeId: string) {
    await this.assertAnnouncementOwner(sellerId, storeId);
    const { storeModel } = this.databaseService.repositories;
    // Atomic: take the draft out and make it live in one write, so two clicks cannot publish twice or lose it.
    const res = await storeModel.updateOne(
      { _id: storeId, sellerId, announcementBarDraft: { $ne: null } },
      [{ $set: { announcementBar: '$announcementBarDraft', announcementBarDraft: null } }],
      { updatePipeline: true },
    );
    if (!res.modifiedCount) return { success: true, message: 'No announcement draft to publish', data: null };
    const store = await storeModel.findOne({ _id: storeId }).select('announcementBar').lean() as { announcementBar?: { isActive?: boolean } } | null;
    this.activityLogService.log({
      storeId, category: 'marketing', action: 'announcement_bar_updated',
      description: store?.announcementBar?.isActive ? 'Store announcement bar published (active)' : 'Store announcement bar published',
      actorId: sellerId, actorRole: 'seller',
    });
    return { success: true, message: 'Announcement bar published', data: store?.announcementBar ?? null };
  }

  async discardAnnouncementDraft(sellerId: string, storeId: string) {
    await this.assertAnnouncementOwner(sellerId, storeId);
    await this.databaseService.repositories.storeModel.updateOne({ _id: storeId, sellerId }, { $set: { announcementBarDraft: null } });
    return { success: true, message: 'Announcement draft discarded', data: null };
  }

  /** Checks and normalises an announcement-bar body (shared by the live save and the draft save). */
  private buildAnnouncementBar(body: any) {
    // Body is untyped, so check it here: it is rendered on every storefront page, and the CTA becomes an <a href>.
    const text = (v: unknown, max: number, field: string) => {
      if (v === undefined || v === null || v === '') return null;
      if (typeof v !== 'string' || v.length > max) throw new BadRequestException(`${field} must be text up to ${max} characters`);
      return v;
    };
    const message = text(body.message, 200, 'message');
    const ctaLabel = text(body.ctaLabel, 40, 'ctaLabel');
    const ctaLink = text(body.ctaLink, 500, 'ctaLink');
    if (ctaLink && !/^(https?:\/\/\S+|\/(?!\/)\S*)$/i.test(ctaLink)) {
      throw new BadRequestException('ctaLink must start with https://, http:// or /');
    }
    const type = body.type ?? 'info';
    if (!['info', 'sale', 'coupon', 'warning', 'shipping', 'holiday'].includes(type)) throw new BadRequestException('Invalid announcement type');
    for (const k of ['startAt', 'endAt'] as const) {
      if (body[k] && Number.isNaN(new Date(body[k]).getTime())) throw new BadRequestException(`${k} is not a valid date`);
    }

    const ICONS = ['info', 'sale', 'coupon', 'warning', 'shipping', 'holiday'];
    const HEX = /^#[0-9a-fA-F]{6}$/;
    const msgLook = (m: any) => ({ icon: ICONS.includes(m?.icon) ? m.icon : null, bg: typeof m?.bg === 'string' && HEX.test(m.bg) ? m.bg : null, fg: typeof m?.fg === 'string' && HEX.test(m.fg) ? m.fg : null });
    const LINK_RE = /^(https?:\/\/\S+|\/(?!\/)\S*)$/i;
    const rawMore = body.moreMessages === undefined || body.moreMessages === null ? [] : body.moreMessages;
    if (!Array.isArray(rawMore) || rawMore.length > 9) throw new BadRequestException('moreMessages can hold up to 9 extra messages');
    const moreMessages = rawMore
      .map((m: any) => ({ message: text(m?.message, 200, 'moreMessages[].message'), ctaLabel: text(m?.ctaLabel, 40, 'moreMessages[].ctaLabel'), ctaLink: text(m?.ctaLink, 500, 'moreMessages[].ctaLink'), hidden: m?.hidden === true, ...msgLook(m), couponCode: text(m?.couponCode, 40, 'moreMessages[].couponCode') }))
      .filter((m: any) => m.message) as { message: string; ctaLabel: string | null; ctaLink: string | null; hidden: boolean; couponCode: string | null }[];
    const pick = <T extends string>(v: unknown, allowed: readonly T[], fallback: T, field: string): T => {
      if (v === undefined || v === null || v === '') return fallback;
      if (!allowed.includes(v as T)) throw new BadRequestException(`${field} must be one of ${allowed.join(', ')}`);
      return v as T;
    };
    if (body.countdownEndAt && Number.isNaN(new Date(body.countdownEndAt).getTime())) throw new BadRequestException('countdownEndAt is not a valid date');
    const design = {
      couponCode: text(body.couponCode, 40, 'couponCode'),
      messageIcon: msgLook({ icon: body.messageIcon }).icon,
      messageBg: msgLook({ bg: body.messageBg }).bg,
      messageFg: msgLook({ fg: body.messageFg }).fg,
      animation: pick(body.animation, ['slide', 'fade', 'marquee'] as const, 'slide', 'animation'),
      marqueeSpeed: pick(body.marqueeSpeed, ['slow', 'normal', 'fast'] as const, 'normal', 'marqueeSpeed'),
      marqueeSeconds: (() => { const n = body.marqueeSeconds; if (n === undefined || n === null || n === '') return null; if (typeof n !== 'number' || !Number.isFinite(n) || n < 1 || n > 3600) throw new BadRequestException('marqueeSeconds must be a number from 1 to 3600'); return n; })(),
      fontSizePx: (() => { const n = body.fontSizePx; if (n === undefined || n === null || n === '') return null; if (typeof n !== 'number' || !Number.isFinite(n) || n < 1 || n > 400) throw new BadRequestException('fontSizePx must be a number from 1 to 400'); return n; })(),
      fontSize: pick(body.fontSize, ['sm', 'md', 'lg'] as const, 'sm', 'fontSize'),
      uppercase: body.uppercase === true,
      bold: body.bold === true,
      showIcon: body.showIcon !== false,
      device: pick(body.device, ['all', 'mobile', 'desktop'] as const, 'all', 'device'),
      dismissFor: pick(body.dismissFor, ['forever', 'day', 'session'] as const, 'forever', 'dismissFor'),
      countdownEndAt: body.countdownEndAt ? new Date(body.countdownEndAt) : null,
      preset: text(body.preset, 40, 'preset'),
      linkStyle: pick(body.linkStyle, ['underline', 'button'] as const, 'underline', 'linkStyle'),
      barHeight: pick(body.barHeight, ['sm', 'md', 'lg'] as const, 'md', 'barHeight'),
      showOn: pick(body.showOn, ['all', 'home'] as const, 'all', 'showOn'),
      borderColor: typeof body.borderColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.borderColor) ? body.borderColor : null,
    };
    for (const m of moreMessages) {
      if (m.ctaLink && !LINK_RE.test(m.ctaLink)) throw new BadRequestException('moreMessages[].ctaLink must start with https://, http:// or /');
    }
    const rotateSeconds = body.rotateSeconds === undefined || body.rotateSeconds === null ? 5 : Number(body.rotateSeconds);
    if (!Number.isInteger(rotateSeconds) || rotateSeconds < 1 || rotateSeconds > 600) throw new BadRequestException('rotateSeconds must be a whole number from 1 to 600');
    const colour = (v: unknown, field: string) => {
      if (v === undefined || v === null || v === '') return null;
      if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v)) throw new BadRequestException(`${field} must be a hex colour like #1a1a1a`);
      return v;
    };
    const placement = body.placement ?? 'below';
    if (placement !== 'above' && placement !== 'below') throw new BadRequestException('placement must be above or below');
    const align = body.align ?? 'left';
    if (align !== 'left' && align !== 'center') throw new BadRequestException('align must be left or center');

    const bar = {
      message,
      type,
      ctaLabel,
      ctaLink,
      messageHidden: body.messageHidden === true,
      isActive: !!body.isActive,
      startAt: body.startAt ? new Date(body.startAt) : null,
      endAt: body.endAt ? new Date(body.endAt) : null,
      moreMessages,
      rotateSeconds,
      closable: body.closable !== false,
      bgColor: colour(body.bgColor, 'bgColor'),
      textColor: colour(body.textColor, 'textColor'),
      bgColor2: colour(body.bgColor2, 'bgColor2'),
      placement,
      align,
      ...design,
    };
    return bar;
  }

  // seller ke saare stores
  async getMyStores(sellerId: string) {
    const {
      storeModel, sellerModel, productModel, orderModel,
      sellerPlatformSubscriptionModel, platformPlanModel,
    } = this.databaseService.repositories;

    const stores = await storeModel.find({ sellerId, isDelete: false }).lean();

    const seller = await sellerModel.findById(sellerId).select('name email').lean();

    // Products use string storeIds (created via `store._id.toString()`), and
    // sellerOrders.storeId is a string too — match with string ids.
    const storeIds = stores.map((s: any) => s._id.toString());

    // Per-store product counts — one grouped aggregation instead of N counts.
    const productCounts = storeIds.length
      ? await productModel.aggregate([
          { $match: { storeId: { $in: storeIds }, isDelete: false } },
          { $group: { _id: '$storeId', count: { $sum: 1 } } },
        ])
      : [];
    const productCountByStore = new Map<string, number>(
      productCounts.map((r: any) => [r._id, r.count]),
    );

    // Per-store all-time sales — same revenue formula the seller analytics
    // uses (non-cancelled sellerOrders, item totals minus item refunds).
    const salesRows = storeIds.length
      ? await orderModel.aggregate([
          { $match: { isDelete: false } },
          { $unwind: '$sellerOrders' },
          {
            $match: {
              'sellerOrders.storeId': { $in: storeIds },
              'sellerOrders.status': { $ne: 'cancelled' },
            },
          },
          {
            $project: {
              storeId: '$sellerOrders.storeId',
              gross: { $sum: '$sellerOrders.items.totalPrice' },
              refunds: { $sum: '$sellerOrders.items.refundedAmount' },
            },
          },
          {
            $group: {
              _id: '$storeId',
              gross: { $sum: '$gross' },
              refunds: { $sum: '$refunds' },
            },
          },
        ])
      : [];
    const round = (n: number) => Math.round(n * 100) / 100;
    const salesByStore = new Map<string, number>(
      salesRows.map((r: any) => [r._id, round((r.gross ?? 0) - (r.refunds ?? 0))]),
    );

    // The `plan`/`aiCredits` on the raw Store document below are a separate,
    // legacy field that's never actually kept in sync with the real
    // per-store subscription (SellerPlatformSubscriptionsService.getStorePlan
    // is the source of truth Billing Center reads) — so this screen and
    // Store Settings (which also reads store.plan directly) could show
    // "Starter" for a store Billing Center correctly shows as "Professional
    // (Locked)". Overriding with the real subscription's plan name here,
    // the same way getStorePlan resolves it, is what makes all three screens
    // finally agree.
    const subs = storeIds.length
      ? await sellerPlatformSubscriptionModel
          .find({ storeId: { $in: storeIds }, isDelete: false })
          .select('storeId platformPlanId status')
          .lean()
      : [];
    const planIds = [...new Set(subs.map((s: any) => s.platformPlanId).filter(Boolean))];
    const plans = planIds.length
      ? await platformPlanModel.find({ _id: { $in: planIds } }).select('name').lean()
      : [];
    const planNameById = new Map<string, string>(plans.map((p: any) => [p._id.toString(), p.name]));
    const subByStore = new Map<string, { planName: string | null; status: string }>(
      subs.map((s: any) => [
        s.storeId,
        { planName: planNameById.get(String(s.platformPlanId)) ?? null, status: s.status },
      ]),
    );

    const data = stores.map((store: any) => {
      const id = store._id.toString();
      const realSub = subByStore.get(id);
      return {
        ...store,
        sellerName: seller?.name ?? null,
        sellerEmail: seller?.email ?? null,
        productCount: productCountByStore.get(id) ?? 0,
        totalSalesUSD: salesByStore.get(id) ?? 0,
        // Real subscription plan name when one exists, falling back to the
        // legacy store.plan field only for a store with no subscription row
        // at all yet (shouldn't normally happen — ensureDefaultSubscription
        // runs at store creation — but never crash this list over it).
        plan: realSub?.planName ?? store.plan,
        planStatus: realSub?.status ?? null,
      };
    });

    // Header strip on the "Your Stores" screen — totals across every store.
    const summary = {
      storeCount: data.length,
      totalProducts: data.reduce((sum, s: any) => sum + s.productCount, 0),
      totalRevenueUSD: round(data.reduce((sum, s: any) => sum + s.totalSalesUSD, 0)),
    };

    return {
      success: true,
      count: data.length,
      summary,
      data,
    };
  }

  // `requestingUserId` is only ever non-null via `OptionalJwtAuthGuard` — this
  // endpoint itself has no mandatory auth (POS pin-login and other
  // shared-device flows fetch a store before any seller session exists), so
  // the seller-only contact/stat fields below must stay opt-in and
  // ownership-checked rather than always included, or they'd leak a seller's
  // email/phone to anyone who knows a storeId.
  async getStoreById(storeId: string, requestingUserId?: string | null, privileged = false) {
    if (!storeId) throw new BadRequestException('storeId is required');

    const store = await this.databaseService.repositories.storeModel.findOne({
      _id: storeId,
      isDelete: false,
    });

    if (!store) throw new NotFoundException('Store not found');

    if (!requestingUserId || store.sellerId !== requestingUserId) {
      if (privileged) return { success: true, data: store };
      // Anonymous / other users get an ALLOW-LISTED public projection, never the document minus a few keys (a deny-list leaked
      // ~80 fields: tax id, AI credits, POS registers/shifts, Stripe Connect state, custom domains, verification...).
      const raw: any = typeof (store as any).toObject === 'function' ? (store as any).toObject() : { ...(store as any) };
      return { success: true, data: pickPublicStoreFields(raw) };
    }

    const { sellerModel, productModel, orderModel, sellerPlatformSubscriptionModel, platformPlanModel } = this.databaseService.repositories;

    const [seller, productCount, sub, realAiCredits, orderAgg] = await Promise.all([
      sellerModel.findById(store.sellerId).select('name email phone').lean(),
      productModel.countDocuments({ storeId, isDelete: false }),
      // Real subscription plan, same fix/reasoning as getMyStores() above —
      // store.plan (spread in below via store.toObject()) is a legacy field
      // this Settings page used to show as-is, disagreeing with Billing
      // Center's real answer for the exact same store.
      sellerPlatformSubscriptionModel.findOne({ storeId, isDelete: false }).select('platformPlanId status').lean(),
      // Real AI credits wallet balance, same fix/reasoning as `plan` above —
      // store.aiCredits (spread in below via store.toObject()) is a legacy
      // field never kept in sync with AiCreditsWalletModel, the real ledger
      // AiCreditsService.deduct()/grant() actually deduct/credit against.
      this.aiCreditsService.getBalance(storeId),
      orderModel.aggregate([
        { $match: { isDelete: false } },
        { $unwind: '$sellerOrders' },
        { $match: { 'sellerOrders.storeId': storeId, 'sellerOrders.status': { $ne: 'cancelled' } } },
        // Two-stage project-then-group — same convention as `getMyStores`'
        // `salesRows` aggregation: `$sum` on an array field (`items.totalPrice`)
        // only flattens/sums correctly as a `$project` expression, not as a
        // `$group` accumulator, so gross/refunds must be computed per-document
        // first and then accumulated across documents in a second stage.
        {
          $project: {
            gross: { $sum: '$sellerOrders.items.totalPrice' },
            refunds: { $sum: '$sellerOrders.items.refundedAmount' },
          },
        },
        {
          $group: {
            _id: null,
            orderCount: { $sum: 1 },
            gross: { $sum: '$gross' },
            refunds: { $sum: '$refunds' },
          },
        },
      ]),
    ]);

    const agg = orderAgg[0] as { orderCount?: number; gross?: number; refunds?: number } | undefined;
    const round = (n: number) => Math.round(n * 100) / 100;
    const realPlan = sub?.platformPlanId
      ? await platformPlanModel.findById(sub.platformPlanId).select('name').lean()
      : null;

    return {
      success: true,
      data: {
        ...store.toObject(),
        sellerName: seller?.name ?? null,
        sellerEmail: seller?.email ?? null,
        sellerPhone: seller?.phone ?? null,
        productCount,
        orderCount: agg?.orderCount ?? 0,
        totalSalesUSD: round((agg?.gross ?? 0) - (agg?.refunds ?? 0)),
        // Real subscription plan overriding the legacy store.plan spread
        // above — see the comment on the sellerPlatformSubscriptionModel
        // lookup above for why.
        plan: realPlan?.name ?? store.plan,
        planStatus: sub?.status ?? null,
        // Real AI credits balance overriding the legacy store.aiCredits
        // spread above — see the comment on the getBalance call above.
        aiCredits: realAiCredits,
      },
    };
  }

  // ✅ ab storeId se update hota hai (multiple stores ke liye zaroori)
  // `status` is deliberately never read from `body` here — it's a lifecycle
  // field (active/inactive/suspended) that only admin actions or future
  // recovery flows should be able to change. Accepting it from the request
  // body would let a seller un-suspend their own store (see
  // usersService.deleteSellerAccount, which suspends stores on delete).
  async updateStore(sellerId: string, storeId: string, body: any, actor?: { id: string; role: string }) {
    const { name, logo, faviconUrl, description, tagline, contactEmail, contactPhone, mailingAddress, sellerType, productTypes, codEnabled, paymentCaptureMethod, dashboardMetrics, reviewModerationEnabled, lowStockThreshold, taxRate, taxRegions, taxShipping, taxPricesIncludeTax, digitalEuVat, taxOverrides, taxId, taxRegistered, showDutiesNotice, tipping, enabledCurrencies, cookieBannerEnabled, cookieBannerMessage, showDoNotSellLink, cookieBannerRegionMode, cookieBannerPosition, cookieBannerColorMode, floatingContact, customerAccounts, timezone, currencyDisplay, defaultLanguage } = body;

    if (!storeId) throw new BadRequestException('storeId is required');

    const store = await this.databaseService.repositories.storeModel.findOne({
      _id: storeId,
      isDelete: false,
    });

    if (!store) throw new NotFoundException('Store not found');

    if (store.sellerId !== sellerId)
      throw new UnauthorizedException('You are not authorized to edit this store');

    if (sellerType && !Object.values(SellerType).includes(sellerType)) {
      throw new BadRequestException('Invalid sellerType');
    }

    // productTypes must be a real array of known types; duplicates are collapsed (a non-array used to slip through and 500 in resolveTools).
    if (productTypes !== undefined && productTypes !== null && !Array.isArray(productTypes)) {
      throw new BadRequestException('productTypes must be an array');
    }
    if (productTypes && Array.isArray(productTypes)) {
      const validTypes = Object.values(ProductType);
      for (const pt of productTypes) {
        if (!validTypes.includes(pt)) {
          throw new BadRequestException(`Invalid productType: ${pt}`);
        }
      }
    }

    const updateData: any = {};

    // Store.slug is the seller's live subdomain/custom-domain identity
    // (hello.solvexo.store) — unlike a Product's slug, breaking it takes
    // down the seller's entire storefront, not just one shared link.
    // Deliberately NOT regenerated when the display name changes any more;
    // it's only ever assigned once, at store creation (see createStore
    // above). A silent regeneration here previously broke a seller's DNS
    // subdomain/custom domain the moment they edited their store name.
    if (name && name !== store.name) {
      updateData.name = name;
    }

    if (logo !== undefined) updateData.logo = logo;
    if (faviconUrl !== undefined) updateData.faviconUrl = faviconUrl;
    if (body.checkoutBranding !== undefined) {
      try { updateData.checkoutBranding = cleanCheckoutBranding(body.checkoutBranding); }
      catch (e: any) { throw new BadRequestException(e?.message ?? 'Invalid checkout branding'); }
    }
    if (description !== undefined) updateData.description = description;
    if (tagline !== undefined) updateData.tagline = tagline;
    if (contactEmail !== undefined) updateData.contactEmail = contactEmail;
    if (contactPhone !== undefined) updateData.contactPhone = contactPhone;
    if (mailingAddress !== undefined) {
      const addr = typeof mailingAddress === 'string' ? mailingAddress.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
      updateData.mailingAddress = addr || null;
    }
    if (sellerType !== undefined) updateData.sellerType = sellerType;
    if (body.digitalKinds !== undefined) updateData.digitalKinds = normalizeDigitalKinds(body.digitalKinds);
    if (codEnabled !== undefined) updateData.codEnabled = !!codEnabled;
    if (paymentCaptureMethod !== undefined) {
      if (!['automatic', 'manual'].includes(paymentCaptureMethod)) {
        throw new BadRequestException('paymentCaptureMethod must be "automatic" or "manual"');
      }
      updateData.paymentCaptureMethod = paymentCaptureMethod;
    }
    if (dashboardMetrics !== undefined) {
      if (dashboardMetrics !== null) {
        if (!Array.isArray(dashboardMetrics) || dashboardMetrics.length === 0) {
          throw new BadRequestException('dashboardMetrics must be a non-empty array, or null to reset to the default set');
        }
        for (const id of dashboardMetrics) {
          if (!DASHBOARD_METRIC_IDS.includes(id)) {
            throw new BadRequestException(`Unknown dashboard metric: ${id}`);
          }
        }
      }
      updateData.dashboardMetrics = dashboardMetrics;
    }
    if (reviewModerationEnabled !== undefined) updateData.reviewModerationEnabled = !!reviewModerationEnabled;
    if (lowStockThreshold !== undefined) {
      const parsed = Number(lowStockThreshold);
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new BadRequestException('lowStockThreshold must be a positive number');
      }
      updateData.lowStockThreshold = Math.floor(parsed);
    }
    if (taxRate !== undefined) {
      const parsed = Number(taxRate);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
        throw new BadRequestException('taxRate must be between 0 and 100');
      }
      updateData.taxRate = parsed;
    }
    if (timezone !== undefined) {
      if (timezone !== null && !isValidTimeZone(timezone)) throw new BadRequestException('timezone must be a valid IANA time zone (e.g. "Asia/Karachi")');
      updateData.timezone = timezone;
    }
    if (taxShipping !== undefined) {
      if (typeof taxShipping !== 'boolean') throw new BadRequestException('taxShipping must be a boolean');
      updateData.taxShipping = taxShipping;
    }
    if (taxId !== undefined) {
      if (typeof taxId !== 'string') throw new BadRequestException('taxId must be text');
      const v = taxId.trim();
      if (v && !isValidTaxId(v)) throw new BadRequestException('Tax number may contain letters, digits, spaces, "-", "." and "/" only (max 30 characters).');
      updateData.taxId = v;
    }
    if (taxRegistered !== undefined) {
      if (typeof taxRegistered !== 'boolean') throw new BadRequestException('taxRegistered must be a boolean');
      updateData.taxRegistered = taxRegistered;
    }
    if (taxPricesIncludeTax !== undefined) {
      if (typeof taxPricesIncludeTax !== 'boolean') throw new BadRequestException('taxPricesIncludeTax must be a boolean');
      updateData.taxPricesIncludeTax = taxPricesIncludeTax;
    }
    if (digitalEuVat !== undefined) {
      if (typeof digitalEuVat !== 'boolean') throw new BadRequestException('digitalEuVat must be a boolean');
      updateData.digitalEuVat = digitalEuVat;
    }
    if (taxOverrides !== undefined) {
      updateData.taxOverrides = parseTaxOverrides(taxOverrides);
    }
    if (body.country !== undefined) {
      updateData.country = await this.validateCountryChange(storeId, store, body.country);
    }
    if (tipping !== undefined) updateData.tipping = cleanTippingSettings(tipping);
    if (showDutiesNotice !== undefined) {
      if (typeof showDutiesNotice !== 'boolean') throw new BadRequestException('showDutiesNotice must be a boolean');
      updateData.showDutiesNotice = showDutiesNotice;
    }
    if (taxRegions !== undefined) {
      if (!Array.isArray(taxRegions)) throw new BadRequestException('taxRegions must be an array');
      updateData.taxRegions = taxRegions.map((r: any) => {
        const country = String(r?.country ?? '').trim();
        const rate = Number(r?.rate);
        if (!country) throw new BadRequestException('Each tax region needs a country');
        if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
          throw new BadRequestException(`Tax region rate for ${country} must be between 0 and 100`);
        }
        const state = r?.state ? String(r.state).trim() : null;
        const pricesIncludeTax = typeof r?.pricesIncludeTax === 'boolean' ? r.pricesIncludeTax : null;
        return { country, state: state || null, rate, pricesIncludeTax };
      });
    }

    // "Markets" — which supported currencies this store's buyers can check
    // out in. `undefined` (field omitted) means "leave untouched" — every
    // OTHER field on this same General-tab save form uses that same
    // convention, and this one must too: the frontend always sends the
    // field it currently has loaded, so this is what stops an unrelated
    // save (e.g. just the tagline) from silently touching Markets.
    // `null` is a real, distinct, intentional value here — "no
    // restriction, every platform currency is accepted" (the schema
    // default) — NOT the same as "not provided". A real array must be
    // non-empty, a real subset of the platform's dynamic admin-enabled
    // currency list (not the old fixed `SUPPORTED_CURRENCIES` array — see
    // AdminConfigService.getEnabledCurrencies), and must always include the
    // store's own baseCurrency (a seller can't disable checkout in the
    // currency they're actually priced/paid in).
    if (enabledCurrencies !== undefined) {
      // Plan "markets" limit (Shopify: markets per plan). `null` means
      // "every platform currency", so it counts as that many markets.
      // Only a CHANGE is checked — Store Settings re-sends this field on every
      // save, and an untouched value (e.g. a store left on "all" before this
      // limit existed) must not block saving unrelated settings. What buyers
      // actually see is still capped by effectiveEnabledCurrencies().
      const normalize = (v: unknown) =>
        Array.isArray(v) && v.length > 0 ? JSON.stringify([...(v as string[])].sort()) : 'null';
      const unchanged = normalize(enabledCurrencies) === normalize(store.enabledCurrencies);
      const { maxMarkets } = await this.entitlementsService.getLimits(storeId);
      if (maxMarkets !== -1 && !unchanged) {
        const requestedCount = enabledCurrencies === null
          ? (await this.adminConfigService.getEnabledCurrencies()).length
          : Array.isArray(enabledCurrencies) ? enabledCurrencies.length : 0;
        if (requestedCount > maxMarkets) {
          throw new BadRequestException(
            `Your plan allows up to ${maxMarkets} checkout ${maxMarkets === 1 ? 'currency' : 'currencies'} (markets) — pick ${maxMarkets === 1 ? 'only your store currency' : `at most ${maxMarkets}`}, or upgrade your plan for more.`,
          );
        }
      }
      if (enabledCurrencies === null) {
        updateData.enabledCurrencies = null;
      } else {
        if (!Array.isArray(enabledCurrencies) || enabledCurrencies.length === 0) {
          throw new BadRequestException('enabledCurrencies must be a non-empty array, or null to remove the restriction');
        }
        const platformCurrencies = await this.adminConfigService.getEnabledCurrencies();
        const platformCodes = platformCurrencies.map((c) => c.code);
        for (const c of enabledCurrencies) {
          if (!platformCodes.includes(c)) {
            throw new BadRequestException(`Unsupported currency "${c}" — must be one of: ${platformCodes.join(', ')}`);
          }
        }
        if (store.baseCurrency && !enabledCurrencies.includes(store.baseCurrency)) {
          throw new BadRequestException(`enabledCurrencies must include this store's own currency (${store.baseCurrency})`);
        }
        updateData.enabledCurrencies = enabledCurrencies;
      }
    }

    if (defaultLanguage !== undefined) {
      const code = String(defaultLanguage).trim().toLowerCase();
      if (!isSupportedLanguage(code)) throw new BadRequestException('Pick one of the supported languages');
      updateData.defaultLanguage = code;
    }
    if (currencyDisplay !== undefined) {
      if (!['symbol', 'code', 'symbol_code'].includes(currencyDisplay)) throw new BadRequestException("currencyDisplay must be 'symbol', 'code' or 'symbol_code'");
      updateData.currencyDisplay = currencyDisplay;
    }
    if (customerAccounts !== undefined) {
      if (customerAccounts !== 'optional' && customerAccounts !== 'required') throw new BadRequestException("customerAccounts must be 'optional' or 'required'");
      updateData.customerAccounts = customerAccounts;
    }
    if (body.checkoutForm !== undefined) {
      const cf = body.checkoutForm;
      if (cf !== null && (typeof cf !== 'object' || Array.isArray(cf))) throw new BadRequestException('checkoutForm must be an object');
      const allowedKeys = ['phone', 'addressLine2', 'city', 'state', 'zipCode', 'orderNote', 'discountBox', 'marketingBox', 'registerPhone', 'registerAddress'];
      const clean: Record<string, string> = {};
      for (const [k, v] of Object.entries(cf ?? {})) {
        if (!allowedKeys.includes(k)) throw new BadRequestException(`Unknown checkout field: ${k}`);
        if (v !== 'required' && v !== 'optional' && v !== 'hidden') throw new BadRequestException(`${k} must be required, optional or hidden`);
        clean[k] = v;
      }
      updateData.checkoutForm = cf === null ? null : clean;
    }
    if (body.cartSettings !== undefined) {
      const c = body.cartSettings;
      if (c !== null && (typeof c !== 'object' || Array.isArray(c))) throw new BadRequestException('cartSettings must be an object');
      const above = c?.freeShippingAbove;
      if (above != null && (typeof above !== 'number' || !Number.isFinite(above) || above < 0 || above > 100000000)) throw new BadRequestException('Free shipping amount must be a positive number');
      const message = typeof c?.message === 'string' ? c.message.trim() : '';
      if (message.length > 120) throw new BadRequestException('The cart message can be up to 120 characters');
      updateData.cartSettings = c === null ? null : { freeShippingAbove: above ? above : null, message };
    }
    if (body.checkoutThankYou !== undefined) {
      if (typeof body.checkoutThankYou !== 'string' || body.checkoutThankYou.length > 500) throw new BadRequestException('The thank-you message can be up to 500 characters');
      updateData.checkoutThankYou = body.checkoutThankYou.trim();
    }
    if (body.checkoutLabels !== undefined) updateData.checkoutLabels = sanitizeLabels(body.checkoutLabels);
    if (body.checkoutFields !== undefined) updateData.checkoutFields = sanitizeFieldDefs(body.checkoutFields);
    if (body.wholesaleOnly !== undefined) {
      if (typeof body.wholesaleOnly !== 'boolean') throw new BadRequestException('wholesaleOnly must be true or false');
      updateData.wholesaleOnly = body.wholesaleOnly;
    }
    if (cookieBannerEnabled !== undefined) updateData.cookieBannerEnabled = !!cookieBannerEnabled;
    if (cookieBannerMessage !== undefined) updateData.cookieBannerMessage = cookieBannerMessage || null;
    if (showDoNotSellLink !== undefined) updateData.showDoNotSellLink = !!showDoNotSellLink;
    if (cookieBannerRegionMode !== undefined) {
      if (!['all', 'eu_uk_only'].includes(cookieBannerRegionMode)) {
        throw new BadRequestException('cookieBannerRegionMode must be "all" or "eu_uk_only"');
      }
      updateData.cookieBannerRegionMode = cookieBannerRegionMode;
    }
    if (cookieBannerPosition !== undefined) {
      if (!['bottom_bar', 'bottom_corner'].includes(cookieBannerPosition)) {
        throw new BadRequestException('cookieBannerPosition must be "bottom_bar" or "bottom_corner"');
      }
      updateData.cookieBannerPosition = cookieBannerPosition;
    }
    if (cookieBannerColorMode !== undefined) {
      if (!['dark', 'light', 'brand'].includes(cookieBannerColorMode)) {
        throw new BadRequestException('cookieBannerColorMode must be "dark", "light", or "brand"');
      }
      updateData.cookieBannerColorMode = cookieBannerColorMode;
    }

    if (floatingContact !== undefined) updateData.floatingContact = normalizeFloatingContact(floatingContact);

    // productTypes change ho to enabledTools bhi refresh
    if (productTypes !== undefined && productTypes !== null) {
      const uniqueProductTypes = [...new Set(productTypes as ProductType[])];
      updateData.productTypes = uniqueProductTypes;
      updateData.enabledTools = resolveTools(uniqueProductTypes);
    }

    const updated = await this.databaseService.repositories.storeModel.findByIdAndUpdate(
      store._id,
      updateData,
      { new: true },
    );

    // The store's home title/description/logo/domain feed the crawler view: clear it so a rename shows up at once.
    void this.redisService.del(`seo:meta:store:${String(store._id)}`).catch(() => undefined);
    StorefrontCachePurgeService.purge(String(store._id));

    // Who the seller says they are / what they sell drives setup guidance and admin views, so a change is recorded.
    const profileChanges: string[] = [];
    if (sellerType !== undefined && (store.sellerType ?? null) !== (sellerType ?? null)) {
      profileChanges.push(`seller type ${store.sellerType ?? 'not set'} -> ${sellerType ?? 'not set'}`);
    }
    if (updateData.digitalKinds) {
      const before = [...(store.digitalKinds ?? [])].sort().join(',');
      const after = [...updateData.digitalKinds].sort().join(',');
      if (before !== after) profileChanges.push(`digital kinds ${before || 'none'} -> ${after || 'none'}`);
    }
    if (updateData.productTypes) {
      const before = [...(store.productTypes ?? [])].sort().join(',');
      const after = [...updateData.productTypes].sort().join(',');
      if (before !== after) profileChanges.push(`selling categories ${before || 'none'} -> ${after || 'none'}`);
    }
    if (profileChanges.length) {
      this.activityLogService.log({
        storeId, category: 'settings', action: 'store_business_profile_updated',
        description: `Business profile changed: ${profileChanges.join('; ')}`,
        // A staff member acts for the owner: record who really did it (the controller passes the caller as `actor`).
        actorId: actor?.id ?? sellerId, actorRole: actor?.role ?? 'seller',
      });
    }

    return {
      success: true,
      message: 'Store updated successfully',
      data: updated,
    };
  }

  // ── 1. Save builder config ────────────────────────────────────────────────
  async saveBuilderConfig(sellerId: string, body: any) {
    const { storeId, builderConfig } = body;

    if (!storeId) throw new BadRequestException('storeId is required');
    if (!builderConfig) throw new BadRequestException('builderConfig is required');

    const store = await this.databaseService.repositories.storeModel.findOne({
      _id: storeId,
      isDelete: false,
    });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('Unauthorized');

    const updateData: any = { builderConfig };

    const updated = await this.databaseService.repositories.storeModel.findByIdAndUpdate(
      storeId,
      updateData,
      { new: true },
    );

    return { success: true, message: 'Builder config saved', data: updated };
  }

  // ── 2. Get builder config ─────────────────────────────────────────────────
  async getBuilderConfig(sellerId: string, storeId: string) {
    if (!storeId) throw new BadRequestException('storeId is required');

    const store = await this.databaseService.repositories.storeModel.findOne({
      _id: storeId,
      isDelete: false,
    }).lean();
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('Unauthorized');

    return {
      success: true,
      data: {
        builderConfig: store.builderConfig ?? null,
        storeName: store.name,
        description: store.description,
      },
    };
  }

  // ── 3. Public store by slug ───────────────────────────────────────────────
  private isLockedStore(store: { privacyMode?: string }): boolean {
    return store.privacyMode === 'password' || store.privacyMode === 'coming_soon';
  }

  /** Which theme is live and its colours / fonts / shapes, so the password page matches the store. No menus, sections or custom CSS. */
  private async gateTheme(storeId: string) {
    try {
      const data = (await this.storeThemeService.getPublic(storeId))?.data;
      if (!data) return null;
      const look = { ...(data.theme ?? {}) };
      delete look.customCss;
      return { themeDefinitionId: data.themeDefinitionId ?? null, theme: look };
    } catch {
      return null; // the password form must work even when the theme cannot be read
    }
  }

  async getPublicStore(slug: string, visitorIp?: string) {
    if (!slug) throw new BadRequestException('slug is required');

    const store = await this.databaseService.repositories.storeModel.findOne({
      slug,
      isDelete: false,
      status: 'active',
    }).lean();
    if (!store) throw new NotFoundException('Store not found');

    return this.shapePublicStoreResponse(store, visitorIp);
  }

  /** Same public shape as `getPublicStore`, resolved by a seller's VERIFIED
   *  custom domain instead of their `solvexo.store` subdomain slug — this is
   *  what lets a request arriving on an arbitrary hostname (once the
   *  platform's edge is actually routing it here — see `verifyCustomDomain`'s
   *  docblock) still load the right store. An unverified domain never
   *  matches, so merely claiming a domain string is never enough to serve
   *  as a live storefront. */
  async getPublicStoreByDomain(host: string, visitorIp?: string) {
    if (!host) throw new BadRequestException('host is required');

    const h = host.trim().toLowerCase();
    // ANY verified domain of a store resolves it (the storefront then redirects to the store's primary domain).
    const store = await this.databaseService.repositories.storeModel.findOne({
      $or: [
        { customDomains: { $elemMatch: { domain: h, status: 'verified' } } },
        { customDomain: h, customDomainStatus: 'verified' },
      ],
      isDelete: false,
      status: 'active',
    }).lean();
    if (!store) throw new NotFoundException('No store is connected to this domain');

    return this.shapePublicStoreResponse(store, visitorIp);
  }

  /** Checkout currencies a buyer actually sees — the store's own "Markets"
   *  choice, capped at its plan's `maxMarkets` (a store that later moved to
   *  a smaller plan keeps its base currency + the first extras that fit).
   *  `null` still means "every platform currency" when the plan is unlimited. */
  private async effectiveEnabledCurrencies(store: any): Promise<string[] | null> {
    // The plan + limits lookup is several database round trips and this runs on every cold storefront visit: keep the answer for a minute.
    const key = `${String(store._id)}|${(store.enabledCurrencies ?? []).join(',')}|${store.baseCurrency ?? ''}`;
    const hit = StoreService.currencyCache.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.value;
    const value = await this.computeEffectiveEnabledCurrencies(store);
    if (StoreService.currencyCache.size > 2000) StoreService.currencyCache.clear();
    StoreService.currencyCache.set(key, { at: Date.now(), value });
    return value;
  }

  private static readonly currencyCache = new Map<string, { at: number; value: string[] | null }>();

  private async computeEffectiveEnabledCurrencies(store: any): Promise<string[] | null> {
    const stored: string[] | null = store.enabledCurrencies && store.enabledCurrencies.length > 0 ? store.enabledCurrencies : null;
    const { maxMarkets } = await this.entitlementsService.getLimits(String(store._id));
    if (maxMarkets === -1) return stored;
    const allowed = stored ?? (await this.adminConfigService.getEnabledCurrencies()).map((c) => c.code);
    return trimToMarketsLimit(allowed, store.baseCurrency, maxMarkets);
  }

  private async shapePublicStoreResponse(store: any, visitorIp?: string) {
    const bar = store.announcementBar;
    const now = Date.now();
    const announcementActive = !!bar?.isActive
      && (!bar.startAt || new Date(bar.startAt).getTime() <= now)
      && (!bar.endAt || new Date(bar.endAt).getTime() >= now);
    const visibleAnnouncements = [
      ...(bar?.message && !bar.messageHidden ? [{ message: bar.message, ctaLabel: bar.ctaLabel ?? null, ctaLink: bar.ctaLink ?? null, couponCode: bar.couponCode ?? null, icon: bar.messageIcon ?? null, bg: bar.messageBg ?? null, fg: bar.messageFg ?? null }] : []),
      ...(bar?.moreMessages ?? []).filter((m: any) => m.message && !m.hidden).map((m: any) => ({ message: m.message, ctaLabel: m.ctaLabel ?? null, ctaLink: m.ctaLink ?? null, couponCode: m.couponCode ?? null, icon: m.icon ?? null, bg: m.bg ?? null, fg: m.fg ?? null })),
    ];

    return {
      success: true,
      data: {
        storeId: store._id,
        sellerId: store.sellerId,
        name: store.name,
        slug: store.slug,
        logo: store.logo,
        faviconUrl: store.faviconUrl ?? null,
        checkoutBranding: store.checkoutBranding ?? null,
        description: store.description,
        tagline: store.tagline ?? null,
        contactEmail: store.contactEmail ?? null,
        contactPhone: store.contactPhone ?? null,
        lowStockThreshold: store.lowStockThreshold ?? 10,
        taxRate: store.taxRate ?? 0,
        taxShipping: store.taxShipping ?? false,
        taxPricesIncludeTax: store.taxPricesIncludeTax ?? false,
        // Countries whose buyers see tax-inclusive prices even when the store default is exclusive (and vice versa
        // is covered by the store flag): lets the storefront label "Tax included" without exposing rates.
        taxIncludedCountries: (store.taxRegions ?? []).filter((r: any) => r.pricesIncludeTax === true && !r.state).map((r: any) => String(r.country).trim().toUpperCase()),
        taxExcludedCountries: (store.taxRegions ?? []).filter((r: any) => r.pricesIncludeTax === false && !r.state).map((r: any) => String(r.country).trim().toUpperCase()),
        showDutiesNotice: store.showDutiesNotice ?? true,
        tipping: store.tipping?.enabled ? store.tipping : null,
        categoryId: store.categoryId ?? null,
        followersCount: store.followersCount ?? 0,
        averageRating: store.averageRating ?? 0,
        reviewCount: store.reviewCount ?? 0,
        builderConfig: store.builderConfig ?? null,
        // Every product in this storefront is priced in this same currency
        // (locked per store, stamped onto every variant at creation) — the
        // frontend uses this to convert every listed price into the
        // buyer's own chosen display currency.
        baseCurrency: store.baseCurrency ?? 'PKR',
        currencyDisplay: store.currencyDisplay ?? 'symbol',
        defaultLanguage: store.defaultLanguage ?? 'en',
        // "Markets" — null/empty means every platform-enabled currency is
        // accepted (a store that never touched this setting) — the
        // frontend must treat null the same as "all", never as "none".
        enabledCurrencies: await this.effectiveEnabledCurrencies(store),
        sellerType: store.sellerType ?? null,
        // lets the storefront show Library / Courses / Memberships / Licenses links only where they matter
        sellsDigital: (store.productTypes ?? []).some((p: string) => p === 'digital_downloads' || p === 'educational_resources'),
        // lets the storefront show a "My bookings" link only for stores that take appointments
        sellsBookings: (store.productTypes ?? []).includes('services_bookings'),
        badges: store.badges ?? [],
        createdAt: store.createdAt,
        // Not sensitive (never the hash) — the storefront needs it up front
        // to decide whether to render the real site or the gate page.
        privacyMode: store.privacyMode ?? 'public',
        passwordProtected: store.privacyMode === 'password',
        // A locked store shows only its password page: the seller's words and the theme's look, nothing else of the theme.
        passwordMessage: this.isLockedStore(store) ? (store.passwordMessage ?? null) : null,
        gateTheme: this.isLockedStore(store) ? await this.gateTheme(String(store._id)) : null,
        // Customer Privacy — cookie consent + CCPA disclosure. The storefront
        // gates tracking-pixel script injection on this resolved boolean
        // (see StorefrontLayout.tsx) — already region-scoped here (real
        // Shopify-equivalent "regions with consent laws" behavior) so the
        // frontend never has to re-derive it: `false` when the seller hasn't
        // enabled it, OR when it's scoped to `eu_uk_only` and this visitor's
        // IP doesn't resolve to one of those countries. Both default
        // false/'all', so a pre-existing store's behavior is unchanged until
        // its seller opts in.
        cookieBannerEnabled: !!store.cookieBannerEnabled
          && (store.cookieBannerRegionMode !== 'eu_uk_only' || isEuOrUkCountry(resolveCountryFromIp(visitorIp))),
        cookieBannerMessage: store.cookieBannerMessage ?? null,
        // The one address customers belong on (Shopify's primary domain): the primary custom domain when set, else the free
        // <slug>.solvexo.store. The storefront redirects every other host (other domains, the free address) to it.
        primaryDomain: store.primaryDomain ?? null,
        canonicalHost: store.primaryDomain ?? (store.slug ? `${store.slug}.solvexo.store` : null),
        // Shopify "Customer accounts": whether a visitor may check out as a guest.
        guestCheckoutEnabled: store.customerAccounts !== 'required',
        checkoutForm: store.checkoutForm ?? null,
        checkoutLabels: store.checkoutLabels ?? null,
        checkoutThankYou: store.checkoutThankYou ?? '',
        cartSettings: store.cartSettings ?? null,
        checkoutFields: store.checkoutFields ?? [],
        // Only approved wholesale buyers may buy (the storefront hides prices and buy buttons from everyone else).
        wholesaleOnly: !!store.wholesaleOnly,
        // Purely cosmetic — no effect on consent/enforcement, just how the
        // banner looks/where it sits (see `CookieConsentBanner.tsx`).
        cookieBannerPosition: store.cookieBannerPosition ?? 'bottom_bar',
        cookieBannerColorMode: store.cookieBannerColorMode ?? 'dark',
        showDoNotSellLink: !!store.showDoNotSellLink,
        floatingContact: store.floatingContact?.enabled ? store.floatingContact : null,
        announcementBar: announcementActive && visibleAnnouncements.length ? {
          message: visibleAnnouncements[0].message, type: bar.type, ctaLabel: visibleAnnouncements[0].ctaLabel, ctaLink: visibleAnnouncements[0].ctaLink,
          moreMessages: visibleAnnouncements.slice(1), rotateSeconds: bar.rotateSeconds ?? 5, closable: bar.closable !== false,
          bgColor: bar.bgColor ?? null, textColor: bar.textColor ?? null, placement: bar.placement ?? 'below', align: bar.align ?? 'left',
          couponCode: visibleAnnouncements[0].couponCode, messageIcon: visibleAnnouncements[0].icon, messageBg: visibleAnnouncements[0].bg, messageFg: visibleAnnouncements[0].fg, bgColor2: bar.bgColor2 ?? null, animation: bar.animation ?? 'slide',
          marqueeSpeed: bar.marqueeSpeed ?? 'normal', marqueeSeconds: bar.marqueeSeconds ?? null, fontSizePx: bar.fontSizePx ?? null, fontSize: bar.fontSize ?? 'sm', uppercase: !!bar.uppercase, bold: !!bar.bold,
          showIcon: bar.showIcon !== false, device: bar.device ?? 'all', dismissFor: bar.dismissFor ?? 'forever',
          countdownEndAt: bar.countdownEndAt ?? null, linkStyle: bar.linkStyle ?? 'underline', barHeight: bar.barHeight ?? 'md',
          showOn: bar.showOn ?? 'all', borderColor: bar.borderColor ?? null,
        } : null,
      },
    };
  }

  private shapeStoreListItem(
    store: any,
    productCount: number | null = null,
  ): any {
    return {
      storeId: store._id,
      name: store.name,
      slug: store.slug,
      logo: store.logo ?? null,
      description: store.description ?? null,
      categoryId: store.categoryId ?? null,
      followersCount: store.followersCount ?? 0,
      averageRating: store.averageRating ?? 0,
      reviewCount: store.reviewCount ?? 0,
      sellerType: store.sellerType ?? null,
      badges: store.badges ?? [],
      ...(productCount !== null ? { productCount } : {}),
    };
  }

  // ── 3b. Public stores — browse / search ───────────────────────────────────
  // Backs both the buyer "Stores" browse screen and `api/search/stores`
  // (SearchService.searchStores delegates straight into this).
  async listPublicStores(query: any) {
    const { storeModel, productModel } = this.databaseService.repositories;

    const page = Math.max(1, parseInt(query.page) || 1);
    const limit = Math.min(100, parseInt(query.limit) || 20);
    const skip = (page - 1) * limit;

    // marketplaceHidden: seller-trust limited stores are left out of cross-store discovery (their own storefront still works).
    const filter: any = { status: 'active', isDelete: false, privacyMode: { $nin: ['password', 'coming_soon'] }, marketplaceHidden: { $ne: true } };
    if (query.categoryId && query.categoryId !== 'all') filter.categoryId = query.categoryId;

    const term = (query.q || '').trim();
    if (term) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.name = new RegExp(escaped, 'i');
    }

    const sortMap: Record<string, any> = {
      rating: { averageRating: -1, reviewCount: -1 },
      followers: { followersCount: -1 },
      newest: { createdAt: -1 },
    };
    const sort = sortMap[query.sort] ?? sortMap.followers;

    const total = await storeModel.countDocuments(filter);
    const stores = await storeModel.find(filter).sort(sort).skip(skip).limit(limit).lean();

    const storeIds = stores.map((s: any) => s._id.toString());
    const productCounts = storeIds.length
      ? await productModel.aggregate([
          { $match: { storeId: { $in: storeIds }, isDelete: false } },
          { $group: { _id: '$storeId', count: { $sum: 1 } } },
        ])
      : [];
    const productCountByStore = new Map<string, number>(productCounts.map((r: any) => [r._id, r.count]));

    return {
      success: true,
      data: {
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        stores: stores.map((s: any) =>
          this.shapeStoreListItem(
            s,
            productCountByStore.get(s._id.toString()) ?? 0,
          ),
        ),
      },
    };
  }

  // ── 3c. Top stores — cached for the home-screen row ───────────────────────
  async getTopStores(limit: number) {
    const cacheKey = `top-stores:v3:${limit}`;
    const cached = await this.redisService.get(cacheKey);
    if (cached) {
      return { success: true, data: { stores: JSON.parse(cached) } };
    }

    const { storeModel, productModel } = this.databaseService.repositories;
    const stores = await storeModel
      .find({ status: 'active', isDelete: false, privacyMode: { $nin: ['password', 'coming_soon'] }, marketplaceHidden: { $ne: true } })
      .sort({ averageRating: -1, followersCount: -1 })
      .limit(limit)
      .lean();

    const storeIds = stores.map((s: any) => s._id.toString());
    const productCounts = storeIds.length
      ? await productModel.aggregate([
          { $match: { storeId: { $in: storeIds }, isDelete: false } },
          { $group: { _id: '$storeId', count: { $sum: 1 } } },
        ])
      : [];
    const productCountByStore = new Map<string, number>(productCounts.map((r: any) => [r._id, r.count]));

    const shaped = stores.map((s: any) =>
      this.shapeStoreListItem(
        s,
        productCountByStore.get(s._id.toString()) ?? 0,
      ),
    );
    await this.redisService.set(cacheKey, JSON.stringify(shaped), 600);

    return { success: true, data: { stores: shaped } };
  }

  // ── 3d. Platform-wide stats — homepage stat strip (real numbers, cached) ──
  async getPlatformStats() {
    const cacheKey = 'platform-stats:v1';
    const cached = await this.redisService.get(cacheKey);
    if (cached) return { success: true, data: JSON.parse(cached) };

    const { sellerModel, storeModel, userModel, orderModel, ratingModel } = this.databaseService.repositories;

    const [storesCount, sellersCount, buyersCount, gmvAgg, ratingAgg] = await Promise.all([
      storeModel.countDocuments({ isDelete: false, status: 'active' }),
      sellerModel.countDocuments({ isDelete: false, status: 'active' }),
      userModel.countDocuments({ isDelete: false }),
      orderModel.aggregate([
        { $match: { isPaid: true } },
        { $group: { _id: null, total: { $sum: '$totalAmount' } } },
      ]),
      ratingModel.aggregate([
        { $match: { isDelete: false, rating: { $ne: null } } },
        { $group: { _id: null, avg: { $avg: '$rating' }, count: { $sum: 1 } } },
      ]),
    ]);

    const data = {
      storesCount,
      sellersCount,
      buyersCount,
      gmv: gmvAgg[0]?.total ?? 0,
      avgRating: ratingAgg[0]?.avg ?? 0,
      ratingCount: ratingAgg[0]?.count ?? 0,
    };

    await this.redisService.set(cacheKey, JSON.stringify(data), 600);
    return { success: true, data };
  }

  // ── 4. Public store products ──────────────────────────────────────────────
  /**
   * The price context of a storefront listing request: `currency` is the buyer's currency (the one price filters are
   * typed in and prices are shown in) and `marketId` the buyer's market. Returns null (= catalogue prices, the old
   * behaviour) when the storefront sent no currency or a rate is missing — the storefront then shows catalogue prices too.
   */
  private async buildBrowsePricing(storeId: string, store: any, query: any): Promise<BrowsePriceContext | null> {
    const buyer = typeof query?.currency === 'string' ? query.currency.trim().toUpperCase() : '';
    const native = String(store?.baseCurrency ?? '').toUpperCase();
    if (!/^[A-Z]{3}$/.test(buyer) || !/^[A-Z]{3}$/.test(native)) return null;

    let market: BrowsePriceContext['market'] = null;
    let fixed: BrowsePriceContext['fixed'] = new Map();
    const marketId = typeof query?.marketId === 'string' && isValidObjectId(query.marketId) ? query.marketId : null;
    if (marketId) {
      const m: any = await this.databaseService.repositories.marketModel
        .findOne({ _id: marketId, storeId, isActive: true, isDelete: false })
        .select('currency pricingRule')
        .lean();
      if (m) {
        market = { currency: m.currency, pricingRule: m.pricingRule };
        // Fixed catalogue prices only apply to a buyer paying in the market's own currency.
        if (m.currency === buyer) fixed = await this.marketPricingService.fixedPricesFor(String(m._id), m.currency);
      }
    }

    const snapshots: BrowsePriceContext['snapshots'] = [];
    if (native !== buyer) {
      for (const currency of [native, buyer]) {
        if (currency === 'USD') continue;
        const rate: any = await this.exchangeRateService.getCurrentRate(currency);
        if (!(rate?.ratePerUSD > 0)) return null;
        snapshots.push({ currency, ratePerUSD: rate.ratePerUSD });
      }
    }
    return { nativeCurrency: native, buyerCurrency: buyer, market, fixed, snapshots };
  }

  async getPublicStoreProducts(storeId: string, query: any, customerId?: string | null) {
    if (!storeId) throw new BadRequestException('storeId is required');

    const store = await this.databaseService.repositories.storeModel.findOne({
      _id: storeId,
      isDelete: false,
      status: 'active',
    }).lean();
    if (!store) throw new NotFoundException('Store not found');

    // `limit` was previously unbounded — a caller passing `?limit=999999`
    // (a Collection page's product grid, `?category=`, `?search=`, etc. all
    // flow through this one method) could force an arbitrarily large,
    // unpaginated query. Clamped to the same 50 ceiling `OrdersService`'s
    // own seller-orders pagination already uses.
    const page  = Math.max(1, parseInt(query.page) || 1);
    const limit = Math.min(100, parseInt(query.limit) || 12);
    const skip  = (page - 1) * limit;

    const filter: any = { storeId, isDelete: false, status: 'active' };
    if (query.type && query.type !== 'all') filter.type = query.type;
    // A seller builds this store's own category tree: main categories and one
    // level of subcategories (see SubcategoryField / CategoriesService). A product
    // carries its main category in `categoryId` and, optionally, a subcategory
    // in `subCategoryId`. The id picked in a section / nav link / this query
    // string can be EITHER kind, so match both — a main category then includes
    // all its products (with or without a subcategory), a subcategory only its
    // own. (Collection rules already match both fields the same way.)
    // `categoryId` may hold several ids separated by commas (a section where the seller picked more than one).
    const categoryIdList = String(query.categoryId ?? '').split(',').map((x: string) => x.trim()).filter(Boolean).slice(0, 12);
    if (categoryIdList.length === 1 && categoryIdList[0] !== 'all') {
      filter.$or = [{ categoryId: categoryIdList[0] }, { subCategoryId: categoryIdList[0] }];
    } else if (categoryIdList.length > 1) {
      filter.$or = [{ categoryId: { $in: categoryIdList } }, { subCategoryId: { $in: categoryIdList } }];
    }
    if (query.tag && query.tag !== 'all') filter.tags = query.tag;
    // Products the seller boosted for this search are found even when their own text does not match.
    const boostedIds = String(query.search ?? '').trim() ? (await this.searchDiscovery?.boosted(storeId, String(query.search))) ?? [] : [];
    if (query.search && String(query.search).trim()) {
      // Like Shopify: the term matches the title, vendor, product type and tags.
      const searchRx = { $regex: (await this.searchDiscovery?.regexSource(storeId, String(query.search))) ?? String(query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
      // ...and a variant SKU (SKUs live on the variants, so look the products up through them).
      const skuProductIds = await this.databaseService.repositories.productVariantModel.distinct('productId', { storeId, isDelete: false, sku: searchRx });
      filter.$and = [...(filter.$and ?? []), { $or: [{ name: searchRx }, { vendor: searchRx }, { productType: searchRx }, { merchantType: searchRx }, { tags: searchRx }, ...(skuProductIds.length ? [{ _id: { $in: skuProductIds.slice(0, 500) } }] : []), ...(boostedIds.length ? [{ _id: { $in: boostedIds } }] : [])] }];
    }
    // Collection membership — resolved via CollectionsService (manual: the
    // seller's own ordered pick; automatic: category/tag rule, evaluated
    // fresh) so this endpoint's existing variant/seller/campaign-pricing
    // shaping pipeline is reused as-is rather than duplicated inside the
    // collections module.
    // A collection keeps the seller's own product order unless the buyer picked another sort.
    let collectionOrder: string[] | null = null;
    // Boosted products lead the results, only when the shopper has not picked another sort.
    const boostFirst = boostedIds.length && [undefined, null, '', 'newest', 'manual', 'default'].includes(query.sort) ? boostedIds : [];
    // `collectionId` may hold several ids separated by commas: the products of all of them, first collection first.
    const collectionIdList = String(query.collectionId ?? '').split(',').map((x: string) => x.trim()).filter((x: string) => x && x !== 'all').slice(0, 12);
    if (collectionIdList.length) {
      const seen = new Set<string>();
      const ids: any[] = [];
      for (const cid of collectionIdList) {
        for (const pid of await this.collectionsService.resolveProductIds(storeId, cid)) {
          if (!seen.has(String(pid))) { seen.add(String(pid)); ids.push(pid); }
        }
      }
      filter._id = { $in: ids.length ? ids : ['000000000000000000000000'] };
      if ([undefined, null, '', 'newest', 'manual', 'default'].includes(query.sort)) collectionOrder = ids.map(String);
    }
    // Hand-picked list (a Featured products section with source "manual"):
    // `ids=a,b,c` keeps the seller's own order, same as a manual collection.
    if (query.ids) {
      const picked = (Array.isArray(query.ids) ? query.ids : [query.ids])
        .flatMap((x: unknown) => String(x ?? '').split(','))
        .map((x: string) => x.trim())
        .filter((x: string) => /^[a-f0-9]{24}$/i.test(x))
        .slice(0, 50);
      const already: string[] | undefined = filter._id?.$in;
      const ids = already ? picked.filter((id: string) => already.includes(id)) : picked;
      filter._id = { $in: ids.length ? ids : ['000000000000000000000000'] };
      if (!collectionOrder && [undefined, null, '', 'newest', 'manual', 'default'].includes(query.sort)) collectionOrder = ids;
    }
    // Same real "on sale" definition the product card's own discount badge
    // already uses (compareAtPrice > price). compareAtPrice/price live on
    // ProductVariant, not Product, so this resolves the matching product ids
    // up front (before pagination) rather than post-filtering the page —
    // otherwise `total`/skip/limit would silently disagree with what's
    // actually returned.
    if (query.onSale === true || query.onSale === 'true') {
      const storeProductIds = (
        await this.databaseService.repositories.productModel.find({ storeId, isDelete: false, status: 'active' }).select('_id').lean()
      ).map((p: any) => p._id.toString());
      const onSaleVariants = await this.databaseService.repositories.productVariantModel
        .find({ productId: { $in: storeProductIds }, status: 'active', isDelete: false, $expr: { $gt: ['$compareAtPrice', '$price'] } })
        .select('productId')
        .lean();
      const onSaleIds = [...new Set(onSaleVariants.map((v: any) => v.productId))];
      const already: string[] | undefined = filter._id?.$in;
      filter._id = { $in: already ? already.filter((id: string) => onSaleIds.includes(id)) : (onSaleIds.length ? onSaleIds : ['000000000000000000000000']) };
    }

    const sortMap: Record<string, any> = {
      newest:     { createdAt: -1 },
      oldest:     { createdAt: 1 },
      title_asc:  { name: 1 },
      title_desc: { name: -1 },
      best_rated: { averageRating: -1 },
      // Sales-driven sorts (counters the order flow already keeps on every product).
      best_selling: { purchaseCount: -1, createdAt: -1 },
      trending: { lastPurchasedAt: -1, viewCount: -1 },
      default:    { createdAt: -1 },
    };

    const { productModel, productVariantModel } = this.databaseService.repositories;
    const minPrice = query.minPrice !== undefined && query.minPrice !== '' ? Number(query.minPrice) : null;
    const maxPrice = query.maxPrice !== undefined && query.maxPrice !== '' ? Number(query.maxPrice) : null;
    const availability: string | undefined = ['in_stock', 'out_of_stock'].includes(query.availability) ? query.availability : undefined;
    const priceSort = query.sort === 'price_asc' || query.sort === 'price_desc';
    const hasMin = minPrice !== null && Number.isFinite(minPrice);
    const hasMax = maxPrice !== null && Number.isFinite(maxPrice);
    // Multi-value filters (comma separated): `tags=a,b`, `productType=physical,digital`,
    // and one `option.<Name>=v1,v2` key per variant option (Colour, Size, ...).
    const csv = (v: unknown): string[] =>
      (Array.isArray(v) ? v : [v]).flatMap((x) => String(x ?? '').split(',')).map((x) => x.trim()).filter(Boolean).slice(0, 50);
    const tagsFilter = csv(query.tags);
    const vendorFilter = csv(query.vendors);
    const productTypeFilter = csv(query.productType).filter((x) => ['physical', 'digital', 'educational'].includes(x));
    const optionFilters: Record<string, string[]> = {};
    for (const key of Object.keys(query ?? {})) {
      if (!key.startsWith('option.')) continue;
      const name = key.slice(7).trim();
      const values = csv(query[key]);
      if (name && values.length) optionFilters[name] = values;
    }
    // How search treats sold-out products (collections and other lists are not affected).
    const soldOut = String(query.search ?? '').trim() ? (await this.searchDiscovery?.behaviour(storeId))?.outOfStock ?? 'show' : 'show';
    const wantFacets = query.facets === true || query.facets === 'true' || query.facets === '1';
    const needsVariantInfo = priceSort || hasMin || hasMax || !!availability || tagsFilter.length > 0 || vendorFilter.length > 0
      || productTypeFilter.length > 0 || Object.keys(optionFilters).length > 0 || wantFacets || soldOut !== 'show' || boostFirst.length > 0;

    let total: number;
    let products: any[];
    let facets: any = undefined;

    if (needsVariantInfo) {
      // Price, stock and options live on ProductVariant (not Product), so these are
      // resolved per product up front — before pagination — so that
      // `total`/skip/limit agree with what's actually returned. A product's
      // price is its cheapest active variant's, same as the card shows.
      const candidates: any[] = await productModel.find(filter).select('_id tags productType vendor merchantType').limit(5000).lean();
      const candidateIds = candidates.map((p: any) => p._id.toString());
      // Prices the buyer SEES (market rule / fixed prices / FX) when the storefront sent its currency + market;
      // otherwise null and the catalogue (store currency) prices are used as before.
      const pricing = await this.buildBrowsePricing(storeId, store, query);
      const agg = await productVariantModel.aggregate([
        { $match: { productId: { $in: candidateIds }, status: 'active', isDelete: false } },
        // The card shows the market price of the product's cheapest variant, so find that variant first.
        ...(pricing ? [{ $sort: { price: 1 as const, _id: 1 as const } }] : []),
        {
          $group: {
            _id: '$productId',
            cheapestVariantId: { $first: '$_id' },
            minPrice: { $min: '$price' },
            inStock: { $max: { $cond: [{ $or: ['$unlimitedStock', '$allowBackorder', { $gt: [AVAILABLE_STOCK_EXPR, 0] }] }, 1, 0] } },
            options: { $push: '$options' },
          },
        },
      ]);
      const info = new Map<string, { minPrice: number; shown: number; inStock: boolean; options: Map<string, Set<string>> }>();
      // Filters made from product custom fields: they behave like option filters under the name `m.<field key>`.
      const fields = (await this.searchDiscovery?.filterFields(storeId)) ?? [];
      const fieldByName = new Map(fields.map((f) => [`m.${f.key}`, f]));
      // A shared link may name a filter the seller has since removed: it is ignored, not matched against nothing.
      for (const name of Object.keys(optionFilters)) if (name.startsWith('m.') && !fieldByName.has(name)) delete optionFilters[name];
      // The seller's Search & discovery choices for values: groups, order, swatches, AND matching, empty values.
      const shownAs = (await this.searchDiscovery?.valueSettings(storeId)) ?? { byFilter: new Map(), empty: 'hide' as const };
      const settingKey = (name: string) => (name === 'p.type' ? 'type' : name.startsWith('m.') ? `mf:${name.slice(2)}` : `opt:${name}`);
      const grouped = (key: string, values: string[]) => groupValues(values, shownAs.byFilter.get(key));
      const isAnd = (key: string) => shownAs.byFilter.get(key)?.logic === 'and';
      for (const a of agg as any[]) {
        const opts = new Map<string, Set<string>>();
        for (const list of a.options ?? []) {
          for (const o of list ?? []) {
            if (!o?.name || o.value == null || o.value === '' || /^[mp]\./.test(o.name)) continue;
            if (!opts.has(o.name)) opts.set(o.name, new Set());
            opts.get(o.name)!.add(String(o.value));
          }
        }
        const shown = pricing ? browseDisplayPrice(a.minPrice, a._id, a.cheapestVariantId ? String(a.cheapestVariantId) : null, pricing) : a.minPrice;
        info.set(a._id, { minPrice: a.minPrice, shown, inStock: a.inStock === 1, options: opts });
      }
      if (fields.length) {
        const rows: any[] = await this.databaseService.repositories.metafieldValueModel
          .find({ storeId, ownerResource: 'product', namespace: 'custom', ownerId: { $in: candidateIds }, key: { $in: fields.map((f) => f.key) } })
          .select('ownerId key value').lean();
        for (const row of rows) {
          const name = `m.${row.key}`;
          const values = fieldValues(fieldByName.get(name)!.type, row.value);
          if (values.length) info.get(row.ownerId)?.options.set(name, new Set(grouped(settingKey(name), values)));
        }
      }
      for (const i of info.values()) for (const [name, set] of i.options) if (!name.startsWith('m.')) i.options.set(name, new Set(grouped(settingKey(name), [...set])));
      for (const p of candidates as any[]) if (p.merchantType) info.get(p._id.toString())?.options.set('p.type', new Set(grouped('type', [p.merchantType])));
      type Group = 'tags' | 'vendor' | 'productType' | 'availability' | 'price' | 'options';
      const byId = new Map<string, any>(candidates.map((p: any) => [p._id.toString(), p]));
      // `skip` leaves one facet group out so its own counts stay disjunctive
      // (selecting "Red" still shows the other colours' counts, like Shopify).
      const matches = (id: string, skipGroup?: Group, skipOption?: string): boolean => {
        const p = byId.get(id);
        const i = info.get(id);
        if (soldOut === 'hide' && !i?.inStock) return false;
        if (skipGroup !== 'tags' && tagsFilter.length) {
          const have = grouped('tags', p.tags ?? []);
          if (isAnd('tags') ? !tagsFilter.every((t) => have.includes(t)) : !have.some((t) => tagsFilter.includes(t))) return false;
        }
        if (skipGroup !== 'vendor' && vendorFilter.length && !vendorFilter.includes(grouped('vendor', [p.vendor ?? ''])[0])) return false;
        if (skipGroup !== 'productType' && productTypeFilter.length && !productTypeFilter.includes(p.productType)) return false;
        if (skipGroup !== 'availability' && availability) {
          if (!i) return availability === 'out_of_stock'; // no active variant → can't be bought
          if (availability === 'in_stock' && !i.inStock) return false;
          if (availability === 'out_of_stock' && i.inStock) return false;
        }
        if (skipGroup !== 'price' && (hasMin || hasMax)) {
          if (!i) return false;
          if (!priceInRange(i.shown, hasMin ? (minPrice as number) : null, hasMax ? (maxPrice as number) : null)) return false;
        }
        for (const [name, values] of Object.entries(optionFilters)) {
          if (skipGroup === 'options' && skipOption === name) continue;
          const have = i?.options.get(name);
          if (!have || !(isAnd(settingKey(name)) ? values.every((v) => have.has(v)) : values.some((v) => have.has(v)))) return false;
        }
        return true;
      };

      let ids = candidateIds.filter((id) => matches(id));
      if (priceSort) {
        const dir = query.sort === 'price_asc' ? 1 : -1;
        ids.sort((a, b) => ((info.get(a)?.shown ?? 0) - (info.get(b)?.shown ?? 0)) * dir);
      } else if (collectionOrder) {
        const pos = new Map(collectionOrder.map((id, i) => [id, i] as const));
        ids.sort((a, b) => (pos.get(a) ?? Number.MAX_SAFE_INTEGER) - (pos.get(b) ?? Number.MAX_SAFE_INTEGER));
      } else {
        const ordered = await productModel
          .find({ _id: { $in: ids } })
          .sort(sortMap[query.sort] ?? sortMap['default'])
          .select('_id')
          .lean();
        ids = ordered.map((p: any) => p._id.toString());
      }
      // A boost ranks a product higher only while it can be bought.
      if (boostFirst.length) {
        const lead = boostFirst.filter((id) => ids.includes(id) && info.get(id)?.inStock);
        if (lead.length) ids = [...lead, ...ids.filter((id) => !lead.includes(id))];
      }
      if (soldOut === 'last') ids = soldOutLast(ids, (id) => !!info.get(id)?.inStock);
      total = ids.length;
      const pageIds = ids.slice(skip, skip + limit);
      const docs = await productModel.find({ _id: { $in: pageIds } }).lean();
      const docById = new Map(docs.map((d: any) => [d._id.toString(), d]));
      products = pageIds.map((id) => docById.get(id)).filter(Boolean);

      if (wantFacets) {
        const tally = (skipGroup: Group, read: (id: string) => string[], skipOption?: string) => {
          const counts = new Map<string, number>();
          for (const id of candidateIds) {
            const hit = matches(id, skipGroup, skipOption);
            // Shown-but-empty values: every value of the listing is kept, with a zero count when nothing matches it.
            if (!hit && shownAs.empty === 'hide') continue;
            for (const v of new Set(read(id))) if (v) counts.set(v, (counts.get(v) ?? 0) + (hit ? 1 : 0));
          }
          return counts;
        };
        const toList = (m: Map<string, number>, key: string) => {
          const setting = shownAs.byFilter.get(key);
          const swatch = new Map((setting?.swatches ?? []).map((s: { value: string; color: string }) => [s.value, s.color]));
          return sortValues([...m.entries()].map(([value, count]) => ({ value, count, ...(swatch.has(value) ? { swatch: swatch.get(value) } : {}) })), setting, shownAs.empty);
        };
        // With AND matching the counts narrow with the shopper's own choice; otherwise the group ignores itself.
        const own = (key: string, g: Group): Group | undefined => (isAnd(key) ? undefined : g);
        const optionNames = new Set<string>(Object.keys(optionFilters));
        for (const i of info.values()) for (const n of i.options.keys()) optionNames.add(n);
        const priceIds = candidateIds.filter((id) => matches(id, 'price') && info.get(id));
        const prices = priceIds.map((id) => info.get(id)!.shown);
        const availCounts = { in_stock: 0, out_of_stock: 0 };
        for (const id of candidateIds) {
          if (!matches(id, 'availability')) continue;
          if (info.get(id)?.inStock) availCounts.in_stock++; else availCounts.out_of_stock++;
        }
        facets = {
          availability: availCounts,
          price: { min: prices.length ? Math.min(...prices) : null, max: prices.length ? Math.max(...prices) : null, currency: pricing ? pricing.buyerCurrency : ((store as any).baseCurrency ?? null) },
          // A store that filters by its own product types does not also show the physical / digital group under the same title.
          productTypes: candidates.some((p: any) => p.merchantType) ? [] : toList(tally('productType', (id) => [byId.get(id).productType]), 'productType'),
          vendors: toList(tally('vendor', (id) => grouped('vendor', byId.get(id).vendor ? [byId.get(id).vendor] : [])), 'vendor').slice(0, 100),
          tags: toList(tally(own('tags', 'tags') as Group, (id) => grouped('tags', byId.get(id).tags ?? [])), 'tags').slice(0, 100),
          options: [
            ...(optionNames.has('p.type') ? ['p.type'] : []),
            ...[...optionNames].filter((n) => !/^[mp]\./.test(n)).sort().slice(0, 10),
            ...fields.map((f) => `m.${f.key}`),
          ].map((name) => ({
            name,
            ...(fieldByName.has(name) ? { label: fieldByName.get(name)!.label } : name === 'p.type' ? { label: 'Product type' } : {}),
            values: toList(tally(own(settingKey(name), 'options') as Group, (id) => [...(info.get(id)?.options.get(name) ?? [])], name), settingKey(name)).slice(0, 100),
          })).filter((o) => o.values.length > 0),
        };
      }
    } else if (collectionOrder) {
      const pos = new Map(collectionOrder.map((id, i) => [id, i] as const));
      const matching = (await productModel.find(filter).select('_id').lean()).map((p: any) => p._id.toString());
      matching.sort((a, b) => (pos.get(a) ?? Number.MAX_SAFE_INTEGER) - (pos.get(b) ?? Number.MAX_SAFE_INTEGER));
      total = matching.length;
      const pageIds = matching.slice(skip, skip + limit);
      const docs = await productModel.find({ _id: { $in: pageIds } }).lean();
      const docById = new Map(docs.map((d: any) => [d._id.toString(), d]));
      products = pageIds.map((id) => docById.get(id)).filter(Boolean);
    } else {
      total = await productModel.countDocuments(filter);
      products = await productModel
        .find(filter)
        .sort(sortMap[query.sort] ?? sortMap['default'])
        .skip(skip)
        .limit(limit)
        .lean();
    }

    // A search that found nothing is counted for the seller's "no results" report (first page only, fire-and-forget).
    if (total === 0 && query.search && !query.preview && (Number(query.page) || 1) === 1) void this.searchDiscovery?.recordMiss(storeId, String(query.search));

    // Cheapest active variant per product — powers the card price and, when
    // the buyer has an active subscription to this store, the member price.
    const productIds = products.map((p: any) => p._id.toString());
    const variants = await this.databaseService.repositories.productVariantModel.find({
      productId: { $in: productIds }, status: 'active', isDelete: false,
    }).sort({ price: 1, _id: 1 }).lean();
    variants.sort(compareCheapestVariant);
    const cheapestByProduct = new Map<string, any>();
    // Every active variant per product — the shared `variants[]` shape every
    // other listing endpoint returns (getProductsByCategoryId, search,
    // getShapedProductsByIds). `ProductModel`/`ProductCard` on the app side
    // derive price/currency/discount from THIS array, not from the flat
    // `defaultVariantPrice`/`compareAtPrice` fields below — omitting it here
    // silently rendered every storefront product card as "PKR 0".
    const variantsByProduct = new Map<string, any[]>();
    for (const v of variants) {
      // An offline POS oversell can leave stock negative; buyers never see (or can buy against) a negative number.
      if (typeof v.stock === 'number' && v.stock < 0) v.stock = 0;
      if (!cheapestByProduct.has(v.productId)) cheapestByProduct.set(v.productId, v);
      if (!variantsByProduct.has(v.productId)) variantsByProduct.set(v.productId, []);
      // Buyers never get the seller's cost price.
      variantsByProduct.get(v.productId)!.push(omitCostPrice(v));
    }

    // Every product on this page belongs to the same store/seller — one
    // lookup, not per-product. Same `sellerName`/`sellerVerified` fields the
    // generic `ProductCard` (app) reads on every other listing endpoint.
    const seller = await this.databaseService.repositories.sellerModel
      .findById(store.sellerId)
      .select('name isVerified')
      .lean();

    // Category + sub-category names for the product card's info line: one lookup for the whole page.
    const cardCategoryIds = [...new Set(products.flatMap((p: any) => [p.categoryId, p.subCategoryId]).filter(Boolean).map(String).filter((id: string) => /^[a-f0-9]{24}$/i.test(id)))];
    const cardCategoryNames = new Map<string, string>();
    if (cardCategoryIds.length) {
      const cats: any[] = await this.databaseService.repositories.categoryModel.find({ _id: { $in: cardCategoryIds }, isDelete: false }).select('name').lean();
      for (const c of cats) cardCategoryNames.set(String(c._id), c.name);
    }

    // A digital product sold from loaded keys is the one digital kind that CAN run out: sold out when no unsold key is left.
    const keyProductIds = products.filter((p: any) => p.type === 'digital' && p.digital?.keyStock?.enabled).map((p: any) => String(p._id));
    const keyProductsWithKeys = new Set<string>();
    if (keyProductIds.length && this.keyStockModel) {
      const rows: any[] = await this.keyStockModel.distinct('productId', { storeId, productId: { $in: keyProductIds }, status: 'available' }).catch(() => keyProductIds);
      for (const id of rows) keyProductsWithKeys.add(String(id));
    } else {
      for (const id of keyProductIds) keyProductsWithKeys.add(id);
    }

    // A digital product with a "copies limit" is sold out once every copy is sold (counted from the orders).
    const copiesGone = new Set<string>();
    for (const p of products as any[]) {
      if (p.type !== 'digital' || p.digital?.keyStock?.enabled || !p.digital?.copiesLimit) continue;
      const left = await copiesLeft(this.databaseService.repositories.orderModel as any, p).catch(() => null);
      if (left === 0) copiesGone.add(String(p._id));
    }

    const offerCtx = await loadOfferContext(this.databaseService.repositories as any, storeId).catch(() => null);
    const enrichedProducts = products.map((p: any) => {
      const variant = cheapestByProduct.get(p._id.toString());
      const offerPct = offerCtx ? maxSavePct(tiersForProduct(p, offerCtx), variant?.price ?? 0) : 0;
      const base: any = {
        ...p,
        ...(offerPct > 0 ? { quantityOfferPct: offerPct } : {}),
        ...(p.digital ? { digital: publicDigitalView(p.digital) } : {}),
        categoryName:        p.categoryId ? cardCategoryNames.get(String(p.categoryId)) ?? '' : '',
        subCategoryName:     p.subCategoryId ? cardCategoryNames.get(String(p.subCategoryId)) ?? '' : '',
        variants:            variantsByProduct.get(p._id.toString()) ?? [],
        sellerName:          seller ? seller.name : null,
        sellerVerified:      seller ? !!seller.isVerified : false,
        defaultVariantPrice: variant?.price ?? null,
        variantId:           variant?._id ?? null,
        stock:               variant?.stock ?? null,
        compareAtPrice:      variant?.compareAtPrice ?? null,
        // Shopify: a digital product doesn't track quantity, so the shop list never says "Sold out" for it
        // (same answer as the product page). Key-stock products are sold out when every key is sold.
        inStock:             (p.type === 'digital' && !copiesGone.has(String(p._id)) && (!p.digital?.keyStock?.enabled || keyProductsWithKeys.has(String(p._id)))) || (p.type !== 'digital' && (variantsByProduct.get(p._id.toString()) ?? []).some((v: any) => v.unlimitedStock || v.allowBackorder || availableStock(v) > 0)),
      };
      return base;
    });

    return {
      success: true,
      data: {
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        products: enrichedProducts,
        ...(facets ? { facets } : {}),
      },
    };
  }

  // ── 5. Public store filters (tags) ───────────────────────────────────────
  async getPublicStoreFilters(storeId: string) {
    // Same 600s Redis TTL convention as getTopStores/getPlatformStats — a
    // store's tag/category facets change only as often as products are
    // added/edited, so a request-per-page-view cost here is pure waste.
    const cacheKey = `store-filters:v1:${storeId}`;
    const cached = await this.redisService.get(cacheKey);
    if (cached) return { success: true, data: JSON.parse(cached) };

    const { productModel, categoryModel } = this.databaseService.repositories;
    const tags: string[] = await productModel.distinct('tags', {
      storeId,
      isDelete: false,
      status: 'active',
    });

    // Which of this store's own categories its active catalog actually uses —
    // powers both `featured_category_grid` and a "shop by category" facet
    // on the /category browse route. A product counts once for its main
    // category and once for its subcategory (if any), matching what the
    // category filter in `getPublicStoreProducts` returns for each of them.
    const categoryAgg = await productModel.aggregate([
      { $match: { storeId, isDelete: false, status: 'active' } },
      { $project: { ids: ['$categoryId', '$subCategoryId'] } },
      { $unwind: '$ids' },
      { $match: { ids: { $nin: [null, ''] } } },
      { $group: { _id: '$ids', count: { $sum: 1 } } },
    ]);
    const categoryIds = categoryAgg.map((c) => c._id).filter((id) => /^[a-f0-9]{24}$/i.test(String(id ?? '')));
    const categories = categoryIds.length
      ? await categoryModel.find({ _id: { $in: categoryIds }, isDelete: false }).select('name slug').lean()
      : [];
    const countById = new Map(categoryAgg.map((c) => [c._id, c.count]));
    const categoryFacets = categories
      .map((c: any) => ({ id: String(c._id), name: c.name, slug: c.slug, count: countById.get(String(c._id)) ?? 0 }))
      .sort((a, b) => b.count - a.count);

    const data = { tags: tags.filter(Boolean).sort(), categories: categoryFacets };
    await this.redisService.set(cacheKey, JSON.stringify(data), 600);
    return { success: true, data };
  }


  // ── 7. Store customers (staff-facing: only people who have ordered from this store) ────

  // Segment thresholds — shared between the aggregation's $switch below and
  // anything server-side that needs to reason about a segment label without
  // re-running the pipeline.
  private static readonly CUSTOMER_AT_RISK_DAYS = 90;
  private static readonly CUSTOMER_VIP_ORDER_COUNT = 5;
  private static readonly CUSTOMER_SEGMENTS = ['new', 'returning', 'vip', 'at_risk', 'no_orders'] as const;
  private static readonly CUSTOMER_MARKETING_STATES = ['subscribed', 'pending', 'unsubscribed', 'not_subscribed'] as const;

  /**
   * One aggregation pipeline (through the segment/tags/notes $addFields
   * stage) reused for the paginated list, the filtered count/summary, and
   * CSV export — so "how many customers match these filters" and "which
   * customers are on this page" can never disagree with each other.
   */
  /** `customerIds` (ids with at least one real order at this store) is the
   *  pipeline's original, still-primary source. The `$unionWith` branch
   *  below ADDITIONALLY surfaces a customer this seller created directly
   *  (`createStoreCustomer`) or tagged/noted before their first order —
   *  real via the already-existing `StoreCustomerMeta` junction row, with
   *  zero orders/spend, its own `'no_orders'` segment bucket. Previously
   *  this pipeline was anchored EXCLUSIVELY on `Order` (`$match`→`$unwind`→
   *  `$group`), so a zero-order customer could never produce a row at any
   *  stage no matter how the input id set was widened — this is what
   *  actually fixes that, not just a broader `$in` filter. */
  /** Distinct customer identities (`customerId ?? userId`) that have an order in this store — optionally limited to `only`. */
  private async storeCustomerIdsFromOrders(storeId: string, only?: string[]): Promise<string[]> {
    const rows = await this.databaseService.repositories.orderModel.aggregate([
      { $match: { 'sellerOrders.storeId': storeId, isDelete: false } },
      { $group: { _id: { $ifNull: ['$customerId', '$userId'] } } },
      ...(only ? [{ $match: { _id: { $in: only } } }] : []),
    ]);
    return rows.map((r: any) => String(r._id));
  }

  /** Registered buyers of this store (signed up on its storefront with email / Google / Facebook, verified, not a guest) who
   *  have no order and no seller-made profile — Shopify lists them as customers the moment they sign up. `orderIds` are the
   *  identities already listed through orders; seller-made / tagged profiles (StoreCustomerMeta) are excluded here too,
   *  they have their own branch in the pipeline. Rule lives in `store-customer-identity.ts`. */
  private async storeCustomerRegisteredIds(storeId: string, orderIds: string[], only?: string[]): Promise<string[]> {
    const { userModel, storeCustomerMetaModel } = this.databaseService.repositories;
    const metaIds: string[] = await storeCustomerMetaModel.distinct('userId', { storeId, ...(only ? { userId: { $in: only } } : {}) });
    return listRegisteredCustomerIds(userModel, storeId, { only, exclude: [...orderIds, ...metaIds] });
  }

  /** Emails (lowercased) of everyone the pipeline below already lists as a
   *  customer of this store — order customers (a guest's real address is its
   *  `contactEmail`) and seller-created/tagged ones. A subscriber whose email
   *  is NOT in this set has no customer row yet, so it is listed on its own
   *  (see `includeSubscribers`). */
  private async storeCustomerEmails(storeId: string, customerIds: string[]): Promise<string[]> {
    const { userModel, storeCustomerMetaModel } = this.databaseService.repositories;
    const metaIds: string[] = await storeCustomerMetaModel.distinct('userId', { storeId });
    const ids = [...new Set([...customerIds, ...metaIds])].filter((id) => /^[a-f0-9]{24}$/i.test(String(id)));
    if (!ids.length) return [];
    const users = await userModel.find({ _id: { $in: ids } }).select('email contactEmail').lean();
    const out = new Set<string>();
    for (const u of users as any[]) {
      if (u.email) out.add(String(u.email).toLowerCase());
      if (u.contactEmail) out.add(String(u.contactEmail).toLowerCase());
    }
    return [...out];
  }

  /** `includeSubscribers` additionally lists people who agreed to marketing
   *  email (storefront footer, checkout box, seller add/import) but have no
   *  customer row — Shopify shows every signup in Customers. Such a row has
   *  `_id: 'sub:<subscriberId>'` and `isSubscriberOnly: true`; it cannot be
   *  edited/tagged/archived (there is no account behind it), only
   *  unsubscribed or removed through the subscriber endpoints. */
  private buildStoreCustomersPipeline(
    storeId: string,
    customerIds: string[],
    query: any,
    opts: { includeSubscribers?: boolean; knownEmails?: string[]; segment?: CompiledSegment; registeredIds?: string[] } = {},
  ) {
    const { userModel, storeCustomerMetaModel, newsletterSubscriberModel } = this.databaseService.repositories;

    const pipeline: any[] = [
      { $match: { $or: [{ userId: { $in: customerIds } }, { customerId: { $in: customerIds } }], isDelete: false, 'sellerOrders.storeId': storeId } },
      { $unwind: '$sellerOrders' },
      { $match: { 'sellerOrders.storeId': storeId } },
      // Segments only: "last shipping country/city" needs the orders oldest-first so $last is the latest.
      ...(opts.segment?.needs.has('location') ? [{ $sort: { createdAt: 1 } }] : []),
      {
        $group: {
          // one customer per email (Shopify) — see resolveCustomerId
          _id: { $ifNull: ['$customerId', '$userId'] },
          orderCount: { $sum: 1 },
          // Store-currency figure (items + tax converted at the order's frozen rate); `subtotal` alone is in the
          // BUYER's currency, so summing it mixed dollars, euros and rupees into one number.
          totalSpent: { $sum: SUB_ORDER_SPEND_EXPR },
          lastOrderAt: { $max: '$createdAt' },
          ...(opts.segment?.needs.has('firstOrder') ? { firstOrderAt: { $min: '$createdAt' } } : {}),
          ...(opts.segment?.needs.has('location') ? { shipCountry: { $last: '$shippingAddress.country' }, shipCity: { $last: '$shippingAddress.city' } } : {}),
          ...(opts.segment?.needs.has('products') ? { prodArrays: { $push: '$sellerOrders.items.productId' } } : {}),
        },
      },
      {
        // Real zero-order customers — a `StoreCustomerMeta` row exists for
        // this store (created via `createStoreCustomer`, or tagged/noted
        // some other way) but the id isn't in the order-derived set above.
        // Synthesized with the same field shape (`_id`/orderCount/
        // totalSpent/lastOrderAt) so every stage below applies uniformly
        // to both branches.
        $unionWith: {
          coll: storeCustomerMetaModel.collection.name,
          pipeline: [
            { $match: { storeId, userId: { $nin: customerIds } } },
            {
              $project: {
                _id: '$userId',
                orderCount: { $literal: 0 },
                totalSpent: { $literal: 0 },
                lastOrderAt: { $literal: null },
              },
            },
          ],
        },
      },
      // Registered buyers (storefront sign-up: email / Google / Facebook) with no order and no seller-made profile.
      // Ids are resolved once by `storeCustomerRegisteredIds`; same row shape as above so every later stage applies.
      ...(opts.registeredIds?.length
        ? [{
            $unionWith: {
              coll: userModel.collection.name,
              pipeline: [
                { $match: { _id: { $in: toObjectIds(opts.registeredIds) } } },
                { $project: { _id: { $toString: '$_id' }, orderCount: { $literal: 0 }, totalSpent: { $literal: 0 }, lastOrderAt: { $literal: null } } },
              ],
            },
          }]
        : []),
      ...(opts.includeSubscribers
        ? [{
            // Signups with no customer row (see `includeSubscribers`). The
            // account name, when the person registered but never ordered, is
            // looked up by email inside this store.
            $unionWith: {
              coll: newsletterSubscriberModel.collection.name,
              pipeline: [
                { $match: { storeId, email: { $nin: opts.knownEmails ?? [] } } },
                {
                  $lookup: {
                    from: userModel.collection.name,
                    let: { em: '$email' },
                    pipeline: [
                      { $match: { $expr: { $and: [{ $eq: ['$storeId', storeId] }, { $eq: [{ $toLower: '$email' }, '$$em'] }] } } },
                      { $limit: 1 },
                      { $project: { name: 1, phone: 1 } },
                    ],
                    as: 'subscriberUser',
                  },
                },
                {
                  $project: {
                    _id: { $concat: ['sub:', { $toString: '$_id' }] },
                    orderCount: { $literal: 0 },
                    totalSpent: { $literal: 0 },
                    lastOrderAt: { $literal: null },
                    isSubscriberOnly: { $literal: true },
                    subscriberEmail: '$email',
                    subscriberCreatedAt: { $ifNull: ['$consentAt', '$createdAt'] },
                    subscriberName: { $arrayElemAt: ['$subscriberUser.name', 0] },
                    subscriberPhone: { $arrayElemAt: ['$subscriberUser.phone', 0] },
                  },
                },
              ],
            },
          }]
        : []),
      {
        $addFields: {
          // Null-safe — a zero-order customer's `lastOrderAt` is null, and
          // subtracting a Date from null would otherwise produce a bogus
          // (very large) number instead of "no order yet."
          daysSinceLastOrder: {
            $cond: [
              { $eq: ['$lastOrderAt', null] },
              null,
              { $divide: [{ $subtract: ['$$NOW', '$lastOrderAt'] }, 86_400_000] },
            ],
          },
        },
      },
      {
        // A real, computed segment (not a stored label that would go stale
        // the moment the buyer's next order changes which bucket they
        // belong in) — mirrors the New/Returning/VIP/At-Risk buckets a real
        // commerce platform's customer list shows. `no_orders` is real
        // too, not a placeholder — a customer the seller created/tagged
        // but who hasn't purchased yet genuinely isn't "new" in the same
        // sense a first-time buyer is.
        $addFields: {
          segment: {
            $switch: {
              branches: [
                { case: { $eq: ['$orderCount', 0] }, then: 'no_orders' },
                { case: { $gte: ['$orderCount', StoreService.CUSTOMER_VIP_ORDER_COUNT] }, then: 'vip' },
                { case: { $gt: ['$daysSinceLastOrder', StoreService.CUSTOMER_AT_RISK_DAYS] }, then: 'at_risk' },
                { case: { $eq: ['$orderCount', 1] }, then: 'new' },
              ],
              default: 'returning',
            },
          },
        },
      },
      {
        $lookup: {
          from: userModel.collection.name,
          let: { uid: '$_id' },
          pipeline: [{ $match: { $expr: { $eq: [{ $toString: '$_id' }, '$$uid'] } } }],
          as: 'user',
        },
      },
      // A row with no account is dropped (deleted user) unless it is a
      // subscriber-only row, which never has one.
      { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
      { $match: { $or: [{ user: { $exists: true } }, { isSubscriberOnly: true }] } },
      {
        $lookup: {
          from: storeCustomerMetaModel.collection.name,
          let: { uid: '$_id' },
          pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$storeId', storeId] }, { $eq: ['$userId', '$$uid'] }] } } }],
          as: 'meta',
        },
      },
      { $unwind: { path: '$meta', preserveNullAndEmptyArrays: true } },
      // Marketing consent comes from the store's subscriber list, not the
      // meta flag — a buyer who subscribed on the storefront or at checkout
      // may have no meta row at all. A guest's real address is `contactEmail`
      // (its login email is synthetic).
      {
        $lookup: {
          from: newsletterSubscriberModel.collection.name,
          let: {
            em: {
              $toLower: {
                $ifNull: [
                  { $cond: [{ $eq: ['$user.isGuest', true] }, { $ifNull: ['$user.contactEmail', '$user.email'] }, '$user.email'] },
                  '$subscriberEmail',
                ],
              },
            },
          },
          pipeline: [
            { $match: { $expr: { $and: [{ $eq: ['$storeId', storeId] }, { $eq: ['$email', '$$em'] }] } } },
            { $limit: 1 },
            { $project: { _id: 1, isActive: 1, pendingConfirmation: 1, source: 1, consentAt: 1, unsubscribedAt: 1 } },
          ],
          as: 'subscription',
        },
      },
      {
        $addFields: {
          name: { $ifNull: ['$user.name', { $ifNull: ['$subscriberName', ''] }] },
          email: { $ifNull: ['$user.email', '$subscriberEmail'] },
          phone: { $ifNull: ['$user.phone', { $ifNull: ['$subscriberPhone', ''] }] },
          createdAt: { $ifNull: ['$user.createdAt', '$subscriberCreatedAt'] },
          tags: { $ifNull: ['$meta.tags', []] },
          notes: { $ifNull: ['$meta.notes', ''] },
          isArchived: { $ifNull: ['$meta.isArchived', false] },
          taxExempt: { $ifNull: ['$meta.taxExempt', false] },
          smsMarketingOptIn: { $ifNull: ['$meta.smsMarketingOptIn', false] },
          whatsappMarketingOptIn: { $ifNull: ['$meta.whatsappMarketingOptIn', false] },
          // Shopify's four states: subscribed · pending (double opt-in not
          // confirmed yet) · unsubscribed (opted out) · not_subscribed (never
          // agreed). Campaigns only ever reach `subscribed`.
          marketingStatus: {
            $switch: {
              branches: [
                { case: { $eq: [{ $size: '$subscription' }, 0] }, then: 'not_subscribed' },
                { case: { $eq: [{ $arrayElemAt: ['$subscription.isActive', 0] }, true] }, then: 'subscribed' },
                { case: { $eq: [{ $arrayElemAt: ['$subscription.pendingConfirmation', 0] }, true] }, then: 'pending' },
              ],
              default: 'unsubscribed',
            },
          },
          marketingSource: { $arrayElemAt: ['$subscription.source', 0] },
          marketingConsentAt: { $arrayElemAt: ['$subscription.consentAt', 0] },
          marketingUnsubscribedAt: { $arrayElemAt: ['$subscription.unsubscribedAt', 0] },
          isSubscriberOnly: { $ifNull: ['$isSubscriberOnly', false] },
          isBlocked: { $ifNull: ['$meta.isBlocked', false] },
          isErased: { $ifNull: ['$meta.isErased', false] },
          // Shopify's "customer account": enabled once the person has actually signed up (set a password, or used
          // Google / Facebook / Apple) — a profile the seller typed in, a guest checkout or a newsletter signup has none yet.
          lastSignInAt: '$user.lastSignInAt',
          accountEnabled: {
            $and: [
              { $ne: ['$user.isGuest', true] },
              { $eq: ['$user.isVerified', true] },
              { $or: [
                { $gt: [{ $strLenCP: { $ifNull: ['$user.password', ''] } }, 0] },
                { $gt: [{ $strLenCP: { $ifNull: ['$user.providerId', ''] } }, 0] },
                // an older social account that never stored its provider id still records which provider it used
                { $and: [{ $gt: [{ $strLenCP: { $ifNull: ['$user.authProvider', ''] } }, 0] }, { $ne: ['$user.authProvider', 'email'] }] },
              ] },
            ],
          },
        },
      },
      {
        // How the account was made: whatever provider the sign-in recorded (google, facebook, apple, any future one),
        // else email (password), else null (no account yet). No provider list here, so a new login method needs no change.
        $addFields: {
          signUpMethod: {
            $cond: [
              '$accountEnabled',
              {
                $cond: [
                  { $and: [{ $gt: [{ $strLenCP: { $ifNull: ['$user.authProvider', ''] } }, 0] }, { $ne: ['$user.authProvider', 'email'] }] },
                  '$user.authProvider',
                  'email',
                ],
              },
              null,
            ],
          },
        },
      },
      { $addFields: { marketingOptIn: { $eq: ['$marketingStatus', 'subscribed'] } } },
      ...(opts.segment ? this.segmentStages(opts.segment, storeId) : []),
    ];

    const filter: Record<string, unknown> = {};
    if (query.search) {
      const re = new RegExp(String(query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ name: re }, { email: re }];
    }
    if (query.segment && (StoreService.CUSTOMER_SEGMENTS as readonly string[]).includes(query.segment)) {
      filter.segment = query.segment;
    }
    if (query.dateFrom || query.dateTo) {
      const range: Record<string, Date> = {};
      if (query.dateFrom) range.$gte = new Date(query.dateFrom);
      if (query.dateTo) range.$lte = new Date(query.dateTo);
      filter.lastOrderAt = range;
    }
    if (query.marketing && (StoreService.CUSTOMER_MARKETING_STATES as readonly string[]).includes(query.marketing)) {
      filter.marketingStatus = query.marketing;
    }
    // Shopify's customer_account_status: 'enabled' (signed up) | 'not_signed_in'.
    if (query.account === 'enabled') filter.accountEnabled = true;
    else if (query.account === 'not_signed_in') filter.accountEnabled = false;
    // Scopes the list/export down to an explicit id set — e.g. "export just
    // the rows I selected" from the Customers table's bulk-action bar.
    if (query.ids) {
      const idList = String(query.ids).split(',').map((s: string) => s.trim()).filter(Boolean);
      if (idList.length) filter._id = { $in: idList };
    }
    // Views: 'active' (default, excludes archived) | 'archived' | 'all'.
    if (query.view === 'archived') filter.isArchived = true;
    else if (query.view !== 'all') filter.isArchived = false;

    pipeline.push({ $match: opts.segment ? { $and: [filter, opts.segment.match] } : filter });
    return pipeline;
  }

  /** Extra computed fields a saved segment's conditions reference — only what the compiled filter `needs`. */
  private segmentStages(segment: CompiledSegment, storeId: string): any[] {
    const { storeCreditTransactionModel, loyaltyMemberModel } = this.databaseService.repositories;
    const has = (n: string) => (segment.needs as Set<string>).has(n);
    const stages: any[] = [{
      $addFields: {
        accountStatus: {
          $switch: {
            branches: [
              { case: { $eq: ['$isBlocked', true] }, then: 'blocked' },
              { case: { $eq: ['$isSubscriberOnly', true] }, then: 'guest' },
              { case: { $eq: ['$user.isGuest', true] }, then: 'guest' },
            ],
            default: 'account',
          },
        },
        avgOrderValue: { $cond: [{ $gt: ['$orderCount', 0] }, { $divide: ['$totalSpent', '$orderCount'] }, 0] },
        ...(has('location') ? {
          shipCountryLower: { $toLower: { $ifNull: ['$shipCountry', ''] } },
          shipCityLower: { $toLower: { $ifNull: ['$shipCity', ''] } },
        } : {}),
        ...(has('products') ? {
          purchasedProductIds: { $reduce: { input: { $ifNull: ['$prodArrays', []] }, initialValue: [], in: { $setUnion: ['$$value', { $ifNull: ['$$this', []] }] } } },
        } : {}),
      },
    }];
    if (has('storeCredit')) {
      stages.push(
        {
          $lookup: {
            from: storeCreditTransactionModel.collection.name,
            let: { uid: '$_id' },
            pipeline: [
              { $match: { storeId, remaining: { $gt: 0 }, $expr: { $and: [{ $eq: ['$customerId', '$$uid'] }, { $or: [{ $eq: ['$expiresAt', null] }, { $gt: ['$expiresAt', '$$NOW'] }] }] } } },
              { $group: { _id: null, balance: { $sum: '$remaining' } } },
            ],
            as: '_sc',
          },
        },
        { $addFields: { storeCreditBalance: { $ifNull: [{ $arrayElemAt: ['$_sc.balance', 0] }, 0] } } },
      );
    }
    if (has('loyalty')) {
      stages.push(
        {
          $lookup: {
            from: loyaltyMemberModel.collection.name,
            let: { uid: '$_id' },
            pipeline: [{ $match: { storeId, $expr: { $eq: ['$userId', '$$uid'] } } }, { $limit: 1 }, { $project: { currentTier: 1 } }],
            as: '_lm',
          },
        },
        { $addFields: { loyaltyTierLower: { $toLower: { $ifNull: [{ $arrayElemAt: ['$_lm.currentTier', 0] }, ''] } } } },
      );
    }
    return stages;
  }

  /**
   * Members of a saved/previewed segment — same pipeline (and so the same customers) as the Customers page, narrowed
   * by the compiled filter at call time (never a stored snapshot). The CALLER must already have verified store
   * ownership / permission. `mode`: 'list' (paged rows) | 'count' | 'ids' (id + email, capped).
   */
  async querySegmentMembers(
    storeId: string,
    segment: CompiledSegment,
    opts: { mode: 'list' | 'count' | 'ids'; page?: number; limit?: number; search?: string; includeArchived?: boolean; onlyCustomerId?: string },
  ): Promise<any> {
    const { orderModel } = this.databaseService.repositories;
    // `onlyCustomerId` (discount eligibility at checkout): start the pipeline from that one customer, not the whole store.
    const only = opts.onlyCustomerId ? [String(opts.onlyCustomerId)] : undefined;
    const customerIds = only ?? await this.storeCustomerIdsFromOrders(storeId);
    const orderIds = only ? await this.storeCustomerIdsFromOrders(storeId, only) : customerIds;
    const registeredIds = await this.storeCustomerRegisteredIds(storeId, orderIds, only);
    const knownEmails = only ? [] : await this.storeCustomerEmails(storeId, [...customerIds, ...registeredIds]);
    const pipeline = this.buildStoreCustomersPipeline(
      storeId, customerIds, { search: opts.search, view: opts.includeArchived ? 'all' : 'active' },
      { includeSubscribers: !opts.onlyCustomerId, knownEmails, segment, registeredIds },
    );
    if (opts.mode === 'count') {
      const [row] = await orderModel.aggregate([...pipeline, { $count: 'n' }]);
      return row?.n ?? 0;
    }
    if (opts.mode === 'ids') {
      return orderModel.aggregate([...pipeline, { $project: { _id: 1, email: 1 } }, { $limit: 50_000 }]);
    }
    const page = Math.max(1, opts.page ?? 1);
    const limit = Math.min(100, Math.max(1, opts.limit ?? 20));
    const [rows, [count]] = await Promise.all([
      orderModel.aggregate([
        ...pipeline,
        { $sort: { lastOrderAt: -1, _id: 1 } },
        { $skip: (page - 1) * limit },
        { $limit: limit },
        {
          $project: {
            _id: 1, name: 1, email: 1, phone: 1, createdAt: 1, orderCount: 1, totalSpent: 1, lastOrderAt: 1,
            tags: 1, marketingStatus: 1, isSubscriberOnly: 1, accountStatus: 1,
          },
        },
      ]),
      orderModel.aggregate([...pipeline, { $count: 'n' }]),
    ]);
    const total = count?.n ?? 0;
    return { customers: rows, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  /** Real "this store actually knows this person" check — an order OR a
   *  `StoreCustomerMeta` row (tagged/noted/created directly). Replaces the
   *  old order-only `hasOrderedHere` guard on `updateStoreCustomer`/
   *  `updateStoreCustomerMeta`, which otherwise made a seller-created
   *  zero-order customer permanently uneditable the moment after creating
   *  them. */
  private async isKnownStoreCustomer(storeId: string, userId: string): Promise<boolean> {
    const { orderModel, storeCustomerMetaModel, userModel } = this.databaseService.repositories;
    const [hasOrder, hasMeta, isRegistered] = await Promise.all([
      orderModel.exists({ userId, 'sellerOrders.storeId': storeId, isDelete: false }),
      storeCustomerMetaModel.exists({ storeId, userId }),
      isRegisteredStoreCustomer(userModel, storeId, userId),
    ]);
    return !!hasOrder || !!hasMeta || isRegistered;
  }

  /** Real "Create customer profile" — the Tier-2 audit's disclosed gap
   *  (edit existed, no seller-initiated create). Finds an existing `User`
   *  by email first (never creates a duplicate identity for someone who
   *  already has an account — e.g. a past buyer this store simply hasn't
   *  had an order from yet); otherwise creates a new one scoped to THIS
   *  store (`User.storeId`), matching that field's own documented intent
   *  ("a genuinely separate identity ... exactly like a real Shopify
   *  store's own customer accounts") — never touches/merges into an
   *  existing global/legacy account. Either way, upserts a
   *  `StoreCustomerMeta` row (`$setOnInsert` — never overwrites tags/notes
   *  a prior order might already have attached) so the customer is
   *  immediately visible in `getStoreCustomers`/export via the
   *  `$unionWith` branch above, with zero orders. No password is set — the
   *  same "no login until they reset their password" shape a manually
   *  issued gift-card recipient or a POS walk-in customer already has
   *  elsewhere in this app. */
  async createStoreCustomer(
    sellerId: string, storeId: string,
    dto: { name?: string; email: string; phone?: string; marketingConsent?: boolean },
    ip?: string, userAgent?: string,
  ) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, sellerId, isDelete: false });
    if (!store) throw new UnauthorizedException('Store not found or unauthorized');

    const email = (dto.email ?? '').trim().toLowerCase();
    if (!email) throw new BadRequestException('A customer email is required');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254) throw new BadRequestException('Enter a valid email address');
    // Name is optional (Shopify shows the email when there is none).
    const name = (dto.name ?? '').trim().slice(0, 200) || email;

    const { userModel, storeCustomerMetaModel } = this.databaseService.repositories;
    let user = await userModel.findOne({ storeId, email, isDelete: { $ne: true } });
    let created = false;
    if (!user) {
      user = await userModel.create({
        name, email, phone: dto.phone?.trim() || undefined,
        storeId, role: 'user', isVerified: false, status: 'active',
      });
      created = true;
    }
    const userId = user._id.toString();

    await storeCustomerMetaModel.updateOne(
      { storeId, userId },
      { $setOnInsert: { storeId, userId, tags: [], notes: '', isArchived: false, marketingOptIn: false } },
      { upsert: true },
    );

    // "Customer agreed to receive marketing emails" (the seller attests it,
    // like Shopify's checkbox). Someone who opted out earlier is never
    // re-subscribed from here — only they can opt back in.
    let marketingSubscribed = false;
    if (dto.marketingConsent === true) {
      const { newsletterSubscriberModel } = this.databaseService.repositories;
      const prior: any = await newsletterSubscriberModel.findOne({ storeId, email }).select('isActive pendingConfirmation').lean();
      if (!prior || prior.isActive) {
        await setMarketingConsent(newsletterSubscriberModel, { storeId, email, subscribed: true, source: 'seller', userId });
        await storeCustomerMetaModel.updateOne({ storeId, userId }, { $set: { marketingOptIn: true } });
        marketingSubscribed = true;
      }
    }

    this.activityLogService.log({
      storeId, category: 'customers', action: 'customer_profile_created',
      description: `${name} added as a customer${created ? '' : ' (matched an existing account by email)'}`,
      actorId: sellerId, actorRole: 'seller', targetId: userId, targetType: 'customer',
      ip, userAgent,
    });

    return {
      success: true,
      message: created ? 'Customer created' : 'Customer added — an existing account with this email was linked',
      data: { _id: userId, name: user.name, email: user.email, phone: user.phone ?? null, createdAt: (user as any).createdAt, marketingSubscribed },
    };
  }

  /** CSV bulk import — every row goes through createStoreCustomer (same
   *  store scoping, activity log, no password); an existing account of THIS
   *  store with the same email is skipped, never duplicated. */
  async importStoreCustomers(sellerId: string, storeId: string, text: string, ip?: string, userAgent?: string, consentConfirmed = false) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, sellerId, isDelete: false }).select('_id').lean();
    if (!store) throw new UnauthorizedException('Store not found or unauthorized');
    const { userModel } = this.databaseService.repositories;
    const { posCustomerModel, storeCustomerMetaModel, addressModel } = this.databaseService.repositories;
    return importCustomersCsv(
      {
        exists: async (email) => !!(await userModel.exists({ storeId, email: String(email), isDelete: { $ne: true } })),
        create: async (dto) => {
          const res = await this.createStoreCustomer(sellerId, storeId, { name: dto.name, email: dto.email, phone: dto.phone, marketingConsent: dto.marketingConsent }, ip, userAgent);
          const userId = res.data._id;
          const now = new Date();
          const set: Record<string, unknown> = {};
          if (dto.tags) set.tags = dto.tags;
          if (dto.notes) set.notes = dto.notes;
          if (dto.smsConsent) Object.assign(set, { smsMarketingOptIn: true, smsMarketingConsentAt: now });
          if (dto.whatsappConsent) Object.assign(set, { whatsappMarketingOptIn: true, whatsappMarketingConsentAt: now });
          if (Object.keys(set).length) await storeCustomerMetaModel.updateOne({ storeId, userId }, { $set: set });
          // The customer's first saved address becomes their default, as at checkout.
          if (dto.address && !(await addressModel.exists({ userId, isDelete: false }))) {
            await addressModel.create({ userId, label: 'Home', ...dto.address, addressLine2: dto.address.addressLine2 ?? undefined, country: dto.address.country ?? undefined, isDefault: true });
          }
          return res;
        },
        shopExists: async (phone) => !!(await posCustomerModel.exists({ storeId, phone, isDelete: false })),
        createShop: async (dto) => {
          const consent = dto.smsConsent || dto.whatsappConsent;
          await posCustomerModel.create({
            storeId, name: dto.name, phone: dto.phone, email: null, address: dto.address, notes: dto.notes,
            smsMarketingConsent: dto.smsConsent, whatsappMarketingConsent: dto.whatsappConsent, marketingConsentAt: consent ? new Date() : null,
            userId: null, createdBy: sellerId, source: 'import',
          });
        },
      },
      text,
      { consentConfirmed },
    );
  }

  async getStoreCustomers(sellerId: string, storeId: string, query: any) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('You are not authorized to view this store\'s customers');

    const { orderModel } = this.databaseService.repositories;

    const page = parseInt(query.page) || 1;
    const limit = parseInt(query.limit) || 20;
    const skip = (page - 1) * limit;

    const sortableFields: Record<string, string> = {
      name: 'name', totalSpent: 'totalSpent', orderCount: 'orderCount',
      lastOrderAt: 'lastOrderAt', createdAt: 'createdAt',
    };
    const sortField = sortableFields[query.sortBy] || 'lastOrderAt';
    const sortDir = query.sortDir === 'asc' ? 1 : -1;

    const customerIds = await this.storeCustomerIdsFromOrders(storeId);
    const registeredIds = await this.storeCustomerRegisteredIds(storeId, customerIds);
    const knownEmails = await this.storeCustomerEmails(storeId, [...customerIds, ...registeredIds]);
    // `segmentId`: narrow the Customers list (and so its totals / bulk actions / export) to a saved segment of THIS store.
    let segment: CompiledSegment | undefined;
    if (typeof query.segmentId === 'string' && query.segmentId) {
      const seg: any = await this.databaseService.repositories.customerSegmentModel.findOne({ _id: query.segmentId, storeId }).select('filter').lean();
      if (!seg) throw new NotFoundException('Segment not found');
      segment = compileSegmentFilter(normalizeSegmentFilter(seg.filter));
    }
    const pipeline = this.buildStoreCustomersPipeline(storeId, customerIds, query, { includeSubscribers: true, knownEmails, segment, registeredIds });

    const [customers, [totals]] = await Promise.all([
      orderModel.aggregate([
        ...pipeline,
        // `_id` tie-break keeps pages stable when many rows share a sort value
        // (every subscriber-only row has a null lastOrderAt).
        { $sort: { [sortField]: sortDir, _id: 1 } },
        { $skip: skip },
        { $limit: limit },
        {
          $project: {
            _id: 1, name: 1, email: 1, phone: 1, createdAt: 1,
            orderCount: 1, totalSpent: 1, lastOrderAt: 1, segment: 1,
            tags: 1, notes: 1, isArchived: 1, marketingOptIn: 1, isErased: 1,
            smsMarketingOptIn: 1, whatsappMarketingOptIn: 1,
            marketingStatus: 1, marketingSource: 1, marketingConsentAt: 1, marketingUnsubscribedAt: 1,
            isSubscriberOnly: 1, accountEnabled: 1, signUpMethod: 1, lastSignInAt: 1,
          },
        },
      ]),
      orderModel.aggregate([
        ...pipeline,
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            totalOrders: { $sum: '$orderCount' },
            totalRevenue: { $sum: '$totalSpent' },
            subscribed: { $sum: { $cond: [{ $eq: ['$marketingStatus', 'subscribed'] }, 1, 0] } },
          },
        },
      ]),
    ]);

    const total = totals?.total ?? 0;

    return {
      success: true,
      data: {
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        summary: { totalOrders: totals?.totalOrders ?? 0, totalRevenue: totals?.totalRevenue ?? 0, subscribed: totals?.subscribed ?? 0 },
        customers: await this.withBookingStats(storeId, customers),
      },
    };
  }

  /** Appointments of the people on this page (count, what they paid, the latest one), so a customer who books shows it in Customers. */
  private async withBookingStats(storeId: string, rows: any[]): Promise<any[]> {
    // Clients who gave only a phone number have a placeholder login address (.invalid): never shown.
    rows = rows.map((r) => (typeof r.email === 'string' && r.email.toLowerCase().endsWith('.invalid') ? { ...r, email: '' } : r));
    const { bookingModel } = this.databaseService.repositories as any;
    const ids = rows.map((r) => String(r._id)).filter((id) => /^[a-f0-9]{24}$/i.test(id));
    if (!ids.length || !bookingModel) return rows;
    try {
      const stats: any[] = await bookingModel.aggregate([
        { $match: { storeId, buyerId: { $in: ids }, status: { $in: ['confirmed', 'completed', 'pending_payment', 'no_show'] } } },
        { $group: { _id: '$buyerId', count: { $sum: 1 }, spent: { $sum: { $ifNull: ['$amountPaid', 0] } }, last: { $max: '$date' } } },
      ]);
      const by = new Map(stats.map((x) => [String(x._id), x]));
      return rows.map((r) => {
        const b: any = by.get(String(r._id));
        return b ? { ...r, bookingCount: b.count, bookingSpent: Math.round(b.spent * 100) / 100, lastBookingAt: b.last } : { ...r, bookingCount: 0 };
      });
    } catch {
      return rows; // appointment figures are a bonus: never break the customer list over them
    }
  }

  /** Platform-admin variant of `getStoreCustomers` above — same pipeline and
   *  shape (so the admin panel and a seller's own Customers page can never
   *  disagree about who a store's customers are), but skips the
   *  `store.sellerId !== sellerId` ownership check since the caller here is
   *  platform admin, not the owning seller. Also surfaces `isBlocked` so the
   *  admin UI can show/toggle the per-store block state. */
  async getStoreCustomersAdmin(storeId: string, query: any) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');

    const { orderModel } = this.databaseService.repositories;

    const page = parseInt(query.page) || 1;
    const limit = parseInt(query.limit) || 20;
    const skip = (page - 1) * limit;

    const sortableFields: Record<string, string> = {
      name: 'name', totalSpent: 'totalSpent', orderCount: 'orderCount',
      lastOrderAt: 'lastOrderAt', createdAt: 'createdAt',
    };
    const sortField = sortableFields[query.sortBy] || 'lastOrderAt';
    const sortDir = query.sortDir === 'asc' ? 1 : -1;

    const customerIds = await this.storeCustomerIdsFromOrders(storeId);
    const registeredIds = await this.storeCustomerRegisteredIds(storeId, customerIds);
    const pipeline = this.buildStoreCustomersPipeline(storeId, customerIds, query, { registeredIds });

    const [customers, [totals]] = await Promise.all([
      orderModel.aggregate([
        ...pipeline,
        { $sort: { [sortField]: sortDir } },
        { $skip: skip },
        { $limit: limit },
        {
          $project: {
            _id: 1, name: 1, email: 1, phone: 1, createdAt: 1,
            orderCount: 1, totalSpent: 1, lastOrderAt: 1, segment: 1, isBlocked: 1,
          },
        },
      ]),
      orderModel.aggregate([
        ...pipeline,
        { $group: { _id: null, total: { $sum: 1 } } },
      ]),
    ]);

    return {
      success: true,
      data: {
        storeName: store.name,
        pagination: { page, limit, total: totals?.total ?? 0 },
        customers,
      },
    };
  }

  /** Blocks (or restores) one buyer from checking out at this one store only
   *  — platform-admin action, independent of AdminUsersService.suspend
   *  (that bans the buyer's whole account, platform-wide) and independent of
   *  the seller's other stores. Backed by the same per-store
   *  StoreCustomerMeta row the seller's own tags/notes/archive already live
   *  on. Enforced in CheckoutService.createCheckout. */
  async setCustomerBlockedAdmin(
    storeId: string,
    customerId: string,
    blocked: boolean,
    meta: { adminId: string; ip?: string; userAgent?: string },
  ) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');

    const { storeCustomerMetaModel } = this.databaseService.repositories;
    const known = await this.isKnownStoreCustomer(storeId, customerId);
    if (!known) throw new BadRequestException('This person is not a customer of this store');

    await storeCustomerMetaModel.findOneAndUpdate(
      { storeId, userId: customerId },
      { $set: { isBlocked: blocked }, $setOnInsert: { storeId, userId: customerId } },
      { upsert: true, setDefaultsOnInsert: true },
    );

    this.activityLogService.log({
      storeId,
      category: 'customers',
      action: blocked ? 'customer_blocked_by_admin' : 'customer_unblocked_by_admin',
      description: `Admin ${blocked ? 'blocked' : 'unblocked'} customer ${customerId} from store "${store.name}"`,
      actorId: meta.adminId,
      actorRole: 'admin',
      targetId: customerId,
      targetType: 'customer',
      ip: meta.ip,
      userAgent: meta.userAgent,
    });

    return { success: true, message: blocked ? 'Customer blocked from this store' : 'Customer unblocked from this store' };
  }

  /** CSV export of the same filtered set `getStoreCustomers` would return — capped so a huge store can't blow up memory on one request. */
  async exportStoreCustomers(sellerId: string, storeId: string, query: any): Promise<string> {
    const EXPORT_CAP = 5000;
    const result = await this.getStoreCustomers(sellerId, storeId, { ...query, page: 1, limit: EXPORT_CAP });
    const rows = result.data.customers as any[];

    const escape = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const marketingLabel: Record<string, string> = {
      subscribed: 'Subscribed', pending: 'Pending', unsubscribed: 'Unsubscribed', not_subscribed: 'Not subscribed',
    };
    // the provider name as the sign-in recorded it (google, facebook, any future one) — never a fixed list
    const accountLabel = (m?: string | null) => (m ? m.charAt(0).toUpperCase() + m.slice(1) : 'email');
    const header = ['Name', 'Email', 'Phone', 'Email Marketing', 'Account', 'Segment', 'Orders', 'Total Spent', 'Last Order', 'Member Since', 'Tags'];
    const lines = [header.map(escape).join(',')];
    for (const c of rows) {
      lines.push([
        c.name, c.email, c.phone, marketingLabel[c.marketingStatus] ?? 'Not subscribed',
        c.accountEnabled ? 'Signed up with ' + accountLabel(c.signUpMethod) : 'Not signed in', c.segment, c.orderCount, c.totalSpent,
        c.lastOrderAt ? new Date(c.lastOrderAt).toISOString() : '',
        c.createdAt ? new Date(c.createdAt).toISOString() : '',
        (c.tags ?? []).join('; '),
      ].map(escape).join(','));
    }
    return lines.join('\n');
  }

  /** Resolves the subset of a seller's requested customer ids that this
   *  store actually knows (an order OR a real `StoreCustomerMeta` row —
   *  same `isKnownStoreCustomer` definition every other customer mutation
   *  now uses), generalized for bulk endpoints. */
  private async resolveStoreCustomerIds(storeId: string, customerIds: string[]) {
    const ids = [...new Set((customerIds ?? []).filter(Boolean))];
    if (!ids.length) throw new BadRequestException('customerIds is required');
    const { storeCustomerMetaModel, userModel } = this.databaseService.repositories;
    const [orderIds, metaIds, registeredIds] = await Promise.all([
      this.storeCustomerIdsFromOrders(storeId, ids),
      storeCustomerMetaModel.distinct('userId', { userId: { $in: ids }, storeId }),
      listRegisteredCustomerIds(userModel, storeId, { only: ids }),
    ]);
    const validIds = [...new Set([...orderIds, ...metaIds, ...registeredIds])];
    if (!validIds.length) throw new BadRequestException('None of the selected customers belong to this store');
    return validIds;
  }

  /** Shopify "Merge customers": the secondary profile is merged INTO the primary one. Its orders count for the primary
   *  (`Order.customerId`; who may open an order stays on `userId`), tags and notes are combined, and the secondary row is
   *  archived with `mergedInto` so it never shows as a second customer. Refused (like Shopify) when either one holds store
   *  credit. Orders that also belong to another store are left alone and counted in `skippedOrders`. Cannot be undone. */
  async mergeStoreCustomers(
    sellerId: string, storeId: string, dto: { primaryId: string; secondaryId: string }, ip?: string, userAgent?: string,
  ) {
    const { storeModel, orderModel, storeCustomerMetaModel, storeCreditTransactionModel } = this.databaseService.repositories;
    const store = await storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException("You are not authorized to edit this store's customers");

    const primaryId = String(dto.primaryId ?? '');
    const secondaryId = String(dto.secondaryId ?? '');
    if (!/^[a-f0-9]{24}$/i.test(primaryId) || !/^[a-f0-9]{24}$/i.test(secondaryId)) throw new BadRequestException('Pick two customers to merge');
    if (primaryId === secondaryId) throw new BadRequestException('Pick two different customers');

    const [primaryKnown, secondaryKnown] = await Promise.all([
      this.isKnownStoreCustomer(storeId, primaryId),
      this.isKnownStoreCustomer(storeId, secondaryId),
    ]);
    if (!primaryKnown || !secondaryKnown) throw new BadRequestException('Both people must be customers of this store');

    const [primaryMeta, secondaryMeta, hasCredit] = await Promise.all([
      storeCustomerMetaModel.findOne({ storeId, userId: primaryId }).lean(),
      storeCustomerMetaModel.findOne({ storeId, userId: secondaryId }).lean(),
      storeCreditTransactionModel.exists({ storeId, customerId: { $in: [primaryId, secondaryId] }, remaining: { $gt: 0 } }),
    ]);
    if ((primaryMeta as any)?.mergedInto) throw new BadRequestException('The customer you are keeping was already merged into someone else');
    if (hasCredit) throw new BadRequestException('Customers with store credit cannot be merged. Use up or remove their store credit first.');

    const mine = { isDelete: false, 'sellerOrders.storeId': storeId, $or: [{ userId: secondaryId }, { customerId: secondaryId }] };
    const onlyThisStore = { sellerOrders: { $not: { $elemMatch: { storeId: { $ne: storeId } } } } };
    const [movable, all] = await Promise.all([orderModel.countDocuments({ ...mine, ...onlyThisStore }), orderModel.countDocuments(mine)]);
    await orderModel.updateMany({ ...mine, ...onlyThisStore }, { $set: { customerId: primaryId } });

    const pm: any = primaryMeta ?? {};
    const sm: any = secondaryMeta ?? {};
    const tags = [...new Set([...(pm.tags ?? []), ...(sm.tags ?? [])])];
    const noteParts = [pm.notes, sm.notes].map((n: unknown) => String(n ?? '').trim()).filter(Boolean);
    const notes = noteParts.length === 2 && noteParts[0] === noteParts[1] ? noteParts[0] : noteParts.join('\n\n');
    await storeCustomerMetaModel.updateOne(
      { storeId, userId: primaryId },
      { $set: { tags, notes, ...(sm.isBlocked ? { isBlocked: true } : {}), ...(sm.taxExempt ? { taxExempt: true } : {}) }, $setOnInsert: { storeId, userId: primaryId } },
      { upsert: true, setDefaultsOnInsert: true },
    );
    await storeCustomerMetaModel.updateOne(
      { storeId, userId: secondaryId },
      { $set: { isArchived: true, mergedInto: primaryId }, $setOnInsert: { storeId, userId: secondaryId } },
      { upsert: true, setDefaultsOnInsert: true },
    );
    // anyone already merged into the secondary now points at the primary
    await storeCustomerMetaModel.updateMany({ storeId, mergedInto: secondaryId }, { $set: { mergedInto: primaryId } });

    this.activityLogService.log({
      storeId,
      category: 'customers',
      action: 'customers_merged',
      description: `Merged customer ${secondaryId} into ${primaryId} (${movable} order${movable === 1 ? '' : 's'} moved)`,
      actorId: sellerId,
      actorRole: 'seller',
      targetId: primaryId,
      targetType: 'customer',
      ip,
      userAgent,
    });

    return {
      success: true,
      message: 'Customers merged',
      data: { primaryId, secondaryId, movedOrders: movable, skippedOrders: all - movable },
    };
  }

  async bulkTagCustomers(
    sellerId: string, storeId: string,
    dto: { customerIds: string[]; addTags?: string[]; removeTags?: string[] },
    ip?: string, userAgent?: string,
  ) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('You are not authorized to edit this store\'s customers');

    const addTags = (dto.addTags ?? []).map((t) => t.trim()).filter(Boolean);
    const removeTags = (dto.removeTags ?? []).map((t) => t.trim()).filter(Boolean);
    if (!addTags.length && !removeTags.length) throw new BadRequestException('addTags or removeTags is required');

    const validIds = await this.resolveStoreCustomerIds(storeId, dto.customerIds);
    const { storeCustomerMetaModel } = this.databaseService.repositories;

    await storeCustomerMetaModel.bulkWrite(validIds.map((userId) => ({
      updateOne: {
        filter: { storeId, userId },
        update: {
          ...(addTags.length ? { $addToSet: { tags: { $each: addTags } } } : {}),
          ...(removeTags.length ? { $pullAll: { tags: removeTags } } : {}),
          $setOnInsert: { storeId, userId },
        },
        upsert: true,
      },
    })));

    // $addToSet can push past the 20-tag cap the single-customer endpoint
    // enforces up front — trim any row that exceeded it in one follow-up pass.
    await storeCustomerMetaModel.updateMany(
      { storeId, userId: { $in: validIds }, $expr: { $gt: [{ $size: '$tags' }, 20] } },
      [{ $set: { tags: { $slice: ['$tags', 20] } } }], { updatePipeline: true });

    this.activityLogService.log({
      storeId, category: 'customers', action: 'customers_bulk_tagged',
      description: `Bulk-updated tags for ${validIds.length} customer(s)`
        + (addTags.length ? ` (+${addTags.join(', ')})` : '')
        + (removeTags.length ? ` (-${removeTags.join(', ')})` : ''),
      actorId: sellerId, actorRole: 'seller', ip, userAgent,
    });

    return { success: true, message: `Updated tags for ${validIds.length} customer(s)`, data: { updated: validIds.length } };
  }

  async bulkArchiveCustomers(
    sellerId: string, storeId: string,
    dto: { customerIds: string[]; archived: boolean },
    ip?: string, userAgent?: string,
  ) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('You are not authorized to edit this store\'s customers');

    const validIds = await this.resolveStoreCustomerIds(storeId, dto.customerIds);
    const { storeCustomerMetaModel } = this.databaseService.repositories;
    const archived = !!dto.archived;

    await storeCustomerMetaModel.bulkWrite(validIds.map((userId) => ({
      updateOne: {
        filter: { storeId, userId },
        update: { $set: { isArchived: archived }, $setOnInsert: { storeId, userId } },
        upsert: true,
      },
    })));

    this.activityLogService.log({
      storeId, category: 'customers', action: archived ? 'customers_bulk_archived' : 'customers_bulk_restored',
      description: `${archived ? 'Archived' : 'Restored'} ${validIds.length} customer(s)`,
      actorId: sellerId, actorRole: 'seller', ip, userAgent,
    });

    return { success: true, message: `${archived ? 'Archived' : 'Restored'} ${validIds.length} customer(s)`, data: { updated: validIds.length } };
  }

  /** Bulk "Subscribe / Unsubscribe from email marketing" for the Customers
   *  table. Same consent rules as the single toggle: a customer who is
   *  unsubscribed or has not confirmed is never re-subscribed (counted in
   *  `skipped`); unsubscribing also cancels a pending sign-up. Accepts
   *  subscriber-only ids (`sub:<id>`) next to real customer ids. */
  async bulkSetCustomerMarketing(
    sellerId: string, storeId: string,
    dto: { customerIds: string[]; subscribed: boolean },
    ip?: string, userAgent?: string,
  ) {
    const { storeModel, userModel, storeCustomerMetaModel, newsletterSubscriberModel } = this.databaseService.repositories;
    const store = await storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('You are not authorized to edit this store\'s customers');

    const requested = [...new Set((dto.customerIds ?? []).map(String).filter(Boolean))];
    if (!requested.length) throw new BadRequestException('customerIds is required');
    if (requested.length > 1000) throw new BadRequestException('Select at most 1000 customers at a time');
    const subscribed = !!dto.subscribed;

    const subscriberIds = requested.filter((id) => id.startsWith('sub:')).map((id) => id.slice(4)).filter((id) => /^[a-f0-9]{24}$/i.test(id));
    const userIdsRaw = requested.filter((id) => !id.startsWith('sub:'));
    const userIds = userIdsRaw.length ? await this.resolveStoreCustomerIds(storeId, userIdsRaw) : [];
    if (!userIds.length && !subscriberIds.length) throw new BadRequestException('None of the selected customers belong to this store');

    // email -> account id (when there is one)
    const targets = new Map<string, string | null>();
    if (userIds.length) {
      const users = await userModel.find({ _id: { $in: userIds } }).select('email contactEmail isGuest').lean();
      for (const u of users as any[]) {
        const email = String(u.isGuest ? u.contactEmail || u.email : u.email || '').toLowerCase();
        if (email) targets.set(email, String(u._id));
      }
    }
    if (subscriberIds.length) {
      const rows = await newsletterSubscriberModel.find({ _id: { $in: subscriberIds }, storeId }).select('email').lean();
      for (const r of rows as any[]) if (!targets.has(r.email)) targets.set(r.email, null);
    }

    const existing = await newsletterSubscriberModel
      .find({ storeId, email: { $in: [...targets.keys()] } })
      .select('email isActive pendingConfirmation').lean();
    const rowByEmail = new Map((existing as any[]).map((r) => [r.email, r]));

    let updated = 0;
    let skipped = 0;
    const changedUserIds: string[] = [];
    for (const [email, userId] of targets) {
      const row: any = rowByEmail.get(email);
      if (subscribed) {
        if (row?.isActive) continue; // already subscribed — nothing to do, not a skip
        if (row) { skipped++; continue; } // opted out or unconfirmed: only the customer can opt in
        await setMarketingConsent(newsletterSubscriberModel, { storeId, email, subscribed: true, source: 'seller', userId });
        updated++;
        if (userId) changedUserIds.push(userId);
      } else {
        if (!row || (!row.isActive && !row.pendingConfirmation)) continue; // nothing to switch off
        if (row.pendingConfirmation && !row.isActive) {
          await newsletterSubscriberModel.updateOne({ storeId, email }, { $set: { pendingConfirmation: false, confirmToken: null, unsubscribedAt: new Date() } });
        } else {
          await setMarketingConsent(newsletterSubscriberModel, { storeId, email, subscribed: false, source: 'seller', userId });
        }
        updated++;
        if (userId) changedUserIds.push(userId);
      }
    }

    if (changedUserIds.length) {
      await storeCustomerMetaModel.updateMany({ storeId, userId: { $in: changedUserIds } }, { $set: { marketingOptIn: subscribed } });
    }

    this.activityLogService.log({
      storeId, category: 'customers', action: subscribed ? 'customers_bulk_subscribed' : 'customers_bulk_unsubscribed',
      description: `${subscribed ? 'Subscribed' : 'Unsubscribed'} ${updated} customer(s) ${subscribed ? 'to' : 'from'} email marketing${skipped ? ` (${skipped} skipped: they opted out or have not confirmed)` : ''}`,
      actorId: sellerId, actorRole: 'seller', ip, userAgent,
    });

    return {
      success: true,
      message: `${subscribed ? 'Subscribed' : 'Unsubscribed'} ${updated} customer(s)${skipped ? `, ${skipped} skipped` : ''}`,
      data: { updated, skipped },
    };
  }

  async updateStoreCustomer(
    sellerId: string,
    storeId: string,
    customerId: string,
    dto: UpdateStoreCustomerDto,
    ip?: string,
    userAgent?: string,
  ) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('You are not authorized to edit this store\'s customers');

    const { userModel } = this.databaseService.repositories;

    const known = await this.isKnownStoreCustomer(storeId, customerId);
    if (!known) throw new BadRequestException('This person is not a customer of this store');

    const update: any = {};
    if (dto.name !== undefined) update.name = dto.name;
    if (dto.phone !== undefined) update.phone = dto.phone;
    if (dto.email !== undefined) {
      update.email = dto.email;
      update.isVerified = false; // new email hasn't gone through OTP yet
    }

    if (Object.keys(update).length === 0) throw new BadRequestException('Nothing to update');

    const customer = await userModel
      .findByIdAndUpdate(customerId, update, { new: true, runValidators: true })
      .select('-password -otp -otpExpiresAt');

    if (!customer) throw new NotFoundException('Customer not found');

    // A changed email resets `isVerified`, which is what makes an order-less registered buyer show up in the list;
    // the seller touching the profile makes them a permanent customer row (same as tagging / noting).
    if (update.email !== undefined) {
      await this.databaseService.repositories.storeCustomerMetaModel.updateOne(
        { storeId, userId: customerId },
        { $setOnInsert: { storeId, userId: customerId } },
        { upsert: true, setDefaultsOnInsert: true },
      );
    }

    this.activityLogService.log({
      storeId,
      category: 'customers',
      action: 'customer_profile_updated',
      description: `${(customer as any).name} — updated ${Object.keys(update).filter((k) => k !== 'isVerified').join(', ')}`,
      actorId: sellerId,
      actorRole: 'seller',
      targetId: customerId,
      targetType: 'customer',
      ip,
      userAgent,
    });

    return { success: true, message: 'Customer updated', data: customer };
  }

  /** Seller-private tags/notes about a buyer, scoped to this one store — see StoreCustomerMeta's doc comment. Upserts since most customers won't have a meta row yet. */
  async updateStoreCustomerMeta(
    sellerId: string,
    storeId: string,
    customerId: string,
    dto: { tags?: string[]; notes?: string; marketingOptIn?: boolean; taxExempt?: boolean },
    ip?: string,
    userAgent?: string,
  ) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('You are not authorized to edit this store\'s customers');

    const { storeCustomerMetaModel } = this.databaseService.repositories;
    const known = await this.isKnownStoreCustomer(storeId, customerId);
    if (!known) throw new BadRequestException('This person is not a customer of this store');

    const { newsletterSubscriberModel } = this.databaseService.repositories;
    const set: Record<string, unknown> = {};
    if (dto.tags !== undefined) set.tags = dto.tags.slice(0, 20).map((t) => t.trim()).filter(Boolean);
    if (dto.notes !== undefined) set.notes = dto.notes.slice(0, 2000);
    if (dto.taxExempt !== undefined) set.taxExempt = dto.taxExempt === true;
    if (dto.marketingOptIn !== undefined) set.marketingOptIn = !!dto.marketingOptIn;
    if (Object.keys(set).length === 0) throw new BadRequestException('Nothing to update');

    // Consent is the customer's to give back: a seller may add someone who
    // never agreed, or switch a subscriber off, but must not re-subscribe
    // someone who opted out themselves or never confirmed (same rule as the
    // old Subscribers screen and Shopify). Checked BEFORE anything is written.
    let marketingRow: any = null;
    let customerEmail: string | null = null;
    if (dto.marketingOptIn !== undefined) {
      const customer = await this.databaseService.repositories.userModel.findById(customerId).select('email contactEmail isGuest').lean();
      customerEmail = ((customer as any)?.isGuest ? (customer as any)?.contactEmail || (customer as any)?.email : (customer as any)?.email)?.toLowerCase() ?? null;
      if (customerEmail) {
        marketingRow = await newsletterSubscriberModel.findOne({ storeId, email: customerEmail }).select('isActive pendingConfirmation').lean();
        if (dto.marketingOptIn && marketingRow && !marketingRow.isActive) {
          throw new BadRequestException(marketingRow.pendingConfirmation
            ? 'This customer has not confirmed their subscription yet. They need to click the link in the confirmation email.'
            : 'This customer is unsubscribed. Only they can re-subscribe (e.g. from your storefront).');
        }
      }
    }

    const meta = await storeCustomerMetaModel.findOneAndUpdate(
      { storeId, userId: customerId },
      { $set: set, $setOnInsert: { storeId, userId: customerId } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );

    // The subscriber row is what campaigns actually read — the meta flag is
    // only its mirror (see NewsletterSubscriber's doc comment).
    if (dto.marketingOptIn !== undefined && customerEmail) {
      if (!dto.marketingOptIn && marketingRow?.pendingConfirmation && !marketingRow.isActive) {
        // Cancels a double opt-in that was never confirmed.
        await newsletterSubscriberModel.updateOne(
          { storeId, email: customerEmail },
          { $set: { pendingConfirmation: false, confirmToken: null, unsubscribedAt: new Date() } },
        );
      } else {
        await setMarketingConsent(newsletterSubscriberModel, {
          storeId,
          email: customerEmail,
          subscribed: !!dto.marketingOptIn,
          source: 'seller',
          userId: customerId,
        });
      }
    }

    this.activityLogService.log({
      storeId,
      category: 'customers',
      action: 'customer_meta_updated',
      description: `Updated ${Object.keys(set).join(', ')} for customer ${customerId}`,
      actorId: sellerId,
      actorRole: 'seller',
      targetId: customerId,
      targetType: 'customer',
      ip,
      userAgent,
    });

    const marketingStatus = dto.marketingOptIn === undefined
      ? undefined
      : dto.marketingOptIn ? 'subscribed' : marketingRow ? 'unsubscribed' : 'not_subscribed';

    return { success: true, message: 'Customer notes updated', data: { tags: meta.tags, notes: meta.notes, taxExempt: !!meta.taxExempt, marketingOptIn: meta.marketingOptIn, ...(marketingStatus ? { marketingStatus } : {}) } };
  }

  /** Real GDPR "right to access" — a downloadable bundle of everything THIS
   *  STORE holds about one customer: profile fields, this store's own
   *  seller-private tags/notes, every order they've placed at this store
   *  (with only this store's own slice of `sellerOrders` — never another
   *  store's portion of a hypothetical shared checkout), and every review
   *  they've left on this store's products. Deliberately does NOT reach into
   *  `Address`/other stores' orders/etc. — those aren't this store's data to
   *  export (see the shared-`User`-identity boundary this app already
   *  documents elsewhere: a buyer's account isn't owned by any one store). */
  async exportCustomerData(sellerId: string, storeId: string, customerId: string) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('You are not authorized to view this store\'s customers');

    const known = await this.isKnownStoreCustomer(storeId, customerId);
    if (!known) throw new BadRequestException('This person is not a customer of this store');

    const { userModel, storeCustomerMetaModel, orderModel, ratingModel } = this.databaseService.repositories;
    const [user, meta, orders, reviews] = await Promise.all([
      userModel.findById(customerId).select('name email contactEmail isGuest phone createdAt').lean(),
      storeCustomerMetaModel.findOne({ storeId, userId: customerId }).lean(),
      orderModel.find({ userId: customerId, 'sellerOrders.storeId': storeId, isDelete: false })
        .select('orderNumber createdAt currency shippingAddress sellerOrders').lean(),
      ratingModel.find({ userId: customerId, storeId, isDelete: false })
        .select('productId rating comments media isVerifiedPurchase createdAt').lean(),
    ]);
    if (!user) throw new NotFoundException('Customer not found');

    return {
      exportedAt: new Date().toISOString(),
      storeId,
      profile: { name: user.name, email: buyerEmail(user as any) ?? '', phone: user.phone ?? null, accountCreatedAt: (user as any).createdAt ?? null },
      storeSpecificData: {
        tags: meta?.tags ?? [],
        notes: meta?.notes ?? '',
        marketingOptIn: meta?.marketingOptIn ?? false,
        smsMarketingOptIn: (meta as any)?.smsMarketingOptIn ?? false,
        whatsappMarketingOptIn: (meta as any)?.whatsappMarketingOptIn ?? false,
      },
      orders: orders.map((o: any) => ({
        orderNumber: o.orderNumber,
        placedAt: o.createdAt,
        currency: o.currency,
        shippingAddress: o.shippingAddress ?? null,
        // Only this store's own slice — an order can in principle span
        // several stores' sellerOrders, and the other stores' portions
        // aren't this store's data to hand over.
        items: (o.sellerOrders ?? []).filter((so: any) => so.storeId === storeId),
      })),
      reviews: reviews.map((r: any) => ({
        productId: r.productId, rating: r.rating, comments: r.comments, media: r.media,
        isVerifiedPurchase: r.isVerifiedPurchase, createdAt: r.createdAt,
      })),
    };
  }

  /** Real GDPR "right to erasure" — scoped honestly to what this ONE store
   *  actually owns, not the buyer's shared platform identity. This app's own
   *  documented architecture (see the marketplace-to-standalone-store pivot
   *  notes) is explicit that `User` is still ONE global account a buyer may
   *  use across many different stores' subdomains — silently scrubbing
   *  `User.name`/`email`/`phone` here would break that same person's login
   *  and history at every OTHER store they shop at, which a single store's
   *  seller has no right to do. So erasure here touches only:
   *  (1) this store's own `StoreCustomerMeta` (tags/notes, flagged erased),
   *  (2) this store's own snapshotted `Order.shippingAddress` PII — and only
   *  on orders that are genuinely single-store (every `sellerOrders[]` entry
   *  belongs to this store), so a legacy multi-store order's shared address
   *  field is never touched on another store's behalf without their own
   *  request. Order totals/line items are deliberately left intact — those
   *  are financial records this store may have a legal duty to retain, and
   *  they aren't personally-identifying once the name/address are gone. */
  async eraseCustomerData(sellerId: string, storeId: string, customerId: string, ip?: string, userAgent?: string) {
    const store = await this.databaseService.repositories.storeModel.findOne({ _id: storeId, isDelete: false });
    if (!store) throw new NotFoundException('Store not found');
    if (store.sellerId !== sellerId) throw new UnauthorizedException('You are not authorized to edit this store\'s customers');

    const known = await this.isKnownStoreCustomer(storeId, customerId);
    if (!known) throw new BadRequestException('This person is not a customer of this store');

    const { storeCustomerMetaModel, orderModel } = this.databaseService.repositories;

    await storeCustomerMetaModel.updateOne(
      { storeId, userId: customerId },
      { $set: { tags: [], notes: '', isErased: true, erasedAt: new Date(), marketingOptIn: false }, $setOnInsert: { storeId, userId: customerId } },
      { upsert: true },
    );

    // This store's subscriber row holds the email + consent history — store
    // data, so it goes too (the platform's own list, storeId null, is not
    // this store's to erase).
    const erasedUser: any = await this.databaseService.repositories.userModel.findById(customerId).select('email contactEmail').lean();
    // A guest's `email` is a made-up login; the address they really typed is `contactEmail`.
    const erasedEmails = [...new Set([erasedUser?.email, erasedUser?.contactEmail].filter(Boolean).map((e: string) => e.toLowerCase()))];
    if (erasedEmails.length) {
      await this.databaseService.repositories.newsletterSubscriberModel.deleteMany({ storeId, email: { $in: erasedEmails } });
    }

    const singleStoreOrders = await orderModel.find({ userId: customerId, 'sellerOrders.storeId': storeId, isDelete: false })
      .select('_id sellerOrders shippingAddress').lean();
    const eraseIds = singleStoreOrders
      // Digital-only orders have `shippingAddress: null` — a dotted-path
      // `$set` below would error against a null parent, so those are
      // correctly excluded (nothing to redact on them anyway).
      .filter((o: any) => o.shippingAddress != null && (o.sellerOrders ?? []).every((so: any) => so.storeId === storeId))
      .map((o: any) => o._id);

    let ordersScrubbed = 0;
    if (eraseIds.length) {
      const res = await orderModel.updateMany(
        { _id: { $in: eraseIds } },
        { $set: {
          'shippingAddress.recipientName': 'Redacted Customer',
          'shippingAddress.phoneNumber': 'REDACTED',
          'shippingAddress.addressLine1': 'REDACTED',
          'shippingAddress.addressLine2': null,
        } },
      );
      ordersScrubbed = res.modifiedCount ?? 0;
    }

    this.activityLogService.log({
      storeId, category: 'customers', action: 'customer_data_erased',
      description: `Erased this store's personal data for customer ${customerId} (${ordersScrubbed} order${ordersScrubbed === 1 ? '' : 's'} redacted)`,
      actorId: sellerId, actorRole: 'seller', targetId: customerId, targetType: 'customer',
      ip, userAgent,
    });

    return {
      success: true,
      message: `Erased this store's personal data for this customer (${ordersScrubbed} order${ordersScrubbed === 1 ? '' : 's'} redacted). Their account itself is untouched — it's shared with other stores, not owned by this one.`,
      data: { isErased: true, ordersScrubbed },
    };
  }
}