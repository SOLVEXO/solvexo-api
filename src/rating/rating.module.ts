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
import { StoreReviewsService } from './store-reviews.service';
import { StoreReviewsController, PublicStoreReviewsController } from './store-reviews.controller';
import { StoreReviewSettings, StoreReviewSettingsSchema } from './schema/store-review-settings.schema';

@Module({
  imports: [
    AuthModule, DatabaseModule, RedisModule, NotificationsModule, UploadModule, StorePagesModule,
    MongooseModule.forFeature([{ name: StoreReviewSettings.name, schema: StoreReviewSettingsSchema }]),
  ],
  controllers: [RatingController, StoreReviewsController, PublicStoreReviewsController],
  providers: [RatingService, ReviewRequestsService, StoreReviewsService],
  exports: [RatingService],
})
export class RatingModule {}
