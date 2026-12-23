/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Headers, Param, Post, Query, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { FeatureFlagGuard } from '../admin-config/guards/feature-flag.guard';
import { RequireFeature } from '../admin-config/decorators/require-feature.decorator';
import { PosAuthGuard } from './guards/pos-auth.guard';
import { PosEntitlementGuard } from './guards/pos-entitlement.guard';
import { PosDeviceScopeInterceptor } from './pos-device-scope';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor';
import { PosOnlineOrdersService } from './pos-online-orders.service';

/**
 * L3 — online orders at the till. Reads stay available on a lapsed plan; writes need it. WHO may do what: any PIN-signed employee reads, moves an
 * order along and creates one; cancelling and returning/refunding need a manager (own session or `x-pos-approver-token`). See WEB_HANDOFF_L3.md.
 */
@ApiTags('POS online orders')
@ApiBearerAuth()
@UseGuards(FeatureFlagGuard)
@UseInterceptors(PosDeviceScopeInterceptor)
@RequireFeature('posMode')
@Controller('api/pos/online-orders')
export class PosOnlineOrdersController {
  constructor(private readonly svc: PosOnlineOrdersService) {}
  private t = (e?: string, a?: string) => ({ employee: e, approver: a });

  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Get(':storeId')
  list(@Req() req: any, @Param('storeId') s: string, @Query() q: any, @Headers('x-pos-employee-token') e?: string) { return this.svc.list(req, s, q, this.t(e)); }

  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Get(':storeId/lookup')
  lookup(@Req() req: any, @Param('storeId') s: string, @Query('ref') ref: string, @Headers('x-pos-employee-token') e?: string) { return this.svc.lookup(req, s, ref, this.t(e)); }

  @UseGuards(PosAuthGuard, RolesGuard) @Roles('seller') @Get(':storeId/:orderId')
  get(@Req() req: any, @Param('storeId') s: string, @Param('orderId') id: string, @Headers('x-pos-employee-token') e?: string) { return this.svc.get(req, s, id, this.t(e)); }

  @UseGuards(PosAuthGuard, RolesGuard, PosEntitlementGuard) @Roles('seller') @UseInterceptors(IdempotencyInterceptor) @Post(':storeId')
  create(@Req() req: any, @Param('storeId') s: string, @Body() body: any, @Headers('x-pos-employee-token') e?: string) { return this.svc.createFromTill(req, s, body, this.t(e)); }

  @UseGuards(PosAuthGuard, RolesGuard, PosEntitlementGuard) @Roles('seller') @UseInterceptors(IdempotencyInterceptor) @Post(':storeId/:orderId/status')
  status(@Req() req: any, @Param('storeId') s: string, @Param('orderId') id: string, @Body() body: any, @Headers('x-pos-employee-token') e?: string, @Headers('x-pos-approver-token') a?: string) { return this.svc.setStage(req, s, id, body, this.t(e, a)); }

  @UseGuards(PosAuthGuard, RolesGuard, PosEntitlementGuard) @Roles('seller') @UseInterceptors(IdempotencyInterceptor) @Post(':storeId/:orderId/return')
  ret(@Req() req: any, @Param('storeId') s: string, @Param('orderId') id: string, @Body() body: any, @Headers('x-pos-employee-token') e?: string, @Headers('x-pos-approver-token') a?: string) { return this.svc.returnAtTill(req, s, id, body, this.t(e, a)); }
}
