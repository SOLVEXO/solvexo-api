/* eslint-disable prettier/prettier */
import { AuditStoreWrites } from '@/activity-log/audit-store-writes';
import { Body, Controller, Delete, Get, Param, Post, Put, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsArray, IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { JwtAuthGuard } from '@/auth/guards/jwt-auth.guard';
import { RolesGuard } from '@/auth/guards/roles.guard';
import { PermissionsGuard } from '@/auth/guards/permissions.guard';
import { Roles } from '@/auth/decorators/roles.decorator';
import { RequirePermission } from '@/auth/decorators/require-permission.decorator';
import { actingSellerId } from '@/common/acting-seller-id.util';
import { MarketingFlowsService } from './marketing-flows.service';
import { FLOW_TRIGGERS } from './marketing-flow.util';

// Top level is validated here; every step is cleaned and checked field by field in marketing-flow.util.ts.
class FlowDto {
  @IsString() @MaxLength(80) name: string;
  @IsIn([...FLOW_TRIGGERS]) trigger: string;
  @IsArray() steps: unknown[];
  @IsOptional() @IsBoolean() exitOnOrder?: boolean;
}
class StatusDto { @IsIn(['active', 'paused']) status: 'active' | 'paused'; }
class TestDto {
  @IsString() @MaxLength(20) stepId: string;
  @IsOptional() @IsString() @MaxLength(200) email?: string;
}

@ApiTags('Marketing flows')
@AuditStoreWrites('flow', 'marketing')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('seller', 'staff')
@Controller('api/marketing-flows')
export class MarketingFlowsController {
  constructor(private readonly flows: MarketingFlowsService) {}

  @RequirePermission('marketing.manage')
  @Get(':storeId')
  async list(@Req() req: any, @Param('storeId') storeId: string) {
    await this.flows.assertStoreOwner(storeId, actingSellerId(req.user));
    return this.flows.list(storeId);
  }

  @RequirePermission('marketing.manage')
  @Get(':storeId/:id')
  async get(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) {
    await this.flows.assertStoreOwner(storeId, actingSellerId(req.user));
    return this.flows.get(storeId, id);
  }

  @RequirePermission('marketing.manage')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post(':storeId')
  async create(@Req() req: any, @Param('storeId') storeId: string, @Body() body: FlowDto) {
    await this.flows.assertStoreOwner(storeId, actingSellerId(req.user));
    return this.flows.create(storeId, body);
  }

  @RequirePermission('marketing.manage')
  @Put(':storeId/:id')
  async update(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() body: FlowDto) {
    await this.flows.assertStoreOwner(storeId, actingSellerId(req.user));
    return this.flows.update(storeId, id, body);
  }

  @RequirePermission('marketing.manage')
  @Post(':storeId/:id/status')
  async status(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() body: StatusDto) {
    await this.flows.assertStoreOwner(storeId, actingSellerId(req.user));
    return this.flows.setStatus(storeId, id, body.status);
  }

  @RequirePermission('marketing.manage')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post(':storeId/:id/test')
  async test(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string, @Body() body: TestDto) {
    await this.flows.assertStoreOwner(storeId, actingSellerId(req.user));
    const email = typeof body?.email === 'string' && body.email.trim() ? body.email.trim() : req.user?.email ?? null;
    return this.flows.sendTest(storeId, id, body.stepId, email);
  }

  @RequirePermission('marketing.manage')
  @Delete(':storeId/:id')
  async remove(@Req() req: any, @Param('storeId') storeId: string, @Param('id') id: string) {
    await this.flows.assertStoreOwner(storeId, actingSellerId(req.user));
    return this.flows.remove(storeId, id);
  }
}
