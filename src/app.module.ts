import { MerchandisingModule } from './merchandising/merchandising.module';
import { CustomerSegmentsModule } from './customer-segments/customer-segments.module';
import { MarketingCampaignsModule } from './marketing-campaigns/marketing-campaigns.module';
import { SignupFormsModule } from './signup-forms/signup-forms.module';
import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { isDevThrottleDisabled } from './common/dev-mail-sink.util';
import { FriendlyThrottlerGuard } from './common/friendly-throttler.guard';
import { RedisThrottlerStorage } from './common/redis-throttler.storage';
import { RedisModule } from './redis/redis.module';
import { RedisService } from './redis/redis.service';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { DatabaseModule } from './database/database.module';
import { AuthModule } from './auth/auth.module';
import { categoryModule } from './categories/categories.module';
import { ProductsModule } from './products/product.module';
import { ProductVariantsModule } from './product-variants/product-variants.module';
import { ProductsBulkModule } from './products-bulk/products-bulk.module';
import { CartModule } from './cart/cart.module';
import { AddressModule } from './address/address.module';
import { UsersModule } from './users/users.module';
import { OtpModule } from './otp/otp.module';
import { UploadModule } from './upload/upload.module';
import { BannersModule } from './banner/banner.module';
import { FaqModule } from './faqs/faq.module';
import { NewsletterModule } from './newsletter/newsletter.module';
import { ContactModule } from './contact/contact.module';
import { TestimonialsModule } from './testimonials/testimonials.module';
import { RefundRequestModule } from './refund-request/refund-request.module';
import { CheckoutModule } from './checkout/checkout.modoule';
import { OrdersModule } from './orders/orders.module';
import { PaymentModule } from './payment/payment.module';
import { KybModule } from './kyb/kyb.module';
import { JobLeaseModule } from './common/job-lease/job-lease.module';
import { PaymentsCoreModule } from './payments-core/payments-core.module';
import { StoreModule } from './store/store.module';
import { InventoryModule } from './inventory/inventory.module';
import { RatingModule } from './rating/rating.module';
import { SearchModule } from './search/search.module';
import { PosModule } from './pos/pos.module';
import { AccountDeletionModule } from './account-deletion/account-deletion.module';
import { MessagingModule } from './messaging/messaging.module';
import { FinanceModule } from './finance/finance.module';
import { SubscriptionsModule } from './subscriptions/subscriptions.module';
import { SchedulerModule } from './scheduler/scheduler.module';
import { ActivityLogModule } from './activity-log/activity-log.module';
import { AdminTeamModule } from './admin-team/admin-team.module';
import { MarketingModule } from './marketing/marketing.module';
import { LoyaltyModule } from './loyalty/loyalty.module';
import { GiftCardsModule } from './gift-cards/gift-cards.module';
import { StoreCreditModule } from './store-credit/store-credit.module';
import { AbandonedCartModule } from './abandoned-cart/abandoned-cart.module';
import { EmailCampaignsModule } from './email-campaigns/email-campaigns.module';
import { AffiliateModule } from './affiliate/affiliate.module';
import { TrackingPixelsModule } from './tracking-pixels/tracking-pixels.module';
import { DiscountsModule } from './discounts/discounts.module';
import { CollectionsModule } from './collections/collections.module';
import { StripeConnectModule } from './stripe-connect/stripe-connect.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { AdminAnalyticsModule } from './admin-analytics/admin-analytics.module';
// Phase 11 — Alerts & Insights. A separate top-level module (not folded
// into AdminAnalyticsModule) purely to avoid a circular import — see
// platform-alerts.module.ts's own comment.
import { PlatformAlertsModule } from './platform-alerts/platform-alerts.module';
import { AdminFinanceModule } from './admin-finance/admin-finance.module';
import { QueueModule } from './queues/queue.module';
import { HealthModule } from './health/health.module';
import { PlatformPlansModule } from './platform-plans/platform-plans.module';
import { PlatformTaxModule } from './platform-tax/platform-tax.module';
import { StorefrontCachePurgeModule } from './storefront/storefront-cache-purge.service';
import { SeoModule } from './seo/seo.module';
import { IntegrationsModule } from './integrations/integrations.module';
import { CustomerSocialLoginModule } from './customer-social-login/customer-social-login.module';
import { AiTextModule } from './ai/ai-text.module';
import { NotificationsModule } from './notifications/notifications.module';
import { OrderDocumentsModule } from './order-documents/order-documents.module';
import { StoreTextTranslationsModule } from './store-text-translations/store-text-translations.module';
import { UiLocalesModule } from './ui-locales/ui-locales.module';
import { StoreBadgesModule } from './store-badges/store-badges.module';
import { AdminConfigModule } from './admin-config/admin-config.module';
import { AdminAnnouncementsModule } from './admin-announcements/admin-announcements.module';
import { AdminMarketplaceModule } from './admin-marketplace/admin-marketplace.module';
import { AdminSellerTrustModule } from './admin-seller-trust/admin-seller-trust.module';
import { SecurityModule } from './security/security.module';
import { AdminModerationModule } from './admin-moderation/admin-moderation.module';
import { AdminUsersModule } from './admin-users/admin-users.module';
import { AdminClientsModule } from './admin-clients/admin-clients.module';
import { AdminDigestModule } from './admin-digest/admin-digest.module';
import { SalesOpsModule } from './sales-ops/sales-ops.module';
import { PayrollModule } from './payroll/payroll.module';
import { CompanyBookModule } from './company-book/company-book.module';
import { ShopifyMigrationModule } from './shopify-migration/shopify-migration.module';
import { WooMigrationModule } from './woo-migration/woo-migration.module';
import { PlanBankTransferModule } from './plan-bank-transfer/plan-bank-transfer.module';
import { CustomInvoicesModule } from './custom-invoices/custom-invoices.module';
import { SiteAnalyticsModule } from './site-analytics/site-analytics.module';
import { AdminMarketingModule } from './admin-marketing/admin-marketing.module';
import { ShippingZonesModule } from './shipping-zones/shipping-zones.module';
import { ShippingCarriersModule } from './shipping-carriers/shipping-carriers.module';
import { MediaLibraryModule } from './media-library/media-library.module';
import { DocumentsModule } from './documents/documents.module';
import { StoreBannerModule } from './store-banner/store-banner.module';
import { StoreThemeModule } from './store-theme/store-theme.module';
import { StorePagesModule } from './store-pages/store-pages.module';
import { AppsModule } from './apps/apps.module';
import { StoreFaqModule } from './store-faq/store-faq.module';
import { StoreChatSettingsModule } from './store-chat-settings/store-chat-settings.module';
import { MarketingFlowsModule } from './marketing-flows/marketing-flows.module';
import { PopupsBannersModule } from './popups-banners/popups-banners.module';
import { StoreFontsModule } from './store-fonts/store-fonts.module';
import { FbrDiModule } from './fbr-di/fbr-di.module';
import { DigitalAccessModule } from './digital-access/digital-access.module';
import { MembershipsModule } from './memberships/memberships.module';
import { LicensesModule } from './licenses/licenses.module';
import { B2BModule } from './b2b/b2b.module';
import { FulfillmentServicesModule } from './fulfillment-services/fulfillment.module';
import { SellingPlansModule } from './selling-plans/selling-plans.module';
import { CheckoutRulesModule } from './checkout-rules/checkout-rules.module';
import { ExperimentsModule } from './experiments/experiments.module';
import { AppPlatformModule } from './app-platform/app-platform.module';
import { KhataModule } from './khata/khata.module';
import { AccountingModule } from './accounting/accounting.module';
import { ProductFeedsModule } from './product-feeds/product-feeds.module';
import { MerchantApiModule } from './merchant-api/merchant-api.module';
import { SearchDiscoveryModule } from './search-discovery/search-discovery.module';
import { ProductQuestionsModule } from './product-questions/product-questions.module';
import { CodProtectionModule } from './cod-protection/cod-protection.module';
import { MessagingChannelsModule } from './messaging-channels/messaging-channels.module';
import { CoursesModule } from './courses/courses.module';
import { DashboardLayoutsModule } from './dashboard-layouts/dashboard-layouts.module';
import { SavedSectionsModule } from './saved-sections/saved-sections.module';
import { StoreSectionDefsModule } from './store-section-defs/store-section-defs.module';
import { StoreContactModule } from './store-contact/store-contact.module';
import { CollectionTemplateModule } from './collection-template/collection-template.module';
import { MetafieldsModule } from './metafields/metafields.module';
import { MetaobjectsModule } from './metaobjects/metaobjects.module';
import { MenusModule } from './menus/menus.module';
import { BrandsModule } from './brands/brands.module';
import { DraftOrdersModule } from './draft-orders/draft-orders.module';
import { StoreBlogModule } from './store-blog/store-blog.module';
import { DemoStoresModule } from './demo-stores/demo-stores.module';
import { PromotionsModule } from './promotions/promotions.module';
import { MarketsModule } from './markets/markets.module';
import { TranslationsModule } from './translations/translations.module';
import { ThemeCatalogModule } from './theme-catalog/theme-catalog.module';
import { CommissionRulesModule } from './commission-rules/commission-rules.module';
import { ManualPaymentsModule } from './manual-payments/manual-payments.module';
import { ExchangeRateModule } from './exchange-rate/exchange-rate.module';
import { OnboardingSlidesModule } from './onboarding-slides/onboarding-slides.module';
import { BookingsModule } from './bookings/bookings.module';
import { StoreAppRequestsModule } from './store-app-requests/store-app-requests.module';
import { PosPlansModule } from './pos-plans/pos-plans.module';
import { ProductViewsModule } from './product-views/product-views.module';
import { StorefrontAnalyticsModule } from './storefront-analytics/storefront-analytics.module';
import { StaffModule } from './staff/staff.module';
import { StockCountsModule } from './stock-counts/stock-counts.module';
import { AppI18nModule } from './i18n/i18n.module';

