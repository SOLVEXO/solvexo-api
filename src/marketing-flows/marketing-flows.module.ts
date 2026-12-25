/* eslint-disable prettier/prettier */
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { PlatformPlansModule } from '../platform-plans/platform-plans.module';
import { CustomerSegmentsModule } from '../customer-segments/customer-segments.module';
import { EmailService } from '../otp/services/email.service';
import { MarketingFlow, MarketingFlowRun, MarketingFlowRunSchema, MarketingFlowSchema } from './marketing-flow.schema';
import { MarketingFlowsController } from './marketing-flows.controller';
import { MarketingFlowsService } from './marketing-flows.service';

// Own collections (registered here, like StoreChatSettings); everything else is read through the shared DatabaseService.
// The cron lives in SchedulerService, which imports this module.
@Module({
  imports: [
    AuthModule, RedisModule, PlatformPlansModule, CustomerSegmentsModule,
    MongooseModule.forFeature([{ name: MarketingFlow.name, schema: MarketingFlowSchema }, { name: MarketingFlowRun.name, schema: MarketingFlowRunSchema }]),
  ],
  controllers: [MarketingFlowsController],
  providers: [MarketingFlowsService, EmailService],
  exports: [MarketingFlowsService],
})
export class MarketingFlowsModule {}
