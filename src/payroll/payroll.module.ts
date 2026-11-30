/* eslint-disable prettier/prettier */
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthModule } from '../auth/auth.module';
import { RedisModule } from '../redis/redis.module';
import { ExchangeRateModule } from '../exchange-rate/exchange-rate.module';
import { UploadModule } from '../upload/upload.module';
import { SalesVisit, SalesVisitSchema } from '../sales-ops/schemas/sales-visit.schema';
import { SalesLead, SalesLeadSchema } from '../sales-ops/schemas/sales-lead.schema';
import { SalesActivity, SalesActivitySchema } from '../sales-ops/schemas/sales-activity.schema';
import { SalesTarget, SalesTargetSchema } from '../sales-ops/schemas/sales-target.schema';
import {
  ExpenseClaim, ExpenseClaimSchema,
  IncentivePlan, IncentivePlanSchema,
  LeaveRequest, LeaveRequestSchema,
  PayEntry, PayEntrySchema,
  PayProfile, PayProfileSchema,
  PayrollSettings, PayrollSettingsSchema,
  PayScore, PayScoreSchema,
  PayRun, PayRunSchema,
  PayLine, PayLineSchema,
  PayAdvance, PayAdvanceSchema,
} from './schemas/payroll.schemas';
import { PayrollService } from './payroll.service';
import { PayrollController } from './payroll.controller';
import { PayrollRunService } from './payroll-run.service';

// RedisModule is needed by JwtAuthGuard (see common/module-redis-import.spec.ts).
@Module({
  imports: [
    AuthModule,
    RedisModule,
    ExchangeRateModule,
    UploadModule,
    MongooseModule.forFeature([
      { name: PayProfile.name, schema: PayProfileSchema },
      { name: IncentivePlan.name, schema: IncentivePlanSchema },
      { name: PayrollSettings.name, schema: PayrollSettingsSchema },
      { name: PayEntry.name, schema: PayEntrySchema },
      { name: PayScore.name, schema: PayScoreSchema },
      { name: ExpenseClaim.name, schema: ExpenseClaimSchema },
      { name: LeaveRequest.name, schema: LeaveRequestSchema },
      { name: PayRun.name, schema: PayRunSchema },
      { name: PayLine.name, schema: PayLineSchema },
      { name: PayAdvance.name, schema: PayAdvanceSchema },
      // Sales Ops data the incentives are counted from (same collections, read here).
      { name: SalesVisit.name, schema: SalesVisitSchema },
      { name: SalesLead.name, schema: SalesLeadSchema },
      { name: SalesActivity.name, schema: SalesActivitySchema },
      { name: SalesTarget.name, schema: SalesTargetSchema },
    ]),
  ],
  controllers: [PayrollController],
  providers: [PayrollService, PayrollRunService],
  exports: [PayrollService, PayrollRunService],
})
export class PayrollModule {}
