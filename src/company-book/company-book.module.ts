/* eslint-disable prettier/prettier */
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { UploadModule } from '../upload/upload.module';
import { SalesPayout, SalesPayoutSchema } from '../sales-ops/schemas/sales-payout.schema';
import { SalesPartner, SalesPartnerSchema } from '../sales-ops/schemas/sales-partner.schema';
import { PayAdvance, PayAdvanceSchema, PayLine, PayLineSchema, PayRun, PayRunSchema } from '../payroll/schemas/payroll.schemas';
import { BookAccountRow, BookAccountSchema, BookAsset, BookAssetSchema, BookEntry, BookEntrySchema, BookExpense, BookExpenseSchema, BookSettings, BookSettingsSchema } from './company-book.schemas';
import { CompanyBookService } from './company-book.service';
import { CompanyBookController } from './company-book.controller';

// RedisModule is needed by JwtAuthGuard (see common/module-redis-import.spec.ts).
@Module({
  imports: [
    AuthModule,
    RedisModule,
    UploadModule,
    MongooseModule.forFeature([
      { name: BookAccountRow.name, schema: BookAccountSchema },
      { name: BookEntry.name, schema: BookEntrySchema },
      { name: BookSettings.name, schema: BookSettingsSchema },
      { name: BookExpense.name, schema: BookExpenseSchema },
      { name: BookAsset.name, schema: BookAssetSchema },
      // Records the books post from (read only here).
      { name: SalesPayout.name, schema: SalesPayoutSchema },
      { name: SalesPartner.name, schema: SalesPartnerSchema },
      { name: PayRun.name, schema: PayRunSchema },
      { name: PayLine.name, schema: PayLineSchema },
      { name: PayAdvance.name, schema: PayAdvanceSchema },
    ]),
  ],
  controllers: [CompanyBookController],
  providers: [CompanyBookService],
})
export class CompanyBookModule {}
