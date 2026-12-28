/* eslint-disable prettier/prettier */
import { Module } from '@nestjs/common';
import { AuthModule } from '@/auth/auth.module';
import { OtpModule } from '@/otp/otp.module';
import { RedisModule } from '@/redis/redis.module';
import { PlatformPlansModule } from '../platform-plans/platform-plans.module';
import { AccountDeletionCron } from './account-deletion.cron';
import { SellerAccountDeletionController, PublicAccountDeletionController } from './seller-account-deletion.controller';
import { SellerAccountDeletionService } from './seller-account-deletion.service';
import { PosTokenRevocationService } from '../pos/pos-token-revocation.service';

@Module({
  imports: [AuthModule, RedisModule, OtpModule, PlatformPlansModule],
  controllers: [SellerAccountDeletionController, PublicAccountDeletionController],
  providers: [SellerAccountDeletionService, AccountDeletionCron, PosTokenRevocationService],
})
export class AccountDeletionModule {}
