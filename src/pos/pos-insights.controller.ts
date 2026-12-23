/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Headers, Put, Param, Query, Req, UseGuards, UseInterceptors } from '@nestjs/common';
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

  // Owner opt-in end-of-day e-mail (read: managers/owner; write: the owner — `settings.store.edit`).
  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Get(':storeId/email')
  emailPrefs(@Req() req: any, @Param('storeId') s: string, @Headers('x-pos-employee-token') e?: string) { return this.svc.getEmailPrefs(req, s, e); }

  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Put(':storeId/email')
  putEmailPrefs(@Req() req: any, @Param('storeId') s: string, @Body() b: any, @Headers('x-pos-employee-token') e?: string) { return this.svc.putEmailPrefs(req, s, b, e); }
}
