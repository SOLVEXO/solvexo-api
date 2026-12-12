/* eslint-disable prettier/prettier */
import { Body, Controller, Get, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { DemoStoresService } from './demo-stores.service';

/** Super Admin → Clients → Demo stores: ready-made example stores for showing Solvexo to an industry. */
@ApiTags('Admin Demo stores')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles('admin')
@Controller('api/admin/demo-stores')
export class DemoStoresController {
  constructor(private readonly svc: DemoStoresService) {}
  private me(req: any) { return String(req.user.userId ?? req.user.sub ?? req.user.id ?? ''); }

  @RequirePermission('clients.view')
  @Get() list() { return this.svc.list(); }

  @RequirePermission('clients.manage')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @Post() create(@Req() req: any, @Body() body: any) { return this.svc.create(this.me(req), body); }
}
