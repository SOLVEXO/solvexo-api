/* eslint-disable prettier/prettier */
import { Module } from '@nestjs/common';
import { BookingsController } from './bookings.controller';
import { BookableServicesService } from './bookable-services.service';
import { BookingsService } from './bookings.service';
import { BookingMailerService } from './booking-mailer.service';
import { BookingSlotsService } from './booking-slots.service';
import { BookingProvidersService } from './booking-providers.service';
import { MongooseModule } from '@nestjs/mongoose';
import { ServiceProvider, ServiceProviderSchema } from './schemas/service-provider.schema';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { FinanceModule } from '../finance/finance.module';
import { StripeConnectModule } from '../stripe-connect/stripe-connect.module';

// RedisModule is imported alongside AuthModule per this codebase's recurring
// bug note: any new module using JwtAuthGuard must also import RedisModule
// or guarded routes 500 at runtime. PaymentGatewayService is injected
// straight from the @Global() SubscriptionsModule (no import needed here).
@Module({
  imports: [AuthModule, RedisModule, FinanceModule, StripeConnectModule, MongooseModule.forFeature([{ name: ServiceProvider.name, schema: ServiceProviderSchema }])],
  controllers: [BookingsController],
  providers: [BookableServicesService, BookingsService, BookingMailerService, BookingSlotsService, BookingProvidersService],
  // Exported so SchedulerModule can inject BookingsService for the
  // completePastBookings/expirePackagePurchases/sendBookingReminders cron jobs.
  exports: [BookingsService],
})
export class BookingsModule {}
