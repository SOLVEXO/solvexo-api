import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { PopupsBannersController, PublicPopupsBannersController } from './popups-banners.controller';
import { PopupsBannersService } from './popups-banners.service';
import { StoreCampaign, StoreCampaignSchema } from './store-campaign.schema';

@Module({
  imports: [AuthModule, RedisModule, MongooseModule.forFeature([{ name: StoreCampaign.name, schema: StoreCampaignSchema }])],
  controllers: [PopupsBannersController, PublicPopupsBannersController],
  providers: [PopupsBannersService],
  exports: [PopupsBannersService],
})
export class PopupsBannersModule {}
