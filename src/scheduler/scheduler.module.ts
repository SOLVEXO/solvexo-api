import { ExperimentsModule } from '../experiments/experiments.module';
import { WooMigrationModule } from '../woo-migration/woo-migration.module';
import { ShopifyMigrationModule } from '../shopify-migration/shopify-migration.module';
import { MerchandisingModule } from '../merchandising/merchandising.module';
/* eslint-disable prettier/prettier */
import { MembershipsModule } from '../memberships/memberships.module';
import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { SchedulerService } from './scheduler.service';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';
import { FinanceModule } from '../finance/finance.module';
import { RedisModule } from '../redis/redis.module';
import { SeoModule } from '../seo/seo.module';
import { PromotionsModule } from '../promotions/promotions.module';
import { ExchangeRateModule } from '../exchange-rate/exchange-rate.module';
import { AdminFinanceModule } from '../admin-finance/admin-finance.module';
import { BookingsModule } from '../bookings/bookings.module';
import { IntegrationsModule } from '../integrations/integrations.module';
import { AbandonedCartModule } from '../abandoned-cart/abandoned-cart.module';
import { AnalyticsModule } from '../analytics/analytics.module';
import { EmailCampaignsModule } from '../email-campaigns/email-campaigns.module';
import { InventoryModule } from '../inventory/inventory.module';
import { PurchaseOrdersModule } from '../purchase-orders/purchase-orders.module';
import { DraftOrdersModule } from '../draft-orders/draft-orders.module';
import { OrdersModule } from '../orders/orders.module';
import { MarketingAutomationsModule } from '../marketing-automations/marketing-automations.module';
import { AdminAnnouncementsModule } from '../admin-announcements/admin-announcements.module';
import { MarketingFlowsModule } from '../marketing-flows/marketing-flows.module';
import { AuthModule } from '../auth/auth.module';
import { FbrDiModule } from '../fbr-di/fbr-di.module';
import { StoreModule } from '../store/store.module';
import { StorePagesModule } from '../store-pages/store-pages.module';
import { GiftCardsModule } from '../gift-cards/gift-cards.module';
import { SellerTrustModule } from '../seller-trust/seller-trust.module';
import { KycRetentionModule } from '../seller-trust/kyc-retention.module';

@Module({
  imports: [ScheduleModule.forRoot(), MerchandisingModule, SubscriptionsModule, FinanceModule, RedisModule, SeoModule, PromotionsModule, ExchangeRateModule, AdminFinanceModule, BookingsModule, IntegrationsModule, AbandonedCartModule, AnalyticsModule, EmailCampaignsModule, InventoryModule, PurchaseOrdersModule, DraftOrdersModule, OrdersModule, MarketingAutomationsModule, MarketingFlowsModule, AdminAnnouncementsModule, AuthModule, StoreModule, StorePagesModule, GiftCardsModule, MembershipsModule, FbrDiModule, SellerTrustModule, KycRetentionModule, WooMigrationModule, ShopifyMigrationModule, ExperimentsModule],
  providers: [SchedulerService],
})
export class SchedulerModule {}
