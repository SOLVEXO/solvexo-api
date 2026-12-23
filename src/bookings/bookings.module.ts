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
import { ServiceResource, ServiceResourceSchema } from './schemas/service-resource.schema';
import { BookingResourcesService } from './booking-resources.service';
import { BookingGoogleCalendarService } from './booking-google-calendar.service';
import { BookingDeparturesService } from './booking-departures.service';
import { ServiceDeparture, ServiceDepartureSchema } from './schemas/service-departure.schema';
import { BookingCalendarConnection, BookingCalendarConnectionSchema } from './schemas/booking-calendar-connection.schema';
import { UploadModule } from '../upload/upload.module';
import { ClientNote, ClientNoteSchema, WaitlistEntry, WaitlistEntrySchema } from './schemas/booking-extras.schema';
import { BookingClientsService } from './booking-clients.service';
import { BookingWaitlistService } from './booking-waitlist.service';
import { BookingReportsService } from './booking-reports.service';
import { BookingSettingsService } from './booking-settings.service';
import { BookingStartersService } from './booking-starters.service';
import { BookingFollowUpService } from './booking-followup.service';
import { BookingReviewsService } from './booking-reviews.service';
import { BookingPaymentsService } from './booking-payments.service';
import { BookingRunsService } from './booking-runs.service';
import { BookingAgentsService } from './booking-agents.service';
import { BookingSharesService } from './booking-shares.service';
import { BookingRetentionService } from './booking-retention.service';
import { BookingCouponsService } from './booking-coupons.service';
import { BookingJobsService } from './booking-jobs.service';
import { BookingQuotesService } from './booking-quotes.service';
import { BookingRentalsService } from './booking-rentals.service';
import { MerchantApiModule } from '../merchant-api/merchant-api.module';
import { BookingQuote, BookingQuoteSchema } from './schemas/booking-quote.schema';
import { BookingCoupon, BookingCouponSchema } from './schemas/booking-coupon.schema';
import { BookingAgent, BookingAgentSchema } from './schemas/booking-agent.schema';
import { BookingReview, BookingReviewSchema } from './schemas/booking-review.schema';
import { BookingSettings, BookingSettingsSchema } from './schemas/booking-settings.schema';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { FinanceModule } from '../finance/finance.module';
import { StripeConnectModule } from '../stripe-connect/stripe-connect.module';

// RedisModule is imported alongside AuthModule per this codebase's recurring
// bug note: any new module using JwtAuthGuard must also import RedisModule
// or guarded routes 500 at runtime. PaymentGatewayService is injected
// straight from the @Global() SubscriptionsModule (no import needed here).
@Module({
  imports: [AuthModule, RedisModule, UploadModule, MerchantApiModule, FinanceModule, StripeConnectModule, MongooseModule.forFeature([{ name: ServiceProvider.name, schema: ServiceProviderSchema }, { name: ServiceResource.name, schema: ServiceResourceSchema }, { name: ClientNote.name, schema: ClientNoteSchema }, { name: WaitlistEntry.name, schema: WaitlistEntrySchema }, { name: BookingSettings.name, schema: BookingSettingsSchema }, { name: BookingReview.name, schema: BookingReviewSchema }, { name: BookingCalendarConnection.name, schema: BookingCalendarConnectionSchema }, { name: ServiceDeparture.name, schema: ServiceDepartureSchema }, { name: BookingAgent.name, schema: BookingAgentSchema }, { name: BookingCoupon.name, schema: BookingCouponSchema }, { name: BookingQuote.name, schema: BookingQuoteSchema }])],
  controllers: [BookingsController],
  providers: [BookableServicesService, BookingsService, BookingMailerService, BookingSlotsService, BookingProvidersService, BookingResourcesService, BookingClientsService, BookingWaitlistService, BookingReportsService, BookingSettingsService, BookingStartersService, BookingFollowUpService, BookingReviewsService, BookingGoogleCalendarService, BookingDeparturesService, BookingPaymentsService, BookingRunsService, BookingAgentsService, BookingSharesService, BookingRetentionService, BookingCouponsService, BookingJobsService, BookingQuotesService, BookingRentalsService],
  // Exported so SchedulerModule can inject BookingsService for the
  // completePastBookings/expirePackagePurchases/sendBookingReminders cron jobs.
  exports: [BookingsService, BookingRentalsService, BookingFollowUpService, BookingPaymentsService, BookingRunsService, BookingRetentionService, BookableServicesService, BookingProvidersService, BookingSettingsService, BookingReviewsService],
})
export class BookingsModule {}
