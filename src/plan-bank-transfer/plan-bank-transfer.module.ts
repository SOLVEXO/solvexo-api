/* eslint-disable prettier/prettier */
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { RedisModule } from '../redis/redis.module';
import { EmailService } from '../otp/services/email.service';
import { AdminPlanBankTransferController, PlanBankTransferController, PublicPlanBankTransferController } from './plan-bank-transfer.controller';
import { PlanBankTransferService } from './plan-bank-transfer.service';
import { ReceiptReader } from './receipt-reader';
import {
  PlanBankPayment, PlanBankPaymentSchema, PlanBankReminder, PlanBankReminderSchema, PlanBankTransferSettings, PlanBankTransferSettingsSchema,
} from './plan-bank-transfer.schemas';

/**
 * Pay the Solvexo plan by bank transfer (QR / IBAN) with a receipt upload — for Pakistan stores. The plan and upload
 * services are looked up at run time (ModuleRef), so this module adds no import cycles.
 */
@Module({
  imports: [
    // RedisModule is needed by JwtAuthGuard (see common/module-redis-import.spec.ts).
    RedisModule,
    MongooseModule.forFeature([
      { name: PlanBankTransferSettings.name, schema: PlanBankTransferSettingsSchema },
      { name: PlanBankPayment.name, schema: PlanBankPaymentSchema },
      { name: PlanBankReminder.name, schema: PlanBankReminderSchema },
    ]),
  ],
  controllers: [PlanBankTransferController, AdminPlanBankTransferController, PublicPlanBankTransferController],
  providers: [PlanBankTransferService, ReceiptReader, EmailService],
})
export class PlanBankTransferModule {}
