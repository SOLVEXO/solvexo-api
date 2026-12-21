// import { Module } from '@nestjs/common';
// import { checkoutService } from './checkout.service';
// import { checkoutController } from './checkout.controller';
// import { DatabaseModule } from '@/database/database.module';
// import { AuthModule } from '@/auth/auth.module';
// import { RedisModule } from '@/redis/redis.module';

// @Module({
//   imports: [AuthModule, RedisModule],
//   controllers: [checkoutController],
//   providers: [checkoutService],
//   exports: [checkoutService],
// })
// export class checkoutModule {}

import { Module } from '@nestjs/common';
import { CheckoutService } from './checkout.service';
import { CheckoutController } from './checkout.controller';
import { AuthModule } from '@/auth/auth.module';
import { RedisModule } from '@/redis/redis.module';
import { MarketingModule } from '@/marketing/marketing.module';
import { AdminConfigModule } from '@/admin-config/admin-config.module';
import { ExchangeRateModule } from '@/exchange-rate/exchange-rate.module';
import { GiftCardsModule } from '@/gift-cards/gift-cards.module';
import { DiscountsModule } from '@/discounts/discounts.module';
import { IntegrationsModule } from '@/integrations/integrations.module';
import { StripeConnectModule } from '@/stripe-connect/stripe-connect.module';
import { ShippingZonesModule } from '@/shipping-zones/shipping-zones.module';
import { MarketsModule } from '@/markets/markets.module';
import { CustomerSegmentsModule } from '@/customer-segments/customer-segments.module';
import { B2BModule } from '@/b2b/b2b.module';
import { LicensesModule } from '@/licenses/licenses.module';
import { TicketsModule } from '@/tickets/tickets.module';
import { CodProtectionModule } from '@/cod-protection/cod-protection.module';
import { MembershipsModule } from '@/memberships/memberships.module';

@Module({
  imports: [AuthModule, RedisModule, MarketingModule, AdminConfigModule, ExchangeRateModule, GiftCardsModule, DiscountsModule, IntegrationsModule, StripeConnectModule, ShippingZonesModule, MarketsModule, CustomerSegmentsModule, B2BModule, CodProtectionModule, LicensesModule, MembershipsModule, TicketsModule],
  controllers: [CheckoutController],
  providers: [CheckoutService],
  exports: [CheckoutService],
})
export class CheckoutModule {}
