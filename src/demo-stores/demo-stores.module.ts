/* eslint-disable prettier/prettier */
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { AdminConfigModule } from '../admin-config/admin-config.module';
import { StoreThemeModule } from '../store-theme/store-theme.module';
import { StorePagesModule } from '../store-pages/store-pages.module';
import { StoreBlogModule } from '../store-blog/store-blog.module';
import { BookingsModule } from '../bookings/bookings.module';
import { MembershipsModule } from '../memberships/memberships.module';
import { ServiceProvider, ServiceProviderSchema } from '../bookings/schemas/service-provider.schema';
import { BookingSettings, BookingSettingsSchema } from '../bookings/schemas/booking-settings.schema';
import { BookingReview, BookingReviewSchema } from '../bookings/schemas/booking-review.schema';
import { DemoStoresController } from './demo-stores.controller';
import { DemoStoresService } from './demo-stores.service';

// PlatformPlansModule is @Global(): SellerPlatformSubscriptionsService needs no import here.
@Module({
  imports: [
    AuthModule, RedisModule, AdminConfigModule, StoreThemeModule, StorePagesModule, StoreBlogModule, BookingsModule, MembershipsModule,
    MongooseModule.forFeature([{ name: ServiceProvider.name, schema: ServiceProviderSchema }, { name: BookingSettings.name, schema: BookingSettingsSchema }, { name: BookingReview.name, schema: BookingReviewSchema }]),
  ],
  controllers: [DemoStoresController],
  providers: [DemoStoresService],
})
export class DemoStoresModule {}