@Module({
  imports: [
    MerchandisingModule,
    CustomerSegmentsModule,
    MarketingCampaignsModule,
    SignupFormsModule,
    ConfigModule.forRoot({ isGlobal: true }),
    EventEmitterModule.forRoot(),
    ThrottlerModule.forRootAsync({
      imports: [RedisModule],
      inject: [RedisService],
      useFactory: (redis: RedisService) => ({
        // Platform-wide default: 100 req/min per IP. Endpoints that need a tighter
        // (payment/webhook) or looser (public browse) limit override via @Throttle().
        throttlers: [{ name: 'default', ttl: 60_000, limit: 100 }],
        // DEV-ONLY (never in production): DEV_DISABLE_THROTTLE=true so repeated local e2e runs don't hit the limiter.
        skipIf: () => isDevThrottleDisabled(),
        // THROTTLE_STORAGE=redis shares the counters between API instances (set it before running 2+ copies).
        storage: process.env.THROTTLE_STORAGE === 'redis' ? new RedisThrottlerStorage(redis) : undefined,
      }),
    }),
    DatabaseModule,
    QueueModule,
    NotificationsModule,
    OrderDocumentsModule,
    StoreTextTranslationsModule,
    UiLocalesModule,
    StoreBadgesModule,
    HealthModule,
    ActivityLogModule,
    AdminTeamModule,
    AuthModule,
    categoryModule,
    ProductsModule,
    ProductVariantsModule,
    ProductsBulkModule,
    CartModule,
    AddressModule,
    UsersModule,
    OtpModule,
    UploadModule,
    BannersModule,
    OnboardingSlidesModule,
    FaqModule,
    NewsletterModule,
    ContactModule,
    TestimonialsModule,
    RefundRequestModule,
    CheckoutModule,
    // checkoutModule,
    OrdersModule,
    // OrdersModule,
    PaymentModule,
    JobLeaseModule,
    KybModule,
    PaymentsCoreModule,
    // PaymentProcessingModule,
    StoreModule,
    InventoryModule,
    RatingModule,
    SearchModule,
    PosModule,
    AccountDeletionModule,
    MessagingModule,
    CommissionRulesModule,
    ManualPaymentsModule,
    FinanceModule,
    SubscriptionsModule,
    BookingsModule,
    PlatformPlansModule,
    PlatformTaxModule,
    StorefrontCachePurgeModule,
    AiTextModule,
    SchedulerModule,
    MarketingModule,
    LoyaltyModule,
    GiftCardsModule,
    StoreCreditModule,
    AbandonedCartModule,
    EmailCampaignsModule,
    AffiliateModule,
    TrackingPixelsModule,
    DiscountsModule,
    CollectionsModule,
    StripeConnectModule,
    AnalyticsModule,
    AdminAnalyticsModule,
    PlatformAlertsModule,
    AdminFinanceModule,
    SeoModule,
    IntegrationsModule,
    CustomerSocialLoginModule,
    AdminConfigModule,
    AdminAnnouncementsModule,
    AdminMarketplaceModule,
    AdminSellerTrustModule,
    SecurityModule,
    AdminModerationModule,
    AdminUsersModule,
    AdminClientsModule,
    AdminDigestModule,
    SalesOpsModule,
    PayrollModule,
    CompanyBookModule,
    ShopifyMigrationModule,
    WooMigrationModule,
    PlanBankTransferModule,
    CustomInvoicesModule,
    SiteAnalyticsModule,
    AdminMarketingModule,
    ShippingZonesModule,
    ShippingCarriersModule,
    MediaLibraryModule,
    DocumentsModule,
    StoreBannerModule,
    StoreThemeModule,
    StorePagesModule,
    AppsModule,
    StoreFaqModule,
    StoreChatSettingsModule,
    MarketingFlowsModule,
    PopupsBannersModule,
    StoreFontsModule,
    FbrDiModule,
    DigitalAccessModule,
    MembershipsModule,
    LicensesModule,
    B2BModule,
    FulfillmentServicesModule,
    SellingPlansModule,
    CheckoutRulesModule,
    ExperimentsModule,
    AppPlatformModule,
    KhataModule,
    AccountingModule,
    ProductFeedsModule,
    MerchantApiModule,
    SearchDiscoveryModule,
    ProductQuestionsModule,
    CodProtectionModule,
    MessagingChannelsModule,
    CoursesModule,
    DashboardLayoutsModule,
    SavedSectionsModule,
    StoreSectionDefsModule,
    StoreContactModule,
    CollectionTemplateModule,
    MetafieldsModule,
    MetaobjectsModule,
    MenusModule,
    BrandsModule,
    DraftOrdersModule,
    StoreBlogModule,
    DemoStoresModule,
    PromotionsModule,
    MarketsModule,
    TranslationsModule,
    ThemeCatalogModule,
    ExchangeRateModule,
    StoreAppRequestsModule,
    PosPlansModule,
    ProductViewsModule,
    StorefrontAnalyticsModule,
    StaffModule,
    StockCountsModule,
    AppI18nModule,
  ],
  controllers: [AppController],
  providers: [AppService, { provide: APP_GUARD, useClass: FriendlyThrottlerGuard }],
})
export class AppModule {}
