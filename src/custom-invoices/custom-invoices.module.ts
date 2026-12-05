/* eslint-disable prettier/prettier */
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { RedisModule } from '../redis/redis.module';
import { ReceiptReader } from '../plan-bank-transfer/receipt-reader';
import { AdminCustomInvoicesController, PublicCustomInvoicesController, SellerCustomInvoicesController } from './custom-invoices.controller';
import { CustomInvoicesService } from './custom-invoices.service';
import { CustomInvoiceSchedulesService } from './custom-invoice-schedules.service';
import {
  CustomInvoice, CustomInvoiceClient, CustomInvoiceClientSchema, CustomInvoiceItem, CustomInvoiceItemSchema, CustomInvoiceSchedule,
  CustomInvoiceScheduleSchema, CustomInvoiceSchema, CustomInvoiceSettings, CustomInvoiceSettingsSchema,
} from './custom-invoice.schemas';

/**
 * Custom invoices (Super Admin → Billing → Invoices) for services beyond the plan, to sellers and outside clients.
 * Upload, email, admin-config and platform-tax services are looked up at run time (ModuleRef), so no import cycles.
 */
@Module({
  imports: [
    // RedisModule is needed by JwtAuthGuard (see common/module-redis-import.spec.ts).
    RedisModule,
    MongooseModule.forFeature([
      { name: CustomInvoice.name, schema: CustomInvoiceSchema },
      { name: CustomInvoiceClient.name, schema: CustomInvoiceClientSchema },
      { name: CustomInvoiceItem.name, schema: CustomInvoiceItemSchema },
      { name: CustomInvoiceSchedule.name, schema: CustomInvoiceScheduleSchema },
      { name: CustomInvoiceSettings.name, schema: CustomInvoiceSettingsSchema },
    ]),
  ],
  controllers: [AdminCustomInvoicesController, PublicCustomInvoicesController, SellerCustomInvoicesController],
  providers: [CustomInvoicesService, CustomInvoiceSchedulesService, ReceiptReader],
})
export class CustomInvoicesModule {}
