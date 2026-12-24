/* eslint-disable prettier/prettier */
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { TrackingPixelsController } from './tracking-pixels.controller';
import { TrackingPixelsService } from './tracking-pixels.service';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { MetaCapiService } from './meta-capi.service';
import { MetaCapiCredentials, MetaCapiCredentialsSchema, MetaCapiEvent, MetaCapiEventSchema } from './meta-capi.schema';

// RedisModule alongside AuthModule — required by every module whose
// controller uses JwtAuthGuard (see GiftCardsModule's own doc comment).
@Module({
  imports: [AuthModule, RedisModule, MongooseModule.forFeature([{ name: MetaCapiCredentials.name, schema: MetaCapiCredentialsSchema }, { name: MetaCapiEvent.name, schema: MetaCapiEventSchema }])],
  controllers: [TrackingPixelsController],
  providers: [TrackingPixelsService, MetaCapiService],
  exports: [TrackingPixelsService],
})
export class TrackingPixelsModule {}
