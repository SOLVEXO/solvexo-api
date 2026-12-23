/* eslint-disable prettier/prettier */
import { Controller, Get, Headers, Param, Query, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { FeatureFlagGuard } from '../admin-config/guards/feature-flag.guard';
import { RequireFeature } from '../admin-config/decorators/require-feature.decorator';
import { PosAuthGuard } from './guards/pos-auth.guard';
import { PosDeviceScopeInterceptor } from './pos-device-scope';
import { PosInsightsService } from './pos-insights.service';

/** L11 — server-side insights (read-only; `reports.view`): best sellers, reorder suggestions, slow movers, dead stock, margin alerts, daily summary. */
@ApiTags('POS insights')
@ApiBearerAuth()
@UseGuards(FeatureFlagGuard)
@UseInterceptors(PosDeviceScopeInterceptor)
@RequireFeature('posMode')
@Controller('api/pos/insights')
export class PosInsightsController {
  constructor(private readonly svc: PosInsightsService) {}

  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Get(':storeId')
  insights(@Req() req: any, @Param('storeId') s: string, @Query() q: any, @Headers('x-pos-employee-token') e?: string) { return this.svc.insights(req, s, q, e); }

  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Get(':storeId/summary')
  summary(@Req() req: any, @Param('storeId') s: string, @Headers('x-pos-employee-token') e?: string) { return this.svc.summary(req, s, e); }
}
