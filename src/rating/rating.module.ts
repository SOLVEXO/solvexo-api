import { Module } from '@nestjs/common';
import { RatingService } from './rating.service';
import { ReviewRequestsService } from './review-requests.service';
import { RatingController } from './rating.controller';
import { AuthModule } from '../auth/auth.module';
import { DatabaseModule } from '../database/database.module';
import { RedisModule } from '../redis/redis.module';
import { MongooseModule } from '@nestjs/mongoose';
import { NotificationsModule } from '../notifications/notifications.module';
import { UploadModule } from '../upload/upload.module';
import { StorePagesModule } from '../store-pages/store-pages.module';
import { MessagingChannelsModule } from '../messaging-channels/messaging-channels.module';
import { ReviewRequest, ReviewRequestSchema } from './schema/review-request.schema';
import { StoreReviewsService } from './store-reviews.service';
import { StoreReviewsController, PublicStoreReviewsController, PublicReviewRequestsController } from './store-reviews.controller';
import { StoreReviewSettings, StoreReviewSettingsSchema } from './schema/store-review-settings.schema';

@Module({
  imports: [
    AuthModule, DatabaseModule, RedisModule, NotificationsModule, UploadModule, StorePagesModule, MessagingChannelsModule,
    MongooseModule.forFeature([{ name: StoreReviewSettings.name, schema: StoreReviewSettingsSchema }, { name: ReviewRequest.name, schema: ReviewRequestSchema }]),
  ],
  controllers: [RatingController, StoreReviewsController, PublicStoreReviewsController, PublicReviewRequestsController],
  providers: [RatingService, ReviewRequestsService, StoreReviewsService],
  exports: [RatingService],
})
export class RatingModule {}
