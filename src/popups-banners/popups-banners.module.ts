import { Module, forwardRef } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { CustomerSegmentsModule } from '../customer-segments/customer-segments.module';
import { NewsletterModule } from '../newsletter/newsletter.module';
import { SignupFormMigrationService } from './signup-form-migration.service';
import { PopupsBannersController, PublicPopupsBannersController } from './popups-banners.controller';
import { PopupsBannersService } from './popups-banners.service';
import { StoreCampaign, StoreCampaignSchema } from './store-campaign.schema';

@Module({
  imports: [AuthModule, RedisModule, forwardRef(() => CustomerSegmentsModule), forwardRef(() => NewsletterModule), MongooseModule.forFeature([{ name: StoreCampaign.name, schema: StoreCampaignSchema }])],
  controllers: [PopupsBannersController, PublicPopupsBannersController],
  providers: [PopupsBannersService, SignupFormMigrationService],
  exports: [PopupsBannersService],
})
export class PopupsBannersModule {}
